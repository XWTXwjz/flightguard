/**
 * 航驿 FlightGuard · 模型代理（Vercel Edge Function）
 *
 * 与 server/worker.js 等价，用于 Vercel 部署。
 * 环境变量：LLM_BASE / LLM_MODEL / LLM_API_KEY / ALLOW_ORIGIN / ACCESS_CODE
 */
export const config = { runtime: 'edge' };

const ALLOW = (process.env.ALLOW_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);

function cors(origin) {
  const ok = ALLOW.length === 0 || ALLOW.includes(origin);
  return {
    'Access-Control-Allow-Origin': ALLOW.length === 0 ? '*' : (ok ? origin : ALLOW[0]),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
    Vary: 'Origin',
  };
}

function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors(origin), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export default async function handler(req) {
  const origin = req.headers.get('origin') || '';
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);

  if (process.env.ACCESS_CODE && req.headers.get('x-access-code') !== process.env.ACCESS_CODE) {
    return json({ error: '需要访问口令' }, 401, origin);
  }

  let payload;
  try { payload = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400, origin); }

  const messages = Array.isArray(payload.messages) ? payload.messages.slice(-12) : [];
  if (!messages.length) return json({ error: 'messages 不能为空' }, 400, origin);

  const base = process.env.LLM_BASE;
  const key = process.env.LLM_API_KEY;
  if (!base || !key) return json({ error: '服务端未配置 LLM_BASE / LLM_API_KEY' }, 500, origin);

  const upstream = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model: process.env.LLM_MODEL || payload.model || 'deepseek-chat',
      messages,
      stream: payload.stream !== false,
      temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.35,
    }),
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...cors(origin),
      'Content-Type': upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
