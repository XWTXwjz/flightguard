/* 航驿 FlightGuard · 前端应用
 * 直连 OpenAI 兼容接口或自建后端，流式渲染裁决意见。
 * 所有数据（Key、对话）只存在浏览器本地。
 */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const LS_CFG = 'fg_cfg_v1';
  const LS_SESS = 'fg_sessions_v1';

  const PROVIDERS = {
    deepseek: { label: 'DeepSeek', url: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-chat' },
    kimi: { label: 'Kimi', url: 'https://api.moonshot.cn/v1/chat/completions', model: 'moonshot-v1-8k' },
    dashscope: { label: '通义千问', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-plus' },
    proxy: { label: '自建后端', url: '', model: 'flightguard' },
    custom: { label: '自定义', url: '', model: '' },
  };

  let cfg = null;
  let KB = null;              // {docs, items}
  let PROMPT = '';
  let sessions = [];
  let cur = null;             // 当前会话
  let busy = false;

  /* ---------------- 工具 ---------------- */
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const pad = n => String(n).padStart(2, '0');

  function mdInline(s) {
    let h = esc(s);
    h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
    h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    h = h.replace(/《([^》]+)》/g, '<span class="cite">《$1》</span>');
    return h;
  }

  function splitRow(l) {
    return l.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
  }

  function mdTable(rows) {
    // rows: 原始行数组，首行表头，第二行可能是分隔线
    if (rows.length < 2) return rows.map(r => '<p>' + mdInline(r) + '</p>').join('');
    const head = splitRow(rows[0]);
    const body = rows.slice(/^\|?\s*:?-{2,}/.test(rows[1]) ? 2 : 1).map(splitRow);
    const th = head.map(c => '<th>' + mdInline(c) + '</th>').join('');
    const tr = body.map(r => '<tr>' + r.map((c, i) =>
      '<td data-label="' + esc(plain(head[i] || '')) + '">' + mdInline(c) + '</td>').join('') + '</tr>').join('');
    return '<div class="mdt-wrap"><table class="mdt"><thead><tr>' + th + '</tr></thead><tbody>' + tr + '</tbody></table></div>';
  }

  function mdBlock(text) {
    const lines = text.split('\n');
    const out = [];
    let list = null, table = null;
    const flush = () => {
      if (list) { out.push('<ul>' + list.map(li => '<li>' + li + '</li>').join('') + '</ul>'); list = null; }
      if (table) { out.push(mdTable(table)); table = null; }
    };
    for (const raw of lines) {
      const l = raw.trim();
      if (!l) { flush(); continue; }
      if (/^\|/.test(l)) { if (list) { flush(); } if (!table) table = []; table.push(l); continue; }
      if (table) flush();
      if (/^#{1,6}\s+/.test(l)) { flush(); continue; }
      if (/^-{3,}$/.test(l) || /^\*{3,}$/.test(l)) { flush(); continue; }
      if (/^[-*•]\s+/.test(l)) {
        if (!list) list = [];
        list.push(mdInline(l.replace(/^[-*•]\s+/, '')));
        continue;
      }
      if (/^\d+[.)]\s+/.test(l)) {
        if (!list) list = [];
        list.push(mdInline(l.replace(/^\d+[.)]\s+/, '')));
        continue;
      }
      flush();
      out.push('<p>' + mdInline(l) + '</p>');
    }
    flush();
    return out.join('');
  }

  /* ---------------- 配置 ---------------- */
  function loadCfg() {
    try { cfg = JSON.parse(localStorage.getItem(LS_CFG) || 'null'); } catch (e) { cfg = null; }
    paintCfg();
  }
  function saveCfg() { localStorage.setItem(LS_CFG, JSON.stringify(cfg)); paintCfg(); }

  function paintCfg() {
    const badge = $('modeBadge');
    if (!cfg || !ready(cfg)) {
      badge.className = 'off'; badge.textContent = '未连接';
      $('liveNote').textContent = '未连接模型 · 点右上角「连接模型」';
      $('boardNote').textContent = '等待配置模型';
      const rows = [
        ['MODEL', '未配置', 'watch'],
        ['KEY', '本地保存', 'ok'],
        ['KB', KB ? KB.items.length + ' 条' : '加载中', 'ok'],
      ];
      paintBoard(rows);
      return;
    }
    badge.className = 'live';
    badge.textContent = cfg.provider === 'proxy' ? '已连接' : ((PROVIDERS[cfg.provider] || {}).label || '已连接');
    $('liveNote').textContent = '已连接 ' + (cfg.model || '') + ' · 数据只在本机';
    $('boardNote').textContent = '模型 ' + (cfg.model || '') + ' · 条文库 ' + (KB ? KB.items.length : 0) + ' 条';
    paintBoard([
      ['MODEL', cfg.model || '—', 'ok'],
      ['MODE', cfg.provider === 'proxy' ? '后端代理' : '浏览器直连', 'ok'],
      ['KB', KB ? KB.items.length + ' 条' : '—', 'ok'],
    ]);
  }

  function ready(c) {
    if (!c) return false;
    if (c.provider === 'proxy') return !!c.proxy;
    return !!(c.key && (c.base || PROVIDERS[c.provider]?.url));
  }

  function paintBoard(rows) {
    $('boardRows').innerHTML = rows.map(([k, v, st]) =>
      '<div class="b-row"><div class="b-line1"><span class="b-name">' + esc(k) + '</span>' +
      '<span class="b-st ' + (st || 'ok') + '">' + esc(v) + '</span></div></div>' +
      '<div class="b-div"></div>').join('');
    $('clk').textContent = now();
  }

  /* ---------------- 抽屉 ---------------- */
  function openDrawer(id) {
    $(id).classList.add('open');
    $(id).setAttribute('aria-hidden', 'false');
    $(id === 'drawer' ? 'drawerMask' : 'kbMask').classList.add('open');
  }
  function closeDrawer(id) {
    $(id).classList.remove('open');
    $(id).setAttribute('aria-hidden', 'true');
    $(id === 'drawer' ? 'drawerMask' : 'kbMask').classList.remove('open');
  }

  function fillCfgForm() {
    const p = (cfg && cfg.provider) || 'deepseek';
    $('cfgProvider').value = p;
    $('cfgKey').value = (cfg && cfg.key) || '';
    $('cfgBase').value = (cfg && cfg.base) || '';
    $('cfgModel').value = (cfg && cfg.model) || '';
    $('cfgProxy').value = (cfg && cfg.proxy) || '';
    toggleCfgRows();
  }
  function toggleCfgRows() {
    const p = $('cfgProvider').value;
    $('rowProxy').style.display = p === 'proxy' ? '' : 'none';
    $('rowKey').style.display = p === 'proxy' ? 'none' : '';
    const fixed = ['deepseek', 'kimi', 'dashscope'].includes(p);
    $('rowBase').style.display = p === 'proxy' ? 'none' : '';
    $('rowModel').style.display = p === 'proxy' ? 'none' : '';
    $('cfgBase').placeholder = fixed ? (PROVIDERS[p].url + '（默认）') : 'https://.../v1/chat/completions';
    $('cfgModel').placeholder = fixed ? (PROVIDERS[p].model + '（默认）') : '模型名';
  }

  async function testConn() {
    const out = $('cfgOut');
    out.className = 'cfg-out show';
    out.textContent = '测试中…';
    try {
      const body = { model: cfg.model, messages: [{ role: 'user', content: '回复"ok"两个字符即可' }], stream: false, max_tokens: 8 };
      const r = await fetch(cfg.proxy || cfg.base, {
        method: 'POST',
        headers: cfg.provider === 'proxy' ? { 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key },
        body: JSON.stringify(body),
      });
      const txt = await r.text();
      if (!r.ok) {
        out.className = 'cfg-out show bad';
        out.textContent = '失败 ' + r.status + '：' + txt.slice(0, 160);
        return false;
      }
      out.className = 'cfg-out show ok';
      out.textContent = '连接成功，可以开始提问了。';
      return true;
    } catch (e) {
      out.className = 'cfg-out show bad';
      out.textContent = '请求没发出去：' + String(e).slice(0, 140) + '（检查网络/Key/接口地址）';
      return false;
    }
  }

  /* 自动找后端：先看同源（Node 部署），再回落到公共后端（GitHub Pages 静态版） */
  const SHARE = '?sharecode=YTB5SJJERA';
  const REMOTE = 'https://hangyi-flightguard.app.workbuddy.host';

  async function autoDetect() {
    try {
      const r = await fetch('api/health', { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && j.ok !== false) {
          const hw = !!(j.huawei && j.huawei.configured);
          cfg = {
            provider: 'proxy',
            proxy: hw ? 'api/agent' : 'api/chat',
            model: hw ? '华为云 AgentArts' : (j.model || 'flightguard'),
            key: '', base: '', hw,
          };
          saveCfg(); closeDrawer('drawer'); return true;
        }
      }
    } catch (e) { /* 静态托管下没有同源后端 */ }
    try {
      const r = await fetch(REMOTE + '/api/health' + SHARE, { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && j.ok) {
          cfg = { provider: 'proxy', proxy: REMOTE + '/api/chat' + SHARE, model: j.model || 'flightguard', key: '', base: '' };
          saveCfg(); closeDrawer('drawer'); return true;
        }
      }
    } catch (e) { /* 公共后端也不可达，退回自带 Key 模式 */ }
    return false;
  }

  /* ---------------- 航班库 ---------------- */
  let FLIGHTS = null;

  async function loadFlights() {
    if (FLIGHTS) return FLIGHTS;
    try {
      const r = await fetch('data/flights.json', { cache: 'force-cache' });
      FLIGHTS = r.ok ? await r.json() : { items: [] };
    } catch (e) { FLIGHTS = { items: [] }; }
    return FLIGHTS;
  }

  function pickFlight(q) {
    if (!FLIGHTS || !FLIGHTS.items) return null;
    const m = String(q).toUpperCase().match(/(?:^|[^A-Z0-9])([A-Z0-9]{2})\s?(\d{3,4})(?![0-9])/);
    if (!m) return null;
    const no = m[1] + m[2];
    const dm = String(q).match(/(20\d{2})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/);
    const date = dm ? dm[1] + '-' + String(dm[2]).padStart(2, '0') + '-' + String(dm[3]).padStart(2, '0') : null;
    let hits = FLIGHTS.items.filter(f => f.n === no);
    if (date) {
      const exact = hits.filter(f => f.d === date);
      if (exact.length) hits = exact;
    }
    return hits[0] || null;
  }

  function factText(f) {
    return '【航班事实卡】（来自承运人记录，以此为准）\n' +
      '航班 ' + f.n + '｜' + f.d + '｜' + f.f + '(' + f.fc + ') → ' + f.t + '(' + f.tc + ')｜机型 ' + f.ac + '\n' +
      '计划 ' + f.dep + '-' + f.arr + '｜实际 ' + f.adep + '-' + f.aarr + '｜状态 ' + f.st + '｜延误 ' + f.dl + ' 分钟\n' +
      '原因（承运人口径）：' + (f.r || '未提供') + '｜归类：' + f.c + '｜场景：' + f.sc;
  }

  function factBlock(f) {
    const d = document.createElement('div');
    d.className = 'factcard fade';
    const delay = Number(f.dl) > 0 ? ' · 延误 ' + f.dl + ' 分钟' : '';
    d.innerHTML =
      '<div class="fc-hd"><span class="fc-tag">航班事实卡</span><span class="fc-no">' + esc(f.n) + '</span>' +
      '<span class="fc-date">' + esc(f.d) + '</span></div>' +
      '<div class="fc-route">' + esc(f.f) + ' <i>' + esc(f.fc) + '</i> → ' + esc(f.t) + ' <i>' + esc(f.tc) + '</i></div>' +
      '<div class="fc-time">计划 ' + esc(f.dep) + '–' + esc(f.arr) + '　实际 ' + esc(f.adep) + '–' + esc(f.aarr) + '</div>' +
      '<div class="fc-status"><b class="' + (f.st === '取消' ? 'bad' : f.st === '正常' ? 'ok' : 'warn') + '">' +
      esc(f.st) + delay + '</b>' + (f.r ? '　' + esc(f.r) : '') + '</div>';
    return d;
  }

  /* ---------------- 条文库 ---------------- */
  async function loadKB() {
    if (KB) return KB;
    const r = await fetch('data/clauses.json');
    KB = await r.json();
    $('kbCount').textContent = KB.items.length;
    paintCfg();
    return KB;
  }

  const STOP = new Set('的了是在和与或就都也很还那我你他她它吗呢啊吧把被给对从到为以及等这那个有没不'.split(''));

  function grams(s) {
    const t = s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ').trim();
    const set = new Set();
    const zh = t.replace(/[a-zA-Z0-9]/g, '');
    for (let i = 0; i < zh.length - 1; i++) {
      const g = zh.slice(i, i + 2);
      if (!STOP.has(g[0]) && !STOP.has(g[1])) set.add(g);
    }
    t.split(/\s+/).forEach(w => { if (w.length > 1) set.add(w); });
    return set;
  }

  const SCENE_HINT = {
    '超售': ['超售', '拒载', '自愿', '优先'],
    '取消': ['取消', '退票', '改签', '通知'],
    '延误': ['延误', '补偿', '食宿', '等待'],
    '行李': ['行李', '托运', '赔偿', '限额'],
    '退票': ['退票', '手续费', '票价', '客票'],
    '备降': ['备降', '安置', '滞留'],
    '拒载': ['拒载', '健康', '安全'],
    '国际': ['国际', '公约', '特别提款权', 'SDR'],
    '残疾': ['残疾', '轮椅', '无障碍', '拒绝运输'],
    '摔倒': ['人身', '伤害', '伤亡', '赔偿责任'],
    '受伤': ['人身', '伤害', '伤残', '赔偿'],
    '拖延': ['投诉', '处理', '答复', '期限'],
  };

  // 命中这些词时，优先召回对应法规
  const DOC_PRIORITY = [
    { re: /国际|公约|境外|外国|纽约|东京|巴黎|伦敦|首尔|曼谷|SDR|特别提款权/, docs: ['蒙特利尔公约', '民航法'] },
    { re: /轮椅|残疾|无障碍|盲人|担架|导盲犬/, docs: ['残疾人航空运输办法'] },
    { re: /超售|拒载|食宿|补偿|延误|取消|备降/, docs: ['航班正常规定', '旅客服务规定'] },
    { re: /行李|托运|破损|丢失/, docs: ['国内运输规则', '赔偿限额规定'] },
    { re: /退票|退款|手续费|特价/, docs: ['旅客服务规定', '消保条例'] },
    { re: /投诉|12326|不理|拖/, docs: ['旅客服务规定', '消保法'] },
  ];

  function retrieve(q, n = 8) {
    if (!KB) return [];
    const g = grams(q);
    const sceneWords = [];
    Object.keys(SCENE_HINT).forEach(k => { if (q.includes(k)) sceneWords.push(...SCENE_HINT[k]); });
    // 按问题类型给对应法规加权
    const boost = new Set();
    DOC_PRIORITY.forEach(r => { if (r.re.test(q)) r.docs.forEach(d => boost.add(d)); });
    // 国际运输：国内规则和限额规定不适用，直接排除
    const isIntl = /国际|公约|境外|外国|纽约|东京|巴黎|伦敦|首尔|曼谷|新加坡|迪拜/.test(q);
    const DOMESTIC_ONLY = ['国内运输规则', '赔偿限额规定'];
    const isInjury = /摔倒|受伤|呕吐|脑震荡|骨折|伤情|流血|送医/.test(q);
    const scored = [];
    for (let i = 0; i < KB.items.length; i++) {
      const it = KB.items[i];
      const t = it.t;
      const docShort = (KB.docs[it.d] || {}).short || '';
      let s = 0;
      g.forEach(x => { if (t.includes(x)) s += 1; });
      sceneWords.forEach(x => { if (t.includes(x)) s += 0.6; });
      if (boost.has(docShort)) s += 4.5;      // 场景对应法规加成（要压过通用词面命中）
      if (isIntl && DOMESTIC_ONLY.includes(docShort)) s *= 0.15;
      if (isInjury && docShort === '残疾人航空运输办法' && !/残疾|轮椅|无障碍/.test(q)) s *= 0.2;
      if (s === 0) continue;
      s = s / Math.sqrt(t.length / 40 + 1);
      scored.push([s, i]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    return scored.slice(0, n).map(([, i]) => {
      const it = KB.items[i], d = KB.docs[it.d];
      return { doc: d.short, full: d.name, level: d.level, art: it.a, text: it.t };
    });
  }

  function buildSystem(hits, fact) {
    let s = PROMPT;
    if (fact) s += '\n\n' + factText(fact) + '\n（以上事实已确认，不要再向旅客询问这些内容。）';
    else s += '\n\n【航班事实卡】未命中：输入里没有可识别的航班号，或库中无此航班。先说明没查到，再只问航班号与日期。';
    if (hits && hits.length) {
      s += '\n\n# 本地条文库检索结果（可能不完全相关；不相关的要明说，不要硬套）\n';
      let budget = 2200;
      hits.forEach((h, i) => {
        const line = `[${i + 1}]《${h.full}》${h.art}（${h.level}）：${h.text}\n`;
        if (budget - line.length < 0) return;
        budget -= line.length;
        s += line;
      });
    }
    return s;
  }

  /* ---------------- 渲染 ---------------- */
  function addUser(text, tags) {
    const w = document.createElement('div');
    w.className = 'bubble-user fade';
    w.innerHTML = (tags && tags.length ? '<div class="form-tags">' + tags.map(t => '<span class="ftag">' + esc(t) + '</span>').join('') + '</div>' : '') +
      '<div class="txt">' + esc(text) + '</div>';
    $('msgs').appendChild(w);
    scrollBottom();
  }

  function addThink() {
    const d = document.createElement('div');
    d.className = 'think fade';
    d.innerHTML = '<div class="tk-hd"><span class="spin"></span><span class="t">GENERATING</span></div><div class="tk-steps"></div>';
    $('msgs').appendChild(d);
    scrollBottom();
    return d;
  }

  function step(th, text, cls) {
    const s = document.createElement('div');
    s.className = 'tk-step' + (cls ? ' ' + cls : '');
    s.innerHTML = '<span class="tm">' + now() + '</span><span class="st">' + text + '</span>';
    th.querySelector('.tk-steps').appendChild(s);
    scrollBottom();
    return s;
  }

  function addAnswer() {
    const a = document.createElement('div');
    a.className = 'answer';
    a.innerHTML = '<div class="au"><span class="av">驿</span><span class="an">航驿 FlightGuard</span>' +
      '<span class="at">裁决意见</span><span class="ax">每条结论可回溯</span></div>';
    $('msgs').appendChild(a);
    return a;
  }

  /* 边收边渲染：按 "## " 分段，只重绘最后一段 */
  function renderStream(a, raw) {
    const parts = raw.split(/\n(?=##\s)/);
    const secs = [];
    let pre = '';
    parts.forEach(p => {
      if (/^##\s/.test(p)) {
        const nl = p.indexOf('\n');
        const title = (nl < 0 ? p : p.slice(0, nl)).replace(/^##\s+/, '').trim();
        const body = nl < 0 ? '' : p.slice(nl + 1);
        secs.push({ title, body });
      } else {
        pre += p;
      }
    });
    let host = a.querySelector('.stream-body');
    if (!host) {
      host = document.createElement('div');
      host.className = 'stream-body';
      a.appendChild(host);
    }
    host.innerHTML = (pre.trim() ? '<div class="lead fade">' + mdBlock(pre) + '</div>' : '') +
      secs.map(s => '<div class="sec fade"><div class="sec-hd"><span class="sec-no">§</span><h3>' + esc(s.title) + '</h3></div>' +
        '<div class="bd">' + mdBlock(s.body) + '</div></div>').join('');
    scrollBottom();
  }

  function scrollBottom() {
    const m = $('msgs');
    m.scrollTop = m.scrollHeight;
  }

  /* ---------------- 依据提取 ---------------- */
  const LEVEL_MAP = [
    ['法律', 'lv-law'], ['行政法规', 'lv-reg'], ['部门规章', 'lv-reg'], ['行业标准', 'lv-std'],
    ['承运人总条件', 'lv-carrier'], ['司法案例', 'lv-rule'], ['司法解释', 'lv-rule'], ['国际条约', 'lv-conv'],
  ];

  const CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const CN_UNIT = { 十: 10, 百: 100, 千: 1000 };

  function cn2num(str) {
    let total = 0, cur = 0;
    for (const ch of str) {
      if (CN_NUM[ch] !== undefined) cur = CN_NUM[ch];
      else if (CN_UNIT[ch]) { total += (cur || 1) * CN_UNIT[ch]; cur = 0; }
    }
    return total + cur;
  }

  // 条号归一化：「第四百九十七条」与「第497条」视为同一条
  function artKey(a) {
    const m = String(a || '').match(/第\s*([零〇一二三四五六七八九十百千0-9]+)\s*条/);
    if (!m) return String(a || '').replace(/\s+/g, '');
    const raw = m[1];
    const n = /^\d+$/.test(raw) ? Number(raw) : cn2num(raw);
    return '第' + n + '条';
  }

  function extractCites(raw) {
    const found = new Map();
    const re = /《([^》]{2,40})》\s*(第[一二三四五六七八九十百零〇0-9]{1,8}条(?:\s*第[一二三四五六七八九十0-9]{1,3}款)?)/g;
    let m;
    while ((m = re.exec(raw))) {
      const doc = m[1], art = m[2].replace(/\s+/g, '');
      const key = doc + art;
      if (found.has(key)) continue;
      // 附近 30 字内找层级标记
      const around = raw.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40);
      let lv = '待核', tag = 'lv-none';
      const lm = around.match(/〔([^〕｜|]{2,10})[｜|]([^〕]{1,6})〕/);
      if (lm) {
        lv = lm[2].trim();
        for (const [k, v] of LEVEL_MAP) if (lm[1].includes(k)) { tag = v; break; }
      }
      found.set(key, { doc, art, lv, tag });
    }
    return [...found.values()].slice(0, 10);
  }

  function renderCites(raw) {
    const box = $('citeBox');
    box.onclick = e => {
      const card = e.target.closest('.cite-card');
      if (!card) return;
      if (card.dataset.doc && card.dataset.art) { openKbAt(card.dataset.doc, card.dataset.art); return; }
      const bd = card.querySelector('.cd-bd');
      if (bd) bd.classList.toggle('expanded');
    };
    const cites = extractCites(raw || '');
    // 正文没条号但有补充条文时，把补充条文也收进依据栏，别显示成"没有直接条文"
    if (!cites.length && window.__extraCites && window.__extraCites.length) {
      const extra = window.__extraCites.map(x => {
        const m = String(x).match(/《([^》]+)》(第[^〔]+?)〔/);
        if (!m) return null;
        return { doc: m[1], art: m[2].trim(), lv: '库内原文', tag: 'lv-ok' };
      }).filter(Boolean);
      if (extra.length) {
        $('citeCount').textContent = extra.length + ' 条';
        box.innerHTML = '<div class="cite-hint">正文未给条号，以下依据来自条文库补齐</div>' +
          extra.map(c => '<div class="cite-card" data-doc="' + esc(c.doc) + '" data-art="' + esc(c.art) + '">' +
            '<div class="cd-hd"><span class="doc">《' + esc(c.doc) + '》</span><span class="art">' + esc(c.art) + '</span>' +
            '<span class="match">库内原文</span></div>' +
            '<div class="cite-meta"><span class="badge vf-ok">已核验</span><span class="cd-more">原文 →</span></div></div>').join('');
        return;
      }
    }
    $('citeCount').textContent = cites.length ? cites.length + ' 条' : '';
    if (!cites.length) {
      box.innerHTML = emptyCite('本案没有直接条文', '回答里没有给出条号，按类案与行业惯例推演，结论已标注依据强度。');
      return;
    }
    box.innerHTML = cites.map(c => {
      let hit = null;
      if (KB) {
        const d = KB.docs.find(x => c.doc.includes(x.short) || x.name.includes(c.doc) || c.doc.includes(x.name.slice(0, 6)));
        if (d) {
          const i = KB.docs.indexOf(d);
          hit = KB.items.find(it => it.d === i && artKey(it.a) === artKey(c.art));
        }
      }
      return '<div class="cite-card" data-doc="' + esc(c.doc) + '" data-art="' + esc(c.art) + '">' +
        '<div class="cd-hd"><span class="doc">《' + esc(c.doc) + '》</span><span class="art">' + esc(c.art) + '</span>' +
        (hit ? '<span class="match">库内原文</span>' : '') + '</div>' +
        (hit ? '<div class="cd-bd">' + esc(hit.t.replace(/^第[一二三四五六七八九十百零〇0-9]+条\s*/, '')) + '</div>'
             : '<div class="cd-bd" style="color:#A6ABBB">条文库未收录该条，按模型引用处理，建议到官方渠道核对原文。</div>') +
        // 库里有原文就是"已核验"，不要因为模型没写标记就降级成"待核验"
        '<div class="cite-meta"><span class="badge ' + c.tag + '">' + esc(levelName(c.tag)) + '</span>' +
        '<span class="badge ' + (hit ? 'vf-ok' : (/无来源|未收录/.test(c.lv) ? 'vf-none' : 'vf-wait')) + '">' +
        (hit ? '已核验' : esc(c.lv)) + '</span>' +
        '<span class="cd-more">原文 →</span></div>' +
        '</div>';
    }).join('');
  }

  // 服务端补录的条文（正文引用不足 2 条时兜底）
  function extraCitesBlock(list) {
    const box = document.createElement('div');
    box.className = 'extra-cites';
    box.innerHTML = '<div class="ec-hd">补充条文索引<span class="ec-note">正文引用不足，这几条由条文库自动补齐</span></div>' +
      list.map(x => '<div class="ec-item">' + mdInline(String(x).replace(/^-\s*/, '')) + '</div>').join('');
    return box;
  }

  function renderHits(hits) {
    const box = $('citeBox');
    if (!hits || !hits.length) {
      box.innerHTML = emptyCite('没有命中相关条文', '本次按"无直接条文"处理，结论会标注推演依据。');
      $('citeCount').textContent = '';
      return;
    }
    $('citeCount').textContent = hits.length + ' 条待核';
    box.innerHTML = '<div class="cite-hint">检索命中，等模型引用后再核验</div>' + hits.map(h =>
      '<div class="cite-card hit">' +
      '<div class="cd-hd"><span class="doc">《' + esc(h.doc) + '》</span><span class="art">' + esc(h.art) + '</span>' +
      '<span class="badge lv-none">候选</span></div>' +
      '<div class="cd-bd">' + esc(h.text.slice(0, 120)) + (h.text.length > 120 ? '…' : '') + '</div>' +
      '</div>').join('');
  }

  function emptyCite(title, desc) {
    return '<div class="cite-empty"><div class="ce-ic">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 5.2A2.2 2.2 0 0 1 6.2 3H20v14.5H6.2A2.2 2.2 0 0 0 4 19.7V5.2z"/>' +
      '<path d="M4 19.7A2.2 2.2 0 0 0 6.2 21.9H20v-4.4"/><path d="M8.5 7.5h7M8.5 11h4.5"/></svg></div>' +
      '<b>' + title + '</b><span>' + desc + '</span>' +
      '<div class="ce-legend"><i class="dot d1"></i>法律<i class="dot d2"></i>法规规章<i class="dot d3"></i>司法解释<i class="dot d4"></i>国际条约</div>' +
      scopeBlock() + '</div>';
  }

  function scopeBlock() {
    if (!KB || !KB.docs) return '';
    const docs = KB.docs.slice(0, 8).map(d =>
      '<span>' + esc(d.short) + '<i>' + d.n + ' 条</i></span>').join('');
    return '<div class="ce-scope"><div class="cs-t">本次可核验范围 · 共 ' +
      KB.items.length + ' 条</div><div class="cs-l">' + docs + '</div></div>';
  }

  function openKbAt(docShort, art) {
    if (!KB) { toast('条文库还在加载'); return; }
    const di = KB.docs.findIndex(x =>
      docShort.includes(x.short) || x.short.includes(docShort) || x.name.includes(docShort));
    if (di < 0) { toast('条文库未收录《' + docShort + '》'); return; }
    const list = KB.items.map((it, i) => ({ it, i })).filter(o => o.it.d === di);
    let pos = list.findIndex(o => artKey(o.it.a) === artKey(art));
    if (pos < 0) { toast('该条未收录，可看同一部法规的其他条文'); pos = 0; }
    const from = Math.max(0, pos - 2), to = Math.min(list.length, pos + 3);
    const d = KB.docs[di];
    $('kbSearch').value = '';
    $('kbList').innerHTML = '<div class="kb-locate">定位：' + esc(d.name) + ' ' + esc(art) +
      ' ｜ 同法规共 ' + d.n + ' 条</div>' +
      list.slice(from, to).map(({ it }) => {
        const hit = artKey(it.a) === artKey(art);
        return '<div class="kb-item' + (hit ? ' hit' : '') + '">' +
          '<div class="kb-hd"><span>《' + esc(d.short) + '》' + esc(it.a) + '</span>' +
          '<span class="badge ' + lvTag(d.level) + '">' + esc(d.level) + '</span></div>' +
          '<div class="kb-tx">' + esc(it.t.replace(/^第[一二三四五六七八九十百零〇0-9]+条\s*/, '')) + '</div></div>';
      }).join('');
    openDrawer('kbDrawer');
  }

  /* 把回答里自己承认的不确定项拎出来 */
  const RISK_RE = /存疑|缺失|矛盾|待核|无来源|无法认定|证据不足|不支持|不确定|难以支持/;

  function appendRisk(a, raw) {
    const lines = (raw || '').split('\n')
      .map(l => l.replace(/^[#\-*\s]+/, '').trim())
      .filter(l => l.length > 8 && RISK_RE.test(l));
    const uniq = [...new Set(lines)].slice(0, 6);
    if (!uniq.length) return;
    const box = document.createElement('div');
    box.className = 'riskbox';
    box.innerHTML = '<button type="button" class="rb-hd">本案 ' + uniq.length + ' 处不确定 <span class="rb-chev">▾</span></button>' +
      '<div class="rb-bd">' + uniq.map(l => '<p>' + mdInline(l.length > 140 ? l.slice(0, 140) + '…' : l) + '</p>').join('') + '</div>';
    box.querySelector('.rb-hd').onclick = () => box.classList.toggle('open');
    a.appendChild(box);
  }

  /* ---------------- 证据待办 + 时效 ---------------- */
  const TODO_HINT = [
    [/票据|发票|凭证|支出|费用|收据/, '保留原始票据并拍照；电子发票存 PDF，别只留截图'],
    [/延误证明|取消证明|书面证明|证明/, '向承运人索取《航班延误/取消证明》；12326 投诉时可要求他们提供'],
    [/PIR|事故记录|行李破损|内物/, '行李事故记录单（PIR）应在到达厅行李查询处当场开具，事后补开难度大'],
    [/病历|诊断|就医|受伤|伤情/, '保留就诊记录、诊断证明与费用清单，当日就诊比事后补更有力'],
    [/报警|公安|盗窃/, '机场公安报案回执；离场后补报，证明力明显下降'],
    [/录音|聊天|沟通|通话|客服/, '保存聊天记录与通话录音（录音前告知对方，避免合法性争议）'],
    [/登机牌|客票|行程单|订单/, '登机牌、行程单、订单页截图三样一起留存，缺一项都可能被质疑'],
  ];

  function plain(t) {
    return String(t).replace(/\*\*/g, '').replace(/`/g, '').replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  }

  function hintFor(line) {
    for (const [re, tip] of TODO_HINT) if (re.test(line)) return tip;
    return '截图或书面材料留存，注意保存原始载体';
  }

  function evidenceBlock(a, raw, fact) {
    const sec = (raw || '').match(/##\s*[二2][、.]?[^\n]*\n([\s\S]*?)(?=\n##\s|$)/);
    let lines = [];
    if (sec) {
      lines = sec[1].split('\n').map(l => l.replace(/^[-*•]\s*/, '').replace(/^\d+[.、)）]\s*/, '').trim())
        .filter(l => l.length > 8 && !/^（|^>/.test(l));
    }
    if (!lines.length) {
      lines = (raw || '').split('\n').map(l => l.replace(/^[#\-*\s>]+/, '').trim())
        .filter(l => l.length > 10 && !/[《》〔〕]/.test(l) && /缺失|存疑|矛盾|无凭证|没留|无记录/.test(l));
    }
    const uniq = [...new Set(lines)].slice(0, 6);
    if (!uniq.length) return null;

    const key = 'fg_todo_' + ((cur && cur.id) || 'tmp');
    let done = {};
    try { done = JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) { done = {}; }

    const box = document.createElement('div');
    box.className = 'todobox';
    box.innerHTML = '<div class="td-hd"><span>按这个清单准备</span><em>' +
      uniq.filter((_, i) => !done[i]).length + ' / ' + uniq.length + ' 项</em></div>' +
      '<div class="td-bd">' + uniq.map((l, i) =>
        '<label class="td-item' + (done[i] ? ' done' : '') + '"><input type="checkbox" data-i="' + i + '"' +
        (done[i] ? ' checked' : '') + '><span class="td-t">' + esc(plain(l).slice(0, 96)) + (plain(l).length > 96 ? '…' : '') + '</span>' +
        '<i class="td-h">' + esc(hintFor(l)) + '</i></label>').join('') + '</div>';

    box.addEventListener('change', e => {
      const i = e.target.dataset.i;
      if (i === undefined) return;
      done[i] = e.target.checked;
      localStorage.setItem(key, JSON.stringify(done));
      e.target.closest('.td-item').classList.toggle('done', e.target.checked);
      box.querySelector('.td-hd em').textContent = uniq.filter((_, k) => !done[k]).length + ' / ' + uniq.length + ' 项';
    });
    a.appendChild(box);

    const dl = deadlineBlock(fact);
    if (dl) a.appendChild(dl);
    return box;
  }

  function deadlineBlock(fact) {
    const src = (fact && fact.d) || (formVals().date || '');
    const m = String(src).match(/(20\d{2})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const d0 = new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00');
    if (isNaN(d0.getTime())) return null;
    const add = (y) => { const d = new Date(d0); d.setFullYear(d.getFullYear() + y); return d; };
    const fmt = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const days = d => Math.ceil((d - new Date()) / 864e5);
    const d12326 = add(1), dLaw = add(3);
    const n1 = days(d12326), n3 = days(dLaw);

    const el = document.createElement('div');
    el.className = 'deadline' + (n1 <= 30 ? ' urgent' : '');
    const tag = t => '<b class="' + (t <= 30 ? 'bad' : t <= 90 ? 'warn' : 'ok') + '">' +
      (t >= 0 ? '还剩 ' + t + ' 天' : '已过 ' + (-t) + ' 天') + '</b>';
    el.innerHTML = '<div class="dl-hd">时效倒计时 <i>按航班日期 ' + esc(fmt(d0)) + ' 起算</i></div>' +
      '<div class="dl-row"><span>12326 投诉受理</span><em>' + fmt(d12326) + '</em>' + tag(n1) + '</div>' +
      '<div class="dl-row"><span>向法院起诉（民事诉讼）</span><em>' + fmt(dLaw) + '</em>' + tag(n3) + '</div>' +
      '<div class="dl-note">时效可能因中断（书面投诉、对方承诺）重新计算，以律师意见为准。</div>';
    return el;
  }

  function levelName(tag) {
    return { 'lv-law': '法律', 'lv-reg': '法规/规章', 'lv-std': '标准', 'lv-carrier': '承运人条款', 'lv-rule': '司法', 'lv-conv': '国际条约', 'lv-none': '未标层级' }[tag] || '未标层级';
  }

  /* ---------------- 发送 ---------------- */
  function formVals() {
    return {
      flight: $('f-flight').value.trim(), date: $('f-date').value, name: $('f-name').value.trim(),
      seat: $('f-seat').value.trim(), cabin: $('f-cabin').value, demand: $('f-demand').value.trim(),
    };
  }
  function composeQuery(f) {
    const p = [];
    if (f.flight) p.push('【航班号】' + f.flight);
    if (f.date) p.push('【日期】' + f.date);
    if (f.name) p.push('【姓名】' + f.name);
    if (f.seat) p.push('【座位号】' + f.seat);
    if (f.cabin) p.push('【舱位】' + f.cabin);
    p.push('【诉求】' + f.demand);
    return p.join(' ');
  }

  const FLIGHT_RE = /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/;

  function markField(key, bad, msg) {
    const fld = document.querySelector('.fld[data-f="' + key + '"]');
    if (!fld) return;
    fld.classList.toggle('bad', !!bad);
    if (bad && msg) {
      const hint = fld.querySelector('.hint');
      if (hint) hint.textContent = msg;
    }
  }

  function validateForm(f, silent) {
    const flight = (f.flight || '').toUpperCase().replace(/\s+/g, '');
    const problems = [];
    if (!flight) problems.push(['flight', '先填航班号，例如 CA1234']);
    else if (!FLIGHT_RE.test(flight)) problems.push(['flight', '航班号格式不对，应形如 CA1234 / 3U8888 / MU5101']);
    if (!f.date) problems.push(['date', '选一下出行日期，日期决定适用哪版规则']);
    if ((f.demand || '').trim().length < 8) problems.push(['demand', '把发生了什么和你的诉求写清楚，至少 8 个字']);

    ['flight', 'date', 'demand'].forEach(k => markField(k, false));
    if (!problems.length) return null;
    if (!silent) {
      problems.forEach(([k, m]) => markField(k, true, m));
      const first = document.querySelector('.fld[data-f="' + problems[0][0] + '"]');
      if (first) {
        first.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        const inp = first.querySelector('input,textarea');
        if (inp) inp.focus();
      }
      toast(problems[0][1]);
    }
    return problems;
  }

  function toast(msg) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(window.__toastT);
    window.__toastT = setTimeout(() => el.classList.remove('show'), 2600);
  }

  async function send(text) {
    if (busy) return;
    const f = formVals();
    const q = (text || composeQuery(f)).trim();
    if (!text) { const problems = validateForm(f); if (problems) return; }
    if (!ready(cfg)) {
      fillCfgForm();
      openDrawer('drawer');
      $('cfgOut').className = 'cfg-out show';
      $('cfgOut').textContent = '先填 Key 或后端地址，填完就能用。';
      return;
    }
    busy = true;
    $('sendBtn').disabled = true;
    $('f-demand').value = '';
    resizeTa();

    const tags = [];
    if (f.flight) tags.push('航班 ' + f.flight);
    if (f.date) tags.push('日期 ' + f.date);
    if (f.cabin) tags.push(f.cabin);
    addUser(text || f.demand, tags);

    if (!cur) newSession(q);
    cur.messages.push({ role: 'user', content: q });

    const th = addThink();
    step(th, '查航班库…');
    await loadFlights();
    const fact = pickFlight(q);
    if (fact) {
      step(th, '命中 <b>' + fact.n + ' ' + fact.d + '</b> · ' + fact.st +
        (Number(fact.dl) > 0 ? ' ' + fact.dl + ' 分钟' : ''));
      msgs.insertBefore(factBlock(fact), th.nextSibling);
    } else {
      step(th, '未命中航班库 · 按旅客自述处理');
    }
    step(th, '检索本地条文库…');
    let hits = [];
    try { await loadKB(); hits = retrieve(q, 8); } catch (e) { }
    step(th, hits.length ? '命中 <b>' + hits.length + '</b> 条候选条文，拼装上下文' : '条文库无高相关条目，按无直接条文处理');
    renderHits(hits);

    const a = addAnswer();
    let raw = '';
    let first = true;
    const t0 = Date.now();
    try {
      const messages = [{ role: 'system', content: buildSystem(hits, fact) }].concat(
        cur.messages.slice(-6).map(m => ({ role: m.role, content: m.content })));
      const url = cfg.provider === 'proxy' ? cfg.proxy : (cfg.base || PROVIDERS[cfg.provider].url);
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.provider !== 'proxy') headers.Authorization = 'Bearer ' + cfg.key;
      // 云端通道只发 query，本地通道发完整对话
      const body = cfg.hw
        ? { query: q, sessionId: 'fg' + String(cur.id || Date.now()).replace(/[^0-9]/g, '') }
        : { model: cfg.model || PROVIDERS[cfg.provider]?.model, messages, stream: true, temperature: 0.35 };

      if (window.__frames) window.__frames.push('URL:' + url + ' BODY:' + JSON.stringify(body).slice(0, 80));
      // 云端通道：提交任务 + 轮询，避开代理对长连接的 60s 切断
      if (cfg.hw) {
        const sub = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
        const sj = await sub.json();
        if (!sj.jobId) throw new Error(sj.error || '提交失败');
        let last = '';
        let shown = '';
        let extraCites = null;
        for (let i = 0; i < 300; i++) {
          await new Promise(r => setTimeout(r, 1200));
          const jr = await fetch('api/job/' + sj.jobId, { cache: 'no-store' });
          const jj = await jr.json();
          if (jj.error) throw new Error(jj.error);
          // 阶段反馈：让用户看到在动，不是卡死
          const tag = (jj.stage || '分析中') + ' · 已等待 ' + (jj.elapsed || i + 1) + ' s';
          if (tag !== shown) { shown = tag; step(th, '<span class="slow">' + esc(tag) + '</span>'); }
          if (jj.text && jj.text.length > last.length) {
            if (first) { first = false; finishThink(th); step(th, '开始输出…'); }
            last = jj.text; raw = jj.text; renderStream(a, raw);
          }
          if (jj.done) { if (jj.extra && jj.extra.length) { extraCites = jj.extra; window.__extraCites = jj.extra; } break; }
        }
        if (!raw.trim()) throw new Error('云端没有返回内容');
        finishThink(th);
        const dur0 = ((Date.now() - t0) / 1000).toFixed(1);
        step(th, '完成 · ' + raw.length + ' 字 · ' + dur0 + ' s', 'ok');
        renderCites(raw); appendRisk(a, raw); evidenceBlock(a, raw, fact);
        if (extraCites) a.appendChild(extraCitesBlock(extraCites));
        a.appendChild(metaBlock(Number(dur0)));
        a.appendChild(followChips());
        cur.messages.push({ role: 'assistant', content: raw, fact: fact || null });
        saveSessions();
        busy = false; $('sendBtn').disabled = false;
        return;
      }
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!res.ok || !res.body) {
        const err = await res.text().catch(() => '');
        throw new Error('HTTP ' + res.status + ' ' + err.slice(0, 120));
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          let j;
          try { j = JSON.parse(payload); } catch (e) { if (window.__frames) window.__frames.push('bad:' + payload.slice(0, 40)); continue; }
          if (window.__frames) window.__frames.push(j.type || 'openai');
          if (j.type === 'error') throw new Error(j.message || '云端返回错误');
          if (j.type === 'delta' && j.text) {
            if (first) { first = false; finishThink(th); step(th, '开始输出…'); }
            raw += j.text; renderStream(a, raw);
            continue;
          }
          if (j.type === 'done') continue;
          const delta = j.choices && j.choices[0] && (j.choices[0].delta || {});
          const piece = delta.content || '';
          if (!piece) continue;
          if (first) { first = false; finishThink(th); step(th, '开始输出…'); }
          raw += piece;
          renderStream(a, raw);
        }
      }
      finishThink(th);
      if (!raw.trim()) throw new Error('模型没有返回内容');
      const dur = ((Date.now() - t0) / 1000).toFixed(1);
      step(th, '完成 · ' + raw.length + ' 字 · ' + dur + ' s', 'ok');
      renderCites(raw);
      appendRisk(a, raw);
      evidenceBlock(a, raw, fact);
      a.appendChild(metaBlock(Number(dur)));
      a.appendChild(followChips());
      cur.messages.push({ role: 'assistant', content: raw, fact: fact || null });
      cur.ts = Date.now();
      saveSessions();
      renderSessions();
    } catch (e) {
      finishThink(th);
      const msg = String(e.message || e).replace(/request\s*id[^,;]*/gi, '').replace(/\s+/g, ' ').slice(0, 110);
      step(th, '出错了：' + esc(msg), 'err');
      step(th, '常见原因：Key 无效 / 额度用尽 / 接口地址不对 / 浏览器拦截跨域。点右上角「连接模型」可重新测试。', 'err');
      if (!raw) a.remove();
    } finally {
      busy = false;
      $('sendBtn').disabled = false;
      scrollBottom();
    }
  }

  function finishThink(th) {
    const sp = th.querySelector('.spin');
    if (sp) sp.className = 'spin done';
  }

  function metaBlock(dur) {
    const d = document.createElement('div');
    d.className = 'meta';
    d.innerHTML = (dur > 0 ? '<b>耗时 ' + dur + ' s</b> · ' : '<b>历史记录</b> · ') +
      '模型 ' + esc(cfg.model || '') + ' · 输出未做改写 · 仅本地保存';
    return d;
  }

  /* ---------------- 追问 ---------------- */
  function followChips() {
    if (window.__chips && window.__chips.parentNode) window.__chips.parentNode.removeChild(window.__chips);
    const w = document.createElement('div');
    w.className = 'fchips';
    ['换成航司举证，我该怎么要？', '这部分大概能赔多少？', '下一步我先做什么？'].forEach(t => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'fchip'; b.textContent = t;
      b.onclick = () => send(t);
      w.appendChild(b);
    });
    window.__chips = w;
    return w;
  }

  /* ---------------- 会话 ---------------- */
  function loadSessions() {
    try { sessions = JSON.parse(localStorage.getItem(LS_SESS) || '[]'); } catch (e) { sessions = []; }
  }
  function saveSessions() {
    localStorage.setItem(LS_SESS, JSON.stringify(sessions.slice(0, 40)));
  }
  function newSession(q) {
    cur = { id: Date.now(), title: (q || '新对话').slice(0, 22), ts: Date.now(), messages: [] };
    sessions.unshift(cur);
    saveSessions();
    renderSessions();
  }
  function renderSessions() {
    const box = $('sessList');
    const kw = ($('navFilter').value || '').trim();
    const list = sessions.filter(s => !kw || s.title.includes(kw))
      .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    if (!list.length) { box.innerHTML = '<div class="nav-empty">' + (kw ? '没找到相关对话' : '还没有对话') + '</div>'; return; }
    const today = new Date(); today.setHours(0, 0, 0, 0);
    let lastGroup = '';
    box.innerHTML = list.map((s, i) => {
      const d = new Date(s.ts || 0);
      const g = d >= today ? '今天' : (d >= new Date(today.getTime() - 6 * 864e5) ? '最近 7 天' : '更早');
      const head = g !== lastGroup ? '<div class="nav-label">' + g + '</div>' : '';
      lastGroup = g;
      const hh = pad(d.getHours()) + ':' + pad(d.getMinutes());
      return head + '<div class="nav-item' + (cur && s.id === cur.id ? ' active' : '') + '" data-id="' + s.id + '">' +
        '<span class="t">' + esc(s.title) + '</span>' +
        '<span class="nt">' + (isNaN(d.getTime()) ? '' : hh) + '</span>' +
        '<button class="del" title="删除">✕</button></div>';
    }).join('');
    box.querySelectorAll('.nav-item').forEach(el => {
      el.onclick = e => {
        if (e.target.classList.contains('del')) {
          sessions = sessions.filter(s => String(s.id) !== el.dataset.id);
          if (cur && String(cur.id) === el.dataset.id) { cur = null; welcome(); }
          saveSessions(); renderSessions(); return;
        }
        const s = sessions.find(x => String(x.id) === el.dataset.id);
        if (s) openSession(s);
      };
    });
  }
  function openSession(s) {
    cur = s;
    $('msgs').innerHTML = '';
    s.messages.forEach(m => {
      if (m.role === 'user') addUser(m.content, []);
      else {
        if (m.fact) $('msgs').appendChild(factBlock(m.fact));
        const a = addAnswer();
        renderStream(a, m.content);
        appendRisk(a, m.content);
        evidenceBlock(a, m.content, m.fact || null);
        a.appendChild(metaBlock(0));
      }
    });
    const last = [...s.messages].reverse().find(m => m.role === 'assistant');
    renderCites(last ? last.content : '');
    renderSessions();
    scrollBottom();
  }

  /* ---------------- 欢迎页 ---------------- */
  const SAMPLES = [
    { k: '取消', n: '取消只退票', t: '航班取消，航司只退了票没给任何补偿，也没安排住宿，我要求赔偿并解释原因', f: 'CA1234', d: '2026-11-25' },
    { k: '超售', n: '超售被拒载', t: '办登机牌时被告知超售上不了飞机，让我等下一班，晚了五个小时才到，只给了200块，这样够吗', f: '3U8888', d: '2026-11-20' },
    { k: '退改费', n: '退票扣一半', t: '票面1280元，提前9天退票被扣了640元，说是特价票只退一半，这样扣合理吗', f: 'MU5101', d: '2026-12-08' },
    { k: '行李', n: '箱子摔坏了', t: '托运行李箱轮子摔断了，箱子是刚买的，行李查询处只愿意赔200，我要求按原价赔偿', f: 'CA1234', d: '2026-11-18' },
    { k: '备降', n: '备降后没人管', t: '备降外地，凌晨才落地，地勤让我自己走只肯赔70，打车花了1200，这合理吗', f: 'CZ3304', d: '2026-11-23' },
    { k: '机上受伤', n: '机上受伤被否认', t: '起飞后去卫生间出来头晕呕吐，落地诊断脑震荡，航司说全程没颠簸，还说我没告诉乘务员', f: 'MU5101', d: '2026-11-18' },
    { k: '反向', n: '航司要告我', t: '我让乘务员递水她不给，我说不提供服务以后就不充值会员了，她一着急就跪下了，现在航司要告我', f: '', d: '' },
    { k: '联程', n: '联程没赶上', t: '买的成都-上海-东京联程票，第一段晚点3小时导致后段没赶上，航司说不是他们责任', f: '', d: '' },
  ];

  function welcome() {
    $('msgs').innerHTML =
      '<div class="branches">' +
      '<div class="welcome">' +
      '<div class="wmark"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21.6 3.4 2.7 10.3l6.1 2.5 2.5 6.1 3-7.2 7.3-8.3z"/><path d="M21.6 3.4 8.8 12.8"/></svg></div>' +
      '<h1>航班上的糟心事，说给我听就行</h1>' +
      '<p>说清航班号和发生了什么：先分场景核对事实，再让双方各说一遍，最后核条款、算损失、给能落地的动作。</p>' +
      '<div class="wchips"><span>条文带层级与核验状态</span><span>没依据就直说没依据</span><span>可导出投诉材料</span></div>' +
      '</div>' +
      '<div class="scale">' +
      '<div class="sc"><b>1106</b><span>条内置法规条文</span></div>' +
      '<div class="sc"><b>15</b><span>类不正常航班场景</span></div>' +
      '<div class="sc"><b>0</b><span>数据上传，全在本机</span></div>' +
      '</div>' +
      '<div class="scale-src">条文来自民航法、民法典、消保法、旅客服务管理规定、蒙特利尔公约等 12 部，按条切分</div>' +
      '<div class="bt">选一个常见情形直接开始，或在上方描述你的情况</div>' +
      '<div class="branch-grid" id="welcomeGrid"></div>' +
      '</div>';
    const grid = $('welcomeGrid');
    SAMPLES.forEach(s => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'bcard';
      b.innerHTML = '<div class="code">' + esc(s.k) + '</div><div class="nm">' + esc(s.n) + '</div>' +
        '<div class="ds">' + esc(s.t) + '</div>';
      b.onclick = () => {
        $('f-demand').value = s.t;
        if (s.f) $('f-flight').value = s.f;
        if (s.d) $('f-date').value = s.d;
        resizeTa(); syncSummary();
        $('f-demand').focus();
      };
      grid.appendChild(b);
    });
  }

  /* ---------------- 表单交互 ---------------- */
  function resizeTa() {
    const d = $('f-demand');
    d.style.height = 'auto';
    d.style.height = Math.min(d.scrollHeight, 120) + 'px';
  }
  function syncSummary() {
    const f = formVals();
    const bits = [];
    if (f.flight) bits.push(f.flight);
    if (f.date) bits.push(f.date.slice(5).replace('-', '/'));
    if (f.cabin) bits.push(f.cabin);
    const ok = f.flight && f.date && (f.demand || '').length >= 8;
    $('cSummary').textContent = bits.length ? bits.join(' · ') : '尚未填写';
    $('cSummary').classList.toggle('ready', !!(f.flight && f.date));
  }

  /* ---------------- 退改费核验 ---------------- */
  const FEE_REF = {
    full: [[7, 5, 5], [2, 5, 10], [0.167, 10, 10], [0, 10, 10]],
    disc: [[7, 5, 10], [2, 10, 20], [0.167, 20, 30], [0, 30, 50]],
    special: [[7, 10, 20], [2, 20, 30], [0.167, 30, 50], [0, 50, 70]],
  };
  function runCalc() {
    const price = parseFloat($('cPrice').value);
    const days = parseFloat($('cDays').value);
    const fee = parseFloat($('cFee').value);
    const cabin = $('cCabin').value;
    const out = $('calcOut');
    out.classList.add('show');
    if (!(price > 0) || isNaN(days) || days < 0 || isNaN(fee) || fee < 0) {
      out.innerHTML = '<div class="calc-line" style="color:var(--bad)">请填写票面价、距起飞天数与实际扣费（元）。</div>';
      return;
    }
    if (fee > price) {
      out.innerHTML = '<div class="calc-line" style="color:var(--bad)">扣费大于票面价，核对是否含税费或改签差价。</div>';
      return;
    }
    const pct = fee / price * 100;
    const tiers = FEE_REF[cabin];
    const tier = tiers.find(t => days >= t[0]) || tiers[tiers.length - 1];
    const lo = tier[1], hi = tier[2];
    let cls = 'mid', txt = '在常见区间内';
    if (pct > hi + 0.5) { cls = 'over'; txt = '疑似超额扣费'; }
    else if (pct < lo - 0.5) { cls = 'ok'; txt = '低于常见区间'; }
    const band = days >= 7 ? '提前 7 天以上' : (days >= 2 ? '提前 2–7 天' : (days >= 0.167 ? '起飞前 48 小时至 4 小时' : '起飞前 4 小时内'));
    out.innerHTML =
      '<div class="calc-big">' + pct.toFixed(1) + '%<small>实际扣费率</small></div>' +
      '<div class="calc-verdict ' + cls + '">' + txt + ' · 参考区间 ' + lo + '–' + hi + '%</div>' +
      '<div class="calc-line">时段：<b>' + band + '</b>｜舱位：' + $('cCabin').selectedOptions[0].textContent + '</div>' +
      '<div class="calc-line">按区间上限，最多可扣 <b>' + Math.round(price * hi / 100) + '</b> 元，实际扣 <b>' + Math.round(fee) + '</b> 元</div>' +
      (days >= 7 && pct > 5.5 ? '<div class="calc-line" style="color:#8A5A00">公开报道引用的口径为「提前 7 天以上退票最高扣 5%」，本次高于该口径，可要求出示适用运价规则。</div>' : '') +
      '<div class="calc-note">参考区间来自公开报道与常见承运人费率整理，不是法定上限；最终以客票适用运价规则为准。要精确判定，把票面价、舱位、退票时间发给我。</div>';
  }

  /* ---------------- 投诉材料 ---------------- */
  function buildComplaint() {
    const f = formVals();
    const last = cur && [...cur.messages].reverse().find(m => m.role === 'assistant');
    const cites = last ? extractCites(last.content) : [];
    const ts = new Date();
    const pad2 = n => String(n).padStart(2, '0');
    const today = ts.getFullYear() + '-' + pad2(ts.getMonth() + 1) + '-' + pad2(ts.getDate());

    const flightLine = [f.flight || '（待填）', f.date || '（待填）', f.cabin || ''].filter(Boolean).join(' / ');
    const lastUser = cur && [...cur.messages].reverse().find(m => m.role === 'user');
    const fromChat = lastUser ? (lastUser.content.match(/【诉求】([\s\S]*)$/) || [, lastUser.content])[1] : '';
    const demand = (f.demand || '').trim() || fromChat.trim() ||
      '（请补充事实经过：出了什么问题、航司怎么处理、你的诉求）';
    const citeLines = cites.length
      ? cites.map((c, i) => (i + 1) + '. 《' + c.doc + '》' + c.art + '（核验状态：' + c.lv + '）').join('\n')
      : '（本次未引用具体条文，按类案与行业惯例主张）';

    return [
      '民用航空消费者投诉材料',
      '',
      '一、投诉人信息',
      '姓名：' + (f.name || '（待填）'),
      '联系电话：（待填）',
      '涉及航班：' + flightLine,
      '座位号：' + (f.seat || '（待填）'),
      '',
      '二、投诉对象',
      '承运人：（请按航班号填写实际承运人全称）',
      '',
      '三、事实经过',
      demand,
      '',
      '四、投诉请求',
      '1. 请依据《公共航空运输旅客服务管理规定》等规定，对本次服务的合规性作出认定；',
      '2. 请责令承运人就上述事实作出书面说明；',
      '3. 请依法支持本人的合理赔偿请求（金额以实际票据与实际损失为准）。',
      '',
      '五、依据',
      citeLines,
      '',
      '六、附件清单',
      '1. 客票/订单截图；2. 航班延误或取消证明；3. 现场照片与沟通记录；4. 相关费用票据。',
      '',
      '投诉人（签名）：____________',
      '日期：' + today,
      '',
      '—— 本材料由航驿 FlightGuard 辅助整理，条文与金额请核对后再提交。',
    ].join('\n');
  }

  function openComplaint() {
    const hasChat = cur && cur.messages.some(m => m.role === 'assistant');
    if (!hasChat) { toast('先说清情况并拿到一次裁决，再来生成投诉材料'); return; }
    const f = formVals();
    if (!f.flight || !f.date) { const p = validateForm(f); if (p) return; }
    $('cpText').value = buildComplaint();
    openDrawer('cpDrawer');
  }

  /* ---------------- 导出 / 投诉材料 ---------------- */
  function exportMd() {
    if (!cur || !cur.messages.length) { toast('还没有内容可导出'); return; }
    const d = new Date();
    const f = formVals();
    const meta = [];
    if (f.flight) meta.push('航班 ' + f.flight);
    if (f.date) meta.push('日期 ' + f.date);
    if (f.cabin) meta.push(f.cabin);
    const factEl = document.querySelector('.factcard');
    const lines = ['# 航驿 FlightGuard · 对话记录', '',
      '- 导出时间：' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()),
      meta.length ? '- ' + meta.join(' ｜ ') : '- （未填航班信息）',
      '- 说明：内容为模型输出原文，未做改写；条文与金额建议自行核对。', ''];

    if (factEl) {
      lines.push('## 航班事实卡', '');
      factEl.innerText.split('\n').filter(Boolean).forEach(l => lines.push('> ' + l));
      lines.push('');
    }

    lines.push('---', '');
    cur.messages.forEach(m => {
      if (m.role === 'user') lines.push('### 我问', '', m.content, '');
      else lines.push('### 裁决', '', m.content, '');
    });

    const todos = [...document.querySelectorAll('.td-item')];
    if (todos.length) {
      lines.push('', '---', '', '## 证据待办', '');
      todos.forEach(el => {
        const on = el.querySelector('input')?.checked;
        const t = el.querySelector('.td-t')?.innerText || '';
        const h = el.querySelector('.td-h')?.innerText || '';
        lines.push('- [' + (on ? 'x' : ' ') + '] ' + t + (h ? '\n  - 怎么拿：' + h : ''));
      });
    }

    const dl = document.querySelector('.deadline');
    if (dl) {
      lines.push('', '## 时效', '');
      [...dl.querySelectorAll('.dl-row')].forEach(r => {
        const sp = r.querySelector('span')?.innerText || '';
        const em = r.querySelector('em')?.innerText || '';
        const b = r.querySelector('b')?.innerText || '';
        lines.push('- ' + sp + '：' + em + '（' + b + '）');
      });
    }

    lines.push('', '---', '', '本记录由航驿 FlightGuard 生成，不构成法律意见。');
    const md = lines.join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '航驿对话-' + Date.now() + '.md';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* ---------------- 绑定 ---------------- */
  function bind() {
    $('sendBtn').onclick = () => send();
    $('f-demand').addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && window.innerWidth > 760) {
        e.preventDefault(); send();
      }
    });
    $('f-demand').addEventListener('input', () => { resizeTa(); });
    ['f-flight', 'f-date', 'f-name', 'f-seat', 'f-cabin'].forEach(id => {
      const el = $(id); if (el) { el.addEventListener('input', syncSummary); el.addEventListener('change', syncSummary); }
    });
    $('clearBtn').onclick = () => {
      ['f-flight', 'f-date', 'f-name', 'f-seat', 'f-cabin', 'f-demand'].forEach(id => $(id).value = '');
      resizeTa(); syncSummary();
    };
    $('clearBtn2').onclick = () => {
      if (busy) return;
      if (!confirm('清空当前对话？（只影响这一条，历史仍在左侧）')) return;
      cur = null; welcome();
    };
    $('newChat').onclick = () => { if (!busy) { cur = null; welcome(); $('f-demand').focus(); } };
    $('exportBtn').onclick = exportMd;
    $('complaintBtn').onclick = openComplaint;
    $('cpClose').onclick = () => closeDrawer('cpDrawer');
    $('cpMask').onclick = () => closeDrawer('cpDrawer');
    $('cpCopy').onclick = async () => {
      try { await navigator.clipboard.writeText($('cpText').value); toast('已复制，去 12326 粘贴'); }
      catch (e) { $('cpText').select(); document.execCommand('copy'); toast('已复制'); }
    };
    $('cpDownload').onclick = () => {
      const blob = new Blob([$('cpText').value], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '12326投诉材料-' + Date.now() + '.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    $('navFilter').addEventListener('input', renderSessions);

    $('cfgBtn').onclick = () => { fillCfgForm(); openDrawer('drawer'); };
    $('dwClose').onclick = () => closeDrawer('drawer');
    $('drawerMask').onclick = () => closeDrawer('drawer');
    $('cfgProvider').onchange = toggleCfgRows;
    $('cfgSave').onclick = async () => {
      const p = $('cfgProvider').value;
      const next = {
        provider: p,
        key: $('cfgKey').value.trim(),
        base: $('cfgBase').value.trim() || (PROVIDERS[p]?.url || ''),
        model: $('cfgModel').value.trim() || (PROVIDERS[p]?.model || ''),
        proxy: $('cfgProxy').value.trim(),
      };
      cfg = next;
      if (!ready(cfg)) {
        $('cfgOut').className = 'cfg-out show bad';
        $('cfgOut').textContent = p === 'proxy' ? '请填后端地址' : '请填 API Key';
        return;
      }
      saveCfg();
      const ok = await testConn();
      if (ok) setTimeout(() => closeDrawer('drawer'), 700);
    };

    $('kbBtn').onclick = async () => {
      openDrawer('kbDrawer');
      await loadKB(); renderKB('');
    };
    $('kbClose').onclick = () => closeDrawer('kbDrawer');
    $('kbMask').onclick = () => closeDrawer('kbDrawer');
    $('kbSearch').addEventListener('input', e => renderKB(e.target.value));

    $('calcToggle').onclick = e => {
      const on = $('calcBody').classList.toggle('open');
      e.target.textContent = on ? '收起' : '展开';
    };
    $('calcRun').onclick = runCalc;

    // 示例 chips
    const sBox = $('samples');
    if (sBox) SAMPLES.slice(0, 8).forEach(s => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'samp'; b.textContent = s.k;
      b.onclick = () => {
        $('f-demand').value = s.t;
        if (s.f) $('f-flight').value = s.f;
        if (s.d) $('f-date').value = s.d;
        resizeTa(); syncSummary(); $('f-demand').focus();
      };
      sBox.appendChild(b);
    });
  }

  function renderKB(kw) {
    const box = $('kbList');
    if (!KB) { box.innerHTML = '<div class="cite-empty">条文库加载中…</div>'; return; }
    const q = (kw || '').trim();
    let items = [];
    if (q) {
      const g = grams(q);
      KB.items.forEach((it, i) => {
        if (it.t.includes(q) || [...g].some(x => it.t.includes(x))) items.push({ it, i });
      });
      items = items.slice(0, 60);
    } else {
      const KEY = ['超售', '退票', '行李', '延误', '格式条款', '赔偿限额', '拒载', '备降'];
      const seen = new Set();
      KB.items.forEach((it, i) => {
        if (items.length >= 40) return;
        if (KEY.some(k => it.t.includes(k)) && !seen.has(it.d + it.a)) { seen.add(it.d + it.a); items.push({ it, i }); }
      });
    }
    if (!items.length) { box.innerHTML = '<div class="cite-empty">没有匹配的条文，换个关键词试试。</div>'; return; }
    box.innerHTML = items.map(({ it }) => {
      const d = KB.docs[it.d];
      return '<div class="kb-item"><div class="kb-hd"><span>《' + esc(d.short) + '》' + esc(it.a) + '</span>' +
        '<span class="badge ' + lvTag(d.level) + '">' + esc(d.level) + '</span></div>' +
        '<div class="kb-tx">' + esc(it.t.replace(/^第[一二三四五六七八九十百零〇0-9]+条\s*/, '')) + '</div></div>';
    }).join('');
  }
  function lvTag(lv) {
    if (lv.includes('法律')) return 'lv-law';
    if (lv.includes('行政法规') || lv.includes('规章')) return 'lv-reg';
    if (lv.includes('条约')) return 'lv-conv';
    if (lv.includes('司法')) return 'lv-rule';
    return 'lv-std';
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    loadCfg(); loadSessions(); bind(); resizeTa(); syncSummary(); renderSessions();
    try {
      PROMPT = await (await fetch('data/prompt.md')).text();
    } catch (e) { PROMPT = '你是航驿 FlightGuard 裁决庭，负责不正常航班处置纠纷的事实认定与裁决。'; }
    // 同源后端可用时，永远以后端实际情况为准（避免旧配置把云端通道顶掉）
    if (!ready(cfg) || (cfg && cfg.provider === 'proxy')) await autoDetect();
    try { await loadKB(); } catch (e) { }
    $('citeBox').innerHTML = emptyCite('还没有可核验的依据', '提问后，这里列出回答引用的条文、层级与核验状态。');
    welcome();
    paintCfg();
    if (!ready(cfg)) {
      setTimeout(() => {
        $('cfgOut').className = 'cfg-out show';
        $('cfgOut').textContent = '三步：选服务 → 填 Key → 保存并测试。Key 只在你本机。';
        fillCfgForm();
        openDrawer('drawer');
      }, 600);
    }
  }

  window.FG = { send, get cfg() { return cfg; }, retrieve: q => retrieve(q, 5), get kb() { return KB; },
    validate: () => validateForm(formVals(), true), vals: () => formVals() };
  boot();
})();
