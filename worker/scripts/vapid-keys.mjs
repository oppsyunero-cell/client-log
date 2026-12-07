// Makes a VAPID key pair for push notifications. Run once:  node scripts/vapid-keys.mjs
// PUBLIC  key → goes into the app (js/push-config.js) and the Worker (wrangler secret VAPID_PUBLIC_KEY).
// PRIVATE key → ONLY the Worker (wrangler secret VAPID_PRIVATE_KEY). Never commit it or share it.
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
const jwk = await crypto.subtle.exportKey('jwk', privateKey);
const b64 = (b) => Buffer.from(b).toString('base64url');
console.log(`VAPID_PUBLIC_KEY=${b64(raw)}`);
console.log(`VAPID_PRIVATE_KEY=${jwk.d}`);
