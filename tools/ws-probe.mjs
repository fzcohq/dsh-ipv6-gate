// 测试通过 gate 的 WebSocket 升级（/api/remote.mux），使用真实 cookie 流程
import https from 'node:https';
import crypto from 'node:crypto';

const HOST = 'cheese-house.duckdns.org';
const PORT = 8787;
const PIN = process.argv[2];
if (!PIN) { console.error('usage: node ws-probe.mjs <pin>'); process.exit(1); }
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
console.log('1) key →', r.status);
let n = r.headers.get('location') || '/';
if (n.startsWith('/')) n = BASE + n;
r = await step(n);
console.log('2) token →', r.status, '| set-cookie:', Boolean(r.headers.get('set-cookie')));
n = r.headers.get('location') || '/';
if (n.startsWith('.')) n = BASE + '/' + n.replace(/^\.\/?/, '');
if (n.startsWith('/')) n = BASE + n;
if (!n.startsWith('http')) n = BASE + '/';
r = await step(n);
console.log('3) page →', r.status, '| cookies:', cookies.length);
await r.text().catch(() => {});

// 4) WS 升级
const key = crypto.randomBytes(16).toString('base64');
const req = https.request({
  host: HOST, port: PORT, path: '/api/remote.mux', method: 'GET', agent,
  headers: {
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-version': '13',
    'sec-websocket-key': key,
    origin: BASE,
    cookie: cookies.join('; '),
  },
});
req.on('upgrade', (res, socket) => {
  console.log('4) WS upgrade →', res.statusCode, '| headers:', JSON.stringify(res.headers).substring(0, 200));
  socket.destroy();
  process.exit(0);
});
req.on('response', (res) => {
  let body = '';
  res.on('data', (c) => { body += c; });
  res.on('end', () => { console.log('4) WS upgrade →', res.statusCode, '| body:', body.substring(0, 120)); process.exit(0); });
});
req.on('error', (e) => { console.log('4) WS error:', e.code || e.message); process.exit(1); });
req.end();
