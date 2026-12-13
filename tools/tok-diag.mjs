// token 诊断：走完整登录链后查 /__gate-config 的 tokenOk/tokenProbe
import https from 'node:https';

const PIN = process.argv[2];
if (!PIN) { console.error('usage: node tok-diag.mjs <pin>'); process.exit(1); }
const BASE = 'https://cheese-house.duckdns.org:8787';
const agent = new https.Agent({ rejectUnauthorized: false });
const cookies = [];

async function step(url) {
  const r = await fetch(url, { headers: { cookie: cookies.join('; ') }, redirect: 'manual', agent });
  const sc = r.headers.get('set-cookie');
  if (sc) cookies.push(sc.split(';')[0]);
  return r;
}

let r = await step(`${BASE}/?key=${encodeURIComponent(PIN)}`);
console.log('1) key:', r.status);
let n = r.headers.get('location') || '/';
if (n.startsWith('/')) n = BASE + n;
r = await step(n);
console.log('2) token:', r.status, '| set-cookie:', Boolean(r.headers.get('set-cookie')));
n = r.headers.get('location') || '/';
if (n.startsWith('.')) n = BASE + '/' + n.replace(/^\.\/?/, '');
if (n.startsWith('/')) n = BASE + n;
if (!n.startsWith('http')) n = BASE + '/';
r = await step(n);
await r.text().catch(() => {});
console.log('3) page:', r.status);

r = await step(`${BASE}/__gate-config`);
const cfg = await r.json();
console.log('\n=== 诊断结果 ===');
console.log('tokenOk  :', cfg.tokenOk);
console.log('tokenProbe:', cfg.tokenProbe || '(无数据)');
console.log('https.running:', cfg.https?.running);
