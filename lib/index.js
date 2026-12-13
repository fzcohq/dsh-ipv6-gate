// dsh-ipv6-gate —— Cordis 插件胶水层
// 约定：name / inject / apply 三个导出（缺 apply 会被静默跳过——前人踩过的坑）
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createGateManager } from './gate-manager.js';
import { loadCert, needsRenewal, issueCertificate } from './acme.js';
import { createDuckDnsProvider } from './providers/duckdns.js';
import { createDdnsService } from './ddns-service.js';

export const name = 'dsh-ipv6-gate';

export const inject = ['webServer', 'connection'];

function resolveUpstream(ctx, config, log) {
  if (config.upstreamPort) return config.upstreamPort;
  let ws;
  try { ws = ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : null); } catch { ws = null; }
  const port = ws?.port ?? (() => { try { return ws?.address?.()?.port; } catch { return null; } })();
  if (port) return port;
  log.warn('upstreamPort unresolved; defaulting to 3080');
  return 3080;
}

export function apply(ctx, config = {}) {
  let log;
  try {
    log = ctx.logger('dsh-ipv6-gate');
  } catch {
    log = { info() {}, warn() {} };
  }

  try {
    const merged = { ...config };
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const stateDir = path.join(home, 'dsh-ipv6-gate');
    const upstreamPort = resolveUpstream(ctx, merged, log);

    // DSH 启动 token（用于把外部浏览器「透明续登」到 DSH 的会话 cookie）
    // 探测顺序覆盖不同 DSH 版本的 connection 服务形状：
    //   0.3+: svc.loginUrl()（@Remote，返回带进程 token 的完整 URL）
    //   0.3+: webserver/entry-url 事件旁听（WebApp 收集入口时刷新缓存）
    //   0.2x: svc.authenticatedUrl / .connection.authenticatedUrl / .browserAuth.authenticatedUrl / .browserAuth.launchToken
    const tokenProbe = { attempts: [], at: 0 };
    let cachedEntryToken = null; // entry-url 事件旁听缓存（进程内 token 不变）

    function readLaunchToken() {
      const attempts = [];
      const base = `http://127.0.0.1:${upstreamPort}/`;
      try {
        const svc = ctx.connection ?? (typeof ctx.get === 'function' ? ctx.get('connection') : null);

        // 0.3+：loginUrl()（可能同步或返回 Promise，都处理）
        if (svc && typeof svc.loginUrl === 'function') {
          try {
            const url = svc.loginUrl();
            if (url && typeof url.then === 'function') {
              // 异步形态：注册回调，本轮先用其他路径
              url.then((u) => {
                try {
                  const t = u ? new URL(u).searchParams.get('token') : null;
                  if (t) cachedEntryToken = t;
                } catch {}
              }).catch(() => {});
              attempts.push('loginUrl:async-pending');
            } else if (url) {
              const t = new URL(url).searchParams.get('token');
              attempts.push(`loginUrl:${t ? 'ok' : 'no-token'}`);
              if (t) return { token: t, attempts };
            } else {
              attempts.push('loginUrl:empty');
            }
          } catch (e) {
            attempts.push(`loginUrl:ERR(${e?.message || e})`);
          }
        } else {
          attempts.push('loginUrl:no-method');
        }

        // entry-url 事件缓存（0.3+ 旁听）
        if (cachedEntryToken) {
          attempts.push('entryUrl-cache:ok');
          return { token: cachedEntryToken, attempts };
        }

        // 0.2x 旧路径
        const tryObj = (label, obj) => {
          try {
            const fn = obj?.authenticatedUrl;
            if (typeof fn !== 'function') { attempts.push(`${label}:no-method`); return null; }
            const url = fn.call(obj, base);
            const tok = url ? new URL(url).searchParams.get('token') : null;
            attempts.push(`${label}:${tok ? 'ok' : 'no-token'}`);
            return tok || null;
          } catch (e) {
            attempts.push(`${label}:ERR(${e?.message || e})`);
            return null;
          }
        };
        const tok =
          tryObj('direct', svc) ||
          tryObj('nested.connection', svc?.connection) ||
          tryObj('browserAuth', svc?.browserAuth);
        if (tok) return { token: tok, attempts };
        const raw = svc?.browserAuth?.launchToken;
        if (typeof raw === 'string' && raw) {
          attempts.push('browserAuth.launchToken:ok');
          return { token: raw, attempts };
        }
        return { token: null, attempts };
      } catch (e) {
        attempts.push(`access:ERR(${e?.message || e})`);
        return { token: null, attempts };
      }
    }

    // 诊断（临时）：dump connection 服务的可用方法名 + entry-url 事件触发次数
    function connectionShape() {
      const parts = [];
      try {
        const svc = ctx.connection ?? (typeof ctx.get === 'function' ? ctx.get('connection') : null);
        if (!svc) { parts.push('svc:absent'); }
        else {
          const names = new Set();
          for (const k of Object.getOwnPropertyNames(svc)) names.add(k);
          try { for (const k of Reflect.ownKeys(svc)) names.add(String(k)); } catch {}
          try { for (const k of Object.keys(svc)) names.add(k); } catch {}
          parts.push(`keys:${[...names].slice(0, 40).join(',')}`);
          const sub = svc.connection;
          if (sub && typeof sub === 'object') parts.push(`sub:${Object.getOwnPropertyNames(sub).slice(0, 30).join(',')}`);
        }
      } catch (e) { parts.push(`shape:ERR(${e?.message || e})`); }
      parts.push(`entry-events:${entryUrlEvents}`);
      return parts.join(' | ');
    }

    function getLaunchToken() {
      const res = readLaunchToken();
      tokenProbe.attempts = res.attempts;
      tokenProbe.at = Date.now();
      if (!res.token) {
        try {
          log.warn(`launch token unavailable: ${res.attempts.join(' | ')}`);
        } catch {}
      }
      return res.token;
    }

    // 0.3+：旁听 webserver/entry-url 事件——WebApp 收集入口时，auth-token 插件会
    // push 一条 label='dsh web' 的带 token URL；进程 token 在进程生命周期内不变，
    // 缓存一次即长期有效（每次事件触发都会刷新）。
    // 注意：entries 是共享数组，晚注册的监听器（auth-token）可能在我们之后才 push，
    // 同步读会落空；setImmediate 等整轮监听器跑完再读同一引用，不受注册顺序影响。
    let entryUrlEvents = 0;
    const scanEntries = (entries) => {
      try {
        for (const e of entries || []) {
          if (e && e.label === 'dsh web' && typeof e.url === 'string') {
            const t = new URL(e.url).searchParams.get('token');
            if (t) { cachedEntryToken = t; return; }
          }
        }
      } catch {}
    };
    try {
      ctx.on('webserver/entry-url', (baseUrl, entries) => {
        entryUrlEvents++;
        scanEntries(entries);
        setImmediate(() => scanEntries(entries));
        setTimeout(() => scanEntries(entries), 50).unref?.();
      });
    } catch {}

    // ---- 网关管理器（双通道：HTTP + HTTPS）----
    const manager = createGateManager({
      stateDir,
      upstreamPort,
      getLaunchToken,
      log: (m) => { try { log.info(m); } catch {} },
    });

    // ---- DDNS 服务（设置页保存域名 / 启动加载配置 都走这里）----
    const ddnsService = createDdnsService({
      stateDir,
      log: (m) => { try { log.info(m); } catch {} },
    });
    ctx.on('dispose', () => { try { ddnsService.stop(); } catch {} });

    const saved = manager.getSettings();

    // 旧配置兼容：如果 cordis.patch.yml 里有 port，作为 HTTPS 端口
    if (merged.port && merged.port !== 8443) {
      const s = manager.getSettings();
      if (s.https.port !== merged.port) {
        // manager 没有 setPort 方法，暂时只影响显示；用户可通过配置改
      }
    }

    ctx.on('dispose', () => { try { manager.dispose(); } catch {} });

    // ---- TLS 证书管理 → 喂给 manager ----
    const tlsCfg = merged.tls && merged.tls.domain ? merged.tls : null;
    if (tlsCfg) {
      const certDir = tlsCfg.certDir || path.join(stateDir, 'certs');
      const provider = createDuckDnsProvider({ token: tlsCfg.token });

      const applyCert = async () => {
        try {
          // 1) 先用磁盘上的现有证书立即启动 HTTPS（不等续期）
          const existing = loadCert(certDir);
          if (existing) {
            manager.setTlsCert(existing);
            manager.setDomainStatus('ok');
            log.info(`cert: TLS ready (existing) for ${tlsCfg.domain}`);
          }
          // 2) 需要续期才后台续（不阻塞启动）
          if (!existing || needsRenewal(existing)) {
            const res = await issueCertificate({
              domain: tlsCfg.domain,
              email: tlsCfg.email || '',
              provider,
              certDir,
              propagationDelayMs: tlsCfg.propagationDelayMs ?? 15000,
              log: (m) => { try { log.info(`cert: ${m}`); } catch {} },
            });
            if (res) {
              manager.setTlsCert(res);
              manager.setDomainStatus('ok');
              log.info(`cert: TLS renewed for ${tlsCfg.domain}`);
            }
          }
        } catch (e) {
          // 续期失败不影响已有的证书（如果 existing 已加载，HTTPS 继续跑）
          const saved = manager.getSettings();
          if (saved.domain.status !== 'ok') {
            manager.setDomainStatus('error', e?.message || String(e));
          }
          log.warn(`cert: ${e?.message || e}`);
        }
      };

      // 非阻塞签发/加载
      Promise.resolve().then(applyCert);
      const certTimer = setInterval(applyCert, 24 * 3600 * 1000);
      if (typeof certTimer.unref === 'function') certTimer.unref();
      ctx.on('dispose', () => clearInterval(certTimer));
    } else {
      // 没有 cordis.patch.yml 的 TLS 配置，但 settings.json 里可能通过 API 设置过域名
      // → 启动时从磁盘加载已有证书（不要求 status 为 ok：续期失败时旧证书仍可用）
      if (saved.domain.name) {
        const certDir = path.join(stateDir, 'certs');
        const cert = loadCert(certDir);
        if (cert) {
          manager.setTlsCert(cert);
          manager.setDomainStatus('ok');
          log.info(`cert: loaded existing certificate for ${saved.domain.name}`);
        }
      }
    }

    // ---- DDNS ----
    // 来源优先级：插件配置 ddns > 插件配置 tls > 设置页保存的域名（settings.json）
    const ddnsCfg = merged.ddns;
    if (ddnsCfg !== false) {
      const ddnsDomain = (ddnsCfg && ddnsCfg.domain) || tlsCfg?.domain || saved.domain.name;
      const ddnsToken = (ddnsCfg && ddnsCfg.token) || tlsCfg?.token || saved.domain.token;
      if (ddnsDomain && ddnsToken) {
        ddnsService.start(ddnsDomain, ddnsToken, {
          intervalMs: (ddnsCfg && ddnsCfg.intervalMs) || 3600_000,
        });
      }
    }

    // ---- 配置 API（同源，客户端设置页用）----
    const qrCache = new Map();
    async function makeQr(payload) {
      if (!payload) return '';
      if (qrCache.has(payload)) return qrCache.get(payload);
      try {
        const QRCode = (await import('qrcode')).default;
        const dataUrl = await QRCode.toDataURL(payload, { width: 240, margin: 2 });
        if (qrCache.size > 20) qrCache.clear();
        qrCache.set(payload, dataUrl);
        return dataUrl;
      } catch { return ''; }
    }

    try {
      const dispose = ctx.webServer.register({
        kind: 'exact',
        path: '/__gate-config',
        handler: (req, res) => {
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('cache-control', 'no-store');

          if (req.method === 'GET') {
            (async () => {
              const status = await manager.getStatus();
              const [httpQr, httpsQr] = await Promise.all([
                status.http.url ? makeQr(`${status.http.url}/?key=${status.http.password}`) : '',
                status.https.url ? makeQr(`${status.https.url}/?key=${status.https.password}`) : '',
              ]);
              const probe = readLaunchToken();
              res.end(JSON.stringify({
                ...status,
                httpQr,
                httpsQr,
                tokenOk: Boolean(probe.token),
                tokenProbe: probe.attempts.join(' | '),
                connShape: connectionShape(),
              }));
            })().catch(() => {
              res.statusCode = 500;
              res.end(JSON.stringify({ error: 'status failed' }));
            });
            return;
          }

          if (req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
            req.on('end', () => {
              try {
                const data = JSON.parse(body);
                let result;

                if (data.action === 'toggleHttp') {
                  result = manager.toggleHttp(data.enabled);
                } else if (data.action === 'toggleHttps') {
                  result = manager.toggleHttps(data.enabled);
                } else if (data.action === 'setHttpPassword') {
                  result = manager.setHttpPassword(data.password);
                } else if (data.action === 'setHttpsPassword') {
                  result = manager.setHttpsPassword(data.password);
                } else if (data.action === 'setDomain') {
                  const current = manager.getSettings().domain;
                  const unchanged = current.name === data.name && current.token === data.token && current.status === 'ok';
                  if (data.name && data.token) {
                    // 无论是否重新签发证书，都确保 DDNS 已在跑（幂等，Token 变化会重启）
                    ddnsService.start(data.name, data.token);
                  }
                  if (unchanged) {
                    // 域名和 Token 没变，且已配置成功 → 跳过重新签发
                    result = { ok: true, skipped: true };
                  } else {
                    result = manager.setDomain(data.name, data.token);
                    if (data.name && data.token) {
                      const prov = createDuckDnsProvider({ token: data.token });
                      issueCertificate({
                        domain: data.name.includes('.') ? data.name : `${data.name}.duckdns.org`,
                        email: '',
                        provider: prov,
                        certDir: path.join(stateDir, 'certs'),
                        log: (m) => { try { log.info(`cert: ${m}`); } catch {} },
                      }).then((cert) => {
                        manager.setTlsCert(cert);
                        manager.setDomainStatus('ok');
                        log.info(`domain provisioning complete`);
                      }).catch((e) => {
                        manager.setDomainStatus('error', e?.message || String(e));
                        log.warn(`domain provisioning failed: ${e?.message || e}`);
                      });
                    }
                  }
                } else if (data.action === 'recheckIpv6') {
                  // 强制重新探测（清缓存由 getStatus 内部处理）
                  result = { ok: true };
                } else {
                  result = { ok: false, error: 'unknown action' };
                }

                res.end(JSON.stringify(result));
              } catch {
                res.statusCode = 400;
                res.end(JSON.stringify({ ok: false, error: 'bad json' }));
              }
            });
            return;
          }

          res.statusCode = 405;
          res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        },
      });
      if (typeof dispose === 'function') ctx.on('dispose', dispose);
      log.info('config API registered at /__gate-config');
    } catch (e) {
      log.warn(`config API registration failed: ${e?.message || e}`);
    }
  } catch (e) {
    try { log.warn(`dsh-ipv6-gate apply failed (ignored): ${e?.message || e}`); } catch {}
  }
}
