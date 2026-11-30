import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

// Test-only third business flow: no route or business label is built into the runner.
export function supportIntake() {
  const requests = [];
  const records = new Map();
  const state = { fault: undefined, team: 'display-team', upgrades: 0 };
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const reply = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if ((state.fault === 'page-redirect' && req.url === '/support/intake') ||
        (state.fault === 'create-redirect' && req.url === '/support/requests') ||
        (state.fault === 'lookup-redirect' && req.url.startsWith('/support/records/'))) {
      res.writeHead(302, { Location: '/support/extra' });
      return res.end();
    }
    if (req.method === 'GET' && req.url === '/support/intake') {
      const extra = {
        'extra-http': "fetch('/support/extra').catch(() => {})",
        'wrong-method': "fetch('/support/requests').catch(() => {})",
        'extra-ws': `new WebSocket('ws://127.0.0.1:${server.address().port}/support/extra')`,
        'cross-origin': `fetch('http://localhost:${server.address().port}/support/extra').catch(() => {})`,
        'service-worker': "navigator.serviceWorker.register('/support/worker.js').catch(() => {})",
      }[state.fault] ?? '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Support intake</title>
        <h1>Support intake</h1><form id="intake"><label for="support-message">Support message</label>
        <textarea id="support-message"></textarea><button id="send-request">Send request</button></form>
        <p>Case number: <output id="case-number"></output></p><script>
        ${extra};
        document.querySelector('#intake').addEventListener('submit', async event => {
          event.preventDefault();
          const response = await fetch('/support/requests', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: document.querySelector('#support-message').value }) });
          const result = await response.json();
          document.querySelector('#case-number').textContent = ${state.fault === 'wrong-dom' ? "'wrong-number'" : 'result.case.number'};
        });</script></html>`);
    }
    if (req.method === 'POST' && req.url === '/support/requests') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { message } = JSON.parse(Buffer.concat(chunks));
      if (typeof message !== 'string' || !message.trim()) return reply(400, { error: 'message_required' });
      const number = state.fault === 'unsafe-id' ? '../escape' : `CASE-${randomUUID()}`;
      const record = { case: { number, message, state: 'triaged' }, routing: { team: state.team, queue: 'repair' } };
      records.set(number, record);
      return reply(201, record);
    }
    const record = req.method === 'GET' && req.url.startsWith('/support/records/')
      ? records.get(req.url.slice('/support/records/'.length)) : undefined;
    if (!record) return reply(404, { error: 'not_found' });
    const body = structuredClone(record);
    if (state.fault === 'lookup-corruption') body.case.state = 'closed';
    return reply(200, body);
  });
  server.on('upgrade', (_req, socket) => { state.upgrades++; socket.destroy(); });
  return { server, requests, records, state };
}
