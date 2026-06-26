/**
 * MCoders Telegram Proxy — Cloudflare Worker
 * ===========================================
 * Custom VLESS-over-WebSocket proxy with Telegram routing,
 * multi-user support, traffic accounting, and a bespoke admin panel.
 *
 * - Branding: MCoders (independent of Nova-Proxy)
 * - UI: line/outline style, minimal SVG icons, dark/light theme, Vazirmatn font
 * - Features: per-user UUID, traffic stats, quota, expiry, subscription links
 *
 * Architecture note:
 *   Cloudflare Workers cannot accept inbound raw TCP, so a real MTProto
 *   proxy (tg://proxy?...) is NOT possible here. Instead we run VLESS over
 *   WebSocket+TLS, and clients (V2RayNG/Nekobox/sing-box) route only
 *   Telegram traffic through this tunnel via generated routing rules.
 *
 * License: MIT
 */

// ─── Lazy TCP connect (Cloudflare-only) ──────────────────────────────────────
let _connect = null;
async function getConnect() {
  if (_connect) return _connect;
  try {
    const mod = await import('cloudflare:sockets');
    _connect = mod.connect;
  } catch (e) {
    throw new Error('TCP connect only available on Cloudflare Workers');
  }
  return _connect;
}

// ─── Constants ───────────────────────────────────────────────────────────────
const VERSION = '1.0.0';
const BRAND = 'MCoders Telegram Proxy';
const PROXY_PATH = 'tg';
const SUB_PATH = 'sub';
const API_PREFIX = '/api';
const LOGIN_PATH = '/login';
const DEFAULT_QUOTA_GB = 50;          // default per-user quota
const SESSION_COOKIE = 'mcoders_sess';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // 7 days

// Telegram official CIDRs (DCs)
const TG_CIDRS = [
  '91.108.4.0/22','91.108.8.0/22','91.108.12.0/22','91.108.16.0/22',
  '91.108.20.0/22','91.108.56.0/22','95.161.64.0/20',
  '149.154.160.0/20','185.76.151.0/24'
];
const TG_DOMAINS = [
  'telegram.org','t.me','telegra.ph','telegram.me','telegram.dog',
  'telesco.pe','tdesktop.com','telethon.io','gramjs.org','web.telegram.org'
];

// ─── Utilities ───────────────────────────────────────────────────────────────
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64encode(str) {
  const bytes = typeof str === 'string' ? enc.encode(str) : str;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function b64decode(str) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function uuidBytes(uuid) {
  const clean = uuid.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(clean.substr(i*2,2), 16);
  return bytes;
}
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function jsonResponse(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}
function textResponse(text, ct = 'text/plain; charset=utf-8') {
  return new Response(text, {
    headers: { 'Content-Type': ct, 'Cache-Control': 'no-store' }
  });
}
function htmlResponse(html) {
  return new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
function redirect(path, cookie = null) {
  const headers = { Location: path };
  if (cookie) headers['Set-Cookie'] = cookie;
  return new Response(null, { status: 302, headers });
}

// Simple hash (for session tokens, NOT for passwords)
async function sha256hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(str));
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

// Constant-time string compare
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

// ─── KV-backed state ─────────────────────────────────────────────────────────
const K_CONFIG = 'config';           // { adminPassHash, setupDone }
const K_USERS = 'users';             // { [uuid]: {name, quotaGB, usedBytes, expiryTs, enabled, createdAt} }
const K_STATS = 'stats';             // { totalBytes, totalConns, lastReset }
const K_SESSIONS = 'sessions';       // { [token]: { createdAt, expiresAt } }

async function loadConfig(env) {
  if (!env.KV) return { adminPassHash: null, setupDone: false };
  try {
    const raw = await env.KV.get(K_CONFIG, 'json');
    return raw || { adminPassHash: null, setupDone: false };
  } catch { return { adminPassHash: null, setupDone: false }; }
}
async function saveConfig(env, cfg) {
  if (env.KV) await env.KV.put(K_CONFIG, JSON.stringify(cfg));
}
async function loadUsers(env) {
  if (!env.KV) return {};
  try {
    const raw = await env.KV.get(K_USERS, 'json');
    return raw || {};
  } catch { return {}; }
}
async function saveUsers(env, users) {
  if (env.KV) await env.KV.put(K_USERS, JSON.stringify(users));
}
async function loadStats(env) {
  if (!env.KV) return { totalBytes: 0, totalConns: 0, lastReset: Date.now() };
  try {
    const raw = await env.KV.get(K_STATS, 'json');
    return raw || { totalBytes: 0, totalConns: 0, lastReset: Date.now() };
  } catch { return { totalBytes: 0, totalConns: 0, lastReset: Date.now() }; }
}
async function saveStats(env, stats) {
  if (env.KV) await env.KV.put(K_STATS, JSON.stringify(stats));
}
async function loadSessions(env) {
  if (!env.KV) return {};
  try {
    const raw = await env.KV.get(K_SESSIONS, 'json');
    return raw || {};
  } catch { return {}; }
}
async function saveSessions(env, sessions) {
  if (env.KV) await env.KV.put(K_SESSIONS, JSON.stringify(sessions));
}

// ─── Session management ──────────────────────────────────────────────────────
async function createSession(env) {
  const sessions = await loadSessions(env);
  const token = crypto.randomUUID() + crypto.randomUUID();
  sessions[token] = { createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS };
  // Prune expired
  for (const t of Object.keys(sessions)) {
    if (sessions[t].expiresAt < Date.now()) delete sessions[t];
  }
  await saveSessions(env, sessions);
  return token;
}
async function validateSession(env, token) {
  if (!token) return false;
  const sessions = await loadSessions(env);
  const s = sessions[token];
  if (!s) return false;
  if (s.expiresAt < Date.now()) {
    delete sessions[token];
    await saveSessions(env, sessions);
    return false;
  }
  return true;
}
async function destroySession(env, token) {
  if (!token) return;
  const sessions = await loadSessions(env);
  delete sessions[token];
  await saveSessions(env, sessions);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k] = v.join('=');
  }
  return out;
}

// ─── VLESS protocol parser ───────────────────────────────────────────────────
function parseVlessHeader(buf) {
  if (buf.length < 24) return null;
  let off = 0;
  const ver = buf[off]; off += 1;
  const uuid = buf.slice(off, off + 16); off += 16;
  const addonsLen = buf[off]; off += 1; off += addonsLen;
  if (off + 1 > buf.length) return null;
  const cmd = buf[off]; off += 1;
  if (cmd !== 1) return { error: 'cmd' };   // TCP only (no UDP, no mux)
  if (off + 2 > buf.length) return null;
  const port = (buf[off] << 8) | buf[off + 1]; off += 2;
  if (off + 1 > buf.length) return null;
  const atype = buf[off]; off += 1;
  let addr = '', alen = 0;
  if (atype === 1) {
    alen = 4;
    if (off + alen > buf.length) return null;
    addr = `${buf[off]}.${buf[off+1]}.${buf[off+2]}.${buf[off+3]}`;
    off += alen;
  } else if (atype === 2) {
    if (off + 1 > buf.length) return null;
    alen = buf[off]; off += 1;
    if (off + alen > buf.length) return null;
    addr = dec.decode(buf.slice(off, off + alen));
    off += alen;
  } else if (atype === 3) {
    alen = 16;
    if (off + alen > buf.length) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(((buf[off+i] << 8) | buf[off+i+1]).toString(16));
    addr = parts.join(':');
    off += alen;
  } else return { error: 'atype' };
  return { uuidBytes: uuid, addressType: atype, address: addr, port, command: cmd, headerLength: off };
}

// ─── Traffic accounting ──────────────────────────────────────────────────────
// In-memory cache, flushed to KV periodically
let _statsCache = null;
let _statsDirty = false;
let _statsLastFlush = 0;
const STATS_FLUSH_INTERVAL_MS = 5000;

async function bumpStats(env, bytesIn, bytesOut, uuid) {
  const now = Date.now();
  if (!_statsCache) _statsCache = await loadStats(env);
  _statsCache.totalBytes += bytesIn + bytesOut;
  _statsCache.totalConns += 1;
  _statsDirty = true;

  // Per-user accounting
  const users = await loadUsers(env);
  if (users[uuid]) {
    users[uuid].usedBytes = (users[uuid].usedBytes || 0) + bytesIn + bytesOut;
    // Don't save every time — too expensive. Save on a timer instead.
    // But we need to persist before the Worker dies. Use waitUntil.
  }

  // Flush to KV every 5s
  if (now - _statsLastFlush > STATS_FLUSH_INTERVAL_MS) {
    await saveStats(env, _statsCache);
    if (users) await saveUsers(env, users);
    _statsDirty = false;
    _statsLastFlush = now;
  }
}

// Force flush on Worker shutdown
async function flushStats(env) {
  if (_statsDirty && _statsCache) {
    await saveStats(env, _statsCache);
    const users = await loadUsers(env);
    await saveUsers(env, users);
    _statsDirty = false;
  }
}

// ─── VLESS WebSocket session ─────────────────────────────────────────────────
async function handleVlessSession(ws, env, ctx) {
  ws.accept();
  let remote = null;
  let buf = new Uint8Array(0);
  let parsed = false;
  let pending = null;
  let bytesIn = 0;
  let bytesOut = 0;
  let userUuid = null;

  ws.addEventListener('message', async (event) => {
    try {
      const data = event.data instanceof ArrayBuffer
        ? new Uint8Array(event.data)
        : new Uint8Array(await event.data.arrayBuffer());
      bytesIn += data.length;

      if (!parsed) {
        const merged = new Uint8Array(buf.length + data.length);
        merged.set(buf, 0); merged.set(data, buf.length);
        buf = merged;
        const p = parseVlessHeader(buf);
        if (!p) return;
        if (p.error) { ws.close(1000, 'proto'); return; }

        // Validate UUID against users list
        const users = await loadUsers(env);
        let matchedUuid = null;
        for (const u of Object.keys(users)) {
          if (bytesEqual(p.uuidBytes, uuidBytes(u))) {
            const user = users[u];
            if (!user.enabled) { ws.close(1000, 'disabled'); return; }
            if (user.expiryTs && user.expiryTs < Date.now()) { ws.close(1000, 'expired'); return; }
            if (user.quotaGB > 0 && (user.usedBytes || 0) >= user.quotaGB * 1024 * 1024 * 1024) {
              ws.close(1000, 'quota'); return;
            }
            matchedUuid = u;
            break;
          }
        }
        if (!matchedUuid) { ws.close(1000, 'unauth'); return; }
        userUuid = matchedUuid;

        parsed = true;
        pending = buf.slice(p.headerLength);

        try {
          const connect = await getConnect();
          remote = connect({ hostname: p.address, port: p.port });
        } catch (e) {
          ws.close(1011, 'conn'); return;
        }

        // Pump remote → client
        const reader = remote.readable.getReader();
        ctx.executionCtx.waitUntil((async () => {
          while (true) {
            try {
              const { done, value } = await reader.read();
              if (done) break;
              bytesOut += value.length;
              const hdr = new Uint8Array([0x00, 0x00]);
              const out = new Uint8Array(hdr.length + value.length);
              out.set(hdr, 0); out.set(value, hdr.length);
              ws.send(out);
            } catch { break; }
          }
          try { ws.close(); } catch {}
        })());

        if (pending.length > 0) {
          const w = remote.writable.getWriter();
          await w.write(pending);
          w.releaseLock();
        }
        return;
      }

      if (remote) {
        const w = remote.writable.getWriter();
        await w.write(data);
        w.releaseLock();
      }
    } catch (e) {
      try { ws.close(); } catch {}
    }
  });

  ws.addEventListener('close', async () => {
    try { remote?.close(); } catch {}
    if (userUuid) {
      await bumpStats(env, bytesIn, bytesOut, userUuid);
      await flushStats(env);
    }
  });

  ws.addEventListener('error', async () => {
    try { remote?.close(); } catch {}
    if (userUuid) {
      await bumpStats(env, bytesIn, bytesOut, userUuid);
      await flushStats(env);
    }
  });
}

async function handleWsUpgrade(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname !== `/${PROXY_PATH}`) {
    return new Response('Not Found', { status: 404 });
  }
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  ctx.executionCtx.waitUntil(handleVlessSession(server, env, ctx));
  const protocol = request.headers.get('Sec-WebSocket-Protocol') || '';
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : {}
  });
}

// ─── Config generators ───────────────────────────────────────────────────────
function genVlessLink(uuid, host, path, name = 'MCoders-TG') {
  const params = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    type: 'ws',
    host: host,
    path: `/${path}`
  });
  return `vless://${uuid}@${host}:443?${params.toString()}#${encodeURIComponent(name)}`;
}
function genSub(uuids, host, path) {
  const links = uuids.map((u, i) => genVlessLink(u.uuid, host, path, u.name || `MCoders-${i+1}`));
  return b64encode(links.join('\n'));
}
function genClash(uuid, host, path, name = 'MCoders-TG') {
  return JSON.stringify({
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    proxies: [{
      name, type: 'vless', server: host, port: 443, uuid,
      network: 'ws', tls: true, udp: false, sni: host,
      'ws-opts': { path: `/${path}`, headers: { Host: host } }
    }],
    'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: [name, 'DIRECT'] }],
    rules: [
      ...TG_CIDRS.map(c => `IP-CIDR,${c},PROXY,no-resolve`),
      ...TG_DOMAINS.map(d => `DOMAIN-SUFFIX,${d},PROXY`),
      'DOMAIN-KEYWORD,telegram,PROXY',
      'MATCH,DIRECT'
    ]
  }, null, 2);
}
function genSingbox(uuid, host, path, name = 'mcoders-tg') {
  return JSON.stringify({
    log: { level: 'info' },
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }],
    outbounds: [
      {
        type: 'vless', tag: name, server: host, server_port: 443, uuid,
        tls: { enabled: true, server_name: host },
        transport: { type: 'ws', path: `/${path}`, headers: { Host: host } }
      },
      { type: 'direct', tag: 'direct' }
    ],
    route: {
      rules: [
        { ip_cidr: TG_CIDRS, outbound: name },
        { domain_suffix: TG_DOMAINS, outbound: name },
        { domain_keyword: ['telegram'], outbound: name }
      ],
      final: 'direct'
    }
  }, null, 2);
}

// ─── HTML: shared layout (custom MCoders UI) ─────────────────────────────────
// Line/outline style, minimal SVG icons, Vazirmatn font, dark/light theme
function renderShell(title, content, req, theme = 'dark') {
  const t = theme === 'light' ? 'light' : 'dark';
  return `<!DOCTYPE html>
<html lang="fa" dir="rtl" data-theme="${t}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} — ${BRAND}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22%2306b6d4%22 stroke-width=%222%22><path d=%22M21.5 4.5L2.5 12.5l6 1.5 1.5 6 4-4 4 3z%22/></svg>">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  :root {
    --bg: #0a0e1a;
    --bg-2: #111827;
    --bg-3: #1a2234;
    --border: #2a3447;
    --border-strong: #3a4458;
    --text: #e5e7eb;
    --text-2: #94a3b8;
    --text-3: #64748b;
    --accent: #06b6d4;
    --accent-2: #14b8a6;
    --accent-3: #0ea5e9;
    --success: #10b981;
    --warn: #f59e0b;
    --danger: #ef4444;
    --info: #3b82f6;
  }
  [data-theme="light"] {
    --bg: #fafafa;
    --bg-2: #ffffff;
    --bg-3: #f4f4f5;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --text: #18181b;
    --text-2: #52525b;
    --text-3: #71717a;
    --accent: #0891b2;
    --accent-2: #0d9488;
    --accent-3: #0284c7;
    --success: #059669;
    --warn: #d97706;
    --danger: #dc2626;
    --info: #2563eb;
  }
  html, body {
    background: var(--bg);
    color: var(--text);
    font-family: 'Vazirmatn', system-ui, sans-serif;
    min-height: 100vh;
    font-size: 14px;
    line-height: 1.6;
    -webkit-font-smoothing: antialiased;
    transition: background-color 0.2s, color 0.2s;
  }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  button { font-family: inherit; cursor: pointer; }

  /* Layout */
  .app { display: flex; min-height: 100vh; }
  .sidebar {
    width: 240px;
    background: var(--bg-2);
    border-left: 1px solid var(--border);
    padding: 24px 16px;
    flex-shrink: 0;
    position: sticky;
    top: 0;
    height: 100vh;
    overflow-y: auto;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 8px 24px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 16px;
  }
  .brand-logo {
    width: 36px; height: 36px;
    border: 2px solid var(--accent);
    border-radius: 8px;
    display: flex; align-items: center; justify-content: center;
    color: var(--accent);
  }
  .brand-name { font-weight: 700; font-size: 15px; }
  .brand-sub { font-size: 11px; color: var(--text-3); }
  .nav { display: flex; flex-direction: column; gap: 2px; }
  .nav-item {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 12px;
    border: 1px solid transparent;
    border-radius: 8px;
    color: var(--text-2);
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
    transition: all 0.15s;
  }
  .nav-item:hover {
    background: var(--bg-3);
    color: var(--text);
    text-decoration: none;
  }
  .nav-item.active {
    background: var(--bg-3);
    border-color: var(--border-strong);
    color: var(--accent);
  }
  .nav-item svg { width: 16px; height: 16px; flex-shrink: 0; }
  .nav-section {
    font-size: 11px;
    color: var(--text-3);
    text-transform: uppercase;
    letter-spacing: 1px;
    padding: 16px 12px 8px;
    font-weight: 600;
  }

  .main {
    flex: 1;
    padding: 32px 40px;
    max-width: 100%;
    overflow-x: hidden;
  }
  .topbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 32px;
  }
  .page-title { font-size: 24px; font-weight: 700; }
  .page-sub { color: var(--text-2); font-size: 13px; margin-top: 4px; }
  .topbar-actions { display: flex; gap: 8px; align-items: center; }

  /* Theme toggle */
  .icon-btn {
    width: 36px; height: 36px;
    border: 1px solid var(--border);
    background: var(--bg-2);
    border-radius: 8px;
    color: var(--text-2);
    display: inline-flex; align-items: center; justify-content: center;
    transition: all 0.15s;
  }
  .icon-btn:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
  .icon-btn svg { width: 16px; height: 16px; }

  /* Cards */
  .card {
    background: var(--bg-2);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 20px;
    margin-bottom: 16px;
  }
  .card-header {
    display: flex; justify-content: space-between; align-items: center;
    margin-bottom: 16px;
  }
  .card-title {
    display: flex; align-items: center; gap: 8px;
    font-size: 15px; font-weight: 600;
  }
  .card-title svg { width: 16px; height: 16px; color: var(--accent); }

  /* Stats grid */
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
    margin-bottom: 24px;
  }
  .stat {
    background: var(--bg-2);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 20px;
    position: relative;
    overflow: hidden;
  }
  .stat::before {
    content: '';
    position: absolute;
    top: 0; right: 0;
    width: 3px; height: 100%;
    background: var(--accent);
  }
  .stat-label {
    color: var(--text-3);
    font-size: 12px;
    margin-bottom: 8px;
    display: flex; align-items: center; gap: 6px;
  }
  .stat-value {
    font-size: 24px;
    font-weight: 700;
    font-family: 'Vazirmatn', monospace;
  }
  .stat-sub {
    color: var(--text-3);
    font-size: 11px;
    margin-top: 4px;
  }

  /* Tables */
  .table-wrap { overflow-x: auto; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th {
    text-align: right;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    color: var(--text-3);
    font-weight: 500;
    font-size: 12px;
  }
  td {
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
  }
  tr:last-child td { border-bottom: none; }
  tr:hover td { background: var(--bg-3); }

  /* Badges */
  .badge {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
  }
  .badge-success { color: var(--success); border-color: var(--success); }
  .badge-warn { color: var(--warn); border-color: var(--warn); }
  .badge-danger { color: var(--danger); border-color: var(--danger); }
  .badge-info { color: var(--info); border-color: var(--info); }

  /* Buttons */
  .btn {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 14px;
    border: 1px solid var(--border-strong);
    background: var(--bg-2);
    color: var(--text);
    border-radius: 8px;
    font-size: 13px;
    font-weight: 500;
    transition: all 0.15s;
    text-decoration: none;
  }
  .btn:hover {
    border-color: var(--accent);
    color: var(--accent);
    text-decoration: none;
  }
  .btn svg { width: 14px; height: 14px; }
  .btn-primary {
    background: var(--accent);
    color: var(--bg);
    border-color: var(--accent);
  }
  .btn-primary:hover {
    background: var(--accent-3);
    border-color: var(--accent-3);
    color: var(--bg);
  }
  .btn-danger:hover {
    border-color: var(--danger);
    color: var(--danger);
  }
  .btn-sm { padding: 4px 8px; font-size: 12px; }

  /* Code blocks */
  .code-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 14px;
    font-family: 'Vazirmatn', monospace;
    font-size: 12px;
    color: var(--accent);
    direction: ltr;
    text-align: left;
    word-break: break-all;
    user-select: all;
    margin: 8px 0;
    position: relative;
    padding-left: 50px;
  }
  .code-box .copy {
    position: absolute;
    top: 50%; left: 8px;
    transform: translateY(-50%);
    background: var(--accent);
    color: var(--bg);
    border: none;
    padding: 4px 8px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 700;
  }

  /* Tabs */
  .tabs {
    display: flex;
    border-bottom: 1px solid var(--border);
    margin-bottom: 16px;
    gap: 0;
    overflow-x: auto;
  }
  .tab {
    padding: 10px 16px;
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--text-2);
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
    transition: all 0.15s;
  }
  .tab:hover { color: var(--text); }
  .tab.active {
    color: var(--accent);
    border-bottom-color: var(--accent);
  }
  .tab-content { display: none; }
  .tab-content.active { display: block; }

  /* Forms */
  .form-row { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
  .form-row label { font-size: 12px; color: var(--text-2); font-weight: 500; }
  .input {
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    padding: 10px 12px;
    color: var(--text);
    font-size: 13px;
    font-family: inherit;
    transition: border-color 0.15s;
  }
  .input:focus {
    outline: none;
    border-color: var(--accent);
  }

  /* QR */
  .qr-wrap {
    text-align: center;
    padding: 24px;
  }
  .qr-wrap img, .qr-wrap canvas, .qr-wrap svg {
    background: white;
    padding: 12px;
    border-radius: 8px;
    display: inline-block;
  }

  /* Notice */
  .notice {
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    padding: 12px 14px;
    margin: 12px 0;
    font-size: 13px;
    display: flex;
    gap: 8px;
  }
  .notice-warn { border-color: var(--warn); color: var(--warn); }
  .notice-info { border-color: var(--info); color: var(--info); }
  .notice svg { width: 16px; height: 16px; flex-shrink: 0; margin-top: 2px; }

  /* Progress */
  .progress {
    height: 6px;
    background: var(--bg-3);
    border-radius: 999px;
    overflow: hidden;
    margin-top: 6px;
  }
  .progress-bar {
    height: 100%;
    background: var(--accent);
    border-radius: 999px;
    transition: width 0.3s;
  }

  /* Auth page */
  .auth-wrap {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .auth-card {
    background: var(--bg-2);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 40px;
    width: 100%;
    max-width: 380px;
  }
  .auth-logo {
    width: 56px; height: 56px;
    border: 2px solid var(--accent);
    border-radius: 12px;
    display: flex; align-items: center; justify-content: center;
    color: var(--accent);
    margin: 0 auto 20px;
  }

  /* Mobile */
  @media (max-width: 768px) {
    .sidebar { display: none; }
    .main { padding: 20px; }
    .page-title { font-size: 20px; }
  }
</style>
</head>
<body>
${content}
</body>
</html>`;
}

// ─── SVG icon set (Lucide-style, minimal stroke) ────────────────────────────
const ICONS = {
  dashboard: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/></svg>',
  users: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  config: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  stats: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
  settings: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  logout: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
  sun: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>',
  moon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  copy: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  plus: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  trash: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  download: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  shield: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  zap: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  globe: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  lock: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  check: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  alert: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  telegram: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 4.5L2.5 12.5l6 1.5 1.5 6 4-4 4 3z"/></svg>',
  qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><line x1="14" y1="14" x2="14" y2="17"/><line x1="14" y1="21" x2="17" y2="21"/><line x1="17" y1="14" x2="21" y2="14"/><line x1="21" y1="17" x2="21" y2="21"/></svg>'
};

// ─── Auth pages ──────────────────────────────────────────────────────────────
function renderSetup(host) {
  return renderShell('راه‌اندازی', `
<div class="auth-wrap">
  <div class="auth-card">
    <div class="auth-logo">${ICONS.shield}</div>
    <h1 style="text-align:center; font-size:22px; margin-bottom:8px;">راه‌اندازی اولیه</h1>
    <p style="text-align:center; color:var(--text-2); font-size:13px; margin-bottom:24px;">
      رمز مدیریت پنل رو انتخاب کنید. این رمز برای ورود به پنل استفاده می‌شه.
    </p>
    <form method="POST" action="${API_PREFIX}/setup">
      <div class="form-row">
        <label>رمز مدیریت</label>
        <input type="password" name="password" class="input" required minlength="6" placeholder="حداقل ۶ کاراکتر">
      </div>
      <div class="form-row">
        <label>تکرار رمز</label>
        <input type="password" name="password2" class="input" required minlength="6">
      </div>
      <button type="submit" class="btn btn-primary" style="width:100%; justify-content:center;">
        ${ICONS.check} راه‌اندازی
      </button>
    </form>
  </div>
</div>
`, null, 'dark');
}

function renderLogin(host, error = null) {
  const errMsg = error ? `
    <div class="notice notice-warn">${ICONS.alert}<span>${error}</span></div>` : '';
  return renderShell('ورود', `
<div class="auth-wrap">
  <div class="auth-card">
    <div class="auth-logo">${ICONS.lock}</div>
    <h1 style="text-align:center; font-size:22px; margin-bottom:8px;">ورود به پنل</h1>
    <p style="text-align:center; color:var(--text-2); font-size:13px; margin-bottom:24px;">
      ${BRAND}
    </p>
    ${errMsg}
    <form method="POST" action="${API_PREFIX}/login">
      <div class="form-row">
        <label>رمز مدیریت</label>
        <input type="password" name="password" class="input" required placeholder="••••••••" autofocus>
      </div>
      <button type="submit" class="btn btn-primary" style="width:100%; justify-content:center;">
        ${ICONS.lock} ورود
      </button>
    </form>
  </div>
</div>
`, null, 'dark');
}

// ─── Main dashboard ──────────────────────────────────────────────────────────
function renderDashboard(host, users, stats, theme, req) {
  const activeUsers = Object.values(users).filter(u => u.enabled).length;
  const totalUsers = Object.keys(users).length;
  const totalGB = (stats.totalBytes / 1024 / 1024 / 1024).toFixed(2);
  const totalConns = stats.totalConns || 0;

  // Get theme from cookie
  const cookieTheme = parseCookies(req.headers.get('Cookie'))['mcoders_theme'] || 'dark';
  const currentTheme = cookieTheme === 'light' ? 'light' : 'dark';

  const nav = `
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-logo">${ICONS.telegram}</div>
      <div>
        <div class="brand-name">MCoders</div>
        <div class="brand-sub">Telegram Proxy</div>
      </div>
    </div>
    <nav class="nav">
      <a href="/" class="nav-item active">${ICONS.dashboard} داشبورد</a>
      <a href="/users" class="nav-item">${ICONS.users} کاربران</a>
      <a href="/config" class="nav-item">${ICONS.config} کانفیگ‌ها</a>
      <a href="/stats" class="nav-item">${ICONS.stats} آمار</a>
      <a href="/settings" class="nav-item">${ICONS.settings} تنظیمات</a>
    </nav>
    <div style="position:absolute; bottom:24px; right:16px; left:16px;">
      <a href="${API_PREFIX}/logout" class="nav-item">${ICONS.logout} خروج</a>
      <div style="font-size:11px; color:var(--text-3); text-align:center; margin-top:12px;">
        v${VERSION}
      </div>
    </div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div>
        <h1 class="page-title">داشبورد</h1>
        <div class="page-sub">نمای کلی از وضعیت پروکسی</div>
      </div>
      <div class="topbar-actions">
        <button class="icon-btn" onclick="toggleTheme()" title="تغییر تم">
          ${currentTheme === 'dark' ? ICONS.sun : ICONS.moon}
        </button>
      </div>
    </div>

    <div class="stats-grid">
      <div class="stat">
        <div class="stat-label">${ICONS.zap} وضعیت</div>
        <div class="stat-value" style="color:var(--success); font-size:18px;">● آنلاین</div>
        <div class="stat-sub">Cloudflare Edge</div>
      </div>
      <div class="stat">
        <div class="stat-label">${ICONS.globe} کل ترافیک</div>
        <div class="stat-value">${totalGB} <span style="font-size:14px; color:var(--text-2);">GB</span></div>
        <div class="stat-sub">${(stats.totalBytes / 1024 / 1024).toFixed(0)} MB کل</div>
      </div>
      <div class="stat">
        <div class="stat-label">${ICONS.users} کاربران فعال</div>
        <div class="stat-value">${activeUsers} <span style="font-size:14px; color:var(--text-2);">/ ${totalUsers}</span></div>
        <div class="stat-sub">از مجموع کاربران</div>
      </div>
      <div class="stat">
        <div class="stat-label">${ICONS.stats} اتصال‌ها</div>
        <div class="stat-value">${totalConns}</div>
        <div class="stat-sub">کل نشست‌ها</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.shield} اطلاعات سرور</div>
      </div>
      <div class="stats-grid" style="margin-bottom:0;">
        <div>
          <div class="stat-label">آدرس</div>
          <div style="font-family:monospace; font-size:13px; color:var(--accent); margin-top:4px;">${host}</div>
        </div>
        <div>
          <div class="stat-label">پورت</div>
          <div style="font-family:monospace; font-size:13px; margin-top:4px;">443 (TLS)</div>
        </div>
        <div>
          <div class="stat-label">پروتکل</div>
          <div style="font-family:monospace; font-size:13px; margin-top:4px;">VLESS + WS</div>
        </div>
        <div>
          <div class="stat-label">رمزنگاری</div>
          <div style="font-family:monospace; font-size:13px; margin-top:4px;">TLS 1.3</div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.alert} نکات مهم</div>
      </div>
      <div class="notice notice-info">
        ${ICONS.check}
        <div>
          <strong>قابلیت‌ها:</strong>
          <ul style="margin-top:6px; padding-right:20px; line-height:2;">
            <li>پیام‌رسانی تلگرام (متن، عکس، ویدیو، فایل)</li>
            <li>کانال‌ها، گروه‌ها و ربات‌ها</li>
            <li>تلگرام وب</li>
            <li>مدیریت چند کاربر با quota جداگانه</li>
            <li>آمار مصرف به صورت زنده</li>
          </ul>
        </div>
      </div>
      <div class="notice notice-warn">
        ${ICONS.alert}
        <div>
          <strong>محدودیت‌ها:</strong>
          <ul style="margin-top:6px; padding-right:20px; line-height:2;">
            <li>تماس صوتی/تصویری تلگرام (UDP) — محدودیت Cloudflare Workers</li>
            <li>MTProto proxy مستقیم (<code>tg://proxy</code>) — نیازمند TCP خام</li>
          </ul>
        </div>
      </div>
    </div>
  </main>
</div>
<script>
  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.cookie = 'mcoders_theme=' + next + '; path=/; max-age=31536000';
    location.reload();
  }
</script>`;
  return renderShell('داشبورد', nav, req, currentTheme);
}

// ─── Users page ──────────────────────────────────────────────────────────────
function renderUsers(host, users, theme, req) {
  const currentTheme = parseCookies(req.headers.get('Cookie'))['mcoders_theme'] === 'light' ? 'light' : 'dark';
  const rows = Object.entries(users).map(([uuid, u]) => {
    const usedGB = ((u.usedBytes || 0) / 1024 / 1024 / 1024).toFixed(2);
    const quotaGB = u.quotaGB || 0;
    const pct = quotaGB > 0 ? Math.min(100, (u.usedBytes || 0) / (quotaGB * 1024 * 1024 * 1024) * 100) : 0;
    const expired = u.expiryTs && u.expiryTs < Date.now();
    const overQuota = quotaGB > 0 && (u.usedBytes || 0) >= quotaGB * 1024 * 1024 * 1024;
    const status = !u.enabled ? `<span class="badge badge-danger">غیرفعال</span>` :
                   expired ? `<span class="badge badge-warn">منقضی</span>` :
                   overQuota ? `<span class="badge badge-warn">تمام شده</span>` :
                   `<span class="badge badge-success">فعال</span>`;
    const expiry = u.expiryTs ? new Date(u.expiryTs).toLocaleDateString('fa-IR') : '—';
    return `
    <tr>
      <td><strong>${u.name || '—'}</strong></td>
      <td style="font-family:monospace; font-size:11px; color:var(--text-2);">${uuid.substr(0,8)}...${uuid.substr(-4)}</td>
      <td>${usedGB} / ${quotaGB || '∞'} GB
        <div class="progress"><div class="progress-bar" style="width:${pct}%; ${pct>80?'background:var(--warn);':''}"></div></div>
      </td>
      <td>${expiry}</td>
      <td>${status}</td>
      <td>
        <button class="btn btn-sm" onclick="copyLink('${uuid}')">${ICONS.copy} لینک</button>
        <button class="btn btn-sm" onclick="toggleUser('${uuid}')">${u.enabled ? 'غیرفعال' : 'فعال'}</button>
        <button class="btn btn-sm btn-danger" onclick="deleteUser('${uuid}')">${ICONS.trash}</button>
      </td>
    </tr>`;
  }).join('');

  const nav = `
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-logo">${ICONS.telegram}</div>
      <div><div class="brand-name">MCoders</div><div class="brand-sub">Telegram Proxy</div></div>
    </div>
    <nav class="nav">
      <a href="/" class="nav-item">${ICONS.dashboard} داشبورد</a>
      <a href="/users" class="nav-item active">${ICONS.users} کاربران</a>
      <a href="/config" class="nav-item">${ICONS.config} کانفیگ‌ها</a>
      <a href="/stats" class="nav-item">${ICONS.stats} آمار</a>
      <a href="/settings" class="nav-item">${ICONS.settings} تنظیمات</a>
    </nav>
    <div style="position:absolute; bottom:24px; right:16px; left:16px;">
      <a href="${API_PREFIX}/logout" class="nav-item">${ICONS.logout} خروج</a>
    </div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div>
        <h1 class="page-title">کاربران</h1>
        <div class="page-sub">مدیریت کاربران پروکسی</div>
      </div>
      <div class="topbar-actions">
        <button class="btn btn-primary" onclick="document.getElementById('add-user').style.display='block'">
          ${ICONS.plus} کاربر جدید
        </button>
      </div>
    </div>

    <div class="card" id="add-user" style="display:none;">
      <div class="card-header">
        <div class="card-title">${ICONS.plus} افزودن کاربر</div>
        <button class="btn btn-sm" onclick="this.parentElement.parentElement.style.display='none'">بستن</button>
      </div>
      <form method="POST" action="${API_PREFIX}/users/add">
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
          <div class="form-row">
            <label>نام</label>
            <input type="text" name="name" class="input" placeholder="مثلاً: ali" required>
          </div>
          <div class="form-row">
            <label>سهمیه (GB)</label>
            <input type="number" name="quotaGB" class="input" value="${DEFAULT_QUOTA_GB}" min="0">
          </div>
          <div class="form-row">
            <label>انقضا (روز)</label>
            <input type="number" name="expiryDays" class="input" value="30" min="0">
          </div>
        </div>
        <button type="submit" class="btn btn-primary">${ICONS.plus} افزودن</button>
      </form>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.users} لیست کاربران</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>نام</th>
              <th>UUID</th>
              <th>مصرف</th>
              <th>انقضا</th>
              <th>وضعیت</th>
              <th>عملیات</th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:32px;">هنوز کاربری اضافه نشده. روی «کاربر جدید» بزنید.</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  </main>
</div>
<script>
  async function copyLink(uuid) {
    const r = await fetch('${API_PREFIX}/users/' + uuid + '/link').then(r=>r.text());
    navigator.clipboard.writeText(r).then(()=>{
      alert('لینک کپی شد: ' + r);
    });
  }
  async function toggleUser(uuid) {
    if (!confirm('تغییر وضعیت کاربر؟')) return;
    await fetch('${API_PREFIX}/users/' + uuid + '/toggle', {method:'POST'});
    location.reload();
  }
  async function deleteUser(uuid) {
    if (!confirm('حذف کاربر؟ این عمل قابل بازگشت نیست.')) return;
    await fetch('${API_PREFIX}/users/' + uuid + '/delete', {method:'POST'});
    location.reload();
  }
</script>`;
  return renderShell('کاربران', nav, req, currentTheme);
}

// ─── Config page ─────────────────────────────────────────────────────────────
function renderConfig(host, users, theme, req) {
  const currentTheme = parseCookies(req.headers.get('Cookie'))['mcoders_theme'] === 'light' ? 'light' : 'dark';
  const userEntries = Object.entries(users);
  const firstUser = userEntries[0];
  const uuid = firstUser ? firstUser[0] : 'no-user-yet';
  const userName = firstUser ? firstUser[1].name : 'default';

  const vlessLink = genVlessLink(uuid, host, PROXY_PATH, `MCoders-${userName}`);
  const subUrl = `https://${host}/${SUB_PATH}/${uuid}`;
  const clashUrl = `https://${host}/clash/${uuid}`;
  const singboxUrl = `https://${host}/singbox/${uuid}`;

  const nav = `
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-logo">${ICONS.telegram}</div>
      <div><div class="brand-name">MCoders</div><div class="brand-sub">Telegram Proxy</div></div>
    </div>
    <nav class="nav">
      <a href="/" class="nav-item">${ICONS.dashboard} داشبورد</a>
      <a href="/users" class="nav-item">${ICONS.users} کاربران</a>
      <a href="/config" class="nav-item active">${ICONS.config} کانفیگ‌ها</a>
      <a href="/stats" class="nav-item">${ICONS.stats} آمار</a>
      <a href="/settings" class="nav-item">${ICONS.settings} تنظیمات</a>
    </nav>
    <div style="position:absolute; bottom:24px; right:16px; left:16px;">
      <a href="${API_PREFIX}/logout" class="nav-item">${ICONS.logout} خروج</a>
    </div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div>
        <h1 class="page-title">کانفیگ‌ها</h1>
        <div class="page-sub">لینک‌های اتصال برای کلاینت‌های V2Ray</div>
      </div>
    </div>

    ${!firstUser ? `
      <div class="notice notice-warn">${ICONS.alert}<span>ابتدا از صفحه <a href="/users">کاربران</a> یه کاربر اضافه کنید.</span></div>
    ` : ''}

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.config} کانفیگ‌ها برای کاربر: <strong style="color:var(--accent);">${userName}</strong></div>
      </div>
      <div class="tabs">
        <button class="tab active" onclick="showTab(event,'vless')">VLESS</button>
        <button class="tab" onclick="showTab(event,'sub')">Subscription</button>
        <button class="tab" onclick="showTab(event,'clash')">Clash</button>
        <button class="tab" onclick="showTab(event,'singbox')">sing-box</button>
        <button class="tab" onclick="showTab(event,'qr')">QR</button>
      </div>

      <div id="vless" class="tab-content active">
        <p style="color:var(--text-2); font-size:13px; margin-bottom:8px;">در V2RayNG/Nekobox روی «+» بزنید و این لینک رو کپی کنید:</p>
        <div class="code-box" id="vless-link">${vlessLink}<button class="copy" onclick="copyText('vless-link', this)">کپی</button></div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <a href="${vlessLink}" class="btn btn-primary">${ICONS.zap} باز در اپ</a>
          <button class="btn" onclick="copyText('vless-link', this)">${ICONS.copy} کپی</button>
        </div>
      </div>

      <div id="sub" class="tab-content">
        <p style="color:var(--text-2); font-size:13px; margin-bottom:8px;">لینک اشتراک (auto-update) — در V2RayNG به صورت Subscription اضافه کنید:</p>
        <div class="code-box" id="sub-link">${subUrl}<button class="copy" onclick="copyText('sub-link', this)">کپی</button></div>
        <button class="btn" onclick="copyText('sub-link', this)">${ICONS.copy} کپی</button>
      </div>

      <div id="clash" class="tab-content">
        <p style="color:var(--text-2); font-size:13px; margin-bottom:8px;">کانفیگ Clash/Mihomo با routing تلگرام (فقط ترافیک تلگرام از پروکسی):</p>
        <div class="code-box" id="clash-link">${clashUrl}<button class="copy" onclick="copyText('clash-link', this)">کپی</button></div>
        <a href="${clashUrl}" class="btn btn-primary" target="_blank">${ICONS.download} دانلود</a>
      </div>

      <div id="singbox" class="tab-content">
        <p style="color:var(--text-2); font-size:13px; margin-bottom:8px;">کانفیگ sing-box با routing تلگرام برای Nekobox/Karing:</p>
        <div class="code-box" id="sb-link">${singboxUrl}<button class="copy" onclick="copyText('sb-link', this)">کپی</button></div>
        <a href="${singboxUrl}" class="btn btn-primary" target="_blank">${ICONS.download} دانلود</a>
      </div>

      <div id="qr" class="tab-content">
        <p style="color:var(--text-2); font-size:13px; margin-bottom:8px;">QR کد VLESS برای اسکن در V2RayNG:</p>
        <div class="qr-wrap" id="qr-container"><div id="qrcode"></div></div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.shield} راهنمای استفاده</div>
      </div>
      <div style="color:var(--text-2); font-size:13px; line-height:2;">
        <p><strong style="color:var(--text);">📱 اندروید (V2RayNG):</strong></p>
        <ol style="padding-right:20px; margin:8px 0 16px;">
          <li>V2RayNG رو نصب کنید</li>
          <li>روی <code style="background:var(--bg-3); padding:2px 6px; border-radius:4px; color:var(--accent);">+</code> بزنید</li>
          <li><code style="background:var(--bg-3); padding:2px 6px; border-radius:4px; color:var(--accent);">Import from clipboard</code> یا <code style="background:var(--bg-3); padding:2px 6px; border-radius:4px; color:var(--accent);">Scan QR</code></li>
          <li>دکمه اتصال (V) رو بزنید</li>
          <li>تلگرام رو باز کنید — کار می‌کنه!</li>
        </ol>
        <p><strong style="color:var(--text);">💻 ویندوز (Nekobox):</strong></p>
        <ol style="padding-right:20px; margin:8px 0 16px;">
          <li>Nekobox رو نصب کنید</li>
          <li><code style="background:var(--bg-3); padding:2px 6px; border-radius:4px; color:var(--accent);">Server → Import from clipboard</code></li>
          <li>متصل بشید</li>
        </ol>
        <p><strong style="color:var(--text);">🍎 iOS (Streisand):</strong></p>
        <ol style="padding-right:20px; margin:8px 0;">
          <li>Streisand رو نصب کنید</li>
          <li><code style="background:var(--bg-3); padding:2px 6px; border-radius:4px; color:var(--accent);">+ → Add from Clipboard</code></li>
          <li>متصل بشید</li>
        </ol>
      </div>
    </div>
  </main>
</div>
<script>
  function showTab(e, id) {
    document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c=>c.classList.remove('active'));
    e.currentTarget.classList.add('active');
    document.getElementById(id).classList.add('active');
    if (id === 'qr') generateQR();
  }
  function copyText(id, btn) {
    const el = document.getElementById(id);
    const text = el.textContent.trim().replace('کپی','').trim();
    navigator.clipboard.writeText(text).then(()=>{
      const o = btn.textContent; btn.textContent='✓';
      setTimeout(()=>btn.textContent=o, 1500);
    });
  }
  function generateQR() {
    const link = ${JSON.stringify(vlessLink)};
    const c = document.getElementById('qrcode');
    c.innerHTML = '';
    if (typeof QRCode === 'undefined') {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js';
      s.onload = () => new QRCode(c, {text:link, width:240, height:240, correctLevel:QRCode.CorrectLevel.M});
      document.body.appendChild(s);
    } else {
      new QRCode(c, {text:link, width:240, height:240, correctLevel:QRCode.CorrectLevel.M});
    }
  }
</script>`;
  return renderShell('کانفیگ‌ها', nav, req, currentTheme);
}

// ─── Stats page ──────────────────────────────────────────────────────────────
function renderStats(host, users, stats, theme, req) {
  const currentTheme = parseCookies(req.headers.get('Cookie'))['mcoders_theme'] === 'light' ? 'light' : 'dark';
  const totalGB = (stats.totalBytes / 1024 / 1024 / 1024).toFixed(3);
  const totalMB = (stats.totalBytes / 1024 / 1024).toFixed(0);
  const lastReset = new Date(stats.lastReset || Date.now()).toLocaleString('fa-IR');

  const userRows = Object.entries(users)
    .sort((a, b) => (b[1].usedBytes || 0) - (a[1].usedBytes || 0))
    .map(([uuid, u]) => {
      const usedGB = ((u.usedBytes || 0) / 1024 / 1024 / 1024).toFixed(3);
      const usedMB = ((u.usedBytes || 0) / 1024 / 1024).toFixed(0);
      return `
      <tr>
        <td><strong>${u.name || '—'}</strong></td>
        <td style="font-family:monospace;">${usedGB} GB</td>
        <td style="color:var(--text-2); font-size:12px;">${usedMB} MB</td>
      </tr>`;
    }).join('');

  const nav = `
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-logo">${ICONS.telegram}</div>
      <div><div class="brand-name">MCoders</div><div class="brand-sub">Telegram Proxy</div></div>
    </div>
    <nav class="nav">
      <a href="/" class="nav-item">${ICONS.dashboard} داشبورد</a>
      <a href="/users" class="nav-item">${ICONS.users} کاربران</a>
      <a href="/config" class="nav-item">${ICONS.config} کانفیگ‌ها</a>
      <a href="/stats" class="nav-item active">${ICONS.stats} آمار</a>
      <a href="/settings" class="nav-item">${ICONS.settings} تنظیمات</a>
    </nav>
    <div style="position:absolute; bottom:24px; right:16px; left:16px;">
      <a href="${API_PREFIX}/logout" class="nav-item">${ICONS.logout} خروج</a>
    </div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div>
        <h1 class="page-title">آمار</h1>
        <div class="page-sub">آمار مصرف ترافیک</div>
      </div>
      <div class="topbar-actions">
        <form method="POST" action="${API_PREFIX}/stats/reset" style="display:inline;">
          <button type="submit" class="btn">${ICONS.trash} ریست آمار</button>
        </form>
      </div>
    </div>

    <div class="stats-grid">
      <div class="stat">
        <div class="stat-label">${ICONS.globe} کل ترافیک</div>
        <div class="stat-value">${totalGB} <span style="font-size:14px; color:var(--text-2);">GB</span></div>
        <div class="stat-sub">${totalMB} MB</div>
      </div>
      <div class="stat">
        <div class="stat-label">${ICONS.stats} کل اتصال‌ها</div>
        <div class="stat-value">${stats.totalConns || 0}</div>
        <div class="stat-sub">نشست‌ها</div>
      </div>
      <div class="stat">
        <div class="stat-label">${ICONS.shield} آخرین ریست</div>
        <div class="stat-value" style="font-size:13px; font-family:inherit;">${lastReset}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.users} مصرف به تفکیک کاربر</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>کاربر</th><th>مصرف</th><th>جزئیات</th></tr>
          </thead>
          <tbody>
            ${userRows || `<tr><td colspan="3" style="text-align:center; color:var(--text-3); padding:24px;">داده‌ای موجود نیست</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  </main>
</div>`;
  return renderShell('آمار', nav, req, currentTheme);
}

// ─── Settings page ───────────────────────────────────────────────────────────
function renderSettings(host, env, theme, req) {
  const currentTheme = parseCookies(req.headers.get('Cookie'))['mcoders_theme'] === 'light' ? 'light' : 'dark';
  const nav = `
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-logo">${ICONS.telegram}</div>
      <div><div class="brand-name">MCoders</div><div class="brand-sub">Telegram Proxy</div></div>
    </div>
    <nav class="nav">
      <a href="/" class="nav-item">${ICONS.dashboard} داشبورد</a>
      <a href="/users" class="nav-item">${ICONS.users} کاربران</a>
      <a href="/config" class="nav-item">${ICONS.config} کانفیگ‌ها</a>
      <a href="/stats" class="nav-item">${ICONS.stats} آمار</a>
      <a href="/settings" class="nav-item active">${ICONS.settings} تنظیمات</a>
    </nav>
    <div style="position:absolute; bottom:24px; right:16px; left:16px;">
      <a href="${API_PREFIX}/logout" class="nav-item">${ICONS.logout} خروج</a>
    </div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div>
        <h1 class="page-title">تنظیمات</h1>
        <div class="page-sub">پیکربندی پروکسی</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.lock} تغییر رمز مدیریت</div>
      </div>
      <form method="POST" action="${API_PREFIX}/password">
        <div class="form-row">
          <label>رمز فعلی</label>
          <input type="password" name="old" class="input" required>
        </div>
        <div class="form-row">
          <label>رمز جدید</label>
          <input type="password" name="new" class="input" required minlength="6">
        </div>
        <div class="form-row">
          <label>تکرار رمز جدید</label>
          <input type="password" name="new2" class="input" required minlength="6">
        </div>
        <button type="submit" class="btn btn-primary">${ICONS.check} ذخیره</button>
      </form>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.shield} اطلاعات سیستم</div>
      </div>
      <div style="font-size:13px; color:var(--text-2); line-height:2;">
        <div><strong style="color:var(--text);">نسخه:</strong> ${VERSION}</div>
        <div><strong style="color:var(--text);">برند:</strong> ${BRAND}</div>
        <div><strong style="color:var(--text);">پروتکل:</strong> VLESS over WebSocket + TLS 1.3</div>
        <div><strong style="color:var(--text);">شبکه:</strong> Cloudflare Workers (Edge)</div>
        <div><strong style="color:var(--text);">ذخیره‌سازی:</strong> Cloudflare KV</div>
        <div><strong style="color:var(--text);">میزان:</strong> ${host}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">${ICONS.alert} درباره</div>
      </div>
      <div style="font-size:13px; color:var(--text-2); line-height:2;">
        <p>این پروژه یه پروکسی VLESS روی Cloudflare Workers هست که برای دسترسی به تلگرام طراحی شده.</p>
        <p style="margin-top:12px;"><strong style="color:var(--text);">هیچ لاگی از ترافیک ذخیره نمی‌شه.</strong> فقط آمار مصرف (به صورت عددی) برای مدیریت quota نگه داشته می‌شه.</p>
        <p style="margin-top:12px;"><strong style="color:var(--text);">نکته فنی:</strong> به دلیل محدودیت Cloudflare Workers (فقط HTTP/WebSocket)، پروکسی MTProto واقعی (<code style="background:var(--bg-3); padding:2px 6px; border-radius:4px; color:var(--accent);">tg://proxy</code>) قابل اجرا نیست. به جای آن از VLESS با routing تلگرام استفاده می‌شه که کلاینت‌های V2Ray ازش استفاده می‌کنن.</p>
      </div>
    </div>
  </main>
</div>`;
  return renderShell('تنظیمات', nav, req, currentTheme);
}

// ─── API handlers ────────────────────────────────────────────────────────────
async function handleApi(request, env, ctx, path) {
  const method = request.method;

  // ─── Setup ───
  if (path === '/setup' && method === 'POST') {
    const cfg = await loadConfig(env);
    if (cfg.setupDone) return redirect('/');
    const form = await request.formData();
    const p1 = form.get('password');
    const p2 = form.get('password2');
    if (!p1 || p1.length < 6) return redirect('/?err=short');
    if (p1 !== p2) return redirect('/?err=mismatch');
    const hash = await sha256hex(p1);
    cfg.adminPassHash = hash;
    cfg.setupDone = true;
    await saveConfig(env, cfg);

    // Create default user
    const users = await loadUsers(env);
    const defaultUuid = crypto.randomUUID();
    users[defaultUuid] = {
      name: 'admin',
      quotaGB: 0,  // unlimited
      usedBytes: 0,
      expiryTs: 0,
      enabled: true,
      createdAt: Date.now()
    };
    await saveUsers(env, users);

    const token = await createSession(env);
    return redirect('/', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_MS/1000}`);
  }

  // ─── Login ───
  if (path === '/login' && method === 'POST') {
    const form = await request.formData();
    const password = form.get('password');
    const cfg = await loadConfig(env);
    if (!cfg.setupDone) return redirect('/');
    const hash = await sha256hex(password || '');
    if (!safeEqual(hash, cfg.adminPassHash || '')) {
      return redirect('/?err=wrong');
    }
    const token = await createSession(env);
    return redirect('/', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_MS/1000}`);
  }

  // ─── Logout ───
  if (path === '/logout') {
    const cookies = parseCookies(request.headers.get('Cookie'));
    const token = cookies[SESSION_COOKIE];
    if (token) await destroySession(env, token);
    return redirect('/', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; Max-Age=0`);
  }

  // ─── Auth check for the rest ───
  const cookies = parseCookies(request.headers.get('Cookie'));
  const token = cookies[SESSION_COOKIE];
  const valid = await validateSession(env, token);
  if (!valid) return redirect('/');

  // ─── Users: add ───
  if (path === '/users/add' && method === 'POST') {
    const form = await request.formData();
    const name = form.get('name');
    const quotaGB = parseInt(form.get('quotaGB') || '0', 10);
    const expiryDays = parseInt(form.get('expiryDays') || '0', 10);
    const users = await loadUsers(env);
    const newUuid = crypto.randomUUID();
    users[newUuid] = {
      name: name || 'user',
      quotaGB: isNaN(quotaGB) ? 0 : quotaGB,
      usedBytes: 0,
      expiryTs: expiryDays > 0 ? Date.now() + expiryDays * 24 * 60 * 60 * 1000 : 0,
      enabled: true,
      createdAt: Date.now()
    };
    await saveUsers(env, users);
    return redirect('/users');
  }

  // ─── Users: toggle ───
  const toggleMatch = path.match(/^\/users\/([^/]+)\/toggle$/);
  if (toggleMatch && method === 'POST') {
    const uuid = toggleMatch[1];
    const users = await loadUsers(env);
    if (users[uuid]) {
      users[uuid].enabled = !users[uuid].enabled;
      await saveUsers(env, users);
    }
    return redirect('/users');
  }

  // ─── Users: delete ───
  const delMatch = path.match(/^\/users\/([^/]+)\/delete$/);
  if (delMatch && method === 'POST') {
    const uuid = delMatch[1];
    const users = await loadUsers(env);
    delete users[uuid];
    await saveUsers(env, users);
    return redirect('/users');
  }

  // ─── Users: get link ───
  const linkMatch = path.match(/^\/users\/([^/]+)\/link$/);
  if (linkMatch && method === 'GET') {
    const uuid = linkMatch[1];
    const users = await loadUsers(env);
    if (!users[uuid]) return textResponse('not found', 404);
    const host = new URL(request.url).hostname;
    const link = genVlessLink(uuid, host, PROXY_PATH, `MCoders-${users[uuid].name}`);
    return textResponse(link);
  }

  // ─── Stats: reset ───
  if (path === '/stats/reset' && method === 'POST') {
    await saveStats(env, { totalBytes: 0, totalConns: 0, lastReset: Date.now() });
    const users = await loadUsers(env);
    for (const u of Object.keys(users)) users[u].usedBytes = 0;
    await saveUsers(env, users);
    return redirect('/stats');
  }

  // ─── Password change ───
  if (path === '/password' && method === 'POST') {
    const form = await request.formData();
    const old = form.get('old');
    const ne = form.get('new');
    const ne2 = form.get('new2');
    const cfg = await loadConfig(env);
    const oldHash = await sha256hex(old || '');
    if (!safeEqual(oldHash, cfg.adminPassHash || '')) return redirect('/settings?err=old');
    if (!ne || ne.length < 6) return redirect('/settings?err=short');
    if (ne !== ne2) return redirect('/settings?err=mismatch');
    cfg.adminPassHash = await sha256hex(ne);
    await saveConfig(env, cfg);
    return redirect('/settings?ok=1');
  }

  return new Response('Not Found', { status: 404 });
}

// ─── Main fetch handler ──────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = url.hostname;
    const path = url.pathname;

    // ─── Health ───
    if (path === '/health' || path === '/ping') {
      return textResponse('OK');
    }

    // ─── WebSocket upgrade (VLESS proxy) ───
    if (request.headers.get('Upgrade') === 'websocket') {
      return handleWsUpgrade(request, env, ctx);
    }

    // ─── API ───
    if (path.startsWith(API_PREFIX)) {
      return handleApi(request, env, ctx, path.slice(API_PREFIX.length));
    }

    // ─── Subscription (per-user) ───
    const subMatch = path.match(/^\/sub\/([^/]+)$/);
    if (subMatch) {
      const uuid = subMatch[1];
      const users = await loadUsers(env);
      if (!users[uuid]) return new Response('Not Found', { status: 404 });
      const user = users[uuid];
      if (!user.enabled) return new Response('disabled', { status: 403 });
      const link = genVlessLink(uuid, host, PROXY_PATH, `MCoders-${user.name}`);
      const sub = b64encode(link);
      return textResponse(sub, 'text/plain; charset=utf-8');
    }

    // ─── Clash config (per-user) ───
    const clashMatch = path.match(/^\/clash\/([^/]+)$/);
    if (clashMatch) {
      const uuid = clashMatch[1];
      const users = await loadUsers(env);
      if (!users[uuid]) return new Response('Not Found', { status: 404 });
      const cfg = genClash(uuid, host, PROXY_PATH, `MCoders-${users[uuid].name}`);
      return textResponse(cfg, 'text/yaml; charset=utf-8');
    }

    // ─── sing-box config (per-user) ───
    const sbMatch = path.match(/^\/singbox\/([^/]+)$/);
    if (sbMatch) {
      const uuid = sbMatch[1];
      const users = await loadUsers(env);
      if (!users[uuid]) return new Response('Not Found', { status: 404 });
      const cfg = genSingbox(uuid, host, PROXY_PATH, `mcoders-${users[uuid].name}`);
      return textResponse(cfg, 'application/json; charset=utf-8');
    }

    // ─── Auth-gated dashboard pages ───
    const cfg = await loadConfig(env);
    if (!cfg.setupDone) {
      return htmlResponse(renderSetup(host));
    }

    const cookies = parseCookies(request.headers.get('Cookie'));
    const token = cookies[SESSION_COOKIE];
    const loggedIn = await validateSession(env, token);

    if (!loggedIn) {
      const err = url.searchParams.get('err');
      return htmlResponse(renderLogin(host, err === 'wrong' ? 'رمز اشتباه است' : null));
    }

    // ─── Pages ───
    if (path === '/' || path === '/index.html') {
      const users = await loadUsers(env);
      const stats = await loadStats(env);
      return htmlResponse(renderDashboard(host, users, stats, null, request));
    }
    if (path === '/users') {
      const users = await loadUsers(env);
      return htmlResponse(renderUsers(host, users, null, request));
    }
    if (path === '/config') {
      const users = await loadUsers(env);
      return htmlResponse(renderConfig(host, users, null, request));
    }
    if (path === '/stats') {
      const users = await loadUsers(env);
      const stats = await loadStats(env);
      return htmlResponse(renderStats(host, users, stats, null, request));
    }
    if (path === '/settings') {
      return htmlResponse(renderSettings(host, env, null, request));
    }

    return new Response('Not Found', { status: 404 });
  }
};
