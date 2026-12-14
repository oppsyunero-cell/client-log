// units.js — kg / lb handling.
// Every weight is saved together with the unit it was entered in.
// These helpers only convert for display, so saved numbers never change.

export const UNITS = ['kg', 'lb'];
const KG_PER_LB = 0.45359237;

export function convert(value, from, to) {
  if (value == null || from === to) return value;
  return from === 'kg' ? value / KG_PER_LB : value * KG_PER_LB;
}

// 62.5 -> "62.5", 60 -> "60". Converted values are rounded to 1 decimal.
export function fmtNum(value, decimals = 2) {
  const f = 10 ** decimals;
  return String(Math.round(value * f) / f);
}

// fmtWeight(100, 'kg', 'lb') -> "220.5 lb"
export function fmtWeight(value, from, to = from) {
  if (value == null) return '';
  const v = convert(value, from, to);
  return `${fmtNum(v, from === to ? 2 : 1)}\u00a0${to}`; // no-break space: "45 kg" never splits
}

// Reads what was typed into a number box. The WHOLE entry must be a number,
// so a typo never turns into a different saved value.
//   weights:  "72.5" and "72,5" both mean 72.5
//   reps:     whole numbers only ({ whole: true })
// Returns { ok: true, value } (value is null for an empty box) or { ok: false, error }.
export const MAX_NUMBER_INPUT = 9999; // far above any real rep count or weight
// whole: reps (whole numbers, at least 1). Weights may be 0 (body-weight exercises).
export function parseNumberInput(text, { whole = false } = {}) {
  const t = String(text ?? '').trim();
  if (t === '') return { ok: true, value: null };
  if (whole && !/^\d+$/.test(t)) return { ok: false, error: 'Whole number only, e.g. 8' };
  if (!whole && !/^(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return { ok: false, error: 'Numbers only, e.g. 72.5' };
  const value = whole ? parseInt(t, 10) : parseFloat(t.replace(',', '.'));
  if (!Number.isFinite(value) || value > MAX_NUMBER_INPUT) return { ok: false, error: 'That number is too large' };
  if (whole && value < 1) return { ok: false, error: 'At least 1 rep' };
  return { ok: true, value };
}

// How much the − / + buttons change the weight.
export function weightStep(unit) {
  return unit === 'kg' ? 2.5 : 5;
}
