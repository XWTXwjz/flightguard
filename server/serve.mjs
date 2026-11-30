/**
 * 航驿 FlightGuard · 单端口服务
 * 静态页 + /api/chat 模型代理（Key 只在服务端环境变量里）
 * 启动：node server.mjs（监听 PORT，默认 8787）
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..');

// 读取同目录 .env（部署时把 Key 放这里，不进 Git）
try {
  const txt = (await import('node:fs')).readFileSync(join(HERE, '..', '.env'), 'utf8');
  for (const line of txt.split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* 没有 .env 就跳过 */ }
const PORT = Number(process.env.PORT || 8787);
const BASE = process.env.LLM_BASE || 'https://api.deepseek.com/v1/chat/completions';
const MODEL = process.env.LLM_MODEL || 'deepseek-chat';
const KEY = process.env.LLM_API_KEY || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// CORS：只允许自家页面调用，避免别人白嫖额度
const ALLOW = (process.env.ALLOW_ORIGIN ||
  'https://xwtxwjz.github.io,http://127.0.0.1:8790,http://127.0.0.1:8788').split(',').map(x => x.trim()).filter(Boolean);

function corsHeaders(origin) {
  const ok = !origin || ALLOW.includes(origin) || origin.startsWith('http://127.0.0.1') || origin.startsWith('http://localhost');
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : ALLOW[0],
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const hits = new Map();

function rateLimited(ip, limit = 15) {
  const b = hits.get(ip) || { t: Date.now(), n: 0 };
  if (Date.now() - b.t > 60000) { b.t = Date.now(); b.n = 0; }
  b.n++;
  hits.set(ip, b);
  return b.n > limit;
}

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = join(ROOT, safe);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error('not file');
    const buf = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600',
      'Content-Length': buf.length,
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
}

async function handleChat(req, res) {
  const origin = req.headers.origin || '';
  const ip = req.socket.remoteAddress || 'x';
  if (rateLimited(ip)) {
    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: '请求太频繁，请一分钟后再试' }));
  }
  if (!KEY) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: '服务端未配置 LLM_API_KEY' }));
  }
  let body = '';
  for await (const c of req) {
    body += c;
    if (body.length > 400000) { res.writeHead(413); return res.end('too large'); }
  }
  let payload;
  try { payload = JSON.parse(body); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: 'bad json' }));
  }
  const messages = (payload.messages || []).slice(-12);
  if (!messages.length) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: 'messages 不能为空' }));
  }
  try {
    const up = await fetch(BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify({
        model: MODEL,
        messages,
        stream: true,
        temperature: typeof payload.temperature === 'number' ? Math.min(1, Math.max(0, payload.temperature)) : 0.35,
      }),
    });
    res.writeHead(up.status, {
      ...corsHeaders(origin),
      'Content-Type': up.headers.get('content-type') || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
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
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '上游请求失败：' + String(e).slice(0, 120) }));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const origin = req.headers.origin || '';
  if (url.pathname === '/api/health') {
    res.writeHead(200, { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, model: MODEL, hasKey: !!KEY, provider: 'flightguard' }));
  }
  if (url.pathname === '/api/chat') {
    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders(origin)); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(405); return res.end('method not allowed'); }
    return handleChat(req, res);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  return serveStatic(req, res, url.pathname);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`FlightGuard on :${PORT}  model=${MODEL} key=${KEY ? 'set' : 'MISSING'}`);
});
