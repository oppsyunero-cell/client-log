// Encrypted cloud backup. Part 1 checks which copies are kept. Part 2 runs against a local server:
//   npx wrangler dev --port 8787      (in another window)
//   node test/vault.test.mjs http://localhost:8787
import { expired, DAY, KEEP_DAYS, KEEP_NEWEST } from '../src/vault.js';

let failed = 0;
const ok = (name, cond, x = '') => { if (!cond) failed++; console.log(cond ? 'OK  ' : 'FAIL', name, x); };

// ---- which copies are kept ----
const now = Date.UTC(2026, 11, 23, 12);
const rows = []; // newest first: 6 copies a day for 60 days
for (let d = 0; d < 60; d++) for (let k = 0; k < 6; k++) rows.push({ id: 100000 - rows.length, at: now - d * DAY - k * 60000, size: 1000 });
const drop = new Set(expired(rows, now)); const kept = rows.filter((r) => !drop.has(r.id));
ok('newest copy always kept', kept[0].id === rows[0].id);
ok('newest 10 kept', rows.slice(0, KEEP_NEWEST).every((r) => !drop.has(r.id)));
ok('nothing older than 30 days', kept.every((r) => now - r.at <= KEEP_DAYS * DAY));
ok('one per day for 30 days', new Set(kept.map((r) => Math.floor(r.at / DAY))).size === 31, `${kept.length} copies`);
ok('a lone old copy survives (phone lost for a year)', expired([{ id: 1, at: now - 400 * DAY, size: 5 }], now).length === 0);
ok('two old copies: only the newest survives', expired([{ id: 2, at: now - 90 * DAY, size: 5 }, { id: 1, at: now - 95 * DAY, size: 5 }], now).join() === '1');
ok('huge copies: total size is capped', (() => { const big = Array.from({ length: 30 }, (_, i) => ({ id: 30 - i, at: now - i * DAY, size: 6e6 })); const d = expired(big, now); return 30 - d.length === 10; })());

// ---- the real server ----
const base = process.argv[2];
if (base) {
  const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n / 2))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const call = async (action, body, origin = 'http://localhost:8080') => { const r = await fetch(`${base}/vault/${action}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const vault = hex(32); const token = hex(64); const me = { vault, token };
  const b64 = (n, c = 'A') => c.repeat(n - (n % 4));
  ok('health says backup is there', (await (await fetch(`${base}/health`)).json()).backup === true);
  ok('unknown code: no backup', (await call('list', me)).status === 404);
  const s1 = await call('save', { ...me, data: b64(5000), label: 'AAAA' });
  ok('first copy saved', s1.status === 200 && s1.ok, `id ${s1.id}`);
  const s2 = await call('save', { ...me, data: b64(2_500_000, 'B'), label: 'BBBB' });
  ok('a 2.5 MB copy saved', s2.status === 200);
  const l = await call('list', me);
  ok('list: newest first, no data inside', l.versions.map((v) => v.id).join() === `${s2.id},${s1.id}` && !JSON.stringify(l).includes('BBBBBBBB') && l.versions[0].label === 'BBBB');
  ok('big copy comes back exactly', (await call('get', { ...me, id: s2.id })).data === b64(2_500_000, 'B'));
  ok('small copy comes back exactly', (await call('get', { ...me, id: s1.id })).data === b64(5000));
  ok('missing copy: 404', (await call('get', { ...me, id: 999 })).status === 404);
  const bad = { vault, token: hex(64) };
  ok('wrong token cannot list, read, overwrite or delete', (await Promise.all([call('list', bad), call('get', { ...bad, id: 1 }), call('save', { ...bad, data: 'AAAA', label: 'AAAA' }), call('delete', bad)])).every((r) => r.status === 403));
  ok('another website is refused', (await call('list', me, 'https://evil.example')).status === 403);
  ok('bad input refused', (await call('save', { ...me, data: '<script>', label: 'AAAA' })).status === 400 && (await call('list', { vault: '../x', token })).status === 400);
  ok('too large refused', (await call('save', { ...me, data: b64(6_000_004), label: 'AAAA' })).status === 413);
  for (let i = 0; i < 13; i++) await call('save', { ...me, data: b64(400), label: 'CCCC' });
  ok('only the newest 10 of today are kept', (await call('list', me)).versions.length === KEEP_NEWEST, (await call('list', me)).versions.length);
  const others = []; let refused = 0;
  for (let i = 0; i < 12; i++) { const v = { vault: hex(32), token: hex(64) }; const r = await call('save', { ...v, data: 'AAAA', label: 'AAAA' }); if (r.status === 507) refused++; else others.push(v); }
  ok('strangers cannot fill the storage (10 vaults at most)', others.length === 9 && refused === 3, `${others.length} more, ${refused} refused`);
  ok('delete removes everything', (await call('delete', me)).ok && (await call('list', me)).status === 404);
  ok('and frees its place', (await call('save', { ...me, data: 'AAAA', label: 'AAAA' })).status === 200);
  for (const v of [...others, me]) await call('delete', v);
}
console.log(failed ? `${failed} FAILED` : 'all good'); process.exit(failed ? 1 : 0);
