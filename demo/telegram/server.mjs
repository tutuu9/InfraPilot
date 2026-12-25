// A stand-in for the Telegram Bot API. Shows what would have been sent and fails on request.
import { createServer } from 'node:http';

const messages = [];
const attempts = [];
const failures = [];
const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}
const json = (response, status, value) =>
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

createServer(async (request, response) => {
  if (/^\/bot[^/]+\/sendMessage$/.test(request.url) && request.method === 'POST') {
    const message = await body(request);
    const failure = failures.shift();
    attempts.push({ at: Date.now(), status: failure?.status ?? 200, text: message.text });
    if (failure) {
      return json(response, failure.status, {
        ok: false,
        description: 'simulated failure',
        ...(failure.retryAfter ? { parameters: { retry_after: failure.retryAfter } } : {}),
      });
    }
    messages.push({ at: Date.now(), text: message.text });
    return json(response, 200, { ok: true, result: { message_id: messages.length } });
  }
  if (request.url === '/fail' && request.method === 'POST') {
    failures.push(...(await body(request)));
    return json(response, 200, { queued: failures.length });
  }
  if (request.url === '/messages') return json(response, 200, { messages, attempts });
  if (request.url !== '/') return json(response, 404, { ok: false });
  const list = messages
    .toReversed()
    .map(
      (m) =>
        `<article><time>${new Date(m.at).toISOString().slice(0, 19)}Z</time><pre>${escapeHtml(m.text)}</pre></article>`,
    )
    .join('');
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Demo Telegram</title>
     <style>body{font:15px system-ui;max-width:640px;margin:2rem auto;padding:0 1rem}
     article{border:1px solid #ccc;border-radius:12px;padding:.75rem 1rem;margin:1rem 0}
     pre{white-space:pre-wrap;font:inherit;margin:.25rem 0}time{color:#666;font-size:.8em}</style>
     <h1>Demo Telegram</h1><p>Messages InfraPilot would have sent. Nothing leaves this machine.</p>${list}`,
  );
}).listen(8081);
