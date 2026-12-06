// timer.js — the rest timer's arithmetic (kept separate so it can be tested).
//
// The timer is stored as timestamps ({ startedAt, endsAt }), never as "seconds left".
// The time left is always worked out from the clock, so it stays correct after the phone
// is locked or the app was in the background (when JavaScript doesn't run).

export const REST_DEFAULT = 60;              // seconds, unless changed in Settings
export const REST_DEFAULT_CHOICES = [30, 45, 60, 90, 120, 180]; // Settings → Default rest time
export const REST_CHOICES = [60, 90, 120, 180];                 // quick lengths for the current rest only
export const REST_STEP = 15;
const MIN_REST = 15;
const MAX_REST = 15 * 60;

const clamp = (s) => Math.min(MAX_REST, Math.max(MIN_REST, Math.round(s)));

export function startRest({ now, duration = REST_DEFAULT, exercise = '', clientId = null }) {
  const d = clamp(duration);
  return { startedAt: now, endsAt: now + d * 1000, duration: d, exercise, clientId };
}

export function remainingMs(t, now) {
  return Math.max(0, t.endsAt - now);
}

// Share of the rest still to go (1 = just started, 0 = done), for the ring.
export function fractionLeft(t, now) {
  const total = t.endsAt - t.startedAt;
  return total > 0 ? Math.min(1, remainingMs(t, now) / total) : 0;
}

// +15 s / −15 s while running. Never ends before "now"; the total stays at least 15 s.
export function adjustRest(t, seconds, now) {
  const wanted = Math.max(now, t.startedAt + MIN_REST * 1000, t.endsAt + seconds * 1000);
  const endsAt = Math.min(wanted, t.startedAt + MAX_REST * 1000);
  return { ...t, endsAt, duration: clamp((endsAt - t.startedAt) / 1000) };
}

// 60 / 90 / 120 / 180: the rest is that long, counted from when the set was saved.
export function setRestLength(t, seconds) {
  const d = clamp(seconds);
  return { ...t, endsAt: t.startedAt + d * 1000, duration: d };
}

// "1:05". Counts up to the next whole second, so it shows 0:00 only when time is up.
export function fmtCountdown(ms) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// "1:32" for rest taken between sets (whole seconds).
export function fmtRest(ms) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
