/**
 * 航驿 FlightGuard · 模型代理（Cloudflare Worker）
 *
 * 作用：把浏览器请求转发到任意 OpenAI 兼容接口，Key 只存在 Worker 环境变量里，
 *      前端拿不到，评委打开网页就能直接对话。
 *
 * 部署：
 *   1. npm i -g wrangler && wrangler login
 *   2. wrangler secret put LLM_API_KEY      # 模型 Key
 *   3. 可选 wrangler secret put ACCESS_CODE # 访问口令，防止被人白嫖额度
 *   4. wrangler deploy
 *
 * 环境变量：
 *   LLM_BASE     必填，例 https://api.deepseek.com/v1/chat/completions
 *   LLM_MODEL    必填，例 deepseek-chat
 *   LLM_API_KEY  必填
 *   ALLOW_ORIGIN 可选，允许的前端来源，逗号分隔；留空表示 *
 *   ACCESS_CODE  可选，设置后前端需带上同一个口令
 *   RATE_LIMIT   可选，每 IP 每分钟请求数，默认 12
 */

const CORS_BASE = {
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
  'Access-Control-Max-Age': '86400',
};

function corsHeaders(env, origin) {
  const allow = (env.ALLOW_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allow.length === 0 || allow.includes(origin);
  return {
    ...CORS_BASE,
    'Access-Control-Allow-Origin': allow.length === 0 ? '*' : (ok ? origin : allow[0]),
    Vary: 'Origin',
  };
}

function json(obj, status, env, origin) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders(env, origin), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// 简易内存限流（Worker 实例级，够挡住脚本刷额度）
const hits = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
    }
    if (url.pathname === '/health') {
      return json({ ok: true, model: env.LLM_MODEL || null }, 200, env, origin);
    }
    if (url.pathname !== '/api/chat') {
      return json({ error: 'not found' }, 404, env, origin);
    }
    if (request.method !== 'POST') {
      return json({ error: 'method not allowed' }, 405, env, origin);
    }
    if (env.ACCESS_CODE && request.headers.get('X-Access-Code') !== env.ACCESS_CODE) {
      return json({ error: '需要访问口令' }, 401, env, origin);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const limit = Number(env.RATE_LIMIT || 12);
    const bucket = hits.get(ip) || { t: Date.now(), n: 0 };
    if (Date.now() - bucket.t > 60000) { bucket.t = Date.now(); bucket.n = 0; }
    bucket.n++;
    hits.set(ip, bucket);
    if (bucket.n > limit) {
      return json({ error: '请求太频繁，请一分钟后再试' }, 429, env, origin);
    }

    let payload;
    try {
      payload = await request.json();
    } catch (e) {
      return json({ error: 'bad json' }, 400, env, origin);
    }

    const messages = Array.isArray(payload.messages) ? payload.messages.slice(-12) : [];
    if (!messages.length) return json({ error: 'messages 不能为空' }, 400, env, origin);

    const body = {
      model: env.LLM_MODEL || payload.model || 'deepseek-chat',
      messages,
      stream: payload.stream !== false,
      temperature: typeof payload.temperature === 'number' ? Math.min(1, Math.max(0, payload.temperature)) : 0.35,
    };

    if (!env.LLM_BASE || !env.LLM_API_KEY) {
      return json({ error: '服务端未配置 LLM_BASE / LLM_API_KEY' }, 500, env, origin);
    }

    let upstream;
    try {
      upstream = await fetch(env.LLM_BASE, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + env.LLM_API_KEY,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      return json({ error: '上游请求失败：' + String(e).slice(0, 120) }, 502, env, origin);
    }

    const headers = {
      ...corsHeaders(env, origin),
      'Content-Type': upstream.headers.get('Content-Type') || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    };

    if (!upstream.body) {
      const text = await upstream.text().catch(() => '');
      return new Response(text, { status: upstream.status, headers });
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
