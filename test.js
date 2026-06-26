// Test that the worker loads and basic endpoints work
const worker = await import('./worker.js');
const mod = worker.default;

console.log('✈️  MCoders Telegram Proxy — Quick Tests');
console.log('=========================================\n');

let pass = 0, fail = 0;
function assert(name, cond, extra='') {
    if (cond) { console.log(`✅ ${name}`); pass++; }
    else { console.log(`❌ ${name} ${extra}`); fail++; }
}

const fakeEnv = { KV: null };
const fakeCtx = { executionCtx: { waitUntil: (p) => { try { p.catch(()=>{}); } catch(e){} } } };

// Health
let r = await mod.fetch(new Request('https://mcoders.test/health'), fakeEnv, fakeCtx);
let t = await r.text();
assert('Health returns OK', t === 'OK', `(got ${t})`);

// Setup page (no config yet)
r = await mod.fetch(new Request('https://mcoders.test/'), fakeEnv, fakeCtx);
let html = await r.text();
assert('Root returns setup page when not configured',
    html.includes('راه‌اندازی اولیه') && html.includes('password'),
    `(got ${html.substr(0,200)})`);

// Setup with KV mock
const kvStore = {};
const mockEnv = {
    KV: {
        get: async (k, type) => {
            const v = kvStore[k];
            if (!v) return null;
            return type === 'json' ? JSON.parse(v) : v;
        },
        put: async (k, v) => { kvStore[k] = v; }
    }
};

// Setup
const formData = new FormData();
formData.append('password', 'testpass123');
formData.append('password2', 'testpass123');
r = await mod.fetch(new Request('https://mcoders.test/api/setup', {
    method: 'POST',
    body: formData
}), mockEnv, fakeCtx);
assert('Setup redirects', r.status === 302, `(got ${r.status})`);

// Verify config saved
assert('Config saved in KV', !!kvStore['config']);
const cfg = JSON.parse(kvStore['config']);
assert('Config has adminPassHash', !!cfg.adminPassHash);
assert('Config setupDone is true', cfg.setupDone === true);

// Verify default user created
assert('Users saved in KV', !!kvStore['users']);
const users = JSON.parse(kvStore['users']);
const userUuids = Object.keys(users);
assert('Default user created', userUuids.length === 1);
assert('Default user is admin', users[userUuids[0]].name === 'admin');

// Now try to access dashboard (should show login page when not authenticated)
r = await mod.fetch(new Request('https://mcoders.test/'), mockEnv, fakeCtx);
html = await r.text();
assert('Root shows login page when not authenticated', html.includes('ورود به پنل'));

// Login with correct password
const loginForm = new FormData();
loginForm.append('password', 'testpass123');
r = await mod.fetch(new Request('https://mcoders.test/api/login', {
    method: 'POST',
    body: loginForm
}), mockEnv, fakeCtx);
assert('Login redirects', r.status === 302);

const setCookie = r.headers.get('Set-Cookie');
assert('Login sets session cookie', setCookie && setCookie.includes('mcoders_sess='));

// Extract session token
const tokenMatch = setCookie.match(/mcoders_sess=([^;]+)/);
const token = tokenMatch ? tokenMatch[1] : null;
assert('Session token extracted', !!token);

// Access dashboard with session
r = await mod.fetch(new Request('https://mcoders.test/', {
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
html = await r.text();
assert('Dashboard accessible with session', html.includes('داشبورد'));
assert('Dashboard shows MCoders branding', html.includes('MCoders'));
assert('Dashboard has Vazirmatn font', html.includes('Vazirmatn'));
assert('Dashboard has dark/light theme support', html.includes('data-theme'));
assert('Dashboard has SVG icons', html.includes('<svg'));
assert('Dashboard shows total traffic', html.includes('ترافیک') || html.includes('GB'));

// Users page
r = await mod.fetch(new Request('https://mcoders.test/users', {
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
html = await r.text();
assert('Users page accessible', html.includes('کاربران'));
assert('Users page shows admin user', html.includes('admin'));

// Config page
r = await mod.fetch(new Request('https://mcoders.test/config', {
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
html = await r.text();
assert('Config page accessible', html.includes('کانفیگ'));
assert('Config page has VLESS link', html.includes('vless://'));
assert('Config page has tabs', html.includes('VLESS') && html.includes('Clash') && html.includes('sing-box'));

// Stats page
r = await mod.fetch(new Request('https://mcoders.test/stats', {
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
html = await r.text();
assert('Stats page accessible', html.includes('آمار'));

// Settings page
r = await mod.fetch(new Request('https://mcoders.test/settings', {
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
html = await r.text();
assert('Settings page accessible', html.includes('تنظیمات'));

// Add a new user
const addUserForm = new FormData();
addUserForm.append('name', 'testuser');
addUserForm.append('quotaGB', '10');
addUserForm.append('expiryDays', '7');
r = await mod.fetch(new Request('https://mcoders.test/api/users/add', {
    method: 'POST',
    body: addUserForm,
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
assert('Add user redirects', r.status === 302);

const users2 = JSON.parse(kvStore['users']);
assert('New user added', Object.keys(users2).length === 2);
const newUuid = Object.keys(users2).find(u => users2[u].name === 'testuser');
assert('New user has correct name', !!newUuid);
assert('New user has quota', users2[newUuid].quotaGB === 10);
assert('New user has expiry', users2[newUuid].expiryTs > 0);

// Subscription link for new user
r = await mod.fetch(new Request(`https://mcoders.test/sub/${newUuid}`), mockEnv, fakeCtx);
t = await r.text();
assert('Subscription returns base64', t.length > 0 && !t.includes(' '));
const decoded = atob(t);
assert('Decoded sub contains VLESS link', decoded.startsWith('vless://'));
assert('VLESS link has correct UUID', decoded.includes(newUuid));
assert('VLESS link has TLS', decoded.includes('security=tls'));
assert('VLESS link has WS', decoded.includes('type=ws'));

// Clash config
r = await mod.fetch(new Request(`https://mcoders.test/clash/${newUuid}`), mockEnv, fakeCtx);
t = await r.text();
const clash = JSON.parse(t);
assert('Clash config valid JSON', !!clash);
assert('Clash has proxies', Array.isArray(clash.proxies));
assert('Clash first proxy is vless', clash.proxies[0].type === 'vless');
assert('Clash has Telegram CIDR rules', clash.rules.some(r => r.includes('91.108.4.0/22')));
assert('Clash has Telegram domain rules', clash.rules.some(r => r.includes('telegram.org')));
assert('Clash has final MATCH rule', clash.rules.some(r => r.startsWith('MATCH')));

// sing-box config
r = await mod.fetch(new Request(`https://mcoders.test/singbox/${newUuid}`), mockEnv, fakeCtx);
t = await r.text();
const sb = JSON.parse(t);
assert('sing-box config valid JSON', !!sb);
assert('sing-box has outbounds', Array.isArray(sb.outbounds));
assert('sing-box has route rules', Array.isArray(sb.route?.rules));
assert('sing-box has Telegram CIDR', sb.route.rules[0]?.ip_cidr?.includes('91.108.4.0/22'));

console.log('\n=========================================');
console.log(`📊 Results: ${pass} passed, ${fail} failed`);
console.log('=========================================');
process.exit(fail > 0 ? 1 : 0);
