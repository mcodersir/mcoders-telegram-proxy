// Test that the OBFUSCATED worker still works correctly
const worker = await import('./worker.obf.js');
const mod = worker.default;

console.log('🔐 MCoders Telegram Proxy — Obfuscated Worker Tests');
console.log('====================================================\n');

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
assert('Obfuscated health returns OK', t === 'OK');

// Setup page
r = await mod.fetch(new Request('https://mcoders.test/'), fakeEnv, fakeCtx);
let html = await r.text();
assert('Setup page renders', html.includes('راه‌اندازی'));

// KV mock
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
assert('Setup redirects', r.status === 302);

// Login
const loginForm = new FormData();
loginForm.append('password', 'testpass123');
r = await mod.fetch(new Request('https://mcoders.test/api/login', {
    method: 'POST',
    body: loginForm
}), mockEnv, fakeCtx);
const setCookie = r.headers.get('Set-Cookie');
const tokenMatch = setCookie?.match(/mcoders_sess=([^;]+)/);
const token = tokenMatch ? tokenMatch[1] : null;
assert('Login succeeds', !!token);

// Dashboard
r = await mod.fetch(new Request('https://mcoders.test/', {
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
html = await r.text();
assert('Dashboard renders', html.includes('داشبورد'));
assert('MCoders branding present', html.includes('MCoders'));
assert('Vazirmatn font loaded', html.includes('Vazirmatn'));
assert('Theme system works', html.includes('data-theme'));

// Get default user UUID
const users = JSON.parse(kvStore['users']);
const defaultUuid = Object.keys(users)[0];

// Subscription
r = await mod.fetch(new Request(`https://mcoders.test/sub/${defaultUuid}`), mockEnv, fakeCtx);
t = await r.text();
const decoded = atob(t);
assert('Subscription works', decoded.startsWith('vless://'));
assert('VLESS link has UUID', decoded.includes(defaultUuid));

// Clash
r = await mod.fetch(new Request(`https://mcoders.test/clash/${defaultUuid}`), mockEnv, fakeCtx);
t = await r.text();
const clash = JSON.parse(t);
assert('Clash config works', clash.proxies?.[0]?.type === 'vless');
assert('Clash has Telegram routing', clash.rules.some(r => r.includes('91.108')));

// sing-box
r = await mod.fetch(new Request(`https://mcoders.test/singbox/${defaultUuid}`), mockEnv, fakeCtx);
t = await r.text();
const sb = JSON.parse(t);
assert('sing-box config works', sb.outbounds?.[0]?.type === 'vless');
assert('sing-box has Telegram routing', sb.route?.rules?.[0]?.ip_cidr?.includes('91.108.4.0/22'));

// Add user
const addUserForm = new FormData();
addUserForm.append('name', 'obftest');
addUserForm.append('quotaGB', '5');
addUserForm.append('expiryDays', '3');
r = await mod.fetch(new Request('https://mcoders.test/api/users/add', {
    method: 'POST',
    body: addUserForm,
    headers: { Cookie: `mcoders_sess=${token}` }
}), mockEnv, fakeCtx);
assert('Add user works', r.status === 302);

const users2 = JSON.parse(kvStore['users']);
assert('New user added', Object.keys(users2).length === 2);

// Verify obfuscation actually happened (code should NOT be readable)
const fs = await import('node:fs');
const obfCode = fs.readFileSync('./worker.obf.js', 'utf8');
assert('Code is obfuscated (no readable function names)', !obfCode.includes('renderDashboard'));
assert('Code has string array', obfCode.includes('_0x') || obfCode.includes('atob'));
assert('Code has hex identifiers', /_0x[0-9a-f]+/.test(obfCode));

console.log('\n====================================================');
console.log(`📊 Results: ${pass} passed, ${fail} failed`);
console.log('====================================================');
process.exit(fail > 0 ? 1 : 0);
