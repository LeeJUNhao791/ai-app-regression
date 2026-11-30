import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);
const source = {
  version: 3, page_path: '/support/intake',
  web: { input_selector: '#support-message', submit_selector: '#send-request', ticket_id_selector: '#case-number' },
  backend: { create_path: '/support/requests', lookup_path: '/support/records/{id}',
    request_text_field: 'message', completed_status: 'triaged',
    response: { id: 'case.number', text: 'case.message', status: 'case.state',
      device: 'routing.team', category: 'routing.queue' } },
  text: 'Please route the damaged screen request to the display support team.',
  expected: { status: 'triaged', device: 'display-team', category: 'repair' },
};

function workspace(t) {
  const evidenceRoot = process.env.TRACEFREEZE_EVIDENCE_ROOT;
  if (evidenceRoot) mkdirSync(evidenceRoot, { recursive: true });
  const temp = mkdtempSync(join(evidenceRoot ?? tmpdir(), 'user-contract-'));
  if (!evidenceRoot) t.after(() => rmSync(temp, { recursive: true, force: true }));
  return temp;
}

async function run(temp, mode, contract, name, base) {
  const output = join(temp, name);
  const file = join(temp, name + '.json');
  writeFileSync(file, JSON.stringify(contract));
  const env = { ...process.env };
  for (const key of ['LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'OPENAI_API_KEY']) delete env[key];
  let code = 0;
  try {
    await exec(process.execPath, ['workflow/tracefreeze.mjs', mode, '--contract', file,
      '--base-url', base, '--output', output], { cwd: root, timeout: 30_000, env });
  } catch (error) { code = error.code; }
  const report = JSON.parse(readFileSync(join(output, 'report.json'), 'utf8'));
  assert.equal(code, report.status === 'passed' ? 0 : 1);
  return { ...report, output };
}

test('v3 accepts explicitly configured local routes and root page/create paths', async (t) => {
  const temp = workspace(t);
  for (const [name, contract] of [
    ['support', source],
    ['root', { ...source, page_path: '/', backend: { ...source.backend, create_path: '/', lookup_path: '/{id}' } }],
    ['segments', { ...source, page_path: '/a.b/A-Z_09', backend: { ...source.backend,
      create_path: '/' + 'x'.repeat(255), lookup_path: '/records/{id}/receipt.json' } }],
    ['max-length', { ...source, page_path: '/' + 'x'.repeat(255), backend: { ...source.backend,
      lookup_path: '/{id}/' + 'x'.repeat(250) } }],
  ]) {
    const result = await run(temp, 'replay', contract, name, 'http://127.0.0.1:1' + (name === 'root' ? '/' : ''));
    assert.equal(result.steps[0].status, 'passed', name);
    assert.equal(result.steps[1].name, 'Web create and bind', name);
  }
});

test('v3 refuses origin normalization before browser launch', async (t) => {
  const requests = [];
  const server = createServer((req, res) => { requests.push(req.url); res.end(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const temp = workspace(t);
  for (const [index, origin] of [
    base + '/../', `http://127.1:${port}`, `http://2130706433:${port}`, `http://0x7f000001:${port}`,
    `http://127.0.0.1:0${port}`, ' ' + base, base + '\n', base + '/%2e%2e/', base + '?', base + '#',
  ].entries()) {
    const result = await run(temp, 'replay', source, 'origin-' + index, origin);
    assert.equal(result.steps.length, 1, origin);
    assert.equal(result.status, 'failed', origin);
    assert.equal(result.network.length, 0, origin);
  }
  assert.deepEqual(requests, []);
  writeFileSync(join(temp, 'request-audit.json'), JSON.stringify({ requests }, null, 2) + '\n');
});

test('v3 rejects ambiguous paths, unsafe maps and nonlocal origins before any HTTP', async (t) => {
  const requests = [];
  const server = createServer((req, res) => { requests.push(req.url); res.end(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const temp = workspace(t);
  let index = 0;
  for (const path of ['', 'relative', '//evil.test/path', '/trailing/', '/double//slash', '/.', '/..',
    '/a/./b', '/a/../b', '/%2e%2e/path', '/a%2fb', '/%252e', '/space here', '/tab\there', '/line\nhere',
    '/control\u0000', '/back\\slash', '/query?x=1', '/fragment#x', 'http://user:pass@127.0.0.1/a',
    'https://example.com/a', '/中文', '/' + 'x'.repeat(256), '/bad{field}']) {
    for (const field of ['page_path', 'create_path', 'lookup_path']) {
      const contract = structuredClone(source);
      if (field === 'page_path') contract.page_path = path;
      else contract.backend[field] = path;
      const report = await run(temp, 'freeze', contract, `path-${index++}-${field}`, base);
      assert.equal(report.status, 'failed', `${field}: ${JSON.stringify(path)}`);
      assert.equal(report.steps.length, 1);
      assert.equal(report.network.length, 0);
      assert.equal(existsSync(join(report.output, 'contract.json')), false);
    }
  }
  for (const path of ['/records', '/records/{id}/{id}', '/records/prefix{id}', '/records/{id}.json',
    '/records/{other}', '/records/{{id}}', '/records/{id}/../x', '/records/{id}/', '/records/%7Bid%7D',
    '/{id}/' + 'x'.repeat(251)]) {
    const report = await run(temp, 'replay', { ...source, backend: { ...source.backend, lookup_path: path } },
      `placeholder-${index++}`, base);
    assert.equal(report.steps.length, 1, path);
    assert.equal(report.status, 'failed', path);
  }
  for (const [name, patch] of [
    ['unsupported', { version: 4 }], ['unknown', { extra: true }], ['file', { web: './map.json' }],
    ...['__proto__', 'prototype', 'constructor'].map((field) => ['response-' + field, {
      backend: { ...source.backend, response: { ...source.backend.response, id: field + '.number' } },
    }]),
  ]) {
    const report = await run(temp, 'replay', { ...source, ...patch }, name, base);
    assert.equal(report.status, 'failed', name);
    assert.equal(report.steps.length, 1, name);
  }
  for (const [name, origin] of [
    ['credentials', base.replace('http://', 'http://user:pass@')],
    ['remote', 'https://example.com'], ['localhost', base.replace('127.0.0.1', 'localhost')],
    ['origin-path', base + '/support'], ['origin-query', base + '?token=x'], ['origin-fragment', base + '#x'],
  ]) {
    const report = await run(temp, 'replay', source, name, origin);
    assert.equal(report.status, 'failed', name);
    assert.equal(report.steps.length, 1, name);
  }
  assert.deepEqual(requests, []);
  writeFileSync(join(temp, 'request-audit.json'), JSON.stringify({ requests, preflightRuns: index }, null, 2) + '\n');
});

test('a third configured flow freezes and replays real new records with exact egress', async (t) => {
  const { supportIntake } = await import('./fixtures/support-intake.mjs');
  const { server, requests, records, state } = supportIntake();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const temp = workspace(t);
  const frozen = await run(temp, 'freeze', source, 'freeze', base);
  assert.equal(frozen.status, 'passed');
  const saved = JSON.parse(readFileSync(join(frozen.output, 'contract.json'), 'utf8'));
  assert.deepEqual(saved, source);
  const replay = await run(temp, 'replay', saved, 'replay', base);
  assert.equal(replay.status, 'passed');
  assert.notEqual(frozen.ticketId, replay.ticketId);
  for (const report of [frozen, replay]) {
    assert.equal(report.modelCalls, 0);
    assert.equal(report.android, 'not tested');
    assert.deepEqual(report.bindings, { createdId: report.ticketId, lookupId: report.ticketId });
    assert.equal(report.network.length, 3);
    assert.ok(report.network.every(({ allowed }) => allowed));
    assert.ok(readFileSync(join(report.output, 'web.png')).length > 0);
    assert.equal(records.get(report.ticketId).case.message, source.text);
  }
  assert.deepEqual(requests, [
    'GET /support/intake', 'POST /support/requests', `GET /support/records/${frozen.ticketId}`,
    'GET /support/intake', 'POST /support/requests', `GET /support/records/${replay.ticketId}`,
  ]);
  assert.equal(existsSync(join(replay.output, 'contract.json')), false);

  state.team = 'wrong-team';
  for (const mode of ['freeze', 'replay']) {
    const failed = await run(temp, mode, saved, 'stored-wrong-business-' + mode, base);
    assert.equal(failed.status, 'failed');
    assert.match(failed.steps.find(({ status }) => status === 'failed').summary, /expected labels/);
    assert.notEqual(failed.ticketId, frozen.ticketId);
    assert.deepEqual(failed.bindings, { createdId: failed.ticketId, lookupId: failed.ticketId });
    const stored = await (await fetch(base + '/support/records/' + failed.ticketId)).json();
    assert.equal(stored.case.number, failed.ticketId);
    assert.equal(stored.routing.team, 'wrong-team');
    writeFileSync(join(failed.output, 'stored-record.json'), JSON.stringify(stored, null, 2) + '\n');
    assert.equal(existsSync(join(failed.output, 'contract.json')), false);
  }
  state.team = 'display-team';
  for (const [name, response, expectedError] of [
    ['missing-field', { ...source.backend.response, id: 'case.absent' }, /backend field map/],
    ['wrong-field', { ...source.backend.response, status: 'case.number' }, /expected status/],
    ['missing-map', { id: 'case.number' }, /schema/],
  ]) {
    const failed = await run(temp, 'freeze', { ...source, backend: { ...source.backend, response } }, name, base);
    assert.equal(failed.status, 'failed');
    assert.match(failed.steps.find(({ status }) => status === 'failed').summary, expectedError);
    assert.equal(existsSync(join(failed.output, 'contract.json')), false);
  }
  for (const fault of ['lookup-corruption', 'lookup-redirect', 'page-redirect', 'create-redirect',
    'extra-http', 'extra-ws', 'cross-origin', 'wrong-method', 'unsafe-id', 'wrong-dom']) {
    state.fault = fault;
    const before = requests.length;
    const failed = await run(temp, 'freeze', saved, fault, base);
    assert.equal(failed.status, 'failed', fault);
    assert.equal(existsSync(join(failed.output, 'contract.json')), false, fault);
    if (['extra-http', 'extra-ws', 'cross-origin', 'wrong-method'].includes(fault)) {
      assert.ok(failed.network.some(({ allowed }) => !allowed), fault);
    }
    if (fault === 'lookup-corruption') assert.match(failed.steps.find(({ status }) => status === 'failed').summary, /Lookup differed/);
    if (fault === 'unsafe-id') assert.equal(requests.slice(before).some((r) => r.includes('/support/records/')), false);
    if (fault === 'wrong-dom') assert.match(failed.steps.find(({ status }) => status === 'failed').summary, /displayed work-order ID/);
  }
  state.fault = 'service-worker';
  const sw = await run(temp, 'replay', saved, 'service-worker-blocked', base);
  assert.equal(sw.status, 'passed');
  assert.equal(sw.network.length, 3);
  assert.equal(requests.some((r) => r.endsWith('/support/worker.js')), false);
  assert.equal(requests.some((r) => r.endsWith('/support/extra') || r === 'GET /support/requests'), false);
  assert.equal(state.upgrades, 0);
  const original = readFileSync(join(frozen.output, 'report.json'), 'utf8');
  const before = requests.length;
  await assert.rejects(exec(process.execPath, ['workflow/tracefreeze.mjs', 'freeze', '--contract',
    join(frozen.output, 'contract.json'), '--base-url', base, '--output', frozen.output], { cwd: root }), /EEXIST/);
  assert.equal(requests.length, before);
  assert.equal(readFileSync(join(frozen.output, 'report.json'), 'utf8'), original);
  writeFileSync(join(temp, 'request-audit.json'), JSON.stringify({
    modelEnvironment: 'LLM_API_KEY, LLM_BASE_URL, LLM_MODEL and OPENAI_API_KEY removed from child environment',
    requests, websocketUpgrades: state.upgrades,
    forbiddenEndpointHits: requests.filter((r) => /\/support\/(extra|worker\.js)$/.test(r) || r === 'GET /support/requests').length,
  }, null, 2) + '\n');
});
