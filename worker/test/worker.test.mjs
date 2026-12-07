import worker, { RestPush } from '../src/index.js';
import { decryptPayload, bytesToB64url } from '../src/webpush.js';
// Fake Durable Object storage + namespace
const objects = new Map();
function makeState() { const m = new Map(); let alarm = null;
  return { storage: { put: async (k, v) => m.set(k, v), get: async (k) => m.get(k), delete: async (k) => m.delete(k),
    setAlarm: async (t) => { alarm = t; }, deleteAlarm: async () => { alarm = null; } }, _alarm: () => alarm, _m: m }; }
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const env = { ALLOWED_ORIGINS: 'https://oppsyunero-cell.github.io', VAPID_SUBJECT: 'https://x/', 
  VAPID_PUBLIC_KEY: bytesToB64url(await crypto.subtle.exportKey('raw', kp.publicKey)), VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', kp.privateKey)).d,
  REST: { idFromName: (n) => n, get: (id) => { if (!objects.has(id)) { const st = makeState(); objects.set(id, { st, obj: new RestPush(st, env) }); } const o = objects.get(id); return { fetch: (u, init) => o.obj.fetch(new Request(u, init)) }; } } };
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const auth = crypto.getRandomValues(new Uint8Array(16));
const sub = { endpoint: 'https://web.push.apple.com/abc123', keys: { p256dh: bytesToB64url(await crypto.subtle.exportKey('raw', ua.publicKey)), auth: bytesToB64url(auth) } };
const call = (path, body, origin = 'https://oppsyunero-cell.github.io') => worker.fetch(new Request('https://w' + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env);
const ok = (name, cond, x = '') => console.log(cond ? 'OK  ' : 'FAIL', name, x);
// schedule
let r = await call('/schedule', { subscription: sub, endsAt: Date.now() + 60000, title: 'Rest over', body: 'Next set · Squat' });
ok('schedule accepted', r.status === 200);
const [only] = [...objects.values()];
ok('alarm set ~60s ahead', Math.abs(only.st._alarm() - Date.now() - 60000) < 2000);
// cancel
r = await call('/cancel', { endpoint: sub.endpoint }); ok('cancel accepted', r.status === 200);
ok('cancel clears alarm and job', only.st._alarm() === null && !only.st._m.has('job'));
// reject other origins / bad input
ok('other website refused', (await call('/schedule', { subscription: sub, endsAt: Date.now() + 1000 }, 'https://evil.example')).status === 403);
ok('non-push endpoint refused', (await call('/schedule', { subscription: { ...sub, endpoint: 'https://evil.example/x' }, endsAt: Date.now() + 1000 })).status === 400);
ok('2-hour rest refused', (await call('/schedule', { subscription: sub, endsAt: Date.now() + 7200e3 })).status === 400);
// alarm fires → push sent (mock fetch to Apple)
await call('/schedule', { subscription: sub, endsAt: Date.now() - 100, title: 'Rest over', body: 'Next set · Squat' });
let sent = null; const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => { sent = { url, init }; return new Response(null, { status: 201 }); };
await only.obj.alarm(); globalThis.fetch = realFetch;
ok('push sent to the phone\'s address', sent && sent.url === sub.endpoint);
ok('headers', sent && sent.init.headers['Content-Encoding'] === 'aes128gcm' && /^vapid t=/.test(sent.init.headers.Authorization) && sent.init.headers.Urgency === 'high');
const text = await decryptPayload(new Uint8Array(sent.init.body), ua, auth);
ok('phone can read it', JSON.parse(text).body === 'Next set · Squat', text);
ok('job deleted after sending', !only.st._m.has('job'));
r = await worker.fetch(new Request('https://w/health'), env); ok('health', (await r.json()).ready === true);
