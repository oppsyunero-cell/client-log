// Liftly's small server (Cloudflare Worker): rest alerts (below) and encrypted cloud backup (vault.js).
//
// REST ALERTS: one Durable Object per phone.
// The app calls this when you LEAVE it during a rest:   POST /schedule  { subscription, endsAt, title, body }
// and when you COME BACK (or skip / finish the rest):   POST /cancel    { endpoint }
// At endsAt, the Durable Object's alarm sends one push notification to that phone.
//
// It stores only: the phone's push address (subscription), the end time and the notification
// text ("Rest over", "Next set · Squat"). No client names or workout data. Each phone's entry is
// deleted after the alert is sent or cancelled.
//
// Secrets (wrangler secret put): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY.  Vars (wrangler.toml): ALLOWED_ORIGINS, VAPID_SUBJECT.

import { sendPush } from './webpush.js';
import { handleVault, BackupVault } from './vault.js';

const MAX_DELAY_MS = 30 * 60 * 1000; // a rest longer than 30 minutes isn't scheduled
const PUSH_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(push\.apple\.com|googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;

function cors(origin, allowed) {
  const ok = allowed.split(',').map((s) => s.trim()).includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : 'null',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (data, status, headers) => new Response(JSON.stringify(data), { status, headers: { ...headers, 'Content-Type': 'application/json' } });

async function phoneId(env, endpoint) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
  return env.REST.idFromName([...hash].map((b) => b.toString(16).padStart(2, '0')).join(''));
}

function validSubscription(s) {
  return s && typeof s.endpoint === 'string' && PUSH_HOSTS.test(s.endpoint) && s.endpoint.length < 1000
    && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string'
    && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const headers = cors(origin, env.ALLOWED_ORIGINS || '');
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (url.pathname === '/health') return json({ ok: true, ready: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY), backup: true }, 200, headers);
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, headers);
    if (headers['Access-Control-Allow-Origin'] === 'null') return json({ error: 'origin not allowed' }, 403, headers);

    let data;
    try { data = await request.json(); } catch { return json({ error: 'bad JSON' }, 400, headers); }

    if (url.pathname.startsWith('/vault/')) return handleVault(url.pathname.slice(7), data, env, (body, status = 200) => json(body, status, headers));

    if (url.pathname === '/schedule') {
      const { subscription, endsAt } = data || {};
      const title = String(data?.title || 'Rest over').slice(0, 60);
      const body = String(data?.body || '').slice(0, 120);
      if (!validSubscription(subscription)) return json({ error: 'bad subscription' }, 400, headers);
      const delay = Number(endsAt) - Date.now();
      if (!Number.isFinite(delay) || delay < -5000 || delay > MAX_DELAY_MS) return json({ error: 'bad time' }, 400, headers);
      const stub = env.REST.get(await phoneId(env, subscription.endpoint));
      await stub.fetch('https://do/schedule', { method: 'POST', body: JSON.stringify({ subscription, endsAt: Number(endsAt), title, body }) });
      return json({ ok: true }, 200, headers);
    }
    if (url.pathname === '/cancel') {
      if (typeof data?.endpoint !== 'string' || !PUSH_HOSTS.test(data.endpoint)) return json({ error: 'bad endpoint' }, 400, headers);
      const stub = env.REST.get(await phoneId(env, data.endpoint));
      await stub.fetch('https://do/cancel', { method: 'POST' });
      return json({ ok: true }, 200, headers);
    }
    return json({ error: 'not found' }, 404, headers);
  },
};

// One per phone: holds at most one pending rest alert.
// Also one per cloud backup (objects named "vault:…"): those requests go to vault.js.
export class RestPush {
  constructor(state, env) { this.state = state; this.env = env; }

  get vault() { return (this.backup ??= new BackupVault(this.state, this.env)); }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/vault/')) return this.vault.fetch(request);
    if (path === '/schedule') {
      const job = await request.json();
      await this.state.storage.put('job', job);
      await this.state.storage.setAlarm(Math.max(job.endsAt, Date.now() + 100));
      return new Response('ok');
    }
    if (path === '/cancel') {
      await this.state.storage.deleteAlarm();
      await this.state.storage.delete('job');
      return new Response('ok');
    }
    return new Response('not found', { status: 404 });
  }

  async alarm() {
    if ((await this.state.storage.get('token')) != null) return this.vault.alarm(); // a cloud backup: daily tidy-up
    const job = await this.state.storage.get('job');
    await this.state.storage.delete('job');
    if (!job || Date.now() - job.endsAt > 2 * 60 * 1000) return; // nothing to send, or too late to be useful
    const payload = JSON.stringify({ title: job.title, body: job.body, tag: 'rest', endsAt: job.endsAt });
    await sendPush(job.subscription, payload, {
      publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY, subject: this.env.VAPID_SUBJECT,
    }, { ttl: 120, urgency: 'high', topic: 'rest' });
  }
}
