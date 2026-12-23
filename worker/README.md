# Liftly's server

Two small jobs, one free Cloudflare Worker: **rest alerts** and **encrypted cloud backup**.

## Updating it (after a change in this folder)

On the PC, in PowerShell:

```powershell
cd $HOME\Documents\client-log; git pull; cd worker; npx.cmd wrangler deploy
```

No PC at hand? `npm run build` makes one file, `dist/index.js` (kept in the repo); paste it over the code in
Cloudflare → Workers → liftly-push → **Edit code** → **Deploy**. Keys and settings are kept.

Check: https://liftly-push.oppsyunero.workers.dev/health → `{"ok":true,"ready":true,"backup":true}`.

## Cloud backup (`src/vault.js`)

The app encrypts everything on the phone (AES-256-GCM) with a key made from the 24-letter recovery code, then
sends the result here. This service stores only encrypted copies, their size and time, and a hash of an access token.
It never receives the code or the key, so **nobody can read or recover a backup without the code**, including us.

- Kept: the newest copy always, the newest 10 of the last 30 days, and the last of each day for 30 days.
- Limits: 10 vaults (this is a private service), 6 MB per copy, 60 MB per vault.
- `/vault/save`, `/vault/list`, `/vault/get`, `/vault/delete`: POST, only from the app's own website.
- Never change how the code is turned into keys (`keysFor` in `js/cloud.js`): old backups would stop opening.
  A test in `tests/tests.js` guards this.
- Test: `npx wrangler dev --port 8787`, then `node test/vault.test.mjs http://localhost:8787`.

# Rest alerts

iPhone freezes a home-screen web app the moment you leave it, so the app can't beep.
This small Cloudflare Worker sends a **"Rest over · Next set · Squat"** push notification instead:

1. You leave Liftly during a rest → the app sends this service the end time (`/schedule`).
2. At that time, the service sends one push notification to your phone (Durable Object alarm).
3. You come back early → the app cancels it (`/cancel`), so you never get the beep *and* a notification.

**What it stores:** your phone's push address, the end time and the notification text. No client
names, sets or other records. Each entry is deleted as soon as the alert is sent or cancelled.

**Cost:** free (Cloudflare Workers Free plan, including Durable Objects with SQLite storage).

## One-time setup (about 10 minutes, on the PC)

You need: a free Cloudflare account (https://dash.cloudflare.com/sign-up), Node.js.

```bash
cd worker
npm install
npx wrangler login                 # opens the browser: sign in to Cloudflare and click Allow
node scripts/vapid-keys.mjs        # prints VAPID_PUBLIC_KEY=... and VAPID_PRIVATE_KEY=...
npx wrangler secret put VAPID_PUBLIC_KEY    # paste the public key when asked
npx wrangler secret put VAPID_PRIVATE_KEY   # paste the private key when asked
npx wrangler deploy                # prints the URL, e.g. https://liftly-push.<you>.workers.dev
```

Then in the app, fill in `js/push-config.js`:

```js
export const PUSH_URL = 'https://liftly-push.<you>.workers.dev';   // from "wrangler deploy", no slash at the end
export const VAPID_PUBLIC_KEY = '...';                             // the PUBLIC key only
```

Also allow the service in the app's security rule: in `index.html`, add the URL to
`connect-src` in the Content-Security-Policy (e.g. `connect-src 'self' https://liftly-push.<you>.workers.dev;`).

Bump `CACHE` in `sw.js` and `APP_BUILD`/`APP_VERSION` in `js/app.js`, commit and push.

Check it: open `https://liftly-push.<you>.workers.dev/health` → `{"ok":true,"ready":true}`.

**Never commit or share the private key.** If it leaks: make new keys, put both secrets again,
update the public key in `js/push-config.js`, push; then turn the alert switch off and on again in the app.

## On the iPhone

Liftly must be opened from the **home screen** (iOS 16.4 or later).
Settings → Rest timer → **Alert when the app is closed** → Allow notifications.
Test: log a set, leave the app (go to the home screen), wait for the rest to end.

## Files

- `src/index.js` — the Worker (`/schedule`, `/cancel`, `/health`) and the `RestPush` Durable Object
- `src/vault.js` — encrypted cloud backup: `/vault/*` (stored in the same `RestPush` Durable Object class, under names starting with `vault:`)
- `src/webpush.js` — Web Push encryption (RFC 8291) and VAPID (RFC 8292) with built-in WebCrypto;
  checked against the RFC 8291 worked example byte for byte
- `scripts/vapid-keys.mjs` — makes the key pair
- `wrangler.toml` — name, allowed websites (`ALLOWED_ORIGINS`), Durable Object binding
