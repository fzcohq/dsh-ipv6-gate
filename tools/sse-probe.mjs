// 对比 SSE (/plugins/events) 在 h1 与 h2 下的存活时间
import https from 'node:https';
import http2 from 'node:http2';
import crypto from 'node:crypto';

const HOST = 'cheese-house.duckdns.org';
const PORT = 8787;
const PIN = process.argv[2];
const MODE = process.argv[3] || 'h1'; // h1 | h2
if (!PIN) { console.error('usage: node sse-probe.mjs <pin> [h1|h2]'); process.exit(1); }
const BASE = `https://${HOST}:${PORT}`;
const agent = new https.Agent({ rejectUnauthorized: false });
const cookies = [];

async function step(url) {
  const r = await fetch(url, { headers: { cookie: cookies.join('; ') }, redirect: 'manual', agent });
  const sc = r.headers.get('set-cookie');
  if (sc) cookies.push(sc.split(';')[0]);
  return r;
}

let r = await step(`${BASE}/?key=${encodeURIComponent(PIN)}`);
let n = r.headers.get('location') || '/';
if (n.startsWith('/')) n = BASE + n;
r = await step(n);
n = r.headers.get('location') || '/';
if (n.startsWith('.')) n = BASE + '/' + n.replace(/^\.\/?/, '');
if (n.startsWith('/')) n = BASE + n;
if (!n.startsWith('http')) n = BASE + '/';
r = await step(n);
await r.text().catch(() => {});
console.log(`--- 模式 ${MODE} | cookies ${cookies.length} ---`);

const born = Date.now();
let bytes = 0, events = 0;
const report = (why) => {
  console.log(`${why} | 存活 ${((Date.now()-born)/1000).toFixed(1)}s | 收到 ${bytes}B / ${events} 个事件`);
  process.exit(0);
};

if (MODE === 'h1') {
  const req = https.request({
    host: HOST, port: PORT, path: '/plugins/events', method: 'GET', agent,
    headers: { cookie: cookies.join('; '), accept: 'text/event-stream', origin: BASE },
  });
  req.on('response', (res) => {
    console.log(`HTTP ${res.statusCode} | content-type: ${res.headers['content-type']}`);
    if (res.statusCode !== 200) { res.resume(); return report('非 200'); }
    res.on('data', (c) => { bytes += c.length; if (c.includes('\n\n')) events++; });
    res.on('end', () => report('SSE 流结束'));
    res.on('error', (e) => report(`错误 ${e.message}`));
  });
  req.on('error', (e) => { console.log('请求错误:', e.message); process.exit(1); });
  req.end();
} else {
  const sess = http2.connect(BASE, { rejectUnauthorized: false });
  sess.on('error', (e) => { console.log('h2 会话错误:', e.message); process.exit(1); });
  const req = sess.request({
    ':method': 'GET', ':path': '/plugins/events',
    cookie: cookies.join('; '), accept: 'text/event-stream', origin: BASE,
  });
  req.on('response', (h) => {
    console.log(`HTTP ${h[':status']} | content-type: ${h['content-type']} | proto=h2`);
    if (h[':status'] !== 200) { req.resume(); return report('非 200'); }
  });
  req.on('data', (c) => { bytes += c.length; if (c.includes('\n\n')) events++; });
  req.on('end', () => report('SSE 流结束'));
  req.on('error', (e) => report(`错误 ${e.message}`));
}

// 30 秒后主动收工（SSE 正常应持续存活）
setTimeout(() => report('✅ 30 秒仍存活（正常）'), 30000);
