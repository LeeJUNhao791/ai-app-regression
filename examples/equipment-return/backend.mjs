import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function createEquipmentReturnBackend() {
  const receipts = new Map();
  const page = readFileSync(new URL('./return.html', import.meta.url));
  return createServer(async (request, response) => {
    const reply = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (request.method === 'GET' && request.url === '/return-equipment') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return response.end(page);
    }
    if (request.method === 'POST' && request.url === '/v2/returns') {
      const chunks = [];
      let bytes = 0;
      let returnNote;
      try {
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 16 * 1024) return reply(413, { error: 'too_large' });
          chunks.push(chunk);
        }
        ({ returnNote } = JSON.parse(Buffer.concat(chunks)));
      } catch {
        return reply(400, { error: 'invalid_json' });
      }
      if (typeof returnNote !== 'string' || !returnNote.trim()) {
        return reply(400, { error: 'return_note_required' });
      }
      const code = `RET-${randomUUID()}`;
      const record = {
        returnReceipt: { code, note: returnNote, status: 'accepted' },
        inspection: { depot: 'depot-4', condition: 'reusable' },
      };
      receipts.set(code, record);
      return reply(201, record);
    }
    const lookupPrefix = '/v2/return-receipts/';
    const record = request.method === 'GET' && request.url.startsWith(lookupPrefix)
      ? receipts.get(request.url.slice(lookupPrefix.length)) : undefined;
    return record ? reply(200, record) : reply(404, { error: 'not_found' });
  });
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  createEquipmentReturnBackend().listen(8092, '127.0.0.1', () => {
    console.log('Equipment return example listening on http://127.0.0.1:8092/return-equipment');
  });
}
