// 模拟 Android(iPhone) WS 行为对比：带/不带 permessage-deflate 扩展
import https from 'node:https';
import crypto from 'node:crypto';

const HOST = 'cheese-house.duckdns.org';
const PORT = 8787;
const PIN = process.argv[2];
const USE_EXT = process.argv[3] === 'ext';
if (!PIN) { console.error('usage: node ws-life-probe.mjs <pin> [ext]'); process.exit(1); }
const BASE = `https://${HOST}:${PORT}`;
const agent = new https.Agent({ rejectUnauthorized: false });
const cookies = [];

async function step(url) {
  const r = await fetch(url, { headers: { cookie: cookies.join('; ') }, redirect: 'manual', agent });
  const sc = r.headers.get('set-cookie');
  if (sc) cookies.push(sc.split(';')[0]);
  return r;
}

// 登录链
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
console.log('auth cookies:', cookies.length);

// WS 握手
const key = crypto.randomBytes(16).toString('base64');
const headers = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
  'sec-websocket-key': key,
  origin: BASE,
  cookie: cookies.join('; '),
};
if (USE_EXT) headers['sec-websocket-extensions'] = 'permessage-deflate; client_max_window_bits';
console.log(`\n--- 模式: ${USE_EXT ? 'permessage-deflate (Android)' : '无扩展 (iPhone/Safari)'} ---`);

const req = https.request({ host: HOST, port: PORT, path: '/api/remote.mux', method: 'GET', agent, headers });
let rx = 0, tx = 0, frames = [];
req.on('upgrade', (res, socket, head) => {
  console.log('101 OK | 响应头:');
  for (const [k, v] of Object.entries(res.headers)) console.log(`   ${k}: ${v}`);
  if (head && head.length) { console.log('   初始数据:', head.length, 'bytes:', head.subarray(0, 64).toString('hex')); rx += head.length; }
  const born = Date.now();
  socket.on('data', (c) => {
    rx += c.length;
    frames.push(c.subarray(0, 48).toString('hex'));
    if (frames.length <= 5) console.log(`   [rx +${c.length}B] ${c.subarray(0, 48).toString('hex')}`);
  });
  socket.on('close', () => { console.log(`\n❌ 连接关闭 | 存活 ${Date.now()-born}ms | rx=${rx}B tx=${tx}B`); process.exit(0); });
  socket.on('error', (e) => { console.log(`\n❌ 错误: ${e.message} | 存活 ${Date.now()-born}ms`); process.exit(0); });
  // 模拟客户端：10 秒内保持静默（只读），看 DSH 是否断开
  setTimeout(() => {
    console.log(`\n✅ 10 秒仍存活 | rx=${rx}B tx=${tx}B`);
    process.exit(0);
  }, 10000);
});
req.on('response', (res) => {
  let b = '';
  res.on('data', (c) => { b += c; });
  res.on('end', () => { console.log('握手被拒:', res.statusCode, b.substring(0, 100)); process.exit(1); });
});
req.on('error', (e) => { console.log('请求错误:', e.message); process.exit(1); });
req.end();
