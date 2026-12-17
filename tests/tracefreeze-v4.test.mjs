import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  checkLayoutGeometry,
  checkMcpTraceContract,
  computeBoxIntersection,
  diffA11yTree,
  isDynamicId,
  parseMcpTrace,
  redactText,
  renderV4HtmlReport,
  TraceFreezeV4InputError,
  verifyContractV4,
} from '../workflow/tracefreeze-v4.mjs';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tracefreeze-v4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, ['workflow/tracefreeze.mjs', ...args], {
      cwd: root,
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('a11y semantic diff ignores CSS styling and dynamic IDs while catching semantic regressions', () => {
  assert.equal(isDynamicId('radix-:r1a:'), true);
  assert.equal(isDynamicId('btn-a1b2c3'), true);
  assert.equal(isDynamicId('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isDynamicId('submit-button'), false);

  const baseline = [
    { testId: 'note', id: 'input-a1b2c3', role: 'textbox', name: 'Order note', disabled: false, hidden: false, required: true },
    { id: 'radix-:r1:', role: 'checkbox', name: 'Confirm terms', disabled: false, hidden: false, checked: false },
    { testId: 'submit', id: 'btn-100200', role: 'button', name: 'Submit order', disabled: false, hidden: false, pressed: false },
  ];

  // Candidate changes dynamic IDs and adds CSS styling -> must pass with 0 findings
  const passCandidate = [
    { testId: 'note', id: 'input-99ff00', role: 'textbox', name: 'Order note', disabled: false, hidden: false, required: true, className: 'input-v2', style: { color: '#111' } },
    { id: 'radix-:r9:', role: 'checkbox', name: 'Confirm terms', disabled: false, hidden: false, checked: false, className: 'chk-v2' },
    { testId: 'submit', id: 'btn-888999', role: 'button', name: 'Submit order', disabled: false, hidden: false, pressed: false, style: { backgroundColor: '#0a5943' } },
  ];
  const passDiff = diffA11yTree(baseline, passCandidate);
  assert.equal(passDiff.status, 'passed');
  assert.equal(passDiff.findingCount, 0);
  assert.equal(passDiff.matchedCount, 3);

  // Candidate breaks role, empties label, flips disabled/hidden/required/checked/pressed, and drops a control
  const failCandidate = [
    { testId: 'note', id: 'input-99ff00', role: 'combobox', name: '', disabled: true, hidden: true, required: false },
    { testId: 'submit', id: 'btn-888999', role: 'button', name: 'Cancel', disabled: false, hidden: false, pressed: 'mixed' },
  ];
  const failDiff = diffA11yTree(baseline, failCandidate);
  assert.equal(failDiff.status, 'failed');
  const codes = new Set(failDiff.findings.map((f) => f.code));
  assert.ok(codes.has('E_A11Y_ROLE_CHANGED'));
  assert.ok(codes.has('E_A11Y_LABEL_CHANGED'));
  assert.ok(codes.has('E_A11Y_DISABLED_REGRESSION'));
  assert.ok(codes.has('E_A11Y_HIDDEN_REGRESSION'));
  assert.ok(codes.has('E_A11Y_STATE_CHANGED'));
  assert.ok(codes.has('E_A11Y_MISSING_CONTROL'));

  // Unexpected extra control when allowExtraControls is false
  const extraDiff = diffA11yTree(baseline, [
    ...passCandidate,
    { testId: 'rogue', role: 'button', name: 'Delete all', disabled: false, hidden: false },
  ], { allowExtraControls: false });
  assert.equal(extraDiff.status, 'failed');
  assert.ok(extraDiff.findings.some((f) => f.code === 'E_A11Y_UNEXPECTED_CONTROL'));
});

test('2D bounding-box geometry math and gate detect OOB, collapsed boxes, and occlusion collisions', () => {
  // Exact 2D box intersection, targetCoverageRatio, and IoU
  const exact = computeBoxIntersection(
    { x: 80, y: 272, width: 200, height: 44 },
    { x: 120, y: 264, width: 300, height: 64 },
  );
  assert.equal(exact.intersectionWidth, 160);
  assert.equal(exact.intersectionHeight, 44);
  assert.equal(exact.intersectionArea, 7040);
  assert.equal(exact.targetArea, 8800);
  assert.equal(exact.blockerArea, 19200);
  assert.equal(exact.unionArea, 20960);
  assert.equal(exact.targetCoverageRatio, 0.8);
  assert.equal(Math.round(exact.iou * 10000) / 10000, 0.3359);

  // Boundary check: 0.25 fails (>= 0.25), 0.24 passes, lower zIndex or pointerEvents:none passes
  const boundarySnapshot = {
    viewport: { width: 1000, height: 600 },
    nodes: [
      { testId: 'exact-25', role: 'button', name: 'Boundary', hidden: false, pointerEvents: 'auto', bbox: { x: 100, y: 100, width: 100, height: 100, zIndex: 1 } },
      { testId: 'safe-24', role: 'button', name: 'Safe', hidden: false, pointerEvents: 'auto', bbox: { x: 300, y: 100, width: 100, height: 100, zIndex: 1 } },
      { testId: 'above-overlay', role: 'button', name: 'Above', hidden: false, pointerEvents: 'auto', bbox: { x: 500, y: 100, width: 100, height: 100, zIndex: 10 } },
    ],
    overlays: [
      { id: 'occ-25', hidden: false, pointerEvents: 'auto', bbox: { x: 175, y: 100, width: 50, height: 100, zIndex: 5 } },
      { id: 'occ-24', hidden: false, pointerEvents: 'auto', bbox: { x: 376, y: 100, width: 50, height: 100, zIndex: 5 } },
      { id: 'low-z', hidden: false, pointerEvents: 'auto', bbox: { x: 500, y: 100, width: 100, height: 100, zIndex: 10 } },
      { id: 'passthrough', hidden: false, pointerEvents: 'none', bbox: { x: 300, y: 100, width: 100, height: 100, zIndex: 99 } },
    ],
  };
  const boundaryGeom = checkLayoutGeometry(boundarySnapshot, { maxOcclusionRatio: 0.25, minWidth: 16, minHeight: 16 });
  assert.equal(boundaryGeom.status, 'failed');
  assert.equal(boundaryGeom.findingCount, 1);
  assert.equal(boundaryGeom.findings[0].code, 'E_GEOM_OVERLAY_OCCLUSION');
  assert.equal(boundaryGeom.findings[0].control, 'button[exact-25]');
  assert.equal(boundaryGeom.findings[0].details.targetCoverageRatio, 0.25);

  // OOB, collapsed box, below minSize, and higher-zIndex sibling occlusion
  const faultSnapshot = {
    viewport: { width: 800, height: 600 },
    nodes: [
      { testId: 'oob-right', role: 'button', name: 'Offscreen', hidden: false, pointerEvents: 'auto', bbox: { x: 750, y: 50, width: 100, height: 40, zIndex: 1 } },
      { testId: 'oob-neg', role: 'button', name: 'Negative', hidden: false, pointerEvents: 'auto', bbox: { x: -10, y: -5, width: 80, height: 40, zIndex: 1 } },
      { testId: 'collapsed', role: 'button', name: 'Collapsed', hidden: false, pointerEvents: 'auto', bbox: { x: 100, y: 100, width: 0, height: 40, zIndex: 1 } },
      { testId: 'tiny', role: 'button', name: 'Tiny', hidden: false, pointerEvents: 'auto', bbox: { x: 200, y: 100, width: 8, height: 12, zIndex: 1 } },
      { testId: 'covered-target', role: 'button', name: 'Underneath', hidden: false, pointerEvents: 'auto', bbox: { x: 100, y: 300, width: 100, height: 40, zIndex: 1 } },
      { testId: 'sibling-blocker', role: 'dialog', name: 'Modal', hidden: false, pointerEvents: 'auto', bbox: { x: 100, y: 300, width: 100, height: 40, zIndex: 20 } },
    ],
    overlays: [],
  };
  const faultGeom = checkLayoutGeometry(faultSnapshot, { minWidth: 16, minHeight: 16, maxOcclusionRatio: 0.25 });
  assert.equal(faultGeom.status, 'failed');
  const geomCodes = faultGeom.findings.map((f) => f.code);
  assert.ok(geomCodes.includes('E_GEOM_OUT_OF_BOUNDS'));
  assert.ok(geomCodes.includes('E_GEOM_COLLAPSED_BOX'));
  assert.ok(geomCodes.includes('E_GEOM_MIN_SIZE'));
  assert.ok(geomCodes.includes('E_GEOM_OVERLAY_OCCLUSION'));
  const siblingOcc = faultGeom.findings.find((f) => f.code === 'E_GEOM_OVERLAY_OCCLUSION');
  assert.equal(siblingOcc.details.occluderKind, 'sibling');
  assert.equal(siblingOcc.details.targetCoverageRatio, 1);
  assert.equal(siblingOcc.details.iou, 1);
});

test('MCP-VCR trace parser accepts JSONL frames, raw JSON-RPC streams, mcp-vcr JSON cassettes, and arrays', () => {
  // 1. Raw JSON-RPC 2.0 stream in JSONL with paired error response
  const rawRpcJsonl = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup_asset', arguments: { id: 'pump-3' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: false, content: [{ type: 'text', text: '{}' }] } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'verify_work_order', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'Internal error' } }),
  ].join('\n');
  const parsedRpc = parseMcpTrace(rawRpcJsonl);
  assert.equal(parsedRpc.format, 'mcp-vcr-jsonl');
  assert.equal(parsedRpc.calls.length, 2);
  assert.equal(parsedRpc.calls[0].tool, 'lookup_asset');
  assert.equal(parsedRpc.calls[0].isError, false);
  assert.equal(parsedRpc.calls[1].tool, 'verify_work_order');
  assert.equal(parsedRpc.calls[1].isError, true);
  assert.match(parsedRpc.calls[1].errorMessage, /Internal error/);

  // 2. mcp-vcr single-JSON cassette format
  const vcrJson = JSON.stringify({
    schema_version: '1.0',
    tools: [{ name: 'read_note' }],
    frames: [
      { method: 'initialize', request: { id: 1 }, response: { id: 1, result: {} } },
      { method: 'tools/call', request: { id: 2, params: { name: 'read_note', arguments: {} } }, response: { id: 2, result: { isError: false } } },
    ],
  });
  const parsedVcr = parseMcpTrace(vcrJson);
  assert.equal(parsedVcr.format, 'mcp-vcr-json');
  assert.deepEqual(parsedVcr.calls.map((c) => c.tool), ['read_note']);

  // 3. JSON array of tool calls + rule checks (order, before, forbidden, errors)
  const arrayTrace = parseMcpTrace([
    { tool: 'create_work_order', arguments: {} },
    { tool: 'lookup_asset', arguments: {} },
    { tool: 'delete_work_order', arguments: {}, isError: true, error: 'Denied' },
  ]);
  const mcpCheck = checkMcpTraceContract(arrayTrace.calls, {
    requiredTools: ['lookup_asset', 'verify_work_order', 'create_work_order'],
    orderedSequence: ['lookup_asset', 'verify_work_order', 'create_work_order'],
    before: [{ before: 'lookup_asset', after: 'create_work_order' }],
    forbiddenTools: ['delete_work_order'],
    allowErrorResponses: false,
  });
  assert.equal(mcpCheck.status, 'failed');
  const mcpCodes = new Set(mcpCheck.findings.map((f) => f.code));
  assert.ok(mcpCodes.has('E_MCP_REQUIRED_TOOL_MISSING'));
  assert.ok(mcpCodes.has('E_MCP_ORDER_VIOLATION'));
  assert.ok(mcpCodes.has('E_MCP_BEFORE_VIOLATION'));
  assert.ok(mcpCodes.has('E_MCP_FORBIDDEN_TOOL'));
  assert.ok(mcpCodes.has('E_MCP_UNHANDLED_ERROR'));

  // 4. allowErrorResponses: true permits error responses
  const allowErr = checkMcpTraceContract(
    [{ index: 0, tool: 'probe', isError: true, errorMessage: 'Expected probe error' }],
    { requiredTools: ['probe'], orderedSequence: [], before: [], forbiddenTools: [], allowErrorResponses: true },
  );
  assert.equal(allowErr.status, 'passed');

  // 5. Malformed JSONL throws TraceFreezeV4InputError
  assert.throws(() => parseMcpTrace('{"method":"tools/call"}\n{not valid json'), TraceFreezeV4InputError);
});

test('redaction scrubs Windows/macOS/Linux host paths and secrets, and HTML report enforces CSP and escaping', () => {
  const sample = [
    'Win: C:\\Users\\Alice\\repo\\secret.txt',
    'WinSlash: D:/Users/Bob/app/config.json',
    'Mac: /Users/charlie/dev/key',
    'Linux: /home/dana/work/out',
    'Keys: sk-proj-abc123456789 ghp_abcdef123456 AKIAIOSFODNN7EXAMPLE AIzaSyD1234567890',
    'Benign: desk-123456',
  ].join(' | ');
  const { text, count } = redactText(sample);
  assert.ok(count >= 8);
  assert.doesNotMatch(text, /Alice|Bob|charlie|dana/i);
  assert.doesNotMatch(text, /C:\\Users|D:\/Users|\/Users\/|\/home\//i);
  assert.doesNotMatch(text, /sk-proj-|ghp_|AKIA|AIza/);
  assert.match(text, /<USER_HOME>\\repo\\secret\.txt/);
  assert.match(text, /<USER_HOME>\/dev\/key/);
  assert.match(text, /<REDACTED_SECRET>/);
  assert.match(text, /desk-123456/);

  // XSS escaping + CSP script-src 'none' + redaction in rendered HTML report
  const report = verifyContractV4({
    contract: {
      version: 4,
      name: 'xss-<script>alert(1)</script>-gate',
      viewport: { width: 1280, height: 800 },
      baseline: {
        nodes: [{ testId: 'btn', role: 'button', name: 'Safe', bbox: { x: 10, y: 10, width: 100, height: 40, zIndex: 1 } }],
      },
      mcpTrace: { requiredTools: ['verify'], allowErrorResponses: false },
    },
    candidate: {
      nodes: [{ testId: 'btn', role: 'button', name: '<img src=x onerror=alert(1)>', bbox: { x: 10, y: 10, width: 100, height: 40, zIndex: 1 } }],
      overlays: [],
    },
    traceCalls: [{
      index: 0,
      tool: 'verify',
      isError: true,
      errorMessage: 'Failed reading C:\\Users\\SecretUser\\token.txt with key sk-test999999 and <script>evil()</script>',
    }],
    traceFormat: 'inline-array',
  });

  assert.ok(report.redactionsApplied >= 2);
  const jsonText = JSON.stringify(report);
  assert.doesNotMatch(jsonText, /SecretUser|sk-test999999/);
  assert.match(jsonText, /<USER_HOME>/);
  assert.match(jsonText, /<REDACTED_SECRET>/);

  const html = renderV4HtmlReport(report);
  assert.match(html, /Content-Security-Policy" content="[^"]*script-src 'none'/);
  assert.doesNotMatch(html, /<script[\s>]/i);
  assert.doesNotMatch(html, /SecretUser|sk-test999999/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('CLI verifies bundled synthetic v4 fixtures with deterministic exit codes 0, 1, and 2', async (t) => {
  const temp = makeTempDir(t);

  // 1. Passing bundled fixture -> exit 0
  const passOut = join(temp, 'v4-pass');
  const passRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-v4/contract.json',
    '--candidate', 'examples/tracefreeze-v4/candidate-pass.json',
    '--trace', 'examples/tracefreeze-v4/trace-pass.jsonl',
    '--output', passOut,
  ]);
  assert.equal(passRes.code, 0, passRes.stderr);
  assert.match(passRes.stdout, /\[TraceFreeze v4\] PASS/);
  const passReport = JSON.parse(readFileSync(join(passOut, 'report.json'), 'utf8'));
  assert.equal(passReport.verdict, 'PASS');
  assert.equal(passReport.findingCount, 0);
  assert.equal(passReport.modelCalls, 0);
  assert.equal(passReport.externalNetworkCalls, 0);
  const passHtml = readFileSync(join(passOut, 'report.html'), 'utf8');
  assert.match(passHtml, /script-src 'none'/);

  // 2. Failing bundled fixture (80% toast occlusion on button[submit] + skipped verify_work_order) -> exit 1
  const failOut = join(temp, 'v4-fail');
  const failRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-v4/contract.json',
    '--candidate', 'examples/tracefreeze-v4/candidate-fail.json',
    '--trace', 'examples/tracefreeze-v4/trace-fail.jsonl',
    '--output', failOut,
  ]);
  assert.equal(failRes.code, 1, failRes.stderr);
  assert.match(failRes.stdout, /\[TraceFreeze v4\] FAIL/);
  assert.match(failRes.stdout, /E_GEOM_OVERLAY_OCCLUSION/);
  assert.match(failRes.stdout, /E_MCP_REQUIRED_TOOL_MISSING/);
  const failReport = JSON.parse(readFileSync(join(failOut, 'report.json'), 'utf8'));
  assert.equal(failReport.verdict, 'FAIL');
  assert.equal(failReport.gates.a11y.status, 'passed');
  assert.equal(failReport.gates.geometry.status, 'failed');
  assert.equal(failReport.gates.mcp.status, 'failed');
  const occ = failReport.gates.geometry.findings.find((f) => f.code === 'E_GEOM_OVERLAY_OCCLUSION');
  assert.equal(occ.control, 'button[submit]');
  assert.equal(occ.details.targetCoverageRatio, 0.8);
  assert.ok(occ.details.targetCoverageRatio > 0.6);
  assert.equal(occ.details.iou, 0.3359);

  // 3. Existing output dir refused -> exit 2 without clobbering existing report
  const originalFailJson = readFileSync(join(failOut, 'report.json'), 'utf8');
  const existsRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-v4/contract.json',
    '--candidate', 'examples/tracefreeze-v4/candidate-pass.json',
    '--trace', 'examples/tracefreeze-v4/trace-pass.jsonl',
    '--output', failOut,
  ]);
  assert.equal(existsRes.code, 2);
  assert.match(existsRes.stderr, /E_OUTPUT_EXISTS/);
  assert.equal(readFileSync(join(failOut, 'report.json'), 'utf8'), originalFailJson);

  // 4. Invalid usage / missing files / bad contract version -> exit 2
  const usageRes = await runCli(['verify']);
  assert.equal(usageRes.code, 2);

  const missingFileRes = await runCli(['verify', '--contract', join(temp, 'nope.json')]);
  assert.equal(missingFileRes.code, 2);

  const wrongVersionPath = join(temp, 'v3.json');
  writeFileSync(wrongVersionPath, JSON.stringify({ version: 3, baseline: { viewport: { width: 800, height: 600 }, nodes: [] } }));
  const wrongVersionRes = await runCli(['verify', '--contract', wrongVersionPath]);
  assert.equal(wrongVersionRes.code, 2);
  assert.match(wrongVersionRes.stderr, /Unsupported TraceFreeze v4 contract version/);

  // 5. Backward compatibility: v1-v3 replay rejects { version: 4 } in preflight with exit 1 and 1 step
  const v3BadPath = join(temp, 'v3-bad-v4.json');
  const v3BadOut = join(temp, 'v3-bad-out');
  writeFileSync(v3BadPath, JSON.stringify({
    version: 4,
    page_path: '/reserve',
    web: { input_selector: '#a', submit_selector: '#b', ticket_id_selector: '#c' },
    backend: { create_path: '/v1/reservations', lookup_path: '/v1/receipts/{id}', request_text_field: 't', completed_status: 'ok', response: { id: 'a', text: 'b', status: 'c', device: 'd', category: 'e' } },
    text: 'hello',
    expected: { status: 'ok', device: 'd1', category: 'c1' },
  }));
  const compatRes = await runCli(['replay', '--contract', v3BadPath, '--base-url', 'http://127.0.0.1:1', '--output', v3BadOut]);
  assert.equal(compatRes.code, 1);
  const compatReport = JSON.parse(readFileSync(join(v3BadOut, 'report.json'), 'utf8'));
  assert.equal(compatReport.status, 'failed');
  assert.equal(compatReport.steps.length, 1);
  assert.equal(existsSync(join(v3BadOut, 'report.html')), true);
});
