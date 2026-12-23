// cloud.js — automatic encrypted cloud backup.
//
// One RECOVERY CODE (24 letters and digits) opens everything. It is made on this phone, and three
// things are derived from it, one-way:
//   vault  the address of the backup on the server
//   token  proves to the server that you may use that address
//   key    the encryption key. It never leaves the phone.
// The server only gets encrypted data. Without the code nobody can read it: not the server, not
// Cloudflare, not whoever has the app's source code. That also means a lost code can't be replaced.
//
// The code is kept on this phone (Settings can show it again) and is never put in a backup file.

import { PUSH_URL } from './push-config.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O or U: they look like 1 and 0
const RANDOM_BYTES = 14; // 112 random bits: can't be guessed
const enc = new TextEncoder();

export class CloudError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

// ---------- The recovery code ----------

async function checkByte(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))[0];
}

// "7QK2-M9XD-0RTB-WE4H-J8VN-31CP": 112 random bits + 8 bits that catch typing mistakes.
export async function makeCode(random = crypto.getRandomValues(new Uint8Array(RANDOM_BYTES))) {
  const bytes = new Uint8Array([...random, await checkByte(random)]);
  let bits = 0; let n = 0; let out = '';
  for (const b of bytes) {
    bits = (bits << 8) | b; n += 8;
    while (n >= 5) { out += ALPHABET[(bits >> (n - 5)) & 31]; n -= 5; }
    bits &= (1 << n) - 1;
  }
  return out.match(/.{4}/g).join('-');
}

// Reads a typed or pasted code (any case, with or without dashes and spaces; O = 0, I and L = 1).
// Returns the code written the standard way, or null if it isn't one (or has a typing mistake).
export async function readCode(text) {
  const clean = String(text || '').toUpperCase().replace(/[\s\-–—_.]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (clean.length !== 24 || [...clean].some((c) => !ALPHABET.includes(c))) return null;
  let bits = 0; let n = 0; const bytes = [];
  for (const c of clean) {
    bits = (bits << 5) | ALPHABET.indexOf(c); n += 5;
    if (n >= 8) { bytes.push((bits >> (n - 8)) & 255); n -= 8; }
    bits &= (1 << n) - 1;
  }
  const random = new Uint8Array(bytes.slice(0, RANDOM_BYTES));
  if ((await checkByte(random)) !== bytes[RANDOM_BYTES]) return null;
  return clean.match(/.{4}/g).join('-');
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function keysFor(code) {
  const base = await crypto.subtle.importKey('raw', enc.encode(code.replace(/-/g, '')), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const params = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('liftly-cloud-backup-v1'), info: enc.encode(info) });
  return {
    vault: hex(await crypto.subtle.deriveBits(params('vault'), base, 128)),
    token: hex(await crypto.subtle.deriveBits(params('token'), base, 256)),
    key: await crypto.subtle.deriveKey(params('key'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
  };
}

// ---------- Encrypting (AES-256-GCM, compressed first) ----------

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
function fromB64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

// Sealed = [1 format, 1 compressed?] + 12 random bytes + encrypted data. `kind` ('data' or 'label')
// is sealed in too, so one can't be passed off as the other.
export async function seal(keys, kind, value) {
  let body = enc.encode(JSON.stringify(value));
  const zip = typeof CompressionStream === 'function';
  if (zip) body = await pipe(body, new CompressionStream('gzip'));
  const head = new Uint8Array([1, zip ? 1 : 0]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`${kind}|${keys.vault}|${head.join()}`) }, keys.key, body));
  const out = new Uint8Array(14 + secret.length);
  out.set(head); out.set(iv, 2); out.set(secret, 14);
  return toB64(out);
}

export async function unseal(keys, kind, text) {
  const all = fromB64(text);
  const head = all.subarray(0, 2);
  if (head[0] !== 1) throw new CloudError('format', 'This copy was made by a newer version of the app. Update the app, then try again.');
  let body;
  try {
    body = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(2, 14), additionalData: enc.encode(`${kind}|${keys.vault}|${head.join()}`) }, keys.key, all.subarray(14)));
  } catch { throw new CloudError('damaged', 'This copy is damaged and can’t be opened.'); }
  if (head[1]) body = await pipe(body, new DecompressionStream('gzip'));
  return JSON.parse(new TextDecoder().decode(body));
}

// ---------- Talking to the server ----------

const KEEPALIVE_MAX = 60000; // browsers refuse bigger "finish this while closing" requests

async function call(action, body, { leaving = false } = {}) {
  const text = JSON.stringify(body);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30000);
  let res;
  try {
    res = await fetch(`${PUSH_URL}/vault/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: text, signal: stop.signal,
      keepalive: leaving && text.length < KEEPALIVE_MAX, cache: 'no-store',
    });
  } catch { throw new CloudError('offline', 'No connection to the backup service. Check the internet and try again.'); }
  finally { clearTimeout(timer); }
  if (res.ok) return res.json();
  if (res.status === 404 && action !== 'get') throw new CloudError('none', 'There is no cloud backup for this code.');
  if (res.status === 413) throw new CloudError('large', 'The backup is too large for the cloud service.');
  if (res.status === 507) throw new CloudError('full', 'The backup service is full.');
  throw new CloudError('server', `The backup service said no (${res.status}).`);
}

// Is the service there, and new enough to hold backups?
export async function cloudReady() {
  if (!PUSH_URL) return false;
  try {
    const r = await fetch(`${PUSH_URL}/health`, { cache: 'no-store' });
    return r.ok && (await r.json()).backup === true;
  } catch { throw new CloudError('offline', 'No connection to the backup service. Check the internet and try again.'); }
}

export async function saveCopy(code, backup, device, opts) {
  const keys = await keysFor(code);
  const label = await seal(keys, 'label', { clients: backup.data.clients.length, sessions: backup.data.workouts.length, device });
  const data = await seal(keys, 'data', backup);
  const r = await call('save', { vault: keys.vault, token: keys.token, label, data }, opts);
  return { id: r.id, at: r.at, size: data.length };
}

// Newest first: [{ id, at, size, clients, sessions, device }]
export async function listCopies(code) {
  const keys = await keysFor(code);
  const { versions } = await call('list', { vault: keys.vault, token: keys.token });
  return Promise.all(versions.map(async (v) => {
    let info = {};
    try { info = await unseal(keys, 'label', v.label); } catch { /* shown without details */ }
    return { id: v.id, at: v.at, size: v.size, clients: info.clients ?? null, sessions: info.sessions ?? null, device: info.device || '' };
  }));
}

export async function openCopy(code, id) {
  const keys = await keysFor(code);
  const r = await call('get', { vault: keys.vault, token: keys.token, id });
  return unseal(keys, 'data', r.data);
}

export async function deleteCopies(code) {
  const keys = await keysFor(code);
  try { await call('delete', { vault: keys.vault, token: keys.token }); } catch (err) { if (err.kind !== 'none') throw err; }
}
