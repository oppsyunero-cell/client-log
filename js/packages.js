// packages.js — prepaid session packages: how many sessions a client bought, used and has left.
//
// Kept inside the client's own record, so it is in every backup and goes when the client is deleted:
//   client.pack = { bought: [{ id, n, date }], adjust: 0, missed: ['2026-12-08', ...] }
//     bought   every package paid for: n sessions, on that date (a renewal is one more entry)
//     missed   days charged although the client didn't train (cancelled too late, no-show)
//     adjust   correction by hand: 3 = three used that aren't logged here, -1 = one logged that doesn't count
//
// Nothing is counted down when a set is logged. The number is always worked out from the logged days,
// so deleting or moving a session puts it right by itself:
//   used = days with at least one set, plus missed days (one day never counts twice), plus adjust
// Only days from the first package's date on count. Sessions left over carry on into the next package.

import { isDateStr } from './util.js';

export const PACK_MAX = 500;  // sessions in one package
export const LOW_SESSIONS = 3; // this many left: time to talk about renewing

const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

// null if the client has no package, else:
//   { total, used, left, first, adjust, packs: [{ id, n, date, used }] oldest first, current,
//     days: [{ date, missed, no, over }] newest first, next, todayCounted, low, out }
//   packs[].used: sessions used from that package (the oldest is used up first)
//   days[].no:    { no, of }: "session 14 of 20", or null if it is more than was bought (over: true)
//   next:         the same for the session after these (null: nothing left)
export function packStatus(client, sessions, today) {
  const pack = client?.pack;
  if (!pack?.bought?.length) return null;
  const bought = [...pack.bought].sort(byDate);
  const first = bought[0].date;
  const counts = (d) => d >= first && d <= today;
  const trained = new Set(sessions.filter((w) => w.clientId === client.id && counts(w.date) && w.exercises.some((e) => e.sets.length)).map((w) => w.date));
  const missed = new Set((pack.missed || []).filter((d) => counts(d) && !trained.has(d)));
  const adjust = pack.adjust || 0;
  const total = bought.reduce((n, b) => n + b.n, 0);
  const used = Math.max(0, trained.size + missed.size + adjust);
  let before = 0;
  const packs = bought.map((b) => {
    const p = { ...b, used: Math.min(b.n, Math.max(0, used - before)) };
    before += b.n;
    return p;
  });
  const left = total - used;
  const days = [...trained, ...missed].sort().map((date, i) => {
    const k = i + 1 + adjust; // the client's k-th session since the first package
    return { date, missed: missed.has(date), no: sessionNo(bought, k), over: k > total };
  });
  return {
    total, used, left, first, adjust, packs, days: days.reverse(),
    current: packs.find((p) => p.used < p.n) || packs[packs.length - 1],
    next: sessionNo(bought, used + 1),
    todayCounted: trained.has(today) || missed.has(today),
    low: left > 0 && left <= LOW_SESSIONS,
    out: left <= 0,
  };
}

// The k-th session since the first package: { no, of } inside its own package, or null (not paid for).
function sessionNo(bought, k) {
  if (k < 1) return null;
  let before = 0;
  for (const b of bought) {
    if (k <= before + b.n) return { no: k - before, of: b.n };
    before += b.n;
  }
  return null;
}

// The correction that makes `left` the number left (see "adjust" above).
export function adjustFor(status, left) {
  return status.total - left - status.days.length;
}

// Whole number between min and max, typed into a box; null if it isn't one.
export function readCount(text, min, max) {
  const t = String(text ?? '').trim();
  if (!/^\d{1,4}$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

// Package sizes to offer as buttons: the ones used most with other clients first, then the usual ones.
export function commonSizes(clients, how = 4) {
  const seen = new Map();
  for (const c of clients) for (const b of c.pack?.bought || []) seen.set(b.n, (seen.get(b.n) || 0) + 1);
  const mine = [...seen].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([n]) => n);
  return [...new Set([...mine, 10, 20, 30, 50])].slice(0, how).sort((a, b) => a - b);
}

// For backup files: is this a package record the app can use?
export function validPack(pack) {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  return isObj(pack) && Array.isArray(pack.bought) && pack.bought.length > 0
    && pack.bought.every((b) => isObj(b) && typeof b.id === 'string' && b.id && Number.isInteger(b.n) && b.n >= 1 && b.n <= PACK_MAX && isDateStr(b.date))
    && new Set(pack.bought.map((b) => b.id)).size === pack.bought.length
    && (pack.adjust == null || Number.isInteger(pack.adjust))
    && (pack.missed == null || (Array.isArray(pack.missed) && pack.missed.every(isDateStr)));
}
