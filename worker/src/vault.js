// Encrypted cloud backup: one Durable Object ("vault") per recovery code.
//
// Vaults live in the same Durable Object class as the rest alerts (RestPush in index.js), under names that
// start with "vault:". That way the service needs no second storage type, and can be updated from
// Cloudflare's website as well as with wrangler. DON'T move them to another class: storage doesn't move along.
//
// The phone encrypts everything BEFORE sending it. This service only ever holds:
//   - the vault's address and a hash of its access token (both made from the recovery code on the phone,
//     one-way: neither can be turned back into the code or the encryption key)
//   - encrypted copies, their size and the time they arrived
// It never sees the recovery code, a name, or a number. Nobody can read a copy without the code,
// including whoever runs this service.
//
// Copies kept: the newest one always; the newest 10 from the last 30 days; and the last one of each
// day for 30 days. Older ones are deleted (also by a daily alarm, so they go even if nothing new arrives).

export const DAY = 24 * 60 * 60 * 1000;
export const KEEP_DAYS = 30;
export const KEEP_NEWEST = 10;
const MAX_DATA = 6_000_000; // characters of base64 in one copy (years of sessions fit in ~200,000)
const MAX_LABEL = 2_000;
const MAX_VAULT = 60_000_000; // characters in one vault, all copies together
const MAX_VAULTS = 10; // this is one trainer's private service, not a public one
const CHUNK = 1_000_000; // a database value may be at most 2 MB

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX = (n) => new RegExp(`^[0-9a-f]{${n}}$`);
const isVault = (v) => typeof v === 'string' && HEX(32).test(v);
const isToken = (t) => typeof t === 'string' && HEX(64).test(t);

async function sha256(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Which copies to delete. rows: [{ id, at, size }], newest first.
export function expired(rows, now) {
  const drop = [];
  const days = new Set();
  let total = 0;
  rows.forEach((r, i) => {
    const day = Math.floor(r.at / DAY);
    const recent = now - r.at <= KEEP_DAYS * DAY;
    const wanted = i === 0 || (recent && (i < KEEP_NEWEST || !days.has(day)));
    if (!wanted || (i > 2 && total + r.size > MAX_VAULT)) { drop.push(r.id); return; }
    days.add(day);
    total += r.size;
  });
  return drop;
}

const vaultStub = (env, name) => env.REST.get(env.REST.idFromName(`vault:${name}`));

// Called by the Worker for POST /vault/save | list | get | delete.
export async function handleVault(action, data, env, reply) {
  if (!['save', 'list', 'get', 'delete'].includes(action)) return reply({ error: 'not found' }, 404);
  if (!isVault(data?.vault) || !isToken(data?.token)) return reply({ error: 'bad request' }, 400);
  if (action === 'save') {
    if (typeof data.data !== 'string' || !B64.test(data.data)) return reply({ error: 'bad data' }, 400);
    if (data.data.length > MAX_DATA) return reply({ error: 'too large' }, 413);
    if (typeof data.label !== 'string' || data.label.length > MAX_LABEL || !B64.test(data.label)) return reply({ error: 'bad label' }, 400);
  }
  if (action === 'get' && !Number.isInteger(data.id)) return reply({ error: 'bad request' }, 400);
  const stub = vaultStub(env, data.vault);
  const res = await stub.fetch(`https://do/vault/${action}`, { method: 'POST', body: JSON.stringify(data) });
  return reply(await res.json(), res.status);
}

const answer = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

// Does the work inside a vault's Durable Object. RestPush passes it every /vault/ request, and its alarm.
export class BackupVault {
  constructor(state, env) { this.state = state; this.env = env; this.sql = state.storage.sql; }

  async fetch(request) {
    const action = new URL(request.url).pathname.slice('/vault/'.length);
    const body = await request.json();
    if (action === 'register' || action === 'unregister') return this.registry(action, body.vault);

    const hash = await sha256(body.token);
    const saved = await this.state.storage.get('token');
    if (saved == null) {
      if (action !== 'save') return answer({ error: 'no backup' }, 404);
      const ok = await vaultStub(this.env, 'registry').fetch('https://do/vault/register', { method: 'POST', body: JSON.stringify({ vault: body.vault }) });
      if (!ok.ok) return answer({ error: 'full' }, 507);
      this.sql.exec('CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, size INTEGER NOT NULL, label TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS chunks (version INTEGER NOT NULL, n INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (version, n))');
      await this.state.storage.put('token', hash);
    } else if (saved !== hash) return answer({ error: 'wrong code' }, 403);

    if (action === 'save') return this.save(body);
    if (action === 'list') return answer({ versions: this.rows().map(({ id, at, size, label }) => ({ id, at, size, label })) });
    if (action === 'get') return this.read(body.id);
    if (action === 'delete') return this.wipe(body.vault);
    return answer({ error: 'not found' }, 404);
  }

  rows() { return this.sql.exec('SELECT id, at, size, label FROM versions ORDER BY id DESC').toArray(); }

  async save({ data, label }) {
    const at = Date.now();
    let id;
    this.state.storage.transactionSync(() => { // all of it, or none of it
      id = this.sql.exec('INSERT INTO versions (at, size, label) VALUES (?, ?, ?) RETURNING id', at, data.length, label).one().id;
      for (let n = 0; n * CHUNK < data.length; n++) {
        this.sql.exec('INSERT INTO chunks (version, n, body) VALUES (?, ?, ?)', id, n, data.slice(n * CHUNK, (n + 1) * CHUNK));
      }
      this.prune(at);
    });
    if ((await this.state.storage.getAlarm()) == null) await this.state.storage.setAlarm(at + DAY);
    return answer({ ok: true, id, at });
  }

  read(id) {
    const v = this.sql.exec('SELECT id, at, size FROM versions WHERE id = ?', id).toArray()[0];
    if (!v) return answer({ error: 'no such copy' }, 404);
    const data = this.sql.exec('SELECT body FROM chunks WHERE version = ? ORDER BY n', id).toArray().map((c) => c.body).join('');
    if (data.length !== v.size) return answer({ error: 'damaged copy' }, 500);
    return answer({ id: v.id, at: v.at, data });
  }

  prune(now) {
    for (const id of expired(this.rows(), now)) {
      this.sql.exec('DELETE FROM chunks WHERE version = ?', id);
      this.sql.exec('DELETE FROM versions WHERE id = ?', id);
    }
  }

  async wipe(vault) {
    await this.state.storage.deleteAlarm();
    await this.state.storage.deleteAll();
    await vaultStub(this.env, 'registry').fetch('https://do/vault/unregister', { method: 'POST', body: JSON.stringify({ vault }) });
    return answer({ ok: true });
  }

  async alarm() {
    if ((await this.state.storage.get('token')) == null) return;
    this.state.storage.transactionSync(() => this.prune(Date.now()));
    if (this.rows().length > 1) await this.state.storage.setAlarm(Date.now() + DAY);
  }

  // The object named "registry" only counts vaults, so strangers can't fill the account's storage.
  async registry(action, vault) {
    const all = (await this.state.storage.get('vaults')) || [];
    if (action === 'unregister') {
      await this.state.storage.put('vaults', all.filter((v) => v !== vault));
      return answer({ ok: true });
    }
    if (all.includes(vault)) return answer({ ok: true });
    if (all.length >= MAX_VAULTS) return answer({ error: 'full' }, 507);
    await this.state.storage.put('vaults', [...all, vault]);
    return answer({ ok: true });
  }
}
