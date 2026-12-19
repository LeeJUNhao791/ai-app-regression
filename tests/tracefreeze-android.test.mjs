import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  evaluateAndroidGeometry,
  evaluateAndroidLogcat,
  evaluateAndroidSemantics,
  normalizeSemanticValue,
  parseAndroidBounds,
  parseUiAutomatorXml,
  renderAndroidHtmlReport,
  renderAndroidMarkdownReport,
  TraceFreezeAndroidInputError,
  TRACEFREEZE_ANDROID_VERSION,
  validateContractV5,
  verifyAndroidContract,
} from '../workflow/tracefreeze-android.mjs';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tracefreeze-android-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, ['workflow/tracefreeze-android.mjs', ...args], {
      cwd: root,
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

function makeBaseContract(overrides = {}) {
  return validateContractV5({
    version: 5,
    name: 'unit-android-v5',
    viewport: { width: 1080, height: 2400 },
    densityDpi: 420,
    safeArea: { top: 112, bottom: 126, left: 0, right: 0 },
    ...overrides,
  });
}

test('XML parser decodes uiautomator dumps safely and blocks XXE / DOCTYPE / ENTITY / malformed XML', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
  <!-- android dump -->
  <hierarchy rotation="0">
    <node index="0" text="Tom &amp; Jerry &#x2192; OK" resource-id="com.demo:id/btn_ok" class="android.widget.Button" package="com.demo" content-desc="Confirm &quot;yes&quot;" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" displayed="true" bounds="[100,200][500,344]" />
  </hierarchy>`;
  const parsed = parseUiAutomatorXml(xml);
  assert.equal(parsed.rotation, 0);
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.nodes[0].text, 'Tom & Jerry → OK');
  assert.equal(parsed.nodes[0].contentDesc, 'Confirm "yes"');
  assert.equal(parsed.nodes[0].clickable, true);
  assert.equal(parsed.nodes[0].enabled, true);
  assert.equal(parsed.nodes[0].displayed, true);
  assert.deepEqual(parseAndroidBounds('[100,200][500,344]'), {
    x1: 100, y1: 200, x2: 500, y2: 344, x: 100, y: 200, width: 400, height: 144, valid: true, collapsed: false,
  });

  // Negative & inverted bounds are parsed so geometry checks can flag them
  const inv = parseAndroidBounds('[200,300][100,100]');
  assert.equal(inv.valid, false);
  assert.equal(inv.collapsed, true);

  // Reject DOCTYPE / XXE / Billion Laughs / custom entity / CDATA / malformed tags / non-hierarchy root
  const blockedSamples = [
    '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><hierarchy><node text="&xxe;"/></hierarchy>',
    '<!ENTITY lol "lol"><hierarchy/>',
    '<hierarchy><node text="&custom_ent;"/></hierarchy>',
    '<hierarchy><![CDATA[raw]]></hierarchy>',
    '<div/>',
    '<hierarchy><node text="unclosed">',
    '<hierarchy><node text="a" text="b"/></hierarchy>',
    '<hierarchy><node bounds="not-bounds"/></hierarchy>',
    '   ',
    '<hierarchy></hierarchy><extra/>',
    '<?xml version="1.0" encoding="ISO-8859-1"?><hierarchy/>',
  ];
  for (const sample of blockedSamples) {
    assert.throws(() => parseUiAutomatorXml(sample), TraceFreezeAndroidInputError, `Expected rejection for: ${sample}`);
  }
});

test('TF-AND-1xx semantic gate normalizes dynamic prefixes/indices/timestamps and catches regressions', () => {
  assert.equal(
    normalizeSemanticValue('__uni_9f2a__row-12 at 2026-12-19 14:30:05 [3]', {
      stripObfuscatedPrefixes: true,
      normalizeDynamicIndices: true,
      normalizeTimestamps: true,
    }),
    'row_<IDX> at <TIMESTAMP> [<IDX>]',
  );
  assert.equal(
    normalizeSemanticValue('item_14_btn', { normalizeDynamicIndices: true }),
    'item_<IDX>_btn',
  );

  const contract = makeBaseContract({
    normalization: {
      stripObfuscatedPrefixes: true,
      normalizeDynamicIndices: true,
      normalizeTimestamps: true,
    },
    allowedPackages: ['com.demo.app'],
    accessibility: {
      requiredNodes: [
        { id: 'missing-btn', resourceId: 'com.demo.app:id/btn_missing', requireClickable: true },
        { id: 'hidden-btn', resourceId: 'com.demo.app:id/btn_hidden', displayed: true },
        { id: 'disabled-btn', resourceId: 'com.demo.app:id/btn_disabled', requireEnabled: true, requireClickable: true },
        { id: 'label-btn', resourceId: 'com.demo.app:id/btn_label', text: 'Pay now', contentDesc: 'Submit order', requireAccessibleLabel: true },
        { id: 'chk', resourceId: 'com.demo.app:id/chk_terms', checked: true, class: 'android.widget.CheckBox' },
        { id: 'dup', resourceId: 'com.demo.app:id/item_dup', unique: true },
      ],
      forbiddenTexts: ['Payment failed'],
      forbiddenResourceIds: ['com.demo.app:id/err_banner'],
      forbiddenClasses: ['android.app.AlertDialog'],
    },
  });

  const xml = parseUiAutomatorXml(`<hierarchy>
    <node resource-id="com.demo.app:id/btn_hidden" class="android.widget.Button" package="com.demo.app" text="Hidden" clickable="true" enabled="true" displayed="false" bounds="[100,200][400,340]" />
    <node resource-id="com.demo.app:id/btn_disabled" class="android.widget.Button" package="com.demo.app" text="Disabled" clickable="false" enabled="false" displayed="true" bounds="[100,400][400,540]" />
    <node resource-id="com.demo.app:id/btn_label" class="android.widget.Button" package="com.demo.app" text="Wrong" content-desc="" clickable="true" enabled="true" displayed="true" bounds="[100,600][400,740]" />
    <node resource-id="com.demo.app:id/chk_terms" class="android.widget.Switch" package="com.demo.app" text="Terms" checkable="true" checked="false" clickable="true" enabled="true" displayed="true" bounds="[100,800][400,940]" />
    <node resource-id="com.demo.app:id/item_dup" class="android.widget.TextView" package="com.demo.app" text="A" displayed="true" bounds="[100,1000][300,1080]" />
    <node resource-id="com.demo.app:id/item_dup" class="android.widget.TextView" package="com.demo.app" text="B" displayed="true" bounds="[100,1100][300,1180]" />
    <node resource-id="com.demo.app:id/err_banner" class="android.app.AlertDialog" package="com.rogue.pkg" text="Payment failed" displayed="true" bounds="[50,500][1000,700]" />
  </hierarchy>`);

  const res = evaluateAndroidSemantics(xml, contract);
  assert.equal(res.status, 'failed');
  const codes = new Set(res.findings.map((f) => f.code));
  for (const expected of ['TF-AND-101', 'TF-AND-102', 'TF-AND-103', 'TF-AND-104', 'TF-AND-105', 'TF-AND-106', 'TF-AND-107', 'TF-AND-108']) {
    assert.ok(codes.has(expected), `Expected finding code ${expected}, got ${[...codes].join(', ')}`);
  }
});

test('TF-AND-2xx geometry gate computes exact edge-to-edge, IME, overlay occlusion ratios, IoU, and 48dp targets', () => {
  const contract = makeBaseContract({
    imeBounds: { x: 0, y: 1620, width: 1080, height: 780 },
    overlays: [
      { id: 'promo-sheet', bounds: '[200,800][900,1000]' },
    ],
    geometry: {
      minTouchTargetDp: 48,
      maxInsetOcclusionRatio: 0,
      maxImeOcclusionRatio: 0.05,
      maxOverlayOcclusionRatio: 0.25,
      checkSiblingOverlays: true,
    },
  });

  const xml = parseUiAutomatorXml(`<hierarchy>
    <node resource-id="com.demo:id/collapsed" class="android.widget.Button" clickable="true" displayed="true" bounds="[100,200][100,300]" />
    <node resource-id="com.demo:id/oob" class="android.widget.Button" clickable="true" displayed="true" bounds="[900,200][1150,340]" />
    <node resource-id="com.demo:id/nav_occluded" class="android.widget.Button" clickable="true" displayed="true" bounds="[72,2202][1008,2346]" />
    <node resource-id="com.demo:id/tiny_icon" class="android.widget.ImageButton" content-desc="Info" clickable="true" displayed="true" bounds="[100,400][196,496]" />
    <node resource-id="com.demo:id/exact_48dp" class="android.widget.ImageButton" content-desc="OK" clickable="true" displayed="true" bounds="[300,400][426,526]" />
    <node resource-id="com.demo:id/under_overlay" class="android.widget.Button" clickable="true" displayed="true" bounds="[200,820][600,964]" />
    <node resource-id="com.demo:id/under_sibling" class="android.widget.Button" clickable="true" displayed="true" bounds="[100,1100][500,1244]" />
    <node resource-id="com.demo:id/snackbar_toast" class="android.widget.FrameLayout" text="Toast" clickable="false" displayed="true" bounds="[200,1100][500,1244]" />
  </hierarchy>`);

  const res = evaluateAndroidGeometry(xml, contract, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(res.status, 'failed');
  assert.equal(res.density, 2.625);
  assert.equal(res.minTouchPx, 126);

  const codes = new Set(res.findings.map((f) => f.code));
  for (const code of ['TF-AND-201', 'TF-AND-202', 'TF-AND-203', 'TF-AND-204', 'TF-AND-205', 'TF-AND-206']) {
    assert.ok(codes.has(code), `Missing ${code}`);
  }

  // Exact bottom nav inset math for nav_occluded [72,2202][1008,2346] vs [0,2274][1080,2400]:
  // width=936, height=144, overlap height=72 => coverage=0.5, inter=67392, target=134784, blocker=136080, union=203472, iou=0.3312
  const navFinding = res.findings.find((f) => f.code === 'TF-AND-203' && f.target === 'com.demo:id/nav_occluded');
  assert.equal(navFinding.details.targetCoverageRatio, 0.5);
  assert.equal(navFinding.details.iou, 0.3312);

  // Exact IME math: 100% covered
  const imeFinding = res.findings.find((f) => f.code === 'TF-AND-204' && f.target === 'com.demo:id/nav_occluded');
  assert.equal(imeFinding.details.targetCoverageRatio, 1);

  // 48dp exact boundary (126px @ 420dpi = 48.0dp) must pass; 96px (36.57dp) must fail
  assert.equal(res.findings.some((f) => f.code === 'TF-AND-206' && f.target === 'com.demo:id/exact_48dp'), false);
  const tiny = res.findings.find((f) => f.code === 'TF-AND-206' && f.target === 'com.demo:id/tiny_icon');
  assert.equal(tiny.severity, 'MEDIUM');
  assert.equal(tiny.details.widthDp, 36.57);
  assert.equal(tiny.details.heightDp, 36.57);

  // Sibling overlay occlusion: [200,1100][500,1244] covers 300/400 = 75% of [100,1100][500,1244]
  const sib = res.findings.find((f) => f.code === 'TF-AND-205' && f.target === 'com.demo:id/under_sibling');
  assert.equal(sib.details.occluderKind, 'sibling-overlay');
  assert.equal(sib.details.targetCoverageRatio, 0.75);
});

test('TF-AND-3xx logcat gate detects JNI, 16KB ELF alignment, SIGSEGV, ANR, FATAL EXCEPTION, and frame jank', () => {
  const clean = [
    '12-19 14:00:00.001  100  100 I linker: libfoo.so 16 KB aligned: OK',
    '12-19 14:00:00.002  100  100 I linker: device page size is 16 KB, ELF check passed',
    '12-19 14:00:00.010  100  100 I Choreographer: Skipped 12 frames!',
  ].join('\n');
  assert.equal(evaluateAndroidLogcat(clean, { maxSkippedFrames: 30 }).status, 'passed');

  const dirty = [
    '12-19 14:01:00.001  200  200 E linker: dlopen failed: library "libbar.so" not found',
    '12-19 14:01:00.002  200  200 E AndroidRuntime: java.lang.UnsatisfiedLinkError: No implementation found',
    '12-19 14:01:00.003  200  200 E linker: LOAD segment alignment 4096 incompatible with 16 KB page size',
    '12-19 14:01:00.004  200  200 F DEBUG: Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR)',
    '12-19 14:01:00.005  200  200 F DEBUG: backtrace: #00 pc 00012340 libbar.so',
    '12-19 14:01:00.006  200  200 E ActivityManager: ANR in com.demo.app (com.demo.app/.MainActivity)',
    '12-19 14:01:00.007  200  200 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-19 14:01:00.008  200  200 I Choreographer: Skipped 62 frames!  The application may be doing too much work.',
    '12-19 14:01:00.009  200  200 W DemoTag: soft_deprecation_notice',
  ].join('\n');
  const res = evaluateAndroidLogcat(dirty, {
    maxSkippedFrames: 30,
    warnPatterns: [{ id: 'deprecation', pattern: 'soft_deprecation_notice', regex: /soft_deprecation_notice/i }],
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.maxSkippedFramesObserved, 62);
  const codes = new Set(res.findings.map((f) => f.code));
  for (const code of ['TF-AND-301', 'TF-AND-302', 'TF-AND-303', 'TF-AND-304', 'TF-AND-305', 'TF-AND-306', 'TF-AND-307']) {
    assert.ok(codes.has(code), `Expected ${code}, got ${[...codes].join(', ')}`);
  }
});

test('redaction, CSP-hardened HTML with inline SVG, Markdown report, and XSS escaping', () => {
  const report = verifyAndroidContract({
    contract: {
      version: 5,
      name: 'xss-<script>alert(1)</script>-mobile',
      viewport: { width: 1080, height: 2400 },
      densityDpi: 420,
      safeArea: { top: 112, bottom: 126, left: 0, right: 0 },
      imeBounds: { x: 0, y: 1620, width: 1080, height: 780 },
      accessibility: {
        requiredNodes: [{ id: 'submit', resourceId: 'com.demo:id/btn_submit', text: 'Submit' }],
      },
    },
    dumpXml: '<hierarchy><node resource-id="com.demo:id/btn_submit" text="&lt;img src=x onerror=alert(1)&gt;" clickable="true" enabled="true" displayed="true" bounds="[72,2202][1008,2346]" /></hierarchy>',
    logcatText: 'E linker: dlopen failed at C:\\Users\\Alice\\ndk\\libx.so with token ghp_secret999999 and sk-live12345678 and /home/bob/key and AIzaSyAbCdEfGhIj',
  });

  assert.ok(report.redactionsApplied >= 4);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /Alice|bob|ghp_secret999999|sk-live12345678|AIzaSyAbCdEfGhIj/);
  assert.match(serialized, /<USER_HOME>/);
  assert.match(serialized, /<REDACTED_SECRET>/);

  const md = renderAndroidMarkdownReport(report);
  assert.doesNotMatch(md, /Alice|ghp_secret999999/);
  assert.match(md, /TF-AND-203/);

  const html = renderAndroidHtmlReport(report);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'"/);
  assert.doesNotMatch(html, /<script[\s>]/i);
  assert.doesNotMatch(html, /Alice|bob|ghp_secret999999|sk-live12345678/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(html, /IME KEYBOARD/);
  assert.match(html, /NAV BAR/);
});

test('CLI verifies synthetic fixtures with exit codes 0, 1, 2, --format, --fail-on, --version, and safety guards', async (t) => {
  const temp = makeTempDir(t);

  // --version
  const ver = await runCli(['--version']);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), `tracefreeze-android ${TRACEFREEZE_ANDROID_VERSION}`);

  // Pass fixture (with optional --trace) -> exit 0, creates report.json, report.md, report.html
  const passOut = join(temp, 'pass-out');
  const passRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-android/contract.json',
    '--dump', 'examples/tracefreeze-android/dump-pass.xml',
    '--logcat', 'examples/tracefreeze-android/logcat-pass.txt',
    '--trace', 'examples/tracefreeze-android/trace-pass.jsonl',
    '--output', passOut,
  ]);
  assert.equal(passRes.code, 0, passRes.stderr);
  assert.match(passRes.stdout, /\[TraceFreeze Mobile v5\] PASS/);
  assert.equal(existsSync(join(passOut, 'report.json')), true);
  assert.equal(existsSync(join(passOut, 'report.md')), true);
  assert.equal(existsSync(join(passOut, 'report.html')), true);
  const passJson = JSON.parse(readFileSync(join(passOut, 'report.json'), 'utf8'));
  assert.equal(passJson.verdict, 'PASS');
  assert.equal(passJson.modelCalls, 0);
  assert.equal(passJson.externalNetworkCalls, 0);
  assert.equal(passJson.gates.mcp.status, 'passed');

  // Fail fixture (with --trace and --format json) -> exit 1
  const failOut = join(temp, 'fail-out');
  const failRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-android/contract.json',
    '--dump', 'examples/tracefreeze-android/dump-fail.xml',
    '--logcat', 'examples/tracefreeze-android/logcat-fail.txt',
    '--trace', 'examples/tracefreeze-android/trace-fail.jsonl',
    '--format', 'json',
    '--output', failOut,
  ]);
  assert.equal(failRes.code, 1, failRes.stderr);
  const failJson = JSON.parse(failRes.stdout);
  assert.equal(failJson.verdict, 'FAIL');
  const failCodes = new Set(failJson.findings.map((f) => f.code));
  assert.ok(failCodes.has('TF-AND-203'));
  assert.ok(failCodes.has('TF-AND-204'));
  assert.ok(failCodes.has('TF-AND-206'));
  assert.ok(failCodes.has('TF-AND-301'));
  assert.ok(failCodes.has('TF-AND-302'));
  assert.ok(failCodes.has('TF-AND-306'));
  assert.ok(failCodes.has('E_MCP_REQUIRED_TOOL_MISSING'));

  // --fail-on high passes when only MEDIUM (<48dp) finding occurs
  const medContract = join(temp, 'med-contract.json');
  writeFileSync(medContract, JSON.stringify({
    version: 5,
    name: 'medium-only',
    viewport: { width: 1080, height: 2400 },
    densityDpi: 420,
    safeArea: { top: 112, bottom: 126, left: 0, right: 0 },
  }));
  const medDump = join(temp, 'med-dump.xml');
  writeFileSync(medDump, '<hierarchy><node resource-id="com.demo:id/icon" clickable="true" displayed="true" bounds="[100,200][196,296]" /></hierarchy>');
  const emptyLog = join(temp, 'clean.log');
  writeFileSync(emptyLog, '12-19 14:00:00.001 100 100 I Demo: ok\n');

  const failOnMed = await runCli(['verify', '--contract', medContract, '--dump', medDump, '--logcat', emptyLog, '--fail-on', 'medium']);
  assert.equal(failOnMed.code, 1);
  const failOnHigh = await runCli(['verify', '--contract', medContract, '--dump', medDump, '--logcat', emptyLog, '--fail-on', 'high']);
  assert.equal(failOnHigh.code, 0);

  // Existing output dir (even empty) refused -> exit 2
  const emptyDir = join(temp, 'existing-empty');
  mkdirSync(emptyDir);
  const existingEmptyRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-android/contract.json',
    '--dump', 'examples/tracefreeze-android/dump-pass.xml',
    '--logcat', 'examples/tracefreeze-android/logcat-pass.txt',
    '--output', emptyDir,
  ]);
  assert.equal(existingEmptyRes.code, 2);
  assert.match(existingEmptyRes.stderr, /E_OUTPUT_EXISTS/);

  // Existing non-empty output dir refused without overwriting
  const originalFailHtml = readFileSync(join(failOut, 'report.html'), 'utf8');
  const existingRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-android/contract.json',
    '--dump', 'examples/tracefreeze-android/dump-pass.xml',
    '--logcat', 'examples/tracefreeze-android/logcat-pass.txt',
    '--output', failOut,
  ]);
  assert.equal(existingRes.code, 2);
  assert.equal(readFileSync(join(failOut, 'report.html'), 'utf8'), originalFailHtml);

  // Missing file, oversized file, XXE XML, path traversal, invalid args -> exit 2
  const missingRes = await runCli(['verify', '--contract', join(temp, 'missing.json'), '--dump', medDump, '--logcat', emptyLog]);
  assert.equal(missingRes.code, 2);

  const oversizedRes = await runCli([
    'verify',
    '--contract', 'examples/tracefreeze-android/contract.json',
    '--dump', 'examples/tracefreeze-android/dump-pass.xml',
    '--logcat', 'examples/tracefreeze-android/logcat-pass.txt',
    '--max-file-bytes', '64',
  ]);
  assert.equal(oversizedRes.code, 2);
  assert.match(oversizedRes.stderr, /E_FILE_TOO_LARGE/);

  const xxeDump = join(temp, 'xxe.xml');
  writeFileSync(xxeDump, '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><hierarchy><node text="&xxe;"/></hierarchy>');
  const xxeRes = await runCli(['verify', '--contract', medContract, '--dump', xxeDump, '--logcat', emptyLog]);
  assert.equal(xxeRes.code, 2);
  assert.match(xxeRes.stderr, /E_XXE_REJECTED/);

  const travRes = await runCli(['verify', '--contract', '../ai-app-regression/examples/tracefreeze-android/contract.json', '--dump', medDump, '--logcat', emptyLog]);
  assert.equal(travRes.code, 2);
  assert.match(travRes.stderr, /E_PATH_TRAVERSAL/);

  const badArgs = await runCli(['verify', '--bogus']);
  assert.equal(badArgs.code, 2);

  // Symlink rejection (skip gracefully only if host forbids creating symlinks without privilege)
  const linkPath = join(temp, 'link.log');
  let symlinkCreated = false;
  try {
    symlinkSync(emptyLog, linkPath, 'file');
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const symRes = await runCli(['verify', '--contract', medContract, '--dump', medDump, '--logcat', linkPath]);
    assert.equal(symRes.code, 2);
    assert.match(symRes.stderr, /E_SYMLINK_REJECTED/);
  }
});
