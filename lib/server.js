// 网关服务器：PIN 认证门 + 头改写反代 + WebSocket 透传 + TLS/ALPN 分流（h2 + h1）
// ALPN 分流：一个 TLS 端口，h2 走 http2 服务器（多路复用 74 个 client bundle），
// h1 走 http 服务器（WebSocket 升级只能走 h1，Node http2 不支持 Upgrade）
import http from 'node:http';
import http2 from 'node:http2';
import tls from 'node:tls';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createAuth } from './auth.js';
import { rewriteHeaders } from './rewrite.js';
import { loginPageHtml, LOGIN_PATH, reauthUnavailableHtml } from './login-page.js';
import { isImmutableAsset } from './cache.js';
import path from 'node:path';
import os from 'node:os';

// 诊断日志文件（仅当 DSH_GATE_DEBUG=1 时写入）
const PROXY_LOG = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-ipv6-gate', 'proxy.log');

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']);

function stripHopByHop(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const name = k.toLowerCase();
    if (HOP_BY_HOP.has(name) || k.startsWith(':')) continue;
    out[k] = v;
  }
  return out;
}

function headerValue(headers, name) {
  const v = headers?.[name];
  return Array.isArray(v) ? v.join(', ') : v || '';
}

function certMaterial(value) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value);
  return s.includes('BEGIN') ? s : fs.readFileSync(s, 'utf8');
}

/**
 * @param {object} options
 * @param {string} options.pin
 * @param {string} [options.host='::']
 * @param {number} [options.port=8445]
 * @param {string} [options.upstreamHost='127.0.0.1']
 * @param {number} options.upstreamPort
 * @param {{cert:string,key:string}|null} [options.tls] PEM 字符串或文件路径；null = 明文 HTTP（仅本机开发）
 * @param {function():string|null} [options.getLaunchToken]
 * @param {string} [options.sessionKey] 持久化会话密钥（不传则每进程随机）
 * @param {string} [options.cookieName] 该通道的 cookie 名（默认 gate_token）
 */
export function createGate(options = {}) {
  const {
    pin,
    host = '::',
    port = 8445,
    upstreamHost = '127.0.0.1',
    upstreamPort,
    tls: tlsOptions = null,
    getLaunchToken = null,
    sessionKey,
    cookieName,
    maxFails,
    lockMs,
    now,
    log = () => {},
  } = options;
  if (!upstreamPort) throw new Error('createGate: upstreamPort is required');

  const auth = createAuth({ pin, sessionKey, cookieName, maxFails, lockMs, now });
  const authority = `${upstreamHost}:${upstreamPort}`;
  const secure = Boolean(tlsOptions && tlsOptions.cert && tlsOptions.key);

  async function readBody(req, limit = 4096) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new Error('body too large');
      chunks.push(c);
    }
    return Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))).toString('utf8');
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  }

  function sendText(res, status, text) {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  }

  async function handle(req, res) {
    const method = req.headers?.[':method'] || req.method || 'GET';
    const urlPath = req.headers?.[':path'] || req.url || '/';
    const ip = req.socket?.remoteAddress || '?';

    if (auth.isLocked(ip)) return sendText(res, 429, 'too many failed attempts, retry later');

    // 诊断（临时）：记录请求与响应状态、cookie 携带情况
    if (process.env.DSH_GATE_DEBUG === '1') {
      try {
        const ck = req.headers.cookie || '';
        const hasGate = /gate_token=/.test(ck);
        const hasDsh = /dsh-auth-/.test(ck);
        const ua = String(req.headers['user-agent'] || '').substring(0, 30);
        const t0 = Date.now();
        res.on('finish', () => {
          try {
            fs.appendFileSync(PROXY_LOG, `[http] ${new Date().toISOString().substring(11,23)} ${method} ${urlPath.split('?')[0]} → ${res.statusCode} | g=${hasGate?'Y':'N'} d=${hasDsh?'Y':'N'} | ${ua} | ${Date.now()-t0}ms\n`);
          } catch {}
        });
      } catch {}
    }

    if (!auth.isAuthenticated(req)) {
      // ?key= 自动认证：QR 码扫码直达（key 匹配 PIN 即设 Cookie 并 302 到干净 URL）
      if (method === 'GET') {
        try {
          const u = new URL(urlPath, 'http://x');
          const key = u.searchParams.get('key');
          if (key && auth.checkPin(key)) {
            auth.registerSuccess(ip);
            const token = typeof getLaunchToken === 'function' ? getLaunchToken() : null;
            const location = token ? `/?token=${encodeURIComponent(token)}` : u.pathname;
            res.writeHead(302, {
              location,
              'set-cookie': auth.cookieHeader({ secure }),
              'cache-control': 'no-store',
            });
            return res.end();
          }
        } catch { /* URL 解析失败走正常登录 */ }
      }
      if (method === 'POST' && urlPath.split('?')[0] === LOGIN_PATH) {
        try {
          const form = new URLSearchParams(await readBody(req));
          const candidate = form.get('pin') || '';
          if (auth.checkPin(candidate)) {
            auth.registerSuccess(ip);
            const token = typeof getLaunchToken === 'function' ? getLaunchToken() : null;
            const location = token ? `/?token=${encodeURIComponent(token)}` : '/';
            res.writeHead(303, {
              location,
              'set-cookie': auth.cookieHeader({ secure }),
              'cache-control': 'no-store',
            });
            return res.end();
          }
          auth.registerFailure(ip);
          return sendHtml(res, 403, loginPageHtml('PIN 不正确'));
        } catch {
          return sendText(res, 400, 'bad request');
        }
      }
      // 非文档请求（API / 静态 / 其他方法）返回 401：给客户端明确信号，
      // 不要把登录页 HTML 当 JSON 塞回 SPA（否则前端只会无限重试）
      const docPath = urlPath.split('?')[0];
      const isDocument = method === 'GET' && (
        /text\/html/i.test(headerValue(req.headers, 'accept')) ||
        docPath === '/' || docPath === '/index.html'
      );
      if (!isDocument) return sendText(res, 401, 'gate auth required');
      return sendHtml(res, 200, loginPageHtml());
    }

    // ---- 已认证：反代 ----
    const headers = rewriteHeaders(req.headers, authority, { scheme: 'http' });
    for (const k of Object.keys(headers)) if (k.startsWith(':')) delete headers[k];

    const preq = http.request({
      host: upstreamHost,
      port: upstreamPort,
      method,
      path: urlPath,
      headers,
    });
    preq.on('response', (pres) => {
      // 上游 401（DSH 浏览器认证失效）→ 文档导航透明续登一次；已带 token 的不再重定向，防循环
      const isDoc = method === 'GET' &&
        (/text\/html/i.test(headerValue(req.headers, 'accept')) || urlPath.split('?')[0] === '/');
      if (pres.statusCode === 401 && isDoc && typeof getLaunchToken === 'function' &&
          !urlPath.includes('token=')) {
        const token = getLaunchToken();
        if (token) {
          pres.resume();
          res.writeHead(303, { location: `/?token=${encodeURIComponent(token)}`, 'cache-control': 'no-store' });
          return res.end();
        }
        // 拿不到启动 token：给可读、可操作的页面，而不是 DSH 的纯文本 401
        pres.resume();
        return sendHtml(res, 503, reauthUnavailableHtml());
      }
      const resHeaders = stripHopByHop(pres.headers);
      // DSH 用 token 换到 cookie 后会 303 到 "./"（即 "/"）。若浏览器缓存过 "/"，
      // 会直接命中旧页面（无有效 cookie）→ 永远「重新连接中」。
      // 这里把该跳转改写成带随机参数的 URL，强制穿透缓存。
      if (method === 'GET' && pres.statusCode === 303 &&
          (resHeaders.location === './' || resHeaders.location === '/') &&
          urlPath.includes('token=')) {
        resHeaders.location = `/?_g=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        resHeaders['cache-control'] = 'no-store';
      }
      if ((method === 'GET' || method === 'HEAD') && pres.statusCode === 200 && isImmutableAsset(urlPath)) {
        resHeaders['cache-control'] = 'public, max-age=31536000, immutable';
      }

      // HTML 注入：强制 file upload 走普通 fetch（绕过 WKWebView/夸克 blob Worker 缺陷）
      // 背景：DSH 前端在 __DSH_FILE_UPLOAD__ 未定义时用 blob Worker + XHR 上传；
      // iOS WKWebView（夸克等）对 blob Worker 支持有缺陷，上传请求根本发不出去。
      const contentType = String(pres.headers['content-type'] || '');
      const isHtml = /text\/html/i.test(contentType) && (method === 'GET' || method === 'HEAD');
      if (isHtml && pres.statusCode === 200) {
        const chunks = [];
        pres.on('data', (c) => chunks.push(c));
        pres.on('end', () => {
          let buf = Buffer.concat(chunks);
          // 上游可能压缩（gzip/br/deflate）：先解压，否则注入会破坏二进制
          const enc = String(pres.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc === 'gzip' || enc === 'x-gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          } catch { /* 解压失败：按原样发送（去掉编码头） */ }
          let body = buf.toString('utf8');
          if (body.includes('__DSH_BOOT__') && !body.includes('__DSH_FILE_UPLOAD__')) {
            body = body.replace(
              /<head([^>]*)>/i,
              '<head$1><script>globalThis.__DSH_FILE_UPLOAD__=globalThis.__DSH_FILE_UPLOAD__||{fetch:(i,n)=>fetch(i,n)};</script>',
            );
          }
          // 已解压：去掉压缩与长度头，让 Node 重新分块发送
          delete resHeaders['content-encoding'];
          delete resHeaders['content-length'];
          // 页面入口绝不缓存：否则网关要求登录时，浏览器仍用缓存里的旧页面，
          // 表现就是「不弹登录页、页面一直重新连接」
          resHeaders['cache-control'] = 'no-store';
          resHeaders['pragma'] = 'no-cache';
          res.writeHead(pres.statusCode, resHeaders);
          res.end(body);
        });
        return;
      }

      res.writeHead(pres.statusCode, resHeaders);
      pres.pipe(res);
    });
    preq.on('error', (err) => {
      if (!res.headersSent) sendText(res, 502, `upstream error: ${err.code || err.message}`);
      else res.end();
    });
    req.pipe(preq);
  }

  function onUpgrade(req, socket, head) {
    const ip = req.socket?.remoteAddress || '?';
    const dbg = (msg) => {
      if (process.env.DSH_GATE_DEBUG !== '1') return;
      try {
        const ck = req.headers.cookie || '';
        fs.appendFileSync(PROXY_LOG, `[ws] ${new Date().toISOString().substring(11,23)} p=${req.socket?.localPort || '?'} ${req.url} | g=${/gate_token=/.test(ck)?'Y':'N'} d=${/dsh-auth-/.test(ck)?'Y':'N'} | ua=${String(req.headers['user-agent']||'').substring(0,24)} | ${msg}\n`);
      } catch {}
    };
    if (auth.isLocked(ip) || !auth.isAuthenticated(req)) {
      const locked = auth.isLocked(ip);
      const ck = req.headers.cookie || '';
      const all = [...ck.matchAll(/gate_token=([^;]*)/g)].map((m) => String(m[1]).slice(0, 10));
      const exp = typeof auth.cookieValue === 'function' ? auth.cookieValue().slice(0, 10) : '?';
      dbg(`rejected: ${locked ? 'locked' : 'bad-cookie'} | got=${all.join(',') || '-'} exp=${exp} | ip=${ip}`);
      socket.destroy();
      return;
    }
    const headers = rewriteHeaders(req.headers, authority, { scheme: 'http' });
    for (const k of Object.keys(headers)) if (k.startsWith(':')) delete headers[k];
    headers.connection = 'Upgrade';
    headers.upgrade = req.headers.upgrade;
    // 必须带 method/path：http.request 默认 GET '/'，会把 WS 升级全打到 /
    const preq = http.request({
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url,
      headers,
    });
    preq.on('upgrade', (pres, psock, phead) => {
      dbg(`upstream 101 | ext=${String(req.headers['sec-websocket-extensions'] || 'none').substring(0, 60)}`);
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (const [k, v] of Object.entries(pres.headers)) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (phead && phead.length) socket.write(phead);
      psock.pipe(socket).pipe(psock);
      // 任一端关闭（正常 FIN 也算，不只 error）都双向断开，防上游连接泄漏
      const born = Date.now();
      let rx = 0, tx = 0;
      const WS_OPS = { 0: 'cont', 1: 'text', 2: 'bin', 8: 'close', 9: 'ping', 10: 'pong' };
      const describe = (dir, c) => {
        const op = c.length ? WS_OPS[c[0] & 0x0f] ?? `op${c[0] & 0x0f}` : '?';
        return `[${dir} ${op} ${c.length}B] ${c.subarray(0, 60).toString('latin1').replace(/[^\x20-\x7e]/g, '.')}`;
      };
      let dumpCli = 0, dumpUp = 0;
      const note = (dir, c) => {
        if (dir === 'cli→up' && dumpCli < 8) { dumpCli++; dbg(`  frame ${describe(dir, c)}`); }
        if (dir === 'up→cli' && dumpUp < 8) { dumpUp++; dbg(`  frame ${describe(dir, c)}`); }
      };
      psock.on('data', (c) => { tx += c.length; note('up→cli', c); });
      socket.on('data', (c) => { rx += c.length; note('cli→up', c); });
      const closed = { cli: false, up: false };
      const kill = (who) => {
        if (closed.cli && closed.up) return;
        if (who === 'cli') closed.cli = true; else closed.up = true;
        dbg(`ws-life ${who}-close | rx=${rx}B tx=${tx}B | lived=${Date.now() - born}ms`);
        try { socket.destroy(); } catch {}
        try { psock.destroy(); } catch {}
      };
      socket.on('error', () => kill('cli'));
      socket.on('close', () => kill('cli'));
      psock.on('error', () => kill('up'));
      psock.on('close', () => kill('up'));
    });
    preq.on('response', (pres) => {
      dbg(`upstream ${pres.statusCode}`);
      socket.write(`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage || ''}\r\n\r\n`);
      socket.destroy();
    });
    preq.on('error', (e) => { dbg(`error ${e?.code || e?.message}`); socket.destroy(); });
    preq.end(head);
  }

  let server;
  let h2Server = null;
  let h1Server = null;

  if (secure) {
    // h2：HTTP 请求（多路复用）
    h2Server = http2.createServer(handle);
    h2Server.on('error', (e) => { try { log(`h2 server error: ${e?.code || e?.message}`); } catch {} });
    // h1：普通 HTTP + WebSocket 升级
    h1Server = http.createServer(handle);
    h1Server.on('error', (e) => { try { log(`h1 server error: ${e?.code || e?.message}`); } catch {} });
    h1Server.on('upgrade', onUpgrade);
    // TLS 入口：按 ALPN 分流
    server = tls.createServer(
      {
        cert: certMaterial(tlsOptions.cert),
        key: certMaterial(tlsOptions.key),
        ALPNProtocols: ['h2', 'http/1.1'],
      },
      (socket) => {
        socket.on('error', () => {});
        if (socket.alpnProtocol === 'h2') h2Server.emit('connection', socket);
        else h1Server.emit('connection', socket);
      },
    );
    server.on('close', () => {
      try { h2Server.close(); } catch {}
      try { h1Server.close(); } catch {}
    });
  } else {
    server = http.createServer(handle);
    server.on('upgrade', onUpgrade);
  }

  return {
    server,
    auth,
    authority,
    secure,
    /** 密码热更新（下一次认证请求即用新 PIN；可同时持久化轮换 sessionKey） */
    setPin(newPin, newSessionKey) {
      if (newPin && typeof newPin === 'string') {
        auth.updatePin(newPin, newSessionKey);
      }
    },
    /** 证书热更新（已有连接不受影响，新连接用新证书） */
    setCertificate({ cert, key }) {
      if (secure && typeof server.setSecureContext === 'function') {
        server.setSecureContext({ cert: certMaterial(cert), key: certMaterial(key) });
      }
    },
    close() {
      try { server.close(); } catch {}
    },
  };
}
