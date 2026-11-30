/**
 * 本地开发用的模型代理（与 server/worker.js 行为一致，便于在部署前验证）
 * 用法：
 *   LLM_API_KEY=sk-xxx node server/dev-proxy.mjs 8789
 * 前端「连接模型 → 自建后端」填 http://127.0.0.1:8789/api/chat
 */
import http from 'node:http';

const PORT = Number(process.argv[2] || 8789);
const BASE = process.env.LLM_BASE || 'https://api.deepseek.com/v1/chat/completions';
const MODEL = process.env.LLM_MODEL || 'deepseek-chat';
const KEY = process.env.LLM_API_KEY || '';
const ACCESS = process.env.ACCESS_CODE || '';
const hits = new Map();

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
};

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.url === '/health') {
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, model: MODEL, hasKey: !!KEY }));
  }
  if (req.url !== '/api/chat' || req.method !== 'POST') {
    res.writeHead(404, cors); return res.end('not found');
  }
  if (ACCESS && req.headers['x-access-code'] !== ACCESS) {
    res.writeHead(401, { ...cors, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: '需要访问口令' }));
  }
  const ip = req.socket.remoteAddress || 'x';
  const b = hits.get(ip) || { t: Date.now(), n: 0 };
  if (Date.now() - b.t > 60000) { b.t = Date.now(); b.n = 0; }
  b.n++; hits.set(ip, b);
  if (b.n > 20) {
    res.writeHead(429, { ...cors, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: '请求太频繁' }));
  }

  let body = '';
  for await (const chunk of req) body += chunk;
  let payload;
  try { payload = JSON.parse(body); } catch { res.writeHead(400, cors); return res.end('bad json'); }

  const messages = (payload.messages || []).slice(-12);
  try {
    const up = await fetch(BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify({ model: MODEL, messages, stream: true, temperature: 0.35 }),
    });
    res.writeHead(up.status, {
      ...cors,
      'Content-Type': up.headers.get('content-type') || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    if (!up.body) { res.end(await up.text()); return; }
    const reader = up.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (e) {
    console.error('proxy error', e);
    res.writeHead(502, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e).slice(0, 160) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dev proxy on http://127.0.0.1:${PORT}/api/chat  model=${MODEL} key=${KEY ? 'set' : 'MISSING'}`);
});
