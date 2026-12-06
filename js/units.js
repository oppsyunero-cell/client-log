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
  return `${fmtNum(v, from === to ? 2 : 1)} ${to}`;
}

// How much the − / + buttons change the weight.
export function weightStep(unit) {
  return unit === 'kg' ? 2.5 : 5;
}
