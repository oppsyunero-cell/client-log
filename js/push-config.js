// push-config.js — where the rest-alert notification service lives (see worker/README.md).
// Filled in once, when the service is deployed. Empty = the "Alert when the app is closed" switch
// shows "not set up yet". The public key is safe to publish; the private key is never in the app.
export const PUSH_URL = 'https://liftly-push.oppsyunero.workers.dev';
export const VAPID_PUBLIC_KEY = 'BNzyHunf1ezEwU-NoLA4g0cOD3aev_CrNAeiy6U3o-csE0lASXF5qxahO2xYZkexDNb1NxzWo9irIFsxRi2xvcQ';
