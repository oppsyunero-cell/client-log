// Round-trip test of webpush.js: encrypt as the server, decrypt as the phone would; check the VAPID signature.
import { encryptPayload, decryptPayload, vapidAuthHeader, b64urlToBytes, bytesToB64url } from '../src/webpush.js';
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const auth = crypto.getRandomValues(new Uint8Array(16));
const sub = { endpoint: 'https://web.push.apple.com/QGuQyavXutnMH0ZjLc2', keys: {
  p256dh: bytesToB64url(await crypto.subtle.exportKey('raw', ua.publicKey)), auth: bytesToB64url(auth) } };
const msg = JSON.stringify({ title: 'Rest over', body: 'Next set · Supine Press', tag: 'rest' });
const body = await encryptPayload(sub, msg);
const back = await decryptPayload(body, ua, auth);
console.log('round trip:', back === msg ? 'OK' : 'FAIL', '| body bytes', body.length);
// RFC 8291 known-answer test (Appendix A)
const rfc = {
  plaintext: 'When I grow up, I want to be a watermelon',
  uaPriv: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94', uaPub: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  asPriv: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', asPub: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg', salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  expected: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const pubJwk = (p) => { const b = b64urlToBytes(p); return { kty: 'EC', crv: 'P-256', x: bytesToB64url(b.slice(1, 33)), y: bytesToB64url(b.slice(33)) }; };
const asKeys = {
  publicKey: await crypto.subtle.importKey('raw', b64urlToBytes(rfc.asPub), { name: 'ECDH', namedCurve: 'P-256' }, true, []),
  privateKey: await crypto.subtle.importKey('jwk', { ...pubJwk(rfc.asPub), d: rfc.asPriv }, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
};
const out = await encryptPayload({ endpoint: 'x', keys: { p256dh: rfc.uaPub, auth: rfc.auth } }, rfc.plaintext, { salt: b64urlToBytes(rfc.salt), serverKeys: asKeys });
console.log('RFC 8291 example matches byte for byte:', bytesToB64url(out) === rfc.expected ? 'OK' : 'FAIL');
// VAPID: check the JWT signature verifies with the public key
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicKey = bytesToB64url(await crypto.subtle.exportKey('raw', kp.publicKey));
const privateKey = (await crypto.subtle.exportKey('jwk', kp.privateKey)).d;
const h = await vapidAuthHeader(sub.endpoint, { publicKey, privateKey, subject: 'https://oppsyunero-cell.github.io/client-log/' });
const jwt = h.match(/t=([^,]+)/)[1]; const [a, b, s] = jwt.split('.');
const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, b64urlToBytes(s), new TextEncoder().encode(`${a}.${b}`));
const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(b)));
console.log('VAPID signature:', ok ? 'OK' : 'FAIL', '| aud', claims.aud, '| k matches', h.endsWith(`k=${publicKey}`));
