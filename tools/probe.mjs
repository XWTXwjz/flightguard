// 打开本地站点、收集报错、检查关键元素
const PORT = 9666;
const URL = process.argv[2] || 'http://127.0.0.1:8788/index.html';
const OUT = process.argv[3] || 'fg_page.png';
const ACT = process.argv[4] || '';
const W = Number(process.argv[5] || 1440), H = Number(process.argv[6] || 900);
const WAIT = Number(process.argv[7] || 1200);

const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const ws0 = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise(r => ws0.addEventListener('open', r));
let id0 = 0; const p0 = new Map();
ws0.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && p0.has(m.id)) { p0.get(m.id)(m); p0.delete(m.id); } });
const send0 = (method, params = {}) => new Promise(res => { const i = ++id0; p0.set(i, res); ws0.send(JSON.stringify({ id: i, method, params })); });
const t = await send0('Target.createTarget', { url: 'about:blank' });
const targetId = t.result.targetId;

let page = null;
for (let i = 0; i < 20; i++) {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  page = list.find(p => p.id === targetId);
  if (page) break;
  await new Promise(r => setTimeout(r, 200));
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pend = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id !== undefined && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (method, params = {}) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })).result?.result?.value;

const errors = [];
await send('Runtime.enable');
await send('Log.enable');
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') errors.push('EXC ' + JSON.stringify(m.params.exceptionDetails.text));
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE ' + m.params.args.map(a => a.value || a.description || '').join(' '));
  }
});
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: W < 700 });
await send('Page.enable');
await send('Network.enable');
await send('Network.setCacheDisabled', { cacheDisabled: true });
await send('Page.navigate', { url: URL });
await new Promise(r => setTimeout(r, 3200));
if (ACT) { const v = await ev('window.__act=' + JSON.stringify(ACT) + '; (0,eval)(window.__act)'); console.log('actresult:', v); await new Promise(r => setTimeout(r, WAIT)); }

console.log('url:', await ev('location.href'));
console.log('title:', await ev('document.title'));
console.log('KB items:', await ev('window.FG && FG.kb ? FG.kb.items.length : "not loaded"'));
console.log('drawer open:', await ev(`document.getElementById('drawer').classList.contains('open')`));
console.log('welcome cards:', await ev(`document.querySelectorAll('.bcard').length`));
console.log('samples:', await ev(`document.querySelectorAll('.samp').length`));
console.log('retrieve test:', await ev(`JSON.stringify((FG.retrieve('超售 拒载 补偿')||[]).slice(0,3).map(x=>x.doc+' '+x.art))`));
console.log('act:', await ev('window.__act'));
console.log('errors:', errors.slice(0, 6).join(' | ') || 'none');
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
if (shot.result && shot.result.data) await (await import('node:fs/promises')).writeFile(OUT, Buffer.from(shot.result.data, 'base64')); else console.log('shot fail', JSON.stringify(shot).slice(0,200));
console.log('saved', OUT);
await send0('Target.closeTarget', { targetId });
process.exit(0);
