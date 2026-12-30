// names.js — renaming an exercise, and joining two that are the same one spelled differently.
//
// An exercise has no record of its own: it is just a name inside sessions, workouts, rest times and
// unsaved drafts. So a rename has to change all of them together, or the history would split again.

import { exerciseKey } from './workouts.js';
import { normalizeName, EXERCISE_LIBRARY } from './exercises.js';

// The records to save so that `from` becomes `to` for these clients: only the ones that change.
// Nothing given is modified. `drafts` are meta records: { key: 'draft:<client>:<session>', value }.
export function renameExercise({ clients, workouts, plans, drafts }, clientIds, from, to, now) {
  const ids = new Set(clientIds);
  const key = exerciseKey(from);
  const newKey = exerciseKey(to);
  const is = (name) => exerciseKey(name) === key;
  const out = { clients: [], workouts: [], plans: [], meta: [] };
  for (const w of workouts) {
    if (!ids.has(w.clientId) || !w.exercises.some((e) => is(e.name))) continue;
    out.workouts.push({ ...w, exercises: joinSame(w.exercises.map((e) => (is(e.name) ? { ...e, name: to } : e)), newKey), updatedAt: now });
  }
  for (const p of plans) {
    if (!ids.has(p.clientId) || !p.exercises.some(is)) continue;
    const names = p.exercises.map((n) => (is(n) ? to : n));
    out.plans.push({ ...p, exercises: names.filter((n, i) => exerciseKey(n) !== newKey || names.findIndex((x) => exerciseKey(x) === newKey) === i), updatedAt: now });
  }
  for (const c of clients) {
    if (!ids.has(c.id) || key === newKey || c.restByExercise?.[key] == null) continue;
    const { [key]: rest, ...others } = c.restByExercise;
    out.clients.push({ ...c, restByExercise: { ...others, [newKey]: others[newKey] ?? rest }, updatedAt: now }); // the kept exercise's own rest wins
  }
  for (const d of drafts) {
    if (!ids.has(String(d.key).split(':')[1]) || !d.value?.exercises?.some((e) => is(e.name))) continue;
    out.meta.push({ ...d, value: { ...d.value, exercises: d.value.exercises.map((e) => (is(e.name) ? { ...e, name: to } : e)) } });
  }
  return out;
}

// Two entries of the same exercise in one session become one, with the sets in the order they were done.
function joinSame(exercises, key) {
  const first = exercises.findIndex((e) => exerciseKey(e.name) === key);
  const same = exercises.filter((e) => exerciseKey(e.name) === key);
  if (same.length < 2) return exercises;
  const sets = same.flatMap((e) => e.sets);
  if (sets.every((s) => s.at != null)) sets.sort((a, b) => a.at - b.at);
  return exercises.map((e, i) => (i === first ? { ...e, sets } : e)).filter((e, i) => i === first || exerciseKey(e.name) !== key);
}

const KNOWN = new Set(EXERCISE_LIBRARY.map(exerciseKey));

// Pairs that look like one exercise spelled two ways ("Back Squat" / "Back Squats" / "Back Sqaut").
// Deliberately careful: "Incline Press" / "Decline Press" or "Row 1" / "Row 2" are different exercises.
// Two names from the built-in list never match ("Back Squat" / "Hack Squat").
// `list` as from loggedExercises. Returns [{ keep, other, id }], `keep` being the one done more often.
export function similarExercises(list, notSame = []) {
  const items = list.map((x) => ({ ...x, n: normalizeName(x.name).split(' ').map((w) => (w.length > 3 && !w.endsWith('ss') ? w.replace(/s$/, '') : w)).join(' ') }));
  const out = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const a = items[i];
    const b = items[j];
    if (!a.n || !b.n || a.n.replace(/[^\d]/g, '') !== b.n.replace(/[^\d]/g, '')) continue;
    if (KNOWN.has(a.key) && KNOWN.has(b.key)) continue;
    const joined = (s) => s.replace(/ /g, '');
    if (joined(a.n) !== joined(b.n) && !(Math.min(a.n.length, b.n.length) >= 8 && oneSlip(joined(a.n), joined(b.n)))) continue;
    const id = [a.key, b.key].sort().join('|');
    if (notSame.includes(id)) continue;
    const [keep, other] = b.count > a.count ? [b, a] : [a, b];
    out.push({ keep: keep.name, other: other.name, id });
  }
  return out;
}

// One typing slip apart: a letter missing, extra, wrong, or two neighbours swapped.
function oneSlip(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}
