// timed.js — sets measured in seconds instead of reps (planks, holds, cardio machines).
//
// A timed set is { reps: null, weight, secs: 45 }. Reps and secs are never both used in one set.
// Volume (reps × weight) doesn't apply to it; time has its own totals and records.

import { exerciseKey } from './workouts.js';

export const MAX_SECS = 9999; // about 2 h 45 min

// Does this set hold any number at all?
export const hasNumbers = (s) => s.reps != null || s.weight != null || s.secs != null;

// Names that are normally timed. Only the end of the name counts: "Side Plank" yes, "Plank Row" no.
const TIMED_NAME = /(^|[\s-])(plank|wall sit|hold|dead hang|treadmill|bike|elliptical|stair climber|incline walk|rowing machine|jump rope|battle ropes?)$/;
export const isTimedName = (name) => TIMED_NAME.test(exerciseKey(name));

// Should the next set of this exercise ask for time? `sets`: this client's earlier ones, oldest first.
// Once any set has a time, the newest set decides (so switching back to reps sticks); before that, the name.
export function wantsTime(name, sets) {
  const done = sets.filter((s) => s.reps != null || s.secs != null);
  if (done.some((s) => s.secs != null)) return done[done.length - 1].secs != null;
  return isTimedName(name);
}

// 45 -> "45 s", 90 -> "1:30 min". `parts` gives { value, unit } to style them apart.
export function secsParts(secs) {
  const s = Math.round(secs);
  if (s < 60) return { value: String(s), unit: 's' };
  return { value: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, unit: 'min' };
}
export const fmtSecs = (secs) => { const p = secsParts(secs); return `${p.value}\u00a0${p.unit}`; };

// The Min and Sec boxes -> seconds. Empty both: null. "90" in Sec alone is fine.
// Returns { ok, value } or { ok: false, error }.
export function readTime(min, sec) {
  const [m, s] = [String(min ?? '').trim(), String(sec ?? '').trim()];
  if (!m && !s) return { ok: true, value: null };
  if (!/^\d{0,4}$/.test(m) || !/^\d{0,4}$/.test(s)) return { ok: false, error: 'Whole numbers only' };
  const value = Number(m || 0) * 60 + Number(s || 0);
  if (value < 1) return { ok: false, error: 'At least 1 second' };
  if (value > MAX_SECS) return { ok: false, error: 'That time is too long' };
  return { ok: true, value };
}

// Sessions in which this exercise's reps become time: `each` = 1 (they were seconds) or 60 (minutes).
// Only the sessions that change, as copies.
export function repsToTime(workouts, clientId, name, each, now) {
  const key = exerciseKey(name);
  const hit = (e, s) => exerciseKey(e.name) === key && s.reps != null && s.secs == null && s.reps * each <= MAX_SECS;
  return workouts.filter((w) => w.clientId === clientId && w.exercises.some((e) => e.sets.some((s) => hit(e, s))))
    .map((w) => ({ ...w, updatedAt: now, exercises: w.exercises.map((e) => ({ ...e, sets: e.sets.map((s) => (hit(e, s) ? { ...s, reps: null, secs: s.reps * each } : s)) })) }));
}
