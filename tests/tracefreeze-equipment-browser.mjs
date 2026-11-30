import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);
const source = {
  version: 2, page_path: '/return-equipment',
  web: { input_selector: '#return-note', submit_selector: '#submit-return', ticket_id_selector: '#return-code' },
  backend: { create_path: '/v2/returns', lookup_path: '/v2/return-receipts/{id}',
    request_text_field: 'returnNote', completed_status: 'accepted',
    response: { id: 'returnReceipt.code', text: 'returnReceipt.note', status: 'returnReceipt.status',
      device: 'inspection.depot', category: 'inspection.condition' } },
  text: 'Return the undamaged projector to depot 4 for reuse.',
  expected: { status: 'accepted', device: 'depot-4', category: 'reusable' },
};

function workspace(t) {
  const evidenceRoot = process.env.TRACEFREEZE_EVIDENCE_ROOT;
  if (evidenceRoot) mkdirSync(evidenceRoot, { recursive: true });
  const temp = mkdtempSync(join(evidenceRoot ?? tmpdir(), 'equipment-return-'));
  if (!evidenceRoot) t.after(() => rmSync(temp, { recursive: true, force: true }));
  return temp;
}

async function run(temp, mode, contract, name, base) {
  const output = join(temp, name);
  const env = { ...process.env };
  for (const key of ['LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'OPENAI_API_KEY']) delete env[key];
  let code = 0;
  try {
    await exec(process.execPath, ['workflow/tracefreeze.mjs', mode, '--contract', contract,
      '--base-url', base, '--output', output], { cwd: root, timeout: 30_000, env });
  } catch (error) { code = error.code; }
  const report = JSON.parse(readFileSync(join(output, 'report.json'), 'utf8'));
  assert.equal(code, report.status === 'passed' ? 0 : 1);
  return { ...report, output };
}

test('equipment v2 preflight accepts only its reviewed route tuple', async (t) => {
  const temp = workspace(t);
  const file = join(temp, 'contract.json');
  writeFileSync(file, JSON.stringify(source));
  const result = await run(temp, 'replay', file, 'preflight', 'http://127.0.0.1:1');
  assert.equal(result.steps[0].status, 'passed');
  assert.equal(result.steps[1].name, 'Web create and bind');
});

test('equipment return freezes and replays live new records with bounded v2 routes', async (t) => {
  const { createEquipmentReturnBackend } = await import('../examples/equipment-return/backend.mjs');
  const server = createEquipmentReturnBackend();
  const requests = [];
  let fault;
  let upgrades = 0;
  server.on('upgrade', (_req, socket) => { upgrades++; socket.destroy(); });
  server.prependListener('request', (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status, headers) =>
      (fault === 'lookup-redirect' && req.url.startsWith('/v2/return-receipts/')) ||
      (fault === 'page-redirect' && req.url === '/return-equipment') ||
      (fault === 'create-redirect' && req.url === '/v2/returns')
        ? writeHead(302, { ...headers, Location: '/v1/chat/completions' }) : writeHead(status, headers);
    const end = res.end.bind(res);
    res.end = (body) => {
      if (req.url === '/return-equipment') {
        if (fault === 'model-http') body = body.toString() + "<script>fetch('/v1/chat/completions')</script>";
        if (fault === 'model-external') body = body.toString() + `<script>fetch('http://localhost:${server.address().port}/model')</script>`;
        if (fault === 'model-ws') body = body.toString() + `<script>new WebSocket('ws://127.0.0.1:${server.address().port}/model')</script>`;
      }
      if (fault === 'lookup' && req.url.startsWith('/v2/return-receipts/')) {
        const changed = JSON.parse(body); changed.returnReceipt.status = 'rejected'; body = JSON.stringify(changed);
      }
      return end(body);
    };
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const temp = workspace(t);
  const contract = 'examples/equipment-return/tracefreeze.json';
  assert.deepEqual(JSON.parse(readFileSync(new URL('../' + contract, import.meta.url), 'utf8')), source);
  const frozen = await run(temp, 'freeze', contract, 'freeze', base);
  assert.equal(frozen.status, 'passed');
  const frozenFile = join(frozen.output, 'contract.json');
  const replay = await run(temp, 'replay', frozenFile, 'replay', base);
  assert.equal(replay.status, 'passed');
  assert.notEqual(frozen.ticketId, replay.ticketId);
  for (const report of [frozen, replay]) {
    assert.equal(report.modelCalls, 0);
    assert.equal(report.android, 'not tested');
    assert.deepEqual(report.bindings, { createdId: report.ticketId, lookupId: report.ticketId });
    assert.ok(readFileSync(join(report.output, 'web.png')).length > 0);
    assert.match(readFileSync(join(report.output, 'report.html'), 'utf8'), /Android not tested/);
    assert.equal(report.network.length, 3);
    assert.ok(report.network.every(({ allowed }) => allowed));
  }
  assert.deepEqual(requests, [
    'GET /return-equipment', 'POST /v2/returns', `GET /v2/return-receipts/${frozen.ticketId}`,
    'GET /return-equipment', 'POST /v2/returns', `GET /v2/return-receipts/${replay.ticketId}`,
  ]);
  const badFile = join(temp, 'bad.json');
  for (const mode of ['freeze', 'replay']) {
    writeFileSync(badFile, JSON.stringify({ ...source, expected: { ...source.expected, device: 'depot-5' } }));
    const bad = await run(temp, mode, badFile, 'wrong-expected-' + mode, base);
    assert.equal(bad.status, 'failed');
    assert.match(bad.steps.find(({ status }) => status === 'failed').summary, /expected labels/);
    assert.equal(existsSync(join(bad.output, 'contract.json')), false);
  }
  for (const injected of ['lookup', 'lookup-redirect', 'page-redirect', 'create-redirect', 'model-http', 'model-external', 'model-ws']) {
    fault = injected;
    const failed = await run(temp, 'freeze', frozenFile, injected, base);
    assert.equal(failed.status, 'failed', injected);
    assert.equal(existsSync(join(failed.output, 'contract.json')), false, injected);
    assert.equal(failed.modelCalls, 0);
    if (injected === 'lookup') assert.match(failed.steps.find(({ status }) => status === 'failed').summary, /Lookup differed/);
    if (injected.startsWith('model-')) assert.ok(failed.network.some(({ allowed }) => !allowed), injected);
    assert.equal(requests.some((r) => r.includes('/chat/completions') || r.endsWith('/model')), false);
    assert.equal(upgrades, 0);
  }
  fault = undefined;
  const wrongBackend = join(temp, 'wrong-business-backend');
  cpSync(new URL('../examples/equipment-return/', import.meta.url), wrongBackend, { recursive: true });
  const backendFile = join(wrongBackend, 'backend.mjs');
  const backendSource = readFileSync(backendFile, 'utf8');
  assert.ok(backendSource.includes("depot: 'depot-4'"));
  writeFileSync(backendFile, backendSource.replace("depot: 'depot-4'", "depot: 'depot-5'"));
  const wrongModule = await import(pathToFileURL(backendFile).href);
  const wrongServer = wrongModule.createEquipmentReturnBackend();
  const wrongRequests = [];
  wrongServer.on('request', (req) => wrongRequests.push(`${req.method} ${req.url}`));
  wrongServer.listen(0, '127.0.0.1');
  await once(wrongServer, 'listening');
  t.after(() => wrongServer.close());
  const wrongBase = `http://127.0.0.1:${wrongServer.address().port}`;
  for (const mode of ['freeze', 'replay']) {
    const failed = await run(temp, mode, frozenFile, 'new-business-result-' + mode, wrongBase);
    assert.equal(failed.status, 'failed');
    assert.match(failed.steps.find(({ status }) => status === 'failed').summary, /expected labels/);
    assert.notEqual(failed.ticketId, frozen.ticketId);
    assert.deepEqual(failed.bindings, { createdId: failed.ticketId, lookupId: failed.ticketId });
    assert.equal(existsSync(join(failed.output, 'contract.json')), false);
    const saved = await (await fetch(wrongBase + '/v2/return-receipts/' + failed.ticketId)).json();
    assert.equal(saved.returnReceipt.code, failed.ticketId);
    assert.equal(saved.inspection.depot, 'depot-5');
    writeFileSync(join(failed.output, 'stored-record.json'), JSON.stringify(saved, null, 2) + '\n');
  }
  for (const [name, patch] of [
    ['version', { version: 3 }], ['v1-routes', { version: 1 }],
    ['library-page', { page_path: '/reserve' }],
    ['library-create', { backend: { ...source.backend, create_path: '/v1/reservations' } }],
    ['library-lookup', { backend: { ...source.backend, lookup_path: '/v1/receipts/{id}' } }],
    ['traversal', { page_path: '/../return-equipment' }], ['encoded', { page_path: '/%2e%2e/return-equipment' }],
    ['external-page', { page_path: 'https://example.com/return-equipment' }],
    ['external-create', { backend: { ...source.backend, create_path: '//example.com/v2/returns' } }],
    ['model', { backend: { ...source.backend, create_path: '/v1/chat/completions' } }],
    ['file', { web: '../private.json' }], ['unknown', { shell: 'echo unsafe' }],
    ...['__proto__', 'constructor', 'prototype'].map((field) => ['field-' + field, {
      backend: { ...source.backend, response: { ...source.backend.response, id: field + '.code' } },
    }]),
  ]) {
    const before = requests.length;
    writeFileSync(badFile, JSON.stringify({ ...source, ...patch }));
    const report = await run(temp, 'replay', badFile, name, base);
    assert.equal(report.status, 'failed', name);
    assert.equal(requests.length, before, name);
    assert.equal(report.steps.length, 1, name);
  }
  for (const [name, origin] of [
    ['credentials', base.replace('http://', 'http://user:pass@')],
    ['remote', 'https://example.com'], ['localhost', base.replace('127.0.0.1', 'localhost')],
  ]) {
    const before = requests.length;
    const report = await run(temp, 'replay', frozenFile, name, origin);
    assert.equal(report.status, 'failed');
    assert.equal(report.steps.length, 1);
    assert.equal(requests.length, before);
  }
  const originalReport = readFileSync(join(frozen.output, 'report.json'), 'utf8');
  const before = requests.length;
  await assert.rejects(exec(process.execPath, ['workflow/tracefreeze.mjs', 'freeze', '--contract', frozenFile,
    '--base-url', base, '--output', frozen.output], { cwd: root }), /EEXIST/);
  assert.equal(requests.length, before);
  assert.equal(readFileSync(join(frozen.output, 'report.json'), 'utf8'), originalReport);
  writeFileSync(join(temp, 'request-audit.json'), JSON.stringify({
    modelEnvironment: 'LLM_API_KEY, LLM_BASE_URL, LLM_MODEL and OPENAI_API_KEY removed from child environment',
    requests, wrongBusinessRequests: wrongRequests, websocketUpgrades: upgrades,
    forbiddenEndpointHits: requests.filter((r) => /chat\/completions|\/model$/.test(r)).length,
  }, null, 2) + '\n');
});
