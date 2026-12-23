// util.js — small helpers for text, IDs and dates.

// Makes text safe to put into the page. Every piece of text you type
// (names, notes...) goes through this, so it is always shown as plain text.
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// A random unique ID for each new record.
export function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Dates are stored as "YYYY-MM-DD" in the phone's local time.
export function todayStr(d = new Date()) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function isDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// "2026-12-07" + n days (local calendar days, safe across daylight-saving changes)
export function addDays(s, n) {
  const d = parseDate(s);
  d.setDate(d.getDate() + n);
  return todayStr(d);
}

// "Sat 6 Dec 2026"
export function formatDate(s) {
  return parseDate(s).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

// "6 Dec" (adds the year if it isn't this year)
export function formatDateShort(s) {
  const d = parseDate(s);
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-GB', opts);
}

export function formatDateTime(ts) {
  return new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Whole calendar days from a date until today.
export function daysSinceDate(s, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((today - parseDate(s)) / 86400000);
}

export function daysSinceTimestamp(ts, now = new Date()) {
  return daysSinceDate(todayStr(new Date(ts)), now);
}

// Short relative date for list rows: "Today", "Yesterday", "3d ago", "2w ago",
// then the date itself ("6 Oct") after about two months, or for future dates.
export function relativeDate(s, now = new Date()) {
  const n = daysSinceDate(s, now);
  if (n < 0) return formatDateShort(s);
  if (n === 0) return 'Today';
  if (n === 1) return 'Yesterday';
  if (n < 7) return `${n}d ago`;
  if (n < 60) return `${Math.floor(n / 7)}w ago`;
  return formatDateShort(s);
}

// Lower case without accents, for searching: "huong" finds "Hương", "diep" finds "Diệp", "duc" finds "Đức".
export function foldText(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').trim();
}
