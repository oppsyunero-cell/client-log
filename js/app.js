// app.js — the screens and what happens when you tap things.
//
// How it works, in short:
//  - The part of the address after "#" says which screen to show, e.g. "#/clients"
//    or "#/session/new". render() reads it and draws that screen.
//  - Names: a "Session" is one day's logged training (saved in the "workouts" store, its
//    original name). A "Workout" is a saved plan such as Push or Pull (the "plans" store).
//  - Each view...() function builds the HTML for one screen.
//  - Buttons have a data-action="..." name; onClick() runs the matching action.
//  - All saving and loading goes through db.js; backups through backup.js.

import * as db from './db.js';
import {
  buildBackup, backupToFile, shareableFile, shareFile, downloadFile, markBackedUp, validateBackup,
  restoreBackup, undoLastImport, getImportSnapshotInfo, backupStatus, takeAutoSnapshot,
  listAutoSnapshots, restoreAutoSnapshot, ensureBaselineSnapshot, REMIND_AFTER_CHANGES, AUTO_SNAPSHOT_LIMIT,
} from './backup.js';
import {
  esc, newId, todayStr, isDateStr, formatDate, formatDateShort, formatDateTime,
  relativeDate,
} from './util.js';
import { UNITS, convert, fmtNum, fmtWeight, weightStep, parseNumberInput } from './units.js';
import {
  latestWorkout, repeatWorkoutData, workoutVolume, groupByMonth, monthStats, weekStrip, setCount,
  exerciseKey, loggedExercises, lastDone, exerciseHistory, exerciseNumbers, compareLatest, startFromPlan, addSetToToday,
  unusualSets,
} from './workouts.js';

const APP_VERSION = '1.1.1';

const main = document.getElementById('main');
const clientSwitch = document.getElementById('client-switch');
const dockAction = document.getElementById('dock-action');
const overlayRoot = document.getElementById('overlay-root');
const toastEl = document.getElementById('toast');

const state = {
  clients: [],
  selectedId: null,
  unit: 'kg',
  lastBackupAt: null,
  changesSinceBackup: 0, // client / workout / body-weight changes since the last external backup
  installed: false,
  persist: 'unknown', // true | false | 'unsupported'
  search: '',
  showArchived: false,
  weekOffset: 0,         // week strip on Progress: 0 = this week, -1 = last week...
  reorderPlans: false,   // Workouts tab: showing the up/down buttons
  reorderedFor: null,    // client whose workouts were reordered but not yet recorded as a change
};

let logger = null;       // the session currently being logged
let pendingRepeat = null; // a pre-filled session (repeat, or from a workout) waiting to open in the logger
let planEdit = null;     // the workout plan currently being edited
let draftTimer = null;
let clientSummaries = null;
let renderCount = 0;
let lastHash = '';
let busy = false;        // stops double-taps from saving twice

start();

// ===================================================================
// Start-up
// ===================================================================

async function start() {
  try {
    await loadState();
  } catch (err) {
    main.innerHTML = `<div class="notice danger"><strong>The app couldn't open its storage on this device.</strong><br>${esc(err.message)}</div>`;
    return;
  }
  try {
    await ensureBaselineSnapshot();
  } catch (err) {
    console.error('Starting snapshot not saved', err);
  }
  await checkStorage();
  updateDock();
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('click', onFocusIn);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushDraft(); });
  window.addEventListener('pagehide', flushDraft);
  window.addEventListener('hashchange', render);
  if (!location.hash) history.replaceState(null, '', '#/clients');
  await render();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Offline mode unavailable:', err));
  }
  remindIfBackupDue().catch((err) => console.error(err));
}

async function loadState() {
  state.clients = await db.getAll('clients');
  state.unit = await db.getMeta('unit', 'kg');
  const sel = await db.getMeta('selectedClientId', null);
  state.selectedId = state.clients.some((c) => c.id === sel) ? sel : null;
  state.lastBackupAt = await db.getMeta('lastBackupAt', null);
  state.changesSinceBackup = await db.getMeta('changesSinceBackup', await db.getMeta('workoutsSinceBackup', 0));
}

// When the app opens: if a backup is due (10 changes or 7 days, whichever first),
// ask once per day. The orange banner stays until a backup is made.
async function remindIfBackupDue() {
  const { due, days } = currentBackupStatus();
  if (!due) return;
  const today = todayStr();
  if ((await db.getMeta('lastBackupReminder', null)) === today) return;
  await db.setMeta('lastBackupReminder', today);
  const why = days == null
    ? 'You haven’t made a backup file yet.'
    : state.changesSinceBackup >= REMIND_AFTER_CHANGES
      ? `You’ve made <strong>${state.changesSinceBackup} changes</strong> since your last backup.`
      : `Your last backup was <strong>${days} days ago</strong>.`;
  const ok = await confirmDialog('Time to back up',
    `<p>${why}</p><p>A backup file protects your clients’ records if this phone is lost or its storage is cleared.</p>`,
    'Back up now');
  if (ok) await exportBackup();
}

// Is the app installed on the home screen, and has the phone agreed to keep its data?
async function checkStorage() {
  state.installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (!navigator.storage || !navigator.storage.persist) { state.persist = 'unsupported'; return; }
  try {
    let granted = await navigator.storage.persisted();
    if (!granted) granted = await navigator.storage.persist();
    state.persist = granted;
  } catch {
    state.persist = false;
  }
}

// ===================================================================
// Selected client
// ===================================================================

function selectedClient() {
  return state.clients.find((c) => c.id === state.selectedId) || null;
}

async function selectClient(id) {
  state.selectedId = id;
  await db.setMeta('selectedClientId', id);
  updateDock();
}

const CHEVRONS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 9l5-5 5 5"/><path d="M7 15l5 5 5-5"/></svg>';

function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

// The bar above the tabs: current client on the left, and the green pill on the right.
// The pill says "Log Session", or "Save" while a session is open in the logger.
function updateDock() {
  const c = selectedClient();
  clientSwitch.innerHTML = c
    ? `<span class="avatar" aria-hidden="true">${esc(initials(c.name))}</span><span class="name">${esc(c.name)}</span>${CHEVRONS}`
    : `<span class="avatar" aria-hidden="true">?</span><span class="name none">Choose a client</span>${CHEVRONS}`;
  if (logger) {
    dockAction.textContent = 'Save';
    dockAction.dataset.action = 'save-workout';
  } else {
    dockAction.textContent = 'Log Session';
    dockAction.dataset.action = 'log-workout';
  }
}

// Green "Log Session" pill: start a new session for the current client.
async function logWorkout() {
  if (!selectedClient()) {
    openSwitcher();
    toast('Choose a client first');
    return;
  }
  await go('#/session/new');
}

// ===================================================================
// Screens (routing)
// ===================================================================

function routeParts() {
  return (location.hash || '#/clients').replace(/^#\/?/, '').split('/').map((p) => decodeURIComponent(p));
}

// Go to a screen and wait until it has been drawn.
async function go(hash) {
  if (location.hash !== hash) history.pushState(null, '', hash);
  await render();
}

// Leaving the workout editor with unsaved changes: ask first. Returns true if it's OK to leave.
let askingToLeavePlan = false;
async function confirmLeavePlan() {
  if (!planEdit || !planEdit.dirty) { planEdit = null; return true; }
  if (askingToLeavePlan) return false;
  askingToLeavePlan = true;
  try {
    const ok = await confirmDialog('Discard changes?', `<p>Your changes to the workout <strong>${esc(planEdit.name.trim() || '(no name)')}</strong> haven’t been saved.</p>`, 'Discard', true);
    if (ok) planEdit = null;
    return ok;
  } finally {
    askingToLeavePlan = false;
  }
}

async function render() {
  if (planEdit && location.hash !== planEdit.hash) {
    const stayHash = planEdit.hash;
    if (!(await confirmLeavePlan())) {
      if (location.hash !== stayHash) history.replaceState(null, '', stayHash); // stay in the editor
      return;
    }
  }
  const token = ++renderCount;
  if (logger) { flushDraft(); logger = null; }
  planEdit = null;
  closeOverlay();
  const parts = routeParts();
  let tab = '';
  let view;
  try {
    switch (parts[0]) {
      case 'clients': tab = 'clients'; view = await viewClients(); break;
      case 'client':
        tab = 'clients';
        if (parts[1] === 'new') view = viewClientForm(null);
        else if (parts[2] === 'edit') view = viewClientForm(parts[1]);
        else view = await viewClientProfile(parts[1]);
        break;
      case 'workouts': tab = 'workouts'; view = await viewPlans(); break;
      case 'plan':
        tab = 'workouts';
        if (parts[1] === 'new') view = await viewPlanEdit(null);
        else if (parts[2] === 'edit') view = await viewPlanEdit(parts[1]);
        else view = await viewPlan(parts[1]);
        break;
      case 'exercises': tab = 'workouts'; view = await viewAllExercises(); break;
      case 'exercise': tab = 'workouts'; view = await viewExerciseHistory(parts[1] || ''); break;
      case 'sessions': tab = 'sessions'; view = await viewSessions(); break;
      case 'session':
      case 'workout': // old address for a logged session
        tab = 'sessions'; view = await viewLogger(parts[1] || 'new'); break;
      case 'progress':
        if (parts[1] === 'exercises' && parts[2]) { // old address of an exercise's history
          history.replaceState(null, '', `#/exercise/${encodeURIComponent(parts[2])}`);
          tab = 'workouts'; view = await viewExerciseHistory(parts[2]); break;
        }
        tab = 'progress'; view = await viewProgress(parts[1] || 'body'); break;
      case 'bodyweight': tab = 'progress'; view = await viewBodyWeightForm(parts[1] || 'new'); break;
      case 'settings': tab = 'settings'; view = await viewSettings(); break;
      default: tab = 'clients'; view = await viewClients();
    }
  } catch (err) {
    console.error(err);
    view = `<div class="notice danger"><strong>Something went wrong.</strong><br>${esc(err.message)}</div>`;
  }
  if (token !== renderCount) return; // a newer screen was requested meanwhile
  const { html, after } = typeof view === 'string' ? { html: view } : view;
  main.innerHTML = html;
  document.querySelectorAll('[data-tab]').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  if (location.hash !== lastHash) window.scrollTo(0, 0);
  lastHash = location.hash;
  if (after) after();
  if (state.reorderedFor && parts[0] !== 'workouts') { // left the Workouts tab while reordering
    state.reorderPlans = false;
    recordReorder().catch((err) => console.error(err));
  }
  updateDock();
}

function notFound(what) {
  return `<div class="empty"><p>This ${what} no longer exists.</p><a class="btn primary" href="#/clients">Back to clients</a></div>`;
}

function noClientView() {
  if (!state.clients.length) {
    return `<div class="empty"><h1>No clients yet</h1><p>Add a client first, then you can log their sessions and progress.</p>
      <a class="btn primary" href="#/client/new">+ Add your first client</a></div>`;
  }
  return `<div class="empty"><h1>Choose a client</h1>
    <p>Tap <strong>Choose a client</strong> in the bar at the bottom to pick who you're working with.</p></div>`;
}

// ---------- Shared bits ----------

const sortRecent = (list) => list.sort((a, b) => (a.date === b.date ? (b.createdAt || 0) - (a.createdAt || 0) : (a.date < b.date ? 1 : -1)));

function workoutTitle(w) {
  const names = w.exercises.map((e) => e.name).filter(Boolean);
  if (!names.length) return 'Session';
  return names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2} more` : '');
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

// "4,250 kg" (whole number, in the preferred unit), or a dash when there's no weight.
function fmtVolume(v) {
  return v > 0 ? `${Math.round(v).toLocaleString('en-GB')} ${state.unit}` : '—';
}

// One session as a list row: date + exercise count on the left, volume + relative date on the right.
function workoutRow(w) {
  const sets = setCount(w);
  return `<a class="row" href="#/session/${encodeURIComponent(w.id)}">
    <div class="row-main">
      <div class="row-title">${esc(formatDate(w.date))}</div>
      <div class="row-sub">${plural(w.exercises.length, 'exercise')} · ${plural(sets, 'set')} · ${esc(workoutTitle(w))}</div>
    </div>
    <div class="row-side"><span class="volume">${esc(fmtVolume(workoutVolume(w, state.unit)))}</span><span class="date">${esc(relativeDate(w.date))}</span></div>
  </a>`;
}

function workoutList(workouts) {
  return `<div class="list">${workouts.map(workoutRow).join('')}</div>`;
}

function bodyWeightRow(b, older) {
  let change = '';
  if (older) {
    const diff = convert(b.weight, b.unit, state.unit) - convert(older.weight, older.unit, state.unit);
    const r = Math.round(diff * 10) / 10;
    if (r !== 0) change = `<span class="${r > 0 ? 'change-up' : 'change-down'} small">${r > 0 ? '+' : '−'}${fmtNum(Math.abs(r), 1)} ${state.unit}</span>`;
    else change = '<span class="muted small">no change</span>';
  }
  return `<a class="row" href="#/bodyweight/${encodeURIComponent(b.id)}">
    <div class="row-main">
      <div class="row-title">${esc(fmtWeight(b.weight, b.unit, state.unit))}</div>
      <div class="row-sub">${esc(formatDate(b.date))}${b.note ? ' · ' + esc(b.note) : ''}</div>
    </div>
    <div class="row-side">${change}<span class="date">${esc(relativeDate(b.date))}</span></div>
  </a>`;
}

function bodyWeightList(entries) {
  return `<div class="list">${entries.map((b, i) => bodyWeightRow(b, entries[i + 1])).join('')}</div>`;
}

function currentBackupStatus() {
  return backupStatus({ lastBackupAt: state.lastBackupAt, changes: state.changesSinceBackup, hasData: state.clients.length > 0 });
}

// "Last backup: X days ago" + Back up now. Turns orange after 10 changes or 7 days.
function backupLine() {
  const { days, due, reason } = currentBackupStatus();
  let text = 'Last backup: never';
  if (days != null) text = `Last backup: ${days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`}`;
  const notes = {
    never: 'Back up so your records are safe.',
    changes: `${state.changesSinceBackup} changes since then. Back up now.`,
    days: 'It’s been over a week. Back up now.',
  };
  return `<div class="backup-line${due ? ' warn' : ''}">
    <div>${text}${due ? `<div class="note">${notes[reason]}</div>` : ''}</div>
    <button class="btn small primary" data-action="export">Back up now</button>
  </div>`;
}

function storageWarnings() {
  if (!state.installed) {
    return `<div class="notice warn"><strong>Install the app before adding clients.</strong>
      In Safari, tap the Share button, then “Add to Home Screen”, and open Client Log from your home screen.
      On iPhone, anything entered here in Safari is stored separately and won’t appear in the installed app.</div>`;
  }
  if (state.persist !== true) {
    return `<div class="notice warn"><strong>Storage not guaranteed.</strong>
      This phone hasn’t agreed to keep the app’s data permanently, so it could be cleared if storage runs low.
      Back up often. <a href="#/settings">Details</a></div>`;
  }
  return '';
}

// ===================================================================
// Clients tab
// ===================================================================

function latestByClient(records) {
  const map = new Map();
  for (const r of records) {
    const cur = map.get(r.clientId);
    if (!cur || r.date > cur.date || (r.date === cur.date && (r.createdAt || 0) > (cur.createdAt || 0))) map.set(r.clientId, r);
  }
  return map;
}

async function viewClients() {
  const [workouts, bodyweights] = await Promise.all([db.getAll('workouts'), db.getAll('bodyweights')]);
  clientSummaries = { lastWorkout: latestByClient(workouts), lastBody: latestByClient(bodyweights) };
  if (!state.clients.length) {
    return backupLine() + storageWarnings() + `<div class="empty"><h1>Welcome</h1>
      <p>No clients yet. Add your first client to start logging their sessions and body weight.</p>
      <a class="btn primary" href="#/client/new">+ Add your first client</a></div>`;
  }
  let html = `<div class="page-head"><h1>Clients</h1><a class="btn primary small" href="#/client/new">+ New</a></div>`;
  html += backupLine() + storageWarnings();
  html += `<input type="search" class="search" id="client-search" placeholder="Search by name or goal" value="${esc(state.search)}" autocomplete="off" aria-label="Search clients">
    <div id="client-list">${clientListHtml()}</div>`;
  return html;
}

function clientListHtml() {
  const q = state.search.trim().toLowerCase();
  const matches = (c) => !q || c.name.toLowerCase().includes(q) || (c.goal || '').toLowerCase().includes(q);
  const byName = (a, b) => a.name.localeCompare(b.name);
  const active = state.clients.filter((c) => !c.archived && matches(c)).sort(byName);
  const archived = state.clients.filter((c) => c.archived && matches(c)).sort(byName);
  let html = active.length
    ? `<div class="list">${active.map(clientRow).join('')}</div>`
    : `<p class="empty">${q ? `No clients match “${esc(state.search)}”.` : 'No active clients.'}</p>`;
  if (archived.length) {
    html += `<button class="btn ghost block" data-action="toggle-show-archived">${state.showArchived ? 'Hide' : 'Show'} archived clients (${archived.length})</button>`;
    if (state.showArchived) html += `<div class="list">${archived.map(clientRow).join('')}</div>`;
  }
  return html;
}

// One client as a list row: name (green dot if selected) + goal and body weight,
// with the last session's relative date on the right.
function clientRow(c) {
  const w = clientSummaries.lastWorkout.get(c.id);
  const b = clientSummaries.lastBody.get(c.id);
  const selected = c.id === state.selectedId;
  const sub = [
    c.goal ? esc(c.goal) : '',
    b ? `Body weight: ${esc(fmtWeight(b.weight, b.unit, state.unit))}` : '',
  ].filter(Boolean).join(' · ') || 'No body weight yet';
  return `<a class="row" href="#/client/${encodeURIComponent(c.id)}"${selected ? ' aria-current="true"' : ''}>
    <div class="row-main">
      <div class="row-title">${selected ? '<span class="dot" title="Selected"></span>' : ''}${esc(c.name)}${c.archived ? '<span class="badge grey">Archived</span>' : ''}</div>
      <div class="row-sub">${sub}</div>
    </div>
    <div class="row-side"><span class="date">${w ? esc(relativeDate(w.date)) : 'No sessions'}</span></div>
    <span class="chev" aria-hidden="true">›</span>
  </a>`;
}

// ===================================================================
// Client form & profile
// ===================================================================

function textField(label, name, value, { type = 'text', required = false, placeholder = '', hint = '', autocomplete = 'off' } = {}) {
  return `<label class="field"><span>${esc(label)}${hint ? ` <span class="hint">${esc(hint)}</span>` : ''}</span>
    <input type="${type}" name="${name}" value="${esc(value || '')}" ${required ? 'required' : ''} placeholder="${esc(placeholder)}" autocomplete="${autocomplete}"></label>`;
}

function viewClientForm(id) {
  const c = id ? state.clients.find((x) => x.id === id) : null;
  if (id && !c) return notFound('client');
  const cancelHref = c ? `#/client/${encodeURIComponent(c.id)}` : '#/clients';
  return `<h1>${c ? 'Edit client' : 'New client'}</h1>
    <form data-form="client" data-id="${c ? esc(c.id) : ''}" novalidate>
      ${textField('Name', 'name', c?.name, { required: true, placeholder: 'e.g. Sarah Mitchell' })}
      ${textField('Goal', 'goal', c?.goal, { hint: 'optional', placeholder: 'e.g. Lose 5 kg, first pull-up' })}
      ${textField('Phone', 'phone', c?.phone, { type: 'tel', hint: 'optional' })}
      ${textField('Email', 'email', c?.email, { type: 'email', hint: 'optional' })}
      <label class="field"><span>Coaching notes <span class="hint">optional</span></span>
        <textarea name="notes" rows="4" placeholder="Injuries, preferences, anything to remember">${esc(c?.notes || '')}</textarea></label>
      <div class="btn-row"><a class="btn ghost" href="${cancelHref}">Cancel</a>
        <button class="btn primary" type="submit">${c ? 'Save changes' : 'Add client'}</button></div>
    </form>
    ${c ? `<h2>Manage client</h2>
      <button class="btn secondary block" data-action="toggle-archive" data-id="${esc(c.id)}">${c.archived ? 'Unarchive client' : 'Archive client'}</button>
      <p class="hint">Archived clients are hidden from the main list but keep all their records.</p>
      <button class="btn danger-outline block" data-action="delete-client" data-id="${esc(c.id)}">Delete client permanently</button>` : ''}`;
}

async function viewClientProfile(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return notFound('client');
  if (state.selectedId !== id) await selectClient(id);
  const [workouts, bodyweights] = await Promise.all([db.getByClient('workouts', id), db.getByClient('bodyweights', id)]);
  sortRecent(workouts);
  sortRecent(bodyweights);
  const contact = [
    c.phone ? `<a href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}">${esc(c.phone)}</a>` : '',
    c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : '',
  ].filter(Boolean).join(' · ');
  return `<div class="page-head"><h1>${esc(c.name)}</h1>
      <a class="btn small secondary" href="#/client/${encodeURIComponent(c.id)}/edit">Edit</a></div>
    ${c.goal ? `<p class="subtitle">Goal: ${esc(c.goal)}</p>` : ''}
    ${c.archived ? `<div class="notice warn">This client is archived. <button class="link-btn" data-action="toggle-archive" data-id="${esc(c.id)}">Unarchive</button></div>` : ''}
    ${contact || c.notes ? `<div class="card">
      ${contact ? `<p class="small no-margin">${contact}</p>` : ''}
      ${c.notes ? `<p class="small muted${contact ? '' : ' no-margin'}">Coaching notes</p><p class="pre small no-margin">${esc(c.notes)}</p>` : ''}
    </div>` : ''}
    <a class="btn secondary block" href="#/bodyweight/new">Add body weight</a>
    ${workouts.length ? repeatButton(workouts[0]) : ''}
    <h2>Recent sessions</h2>
    ${workouts.length
      ? workoutList(workouts.slice(0, 3)) + (workouts.length > 3 ? `<a class="btn ghost block" href="#/sessions">See all ${workouts.length} sessions</a>` : '')
      : '<p class="muted">No sessions yet. Tap <strong>Log Session</strong> below to record the first one.</p>'}
    <h2>Body weight</h2>
    ${bodyweights.length
      ? `<div class="list">${bodyweights.slice(0, 3).map((b, i) => bodyWeightRow(b, bodyweights[i + 1])).join('')}</div>` + '<a class="btn ghost block" href="#/progress/body">See all progress</a>'
      : '<p class="muted">No body-weight entries yet.</p>'}`;
}

async function saveClient(form) {
  const fd = new FormData(form);
  const name = String(fd.get('name') || '').trim();
  if (!name) { toast('Please enter a name'); form.elements.name.focus(); return; }
  const id = form.dataset.id;
  const now = Date.now();
  const existing = id ? state.clients.find((x) => x.id === id) : null;
  const client = existing ? { ...existing } : { id: newId(), archived: false, createdAt: now };
  for (const f of ['goal', 'phone', 'email', 'notes']) client[f] = String(fd.get(f) || '').trim();
  client.name = name;
  client.updatedAt = now;
  await db.put('clients', client);
  state.clients = await db.getAll('clients');
  await selectClient(client.id);
  toast(existing ? 'Changes saved' : 'Client added');
  await go(`#/client/${encodeURIComponent(client.id)}`);
  await afterChange(existing ? `Client edited: ${name}` : `Client added: ${name}`, client.id);
}

async function toggleArchive(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return;
  await db.put('clients', { ...c, archived: !c.archived, updatedAt: Date.now() });
  state.clients = await db.getAll('clients');
  toast(c.archived ? `${c.name} unarchived` : `${c.name} archived`);
  await go(`#/client/${encodeURIComponent(id)}`);
  await afterChange(`${c.archived ? 'Client unarchived' : 'Client archived'}: ${c.name}`, c.id);
}

async function deleteClient(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return;
  const [w, b, p] = await Promise.all([db.getByClient('workouts', id), db.getByClient('bodyweights', id), db.getByClient('plans', id)]);
  const ok = await confirmDialog(`Delete ${c.name}?`,
    `<p>This permanently deletes <strong>${esc(c.name)}</strong>, ${plural(w.length, 'session')}, ${plural(p.length, 'workout')} and ${plural(b.length, 'body-weight entry').replace('entrys', 'entries')}.</p>
     <p><strong>This can’t be undone.</strong> For privacy, the client is also removed from the app’s automatic snapshots.
     If you might need these records, archive the client instead, or back up first.</p>`,
    'Delete permanently', true);
  if (!ok) return;
  await db.deleteClientCascade(id);
  state.clients = await db.getAll('clients');
  if (state.selectedId === id) await selectClient(null);
  toast(`${c.name} deleted`);
  await go('#/clients');
  await afterChange('Client deleted');
}

// ===================================================================
// Sessions tab
// ===================================================================

const draftKey = (clientId, workoutId) => `draft:${clientId}:${workoutId}`;

async function viewSessions() {
  const c = selectedClient();
  if (!c) return noClientView();
  const workouts = sortRecent(await db.getByClient('workouts', c.id));
  const draft = await db.getMeta(draftKey(c.id, 'new'), null);
  return `<h1>Sessions</h1>
    <p class="subtitle">For ${esc(c.name)} · volume in ${state.unit}</p>
    ${draft ? '<a class="notice" href="#/session/new"><strong>Unsaved session in progress.</strong> Tap to continue.</a>' : ''}
    ${workouts.length ? repeatButton(workouts[0]) : ''}
    ${workouts.length
      ? groupByMonth(workouts).map((g) => `<div class="month-head">${esc(g.label)}</div>${workoutList(g.items)}`).join('')
      : `<div class="empty"><p>No sessions logged for ${esc(c.name)} yet.</p><p>Tap <strong>Log Session</strong> below to start.</p></div>`}`;
}

function repeatButton(last) {
  return `<button class="btn secondary block" data-action="repeat-last">
    Repeat last session <span class="hint">(${esc(formatDateShort(last.date))})</span></button>`;
}

// Opens a new session pre-filled with a copy of the client's most recent one.
async function repeatLastWorkout() {
  const c = selectedClient();
  if (!c) return;
  const last = latestWorkout(await db.getByClient('workouts', c.id));
  if (!last) { toast('No previous session to repeat'); return; }
  if (!(await clearDraftFor(c.id, 'a copy of the last session'))) return;
  pendingRepeat = { clientId: c.id, data: repeatWorkoutData(last, todayStr()) };
  await go('#/session/new');
}

// ===================================================================
// Session logger
// ===================================================================

// Before opening a pre-filled session: if an unsaved one exists, ask before replacing it.
async function clearDraftFor(clientId, what) {
  const key = draftKey(clientId, 'new');
  if (!(await db.getMeta(key, null))) return true;
  const ok = await confirmDialog('Replace unsaved session?',
    `<p>You have an unsaved session in progress. Replace it with ${esc(what)}?</p>`, 'Replace', true);
  if (ok) await db.delMeta(key);
  return ok;
}

const blankSet = () => ({ reps: null, weight: null });
const blankExercise = () => ({ name: '', sets: [blankSet()] });

async function viewLogger(workoutId) {
  let client;
  let existing = null;
  let repeated = null;
  if (workoutId === 'new') {
    client = selectedClient();
    if (!client) return noClientView();
    if (pendingRepeat && pendingRepeat.clientId === client.id) repeated = pendingRepeat.data;
    pendingRepeat = null;
  } else {
    existing = await db.get('workouts', workoutId);
    if (!existing) return notFound('session');
    client = state.clients.find((x) => x.id === existing.clientId);
    if (!client) return notFound('client');
    if (state.selectedId !== client.id) await selectClient(client.id);
  }
  const key = draftKey(client.id, existing ? existing.id : 'new');
  const draft = repeated ? null : await db.getMeta(key, null);
  const data = repeated || draft || (existing
    ? JSON.parse(JSON.stringify({ date: existing.date, unit: existing.unit, note: existing.note || '', exercises: existing.exercises }))
    : { date: todayStr(), unit: state.unit, note: '', exercises: [blankExercise()] });
  const names = await exerciseNames();
  const L = { key, clientId: client.id, existing, data, dirty: !!draft || !!repeated, saved: false };
  const html = `<h1>${existing ? 'Edit session' : 'New session'}</h1>
    <p class="subtitle">For ${esc(client.name)} · tap <strong>Save</strong> below when done</p>
    ${repeated?.repeatedFrom ? `<div class="notice">Copied from the session on <strong>${esc(formatDate(repeated.repeatedFrom))}</strong>. Change any numbers, then save.</div>` : ''}
    ${repeated?.fromPlan ? `<div class="notice">Started from the workout <strong>${esc(repeated.fromPlan)}</strong>. Last time’s numbers are shown in grey: type new ones, or tap “Same as last time”. Empty boxes aren’t saved.</div>` : ''}
    ${draft ? '<div class="notice">Your unsaved changes were restored. <button class="link-btn" data-action="discard-draft">Discard them</button></div>' : ''}
    <label class="field"><span>Date</span><input type="date" data-field="date" value="${esc(data.date)}"></label>
    <div id="exercises">${exercisesHtml(data)}</div>
    <button class="btn secondary block" data-action="add-exercise">+ Add exercise</button>
    <label class="field"><span>Session note <span class="hint">optional</span></span>
      <textarea data-field="note" rows="3" placeholder="How did it go? Anything to remember next time?">${esc(data.note)}</textarea></label>
    <div class="btn-row">
      <button class="btn ghost" data-action="cancel-workout">${existing ? 'Discard changes' : 'Cancel'}</button>
      ${existing ? '<button class="btn danger-outline" data-action="delete-workout">Delete session</button>' : ''}
    </div>
    <datalist id="exercise-names">${names.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>`;
  return { html, after: () => { logger = L; if (repeated) markDirty(); } };
}

// Every exercise name used before (for suggestions while typing).
async function exerciseNames() {
  const seen = new Map();
  for (const w of await db.getAll('workouts')) {
    for (const e of w.exercises) {
      const k = e.name.trim().toLowerCase();
      if (k && !seen.has(k)) seen.set(k, e.name.trim());
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

function numText(v) { return v == null ? '' : String(v); }

function exercisesHtml(data) {
  if (!data.exercises.length) return '<p class="muted">No exercises yet. Tap “+ Add exercise”.</p>';
  return data.exercises.map((ex, i) => `<section class="card exercise">
      <div class="ex-head">
        <span class="ex-num">${i + 1}</span>
        <input type="text" data-field="ex-name" data-ex="${i}" value="${esc(ex.name)}" list="exercise-names"
          placeholder="Exercise (e.g. Squat)" autocomplete="off" autocapitalize="words" aria-label="Exercise ${i + 1} name">
        <button class="icon-btn" data-action="remove-exercise" data-ex="${i}" aria-label="Remove exercise ${i + 1}">🗑</button>
      </div>
      ${ex.sets.length ? `<div class="set-grid set-head"><span>#</span><span>Reps</span><span>Weight (${esc(data.unit)})</span><span></span></div>` : ''}
      ${ex.sets.map((s, j) => `<div class="set-grid set-row">
        <span class="set-num">${j + 1}</span>
        ${stepper(i, j, 'reps', s, 'numeric')}
        ${stepper(i, j, 'weight', s, 'decimal')}
        <button class="icon-btn remove-set" data-action="remove-set" data-ex="${i}" data-set="${j}" aria-label="Remove set ${j + 1}">✕</button>
      </div>
      ${hintButton(i, j, s, data.unit)}
      <div class="field-error set-error" id="err-${i}-${j}" aria-live="polite">${esc(setErrorText(s))}</div>`).join('')}
      <button class="btn small secondary" data-action="add-set" data-ex="${i}">+ Add set</button>
    </section>`).join('');
}

// "Same as last time" under a set started from a workout: copies last time's numbers
// (shown greyed out in the boxes) into the set. Hidden once the set matches them.
function hintButton(i, j, set, unit) {
  const h = set.hint;
  if (!h || (h.reps == null && h.weight == null)) return '';
  if (set.reps === h.reps && set.weight === h.weight && !set._raw) return '';
  const parts = [h.reps != null ? `${h.reps} reps` : '', h.weight != null ? `${numText(h.weight)} ${unit}` : ''].filter(Boolean).join(' × ');
  return `<button class="same-btn" data-action="use-hint" data-ex="${i}" data-set="${j}">↺ Same as last time <span>(${esc(parts)})</span></button>`;
}

// A set may carry `_raw`: text typed into a box that isn't a valid number yet.
// It is kept (so the box still shows what was typed) but never saved to a session.
// A set may also carry `hint`: last time's numbers, shown as grey placeholder text only.
function stepper(i, j, field, set, mode) {
  const label = field === 'reps' ? 'reps' : 'weight';
  const raw = set._raw?.[field];
  const hint = set.hint?.[field];
  return `<div class="stepper">
    <button data-action="step" data-ex="${i}" data-set="${j}" data-k="${field}" data-d="-1" aria-label="Less ${label}">−</button>
    <input type="text" inputmode="${mode}" data-field="${field}" data-ex="${i}" data-set="${j}" value="${esc(raw ?? numText(set[field]))}"
      ${hint != null ? `placeholder="${esc(numText(hint))}" ` : ''}autocomplete="off" aria-label="Set ${j + 1} ${label}${hint != null ? `, last time ${esc(numText(hint))}` : ''}" aria-describedby="err-${i}-${j}"${raw != null ? ' aria-invalid="true"' : ''}>
    <button data-action="step" data-ex="${i}" data-set="${j}" data-k="${field}" data-d="1" aria-label="More ${label}">+</button>
  </div>`;
}

function setErrorText(set) {
  const parts = [];
  for (const [field, label] of [['reps', 'Reps'], ['weight', 'Weight']]) {
    const raw = set._raw?.[field];
    if (raw == null) continue;
    const error = parseNumberInput(raw, { whole: field === 'reps' }).error || 'Check this number';
    parts.push(`${label}: ${error.charAt(0).toLowerCase()}${error.slice(1)}`);
  }
  return parts.join(' · ');
}

function setRaw(set, field, text) {
  if (text == null) {
    if (set._raw) {
      delete set._raw[field];
      if (!Object.keys(set._raw).length) delete set._raw;
    }
  } else {
    set._raw = { ...set._raw, [field]: text };
  }
}

function showSetError(i, j, set) {
  const err = document.getElementById(`err-${i}-${j}`);
  if (err) err.textContent = setErrorText(set);
}

function updateLoggerField(el) {
  const d = logger.data;
  const f = el.dataset.field;
  if (f === 'date') d.date = el.value;
  else if (f === 'note') d.note = el.value;
  else {
    const i = Number(el.dataset.ex);
    const ex = d.exercises[i];
    if (!ex) return;
    if (f === 'ex-name') ex.name = el.value;
    else {
      const j = Number(el.dataset.set);
      const set = ex.sets[j];
      if (!set) return;
      const r = parseNumberInput(el.value, { whole: f === 'reps' });
      if (r.ok) {
        set[f] = r.value;
        setRaw(set, f, null);
        el.removeAttribute('aria-invalid');
      } else {
        setRaw(set, f, el.value);
        el.setAttribute('aria-invalid', 'true');
      }
      showSetError(i, j, set);
    }
  }
  markDirty();
}

function markDirty() {
  logger.dirty = true;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(flushDraft, 400);
}

// Saves the work-in-progress so nothing is lost if the app is closed mid-session.
function flushDraft() {
  clearTimeout(draftTimer);
  if (logger && logger.dirty && !logger.saved) {
    db.setMeta(logger.key, logger.data).catch((err) => console.error('Draft not saved', err));
  }
}

function redrawExercises() {
  document.getElementById('exercises').innerHTML = exercisesHtml(logger.data);
}

function stepValue(el) {
  const i = Number(el.dataset.ex);
  const j = Number(el.dataset.set);
  const k = el.dataset.k;
  const set = logger.data.exercises[i]?.sets[j];
  if (!set) return;
  const step = k === 'reps' ? 1 : weightStep(logger.data.unit);
  const start = set[k] ?? set.hint?.[k] ?? 0; // an empty box with a grey hint steps from the hint
  const next = Math.max(0, Math.round((start + Number(el.dataset.d) * step) * 100) / 100);
  set[k] = next;
  setRaw(set, k, null);
  const input = main.querySelector(`input[data-field="${k}"][data-ex="${i}"][data-set="${j}"]`);
  if (input) { input.value = numText(next); input.removeAttribute('aria-invalid'); }
  showSetError(i, j, set);
  markDirty();
}

// "Same as last time": copy the grey hint into the set as real numbers.
function useHint(i, j) {
  const set = logger.data.exercises[i]?.sets[j];
  if (!set?.hint) return;
  set.reps = set.hint.reps;
  set.weight = set.hint.weight;
  delete set._raw;
  redrawExercises();
  markDirty();
}

function addSet(i) {
  const ex = logger.data.exercises[i];
  const last = ex.sets[ex.sets.length - 1];
  // Copies the previous set's numbers (and its grey hint, if it has one).
  ex.sets.push(last ? { reps: last.reps, weight: last.weight, ...(last.hint ? { hint: { ...last.hint } } : {}) } : blankSet());
  redrawExercises();
  markDirty();
}

function removeSet(i, j) {
  logger.data.exercises[i].sets.splice(j, 1);
  redrawExercises();
  markDirty();
}

function addExercise() {
  logger.data.exercises.push(blankExercise());
  redrawExercises();
  markDirty();
  const inputs = main.querySelectorAll('input[data-field="ex-name"]');
  const input = inputs[inputs.length - 1];
  input.focus();
  input.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function removeExercise(i) {
  const ex = logger.data.exercises[i];
  const hasData = ex.name.trim() || ex.sets.some((s) => s.reps != null || s.weight != null);
  if (hasData && !(await confirmDialog('Remove exercise?', `<p>Remove <strong>${esc(ex.name || `exercise ${i + 1}`)}</strong> and its sets from this session?</p>`, 'Remove', true))) return;
  logger.data.exercises.splice(i, 1);
  redrawExercises();
  markDirty();
}

async function saveWorkout() {
  const L = logger;
  const d = L.data;
  if (!isDateStr(d.date)) { toast('Please choose a date'); return; }
  if (d.exercises.some((e) => e.sets.some((s) => s._raw))) {
    toast('Fix the highlighted boxes first');
    const bad = main.querySelector('input[aria-invalid="true"]');
    if (bad) { bad.focus(); bad.scrollIntoView({ block: 'center' }); }
    return;
  }
  // Only numbers actually entered are saved: an empty box (even with a grey hint) saves nothing.
  // An exercise from a workout (Start this workout) whose boxes were all left empty wasn't done,
  // so it's left out.
  const exercises = d.exercises
    .map((e) => ({
      name: e.name.trim(),
      planned: !!e.planned || e.sets.some((s) => s.hint),
      sets: e.sets.filter((s) => s.reps != null || s.weight != null).map((s) => ({ reps: s.reps, weight: s.weight })),
    }))
    .filter((e) => e.sets.length || (e.name && !e.planned))
    .map(({ name, sets }) => ({ name, sets }));
  if (exercises.some((e) => !e.name)) { toast('Give every exercise a name'); return; }
  if (!exercises.length) {
    toast(d.exercises.some((e) => e.planned) ? 'Nothing entered yet: type numbers or tap “Same as last time”' : 'Add at least one exercise');
    return;
  }
  // Typo check: much higher or lower than this client's last time?
  const sessions = await db.getByClient('workouts', L.clientId);
  const odd = unusualSets(exercises, d.unit, sessions, { date: d.date, excludeId: L.existing?.id, createdAt: L.existing?.createdAt ?? Infinity });
  if (odd.length && !(await confirmUnusual(odd, d.unit))) return;
  if (logger !== L) return; // left the screen meanwhile
  const now = Date.now();
  const isNew = !L.existing;
  const workout = {
    ...(L.existing || { id: newId(), clientId: L.clientId, createdAt: now }),
    date: d.date, unit: d.unit, note: d.note.trim(), exercises, updatedAt: now,
  };
  await db.put('workouts', workout);
  L.saved = true;
  clearTimeout(draftTimer);
  await db.delMeta(L.key);
  logger = null;
  toast('Session saved');
  await go('#/sessions');
  await afterChange(`${isNew ? 'Session logged' : 'Session edited'}: ${clientName(L.clientId)}`, L.clientId);
}

// "This is much higher/lower than last time (X). Save anyway?"
async function confirmUnusual(odd, unit, quick = false) {
  const fmt = (o, v) => (o.field === 'weight' ? `${fmtNum(v, 2)} ${unit}` : `${v} reps`);
  const items = odd.slice(0, 6).map((o) => `<li><strong>${esc(o.exercise)}</strong>, set ${o.set + 1}: ${esc(fmt(o, o.value))}
    is much ${o.direction} than last time (${esc(fmt(o, o.previous))}).</li>`).join('');
  const more = odd.length > 6 ? `<p class="small muted">…and ${odd.length - 6} more.</p>` : '';
  const where = (o) => (quick ? `<strong>${esc(o.exercise)}</strong>` : `<strong>${esc(o.exercise)}</strong>, set ${o.set + 1}`);
  if (quick) {
    const lines = odd.map((o) => `<p>This is much ${o.direction} than last time (${esc(fmt(o, o.previous))}): ${where(o)}, ${esc(fmt(o, o.value))}.</p>`).join('');
    return confirmDialog('Check these numbers', `${lines}<p>Save anyway?</p>`, 'Save anyway');
  }
  const single = odd.length === 1
    ? `<p>This is much ${odd[0].direction} than last time (${esc(fmt(odd[0], odd[0].previous))}): ${where(odd[0])}, ${esc(fmt(odd[0], odd[0].value))}.</p>`
    : `<ul>${items}</ul>${more}`;
  return confirmDialog('Check these numbers', `${single}<p>Save anyway?</p>`, 'Save anyway');
}

function clientName(id) {
  return state.clients.find((c) => c.id === id)?.name || 'client';
}

// Runs after every saved change to a client, session, workout or body weight, and after any restore:
//  1. saves an automatic snapshot inside the app (the newest 10 are kept),
//  2. counts the change, and every 10 changes asks for an external backup.
async function afterChange(reason, clientId = null) {
  try {
    await takeAutoSnapshot(reason, clientId);
  } catch (err) {
    console.error('Snapshot not saved', err);
    toast('Saved, but the automatic snapshot failed');
  }
  state.changesSinceBackup += 1;
  await db.setMeta('changesSinceBackup', state.changesSinceBackup);
  const n = state.changesSinceBackup;
  if (n >= REMIND_AFTER_CHANGES && n % REMIND_AFTER_CHANGES === 0) {
    await render(); // refresh the backup banner
    const ok = await confirmDialog('Time to back up',
      `<p>You’ve made <strong>${n} changes</strong> since your last backup.</p>
       <p>A backup file protects your clients’ records if this phone is lost or its storage is cleared.</p>`,
      'Back up now');
    if (ok) await exportBackup();
  }
}

async function cancelWorkout() {
  const L = logger;
  if (L.dirty && !(await confirmDialog('Discard changes?', '<p>Anything you entered on this screen will be lost.</p>', 'Discard', true))) return;
  L.saved = true; // stops the draft being saved again
  await db.delMeta(L.key);
  logger = null;
  await go(L.existing ? '#/sessions' : `#/client/${encodeURIComponent(L.clientId)}`);
}

async function discardDraft() {
  const L = logger;
  L.saved = true;
  await db.delMeta(L.key);
  logger = null;
  await render();
  toast('Unsaved changes discarded');
}

async function deleteWorkout() {
  const L = logger;
  if (!(await confirmDialog('Delete this session?', `<p>The session from <strong>${esc(formatDate(L.existing.date))}</strong> will be deleted.</p>
    <p class="small muted">If you change your mind, use Settings → Restore a snapshot.</p>`, 'Delete', true))) return;
  L.saved = true;
  await db.del('workouts', L.existing.id);
  await db.delMeta(L.key);
  logger = null;
  toast('Session deleted');
  await go('#/sessions');
  await afterChange(`Session deleted: ${clientName(L.clientId)}`, L.clientId);
}

// ===================================================================
// Body weight
// ===================================================================

async function viewBodyWeightForm(id) {
  let entry = null;
  let client;
  if (id === 'new') {
    client = selectedClient();
    if (!client) return noClientView();
  } else {
    entry = await db.get('bodyweights', id);
    if (!entry) return notFound('entry');
    client = state.clients.find((x) => x.id === entry.clientId);
    if (!client) return notFound('client');
    if (state.selectedId !== client.id) await selectClient(client.id);
  }
  const unit = entry?.unit || state.unit;
  return `<h1>${entry ? 'Edit body weight' : 'Add body weight'}</h1>
    <p class="subtitle">For ${esc(client.name)}</p>
    <form data-form="bodyweight" data-id="${entry ? esc(entry.id) : ''}" data-client="${esc(client.id)}" novalidate>
      <label class="field"><span>Date</span><input type="date" name="date" value="${esc(entry?.date || todayStr())}"></label>
      <div class="field">
        <label for="bw-weight">Body weight</label>
        <div class="weight-row">
          <input id="bw-weight" type="text" inputmode="decimal" name="weight" value="${entry ? esc(String(entry.weight)) : ''}" placeholder="e.g. 72.5" autocomplete="off" aria-describedby="bw-weight-error">
          <div class="segmented" role="group" aria-label="Unit">
            ${UNITS.map((u) => `<button type="button" data-action="pick-unit" data-unit="${u}" class="${u === unit ? 'on' : ''}">${u}</button>`).join('')}
          </div>
          <input type="hidden" name="unit" value="${unit}">
        </div>
        <div class="field-error" id="bw-weight-error" aria-live="polite"></div>
      </div>
      <label class="field"><span>Note <span class="hint">optional</span></span>
        <input type="text" name="note" value="${esc(entry?.note || '')}" placeholder="e.g. Morning, before breakfast" autocomplete="off"></label>
      <div class="btn-row"><a class="btn ghost" href="#/progress/body">Cancel</a><button class="btn primary" type="submit">Save</button></div>
    </form>
    ${entry ? `<button class="btn danger-outline block" data-action="delete-bodyweight" data-id="${esc(entry.id)}">Delete this entry</button>` : ''}`;
}

// Returns a short message if the body-weight box is wrong, or '' if it's fine.
// While typing, an empty box isn't flagged; on Save it is.
function bodyWeightError(text, saving) {
  const r = parseNumberInput(text);
  if (!r.ok) return r.error;
  if (r.value == null) return saving ? 'Enter a body weight' : '';
  if (r.value <= 0) return 'Must be more than 0';
  if (r.value > 1000) return 'That looks too high. Check the number.';
  return '';
}

function showBodyWeightError(input, message) {
  document.getElementById('bw-weight-error').textContent = message;
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

async function saveBodyWeight(form) {
  const fd = new FormData(form);
  const date = String(fd.get('date') || '');
  const unit = String(fd.get('unit'));
  if (!isDateStr(date)) { toast('Please choose a date'); return; }
  const weightInput = form.elements.weight;
  const problem = bodyWeightError(weightInput.value, true);
  showBodyWeightError(weightInput, problem);
  if (problem) { weightInput.focus(); return; }
  const weight = parseNumberInput(weightInput.value).value;
  const id = form.dataset.id;
  const existing = id ? await db.get('bodyweights', id) : null;
  const now = Date.now();
  await db.put('bodyweights', {
    ...(existing || { id: newId(), clientId: form.dataset.client, createdAt: now }),
    date, weight, unit: UNITS.includes(unit) ? unit : state.unit, note: String(fd.get('note') || '').trim(), updatedAt: now,
  });
  toast('Body weight saved');
  await go('#/progress/body');
  await afterChange(`Body weight ${existing ? 'edited' : 'added'}: ${clientName(form.dataset.client)}`, form.dataset.client);
}

async function deleteBodyWeight(id) {
  if (!(await confirmDialog('Delete this entry?', `<p>This body-weight entry will be deleted.</p>
    <p class="small muted">If you change your mind, use Settings → Restore a snapshot.</p>`, 'Delete', true))) return;
  const entry = await db.get('bodyweights', id);
  await db.del('bodyweights', id);
  toast('Entry deleted');
  await go('#/progress/body');
  await afterChange(`Body weight deleted: ${clientName(entry?.clientId)}`, entry?.clientId);
}

// ===================================================================
// Progress tab
// ===================================================================

// Four numbers for the selected client: this month's sessions, sets and volume, plus latest body weight.
function statsGrid(workouts, bodyweights) {
  const m = monthStats(workouts, state.unit);
  const latest = bodyweights[0];
  const vol = Math.round(m.volume);
  return `<div class="stats">
    <div class="stat"><div class="stat-label">Sessions this month</div><div class="stat-value">${m.sessions}</div></div>
    <div class="stat"><div class="stat-label">Sets this month</div><div class="stat-value">${m.sets}</div></div>
    <div class="stat"><div class="stat-label">Volume this month</div>
      <div class="stat-value yellow">${vol > 0 ? `${vol.toLocaleString('en-GB')}<span class="unit">${state.unit}</span>` : '—'}</div></div>
    <div class="stat"><div class="stat-label">Latest body weight</div>
      ${latest
        ? `<div class="stat-value">${esc(fmtNum(convert(latest.weight, latest.unit, state.unit), 1))}<span class="unit">${state.unit}</span></div>
           <div class="stat-note">${esc(relativeDate(latest.date))}</div>`
        : '<div class="stat-value">—</div>'}</div>
  </div>`;
}

// Mon–Sun strip; green days = trained. ‹ › step through weeks (not into the future).
function weekStripHtml(workouts) {
  const days = weekStrip(workouts, state.weekOffset);
  const first = days[0].date;
  const label = state.weekOffset === 0 ? 'This week' : state.weekOffset === -1 ? 'Last week' : `Week of ${formatDateShort(first)}`;
  const count = days.filter((d) => d.trained).length;
  return `<div class="week">
    <div class="week-head">
      <button class="icon-btn" data-action="week-prev" aria-label="Previous week">‹</button>
      <span>${esc(label)} · ${plural(count, 'session day')}</span>
      <button class="icon-btn" data-action="week-next" aria-label="Next week"${state.weekOffset >= 0 ? ' disabled' : ''}>›</button>
    </div>
    <div class="week-days">${days.map((d) => `<div class="week-day${d.trained ? ' trained' : ''}${d.today ? ' today' : ''}${d.future ? ' future' : ''}"
        aria-label="${esc(formatDate(d.date))}${d.trained ? ', trained' : ''}">
        <div class="letter">${d.letter}</div><div class="num">${d.day}</div></div>`).join('')}</div>
  </div>`;
}

async function viewProgress(tab) {
  const c = selectedClient();
  if (!c) return noClientView();
  const [allWorkouts, allBody] = await Promise.all([db.getByClient('workouts', c.id), db.getByClient('bodyweights', c.id)]);
  sortRecent(allWorkouts);
  sortRecent(allBody);
  const tabs = `<div class="segmented" role="tablist">
    <a href="#/progress/body" class="${tab === 'body' ? 'on' : ''}" role="tab">Body weight</a>
    <a href="#/progress/exercises" class="${tab !== 'body' ? 'on' : ''}" role="tab">Exercises</a></div>`;
  const head = `<h1>Progress</h1><p class="subtitle">For ${esc(c.name)} · weights in ${state.unit}</p>
    ${statsGrid(allWorkouts, allBody)}${weekStripHtml(allWorkouts)}${tabs}`;

  if (tab === 'body') {
    const entries = allBody;
    let body = '<a class="btn secondary block" href="#/bodyweight/new">+ Add body weight</a>';
    if (!entries.length) {
      body += `<div class="empty"><p>No body-weight entries for ${esc(c.name)} yet.</p></div>`;
    } else {
      if (entries.length >= 2) {
        const first = entries[entries.length - 1];
        const diff = convert(entries[0].weight, entries[0].unit, state.unit) - convert(first.weight, first.unit, state.unit);
        const r = Math.round(diff * 10) / 10;
        body += `<div class="notice">Change since first entry (${esc(formatDateShort(first.date))}):
          <strong>${r === 0 ? 'no change' : `${r > 0 ? '+' : '−'}${fmtNum(Math.abs(r), 1)} ${state.unit}`}</strong></div>`;
      }
      body += bodyWeightList(entries);
    }
    return head + body;
  }

  // Exercises: every exercise this client has logged; tap one for its history.
  const list = loggedExercises(allWorkouts);
  return head + (list.length ? exerciseListHtml(list)
    : `<div class="empty"><p>No exercises logged for ${esc(c.name)} yet.</p><p>Tap <strong>Log Session</strong> below to start.</p></div>`);
}

// ===================================================================
// Workouts tab: saved workout plans (Push, Pull, Legs...) for the selected client
// ===================================================================

const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || 0) - (b.createdAt || 0);

async function clientPlans(clientId) {
  return (await db.getByClient('plans', clientId)).sort(byOrder);
}

async function viewPlans() {
  const c = selectedClient();
  if (!c) return noClientView();
  const [plans, sessions] = await Promise.all([clientPlans(c.id), db.getByClient('workouts', c.id)]);
  const exerciseCount = loggedExercises(sessions).length;
  const reorder = state.reorderPlans && plans.length > 1;
  const rows = plans.map((p, i) => reorder
    ? `<div class="row">
        <div class="row-main"><div class="row-title">${esc(p.name)}</div>
          <div class="row-sub">${plural(p.exercises.length, 'exercise')}</div></div>
        <button class="icon-btn" data-action="plan-move" data-id="${esc(p.id)}" data-d="-1" aria-label="Move ${esc(p.name)} up"${i === 0 ? ' disabled' : ''}>↑</button>
        <button class="icon-btn" data-action="plan-move" data-id="${esc(p.id)}" data-d="1" aria-label="Move ${esc(p.name)} down"${i === plans.length - 1 ? ' disabled' : ''}>↓</button>
      </div>`
    : `<a class="row" href="#/plan/${encodeURIComponent(p.id)}">
        <div class="row-main"><div class="row-title">${esc(p.name)}</div>
          <div class="row-sub">${plural(p.exercises.length, 'exercise')}</div></div>
        <span class="chev" aria-hidden="true">›</span>
      </a>`).join('');
  return `<div class="page-head"><h1>Workouts</h1>
      ${plans.length > 1 ? `<button class="btn small secondary" data-action="plan-reorder">${reorder ? 'Done' : 'Reorder'}</button>` : ''}</div>
    <p class="subtitle">For ${esc(c.name)}</p>
    ${plans.length
      ? `<div class="list">${rows}</div>`
      : `<p class="muted">No workouts yet. A workout is a saved list of exercises, such as Push, Pull or Legs, that you can start in one tap.</p>`}
    <a class="btn secondary block" href="#/plan/new">+ New workout</a>
    <div class="list">
      <a class="row" href="#/exercises">
        <div class="row-main"><div class="row-title">All exercises</div>
          <div class="row-sub">${exerciseCount ? `${plural(exerciseCount, 'exercise')} logged for ${esc(c.name)}` : 'Nothing logged yet'}</div></div>
        <span class="chev" aria-hidden="true">›</span>
      </a>
    </div>`;
}

// ↑ / ↓ in reorder mode: swap with the neighbour and save both positions together.
// A reorder (several ↑ ↓ taps) counts as ONE change: one snapshot, one step toward the
// backup reminder. Recorded when "Done" is tapped or the Workouts tab is left.
async function recordReorder() {
  const clientId = state.reorderedFor;
  if (!clientId) return;
  state.reorderedFor = null;
  await afterChange(`Workouts reordered: ${clientName(clientId)}`, clientId);
}

async function movePlan(id, d) {
  const c = selectedClient();
  if (!c) return;
  const plans = await clientPlans(c.id);
  const i = plans.findIndex((p) => p.id === id);
  const j = i + d;
  if (i < 0 || j < 0 || j >= plans.length) return;
  [plans[i], plans[j]] = [plans[j], plans[i]];
  const now = Date.now();
  await db.putMany('plans', plans.map((p, k) => ({ ...p, order: k, updatedAt: p.order === k ? p.updatedAt : now })));
  state.reorderedFor = c.id; // recorded as one change when reordering is finished
  await render();
}

// ---------- One workout: its exercises, when each was last done, and Start ----------

async function viewPlan(id) {
  const plan = await db.get('plans', id);
  if (!plan) return notFound('workout');
  const c = state.clients.find((x) => x.id === plan.clientId);
  if (!c) return notFound('client');
  if (state.selectedId !== c.id) await selectClient(c.id);
  const sessions = await db.getByClient('workouts', c.id);
  const rows = plan.exercises.map((name) => {
    const last = lastDone(sessions, name);
    return `<a class="row" href="#/exercise/${encodeURIComponent(name)}">
      <div class="row-main"><div class="row-title">${esc(name)}</div></div>
      <div class="row-side"><span class="date${last ? '' : ' never'}">${last ? esc(relativeDate(last)) : 'Never'}</span></div>
      <span class="chev" aria-hidden="true">›</span>
    </a>`;
  }).join('');
  return `<div class="page-head"><h1>${esc(plan.name)}</h1>
      <a class="btn small secondary" href="#/plan/${encodeURIComponent(plan.id)}/edit">Edit</a></div>
    <p class="subtitle">For ${esc(c.name)} · ${plural(plan.exercises.length, 'exercise')}</p>
    ${plan.exercises.length
      ? `<button class="btn primary block" data-action="start-plan" data-id="${esc(plan.id)}">Start this workout</button>
         <div class="list">${rows}</div>`
      : `<p class="muted">This workout has no exercises yet.</p>
         <a class="btn primary block" href="#/plan/${encodeURIComponent(plan.id)}/edit">Add exercises</a>`}
    <a class="btn ghost block" href="#/workouts">All workouts</a>`;
}

// "Start this workout": opens Log Session filled with this workout's exercises and last time's sets.
async function startPlan(id) {
  const plan = await db.get('plans', id);
  if (!plan) { toast('That workout no longer exists'); return; }
  if (!(await clearDraftFor(plan.clientId, `the workout “${plan.name}”`))) return;
  if (state.selectedId !== plan.clientId) await selectClient(plan.clientId);
  const sessions = await db.getByClient('workouts', plan.clientId);
  pendingRepeat = { clientId: plan.clientId, data: startFromPlan(plan, sessions, todayStr(), state.unit) };
  await go('#/session/new');
}

// ---------- Create / edit a workout ----------

async function viewPlanEdit(id) {
  let plan = null;
  let client;
  if (id) {
    plan = await db.get('plans', id);
    if (!plan) return notFound('workout');
    client = state.clients.find((x) => x.id === plan.clientId);
    if (!client) return notFound('client');
    if (state.selectedId !== client.id) await selectClient(client.id);
  } else {
    client = selectedClient();
    if (!client) return noClientView();
  }
  const sessions = await db.getByClient('workouts', client.id);
  const E = {
    existing: plan,
    clientId: client.id,
    name: plan ? plan.name : '',
    exercises: plan ? [...plan.exercises] : [],
    known: loggedExercises(sessions).map((x) => x.name), // names this client has logged
    query: '',
    dirty: false,
  };
  const html = `<h1>${plan ? 'Edit workout' : 'New workout'}</h1>
    <p class="subtitle">For ${esc(client.name)}</p>
    <label class="field"><span>Name</span>
      <input type="text" id="plan-name" value="${esc(E.name)}" placeholder="e.g. Push, Pull, Legs" autocomplete="off" autocapitalize="words" maxlength="60"></label>
    <h2>Exercises</h2>
    <div id="plan-exercises">${planExercisesHtml(E)}</div>
    <label class="field"><span>Add an exercise</span>
      <input type="search" id="plan-search" class="search" placeholder="Search or type a new exercise" autocomplete="off" autocapitalize="words" maxlength="80"></label>
    <div id="plan-suggestions">${planSuggestionsHtml(E)}</div>
    <div class="btn-row">
      <button class="btn ghost" data-action="plan-cancel">Cancel</button>
      <button class="btn primary" data-action="plan-save">${plan ? 'Save changes' : 'Save workout'}</button>
    </div>
    ${plan ? '<button class="btn danger-outline block" data-action="plan-delete">Delete workout</button>' : ''}`;
  return { html, after: () => { E.hash = location.hash; planEdit = E; } };
}

function planExercisesHtml(E) {
  if (!E.exercises.length) return '<p class="muted small">No exercises yet. Search below to add some.</p>';
  return `<div class="list">${E.exercises.map((name, i) => `<div class="row plan-ex">
      <span class="ex-num">${i + 1}</span>
      <div class="row-main"><div class="row-title">${esc(name)}</div></div>
      <button class="icon-btn" data-action="plan-ex-move" data-i="${i}" data-d="-1" aria-label="Move ${esc(name)} up"${i === 0 ? ' disabled' : ''}>↑</button>
      <button class="icon-btn" data-action="plan-ex-move" data-i="${i}" data-d="1" aria-label="Move ${esc(name)} down"${i === E.exercises.length - 1 ? ' disabled' : ''}>↓</button>
      <button class="icon-btn" data-action="plan-ex-remove" data-i="${i}" aria-label="Remove ${esc(name)}">✕</button>
    </div>`).join('')}</div>`;
}

// Suggestions: names this client has logged that match the search (and aren't in the
// workout yet), plus "Add “…”" for a new name.
function planSuggestionsHtml(E) {
  const q = exerciseKey(E.query);
  const inPlan = new Set(E.exercises.map(exerciseKey));
  const matches = E.known.filter((n) => !inPlan.has(exerciseKey(n)) && (!q || exerciseKey(n).includes(q))).slice(0, q ? 8 : 12);
  const typed = E.query.trim().replace(/\s+/g, ' ');
  const exact = typed && (inPlan.has(q) || E.known.some((n) => exerciseKey(n) === q));
  let html = '';
  if (typed && !exact) {
    html += `<button class="suggest new" data-action="plan-ex-add" data-name="${esc(typed)}">+ Add “${esc(typed)}”</button>`;
  }
  html += matches.map((n) => `<button class="suggest" data-action="plan-ex-add" data-name="${esc(n)}">+ ${esc(n)}</button>`).join('');
  if (typed && inPlan.has(q)) html += `<p class="muted small">“${esc(typed)}” is already in this workout.</p>`;
  if (!html && !E.known.length) html = '<p class="muted small">Type an exercise name, then tap Add.</p>';
  return html ? `<div class="suggestions">${!q && matches.length ? '<p class="hint">Used before by this client:</p>' : ''}${html}</div>` : '';
}

function redrawPlanEdit() {
  document.getElementById('plan-exercises').innerHTML = planExercisesHtml(planEdit);
  document.getElementById('plan-suggestions').innerHTML = planSuggestionsHtml(planEdit);
}

function planAddExercise(name) {
  const E = planEdit;
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (!clean) return;
  if (E.exercises.some((n) => exerciseKey(n) === exerciseKey(clean))) { toast('Already in this workout'); return; }
  E.exercises.push(clean);
  E.query = '';
  E.dirty = true;
  const search = document.getElementById('plan-search');
  if (search) search.value = '';
  redrawPlanEdit();
}

function planMoveExercise(i, d) {
  const list = planEdit.exercises;
  const j = i + d;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  planEdit.dirty = true;
  redrawPlanEdit();
}

function planRemoveExercise(i) {
  planEdit.exercises.splice(i, 1);
  planEdit.dirty = true;
  redrawPlanEdit();
}

async function savePlan() {
  const E = planEdit;
  const name = E.name.trim().replace(/\s+/g, ' ');
  if (!name) { toast('Give the workout a name'); document.getElementById('plan-name')?.focus(); return; }
  const others = (await clientPlans(E.clientId)).filter((p) => p.id !== E.existing?.id);
  if (others.some((p) => exerciseKey(p.name) === exerciseKey(name))) { toast(`There is already a workout called “${name}”`); return; }
  const now = Date.now();
  const plan = {
    ...(E.existing || { id: newId(), clientId: E.clientId, createdAt: now, order: others.reduce((m, p) => Math.max(m, (p.order ?? 0) + 1), 0) }),
    name, exercises: [...E.exercises], updatedAt: now,
  };
  await db.put('plans', plan);
  planEdit = null;
  toast(E.existing ? 'Workout saved' : 'Workout created');
  await go(`#/plan/${encodeURIComponent(plan.id)}`);
  await afterChange(`Workout ${E.existing ? 'edited' : 'created'}: ${name} · ${clientName(E.clientId)}`, E.clientId);
}

async function cancelPlanEdit() {
  const E = planEdit;
  if (E.dirty && !(await confirmDialog('Discard changes?', '<p>Changes to this workout will be lost.</p>', 'Discard', true))) return;
  planEdit = null;
  await go(E.existing ? `#/plan/${encodeURIComponent(E.existing.id)}` : '#/workouts');
}

async function deletePlan() {
  const E = planEdit;
  if (!E.existing) return;
  const ok = await confirmDialog(`Delete “${E.existing.name}”?`,
    `<p>The workout <strong>${esc(E.existing.name)}</strong> will be deleted. Logged sessions are not affected.</p>
     <p class="small muted">If you change your mind, use Settings → Restore a snapshot.</p>`, 'Delete', true);
  if (!ok) return;
  await db.del('plans', E.existing.id);
  planEdit = null;
  toast('Workout deleted');
  await go('#/workouts');
  await afterChange(`Workout deleted: ${E.existing.name} · ${clientName(E.clientId)}`, E.clientId);
}

// ---------- All exercises this client has logged ----------

function exerciseListHtml(list) {
  return `<div class="list">${list.map((x) => `<a class="row" href="#/exercise/${encodeURIComponent(x.name)}">
      <div class="row-main"><div class="row-title">${esc(x.name)}</div>
        <div class="row-sub">${plural(x.count, 'session')}</div></div>
      <div class="row-side"><span class="date">${esc(relativeDate(x.lastDate))}</span></div>
      <span class="chev" aria-hidden="true">›</span>
    </a>`).join('')}</div>`;
}

async function viewAllExercises() {
  const c = selectedClient();
  if (!c) return noClientView();
  const list = loggedExercises(await db.getByClient('workouts', c.id));
  return `<h1>All exercises</h1>
    <p class="subtitle">Everything ${esc(c.name)} has logged</p>
    ${list.length ? exerciseListHtml(list)
      : `<div class="empty"><p>No exercises logged for ${esc(c.name)} yet.</p><p>Tap <strong>Log Session</strong> below to start.</p></div>`}
    <a class="btn ghost block" href="#/workouts">Back to workouts</a>`;
}

// ---------- Exercise history ----------

// "▲ +2 (+20%)": green up = better, red down = worse, grey = no change.
function changeHtml(ch, fmt) {
  if (ch.diff == null) return '<span class="chg same">—</span>';
  if (ch.dir === 'same') return '<span class="chg same">– No change</span>';
  const sign = ch.dir === 'up' ? '+' : '−';
  const pct = ch.pct == null ? '' : ` (${sign}${Math.abs(ch.pct)}%)`;
  return `<span class="chg ${ch.dir}"><span aria-hidden="true">${ch.dir === 'up' ? '▲' : '▼'}</span>
    <span class="visually-hidden">${ch.dir === 'up' ? 'Up' : 'Down'}</span> ${sign}${esc(fmt(Math.abs(ch.diff)))}${pct}</span>`;
}

function compareCardHtml(cmp) {
  const u = state.unit;
  const whole = (v) => Math.round(v).toLocaleString('en-GB');
  const rows = [
    ['Sets', cmp.sets, whole],
    ['Reps', cmp.reps, whole],
    ['Volume', cmp.volume, (v) => `${whole(v)} ${u}`],
    [`${u} per rep`, cmp.perRep, (v) => fmtNum(v, 1)],
  ];
  return `<div class="card compare">
    <div class="compare-head">Compared to previous</div>
    <div class="compare-sub">${esc(formatDateShort(cmp.latestDate))} vs ${esc(formatDateShort(cmp.previousDate))}</div>
    ${rows.map(([label, ch, fmt]) => `<div class="compare-row">
      <span class="compare-label">${esc(label)}</span>
      <span class="compare-now">${ch.now == null ? '—' : esc(fmt(ch.now))}</span>
      ${changeHtml(ch, fmt)}
    </div>`).join('')}
  </div>`;
}

function historySetHtml(s, j, unit) {
  const w = s.weight == null ? null : convert(s.weight, unit, state.unit);
  return `<div class="hset">
    <span class="hset-num">${j + 1}</span>
    <span class="hset-reps">${s.reps == null ? '—' : s.reps}<small>reps</small></span>
    <span class="hset-weight">${w == null ? '—' : esc(fmtNum(w, 2))}<small>${w == null ? '' : state.unit}</small></span>
  </div>`;
}

async function viewExerciseHistory(rawName) {
  const c = selectedClient();
  if (!c) return noClientView();
  const sessions = await db.getByClient('workouts', c.id);
  const history = exerciseHistory(sessions, rawName);
  const name = history.length
    ? (sessions.find((w) => w.id === history[0].sessionId)?.exercises.find((e) => exerciseKey(e.name) === exerciseKey(rawName))?.name.trim() || rawName)
    : rawName.trim();
  if (!name) return notFound('exercise');
  const cmp = compareLatest(history, state.unit);
  const last = history.find((h) => h.sets.length)?.sets.slice(-1)[0];
  const lastWeight = last?.weight == null ? null : convert(last.weight, history.find((h) => h.sets.length).unit, state.unit);

  // Group by date (two sessions on one day appear under one date).
  const groups = [];
  for (const h of history) {
    let g = groups[groups.length - 1];
    if (!g || g.date !== h.date) { g = { date: h.date, items: [] }; groups.push(g); }
    g.items.push(h);
  }
  const historyHtml = groups.map((g) => `<div class="hday">
      <div class="hday-head"><span>${esc(formatDate(g.date))}</span><span class="date">${esc(relativeDate(g.date))}</span></div>
      ${g.items.map((h) => `<a class="card hcard" href="#/session/${encodeURIComponent(h.sessionId)}" aria-label="Open the session from ${esc(formatDate(h.date))}">
        ${h.sets.length ? h.sets.map((s, j) => historySetHtml(s, j, h.unit)).join('') : '<p class="muted small no-margin">No sets recorded</p>'}
      </a>`).join('')}
    </div>`).join('');

  return `<div class="page-head"><h1>${esc(name)}</h1>
      <button class="round-add" data-action="quick-set-open" aria-label="Log a set of ${esc(name)} for today" aria-expanded="false" aria-controls="quick-set">+</button></div>
    <p class="subtitle">For ${esc(c.name)} · weights in ${state.unit}</p>
    <form id="quick-set" class="card quick-set" data-form="quick-set" data-name="${esc(name)}" hidden novalidate>
      <div class="quick-head">Log a set for today</div>
      <div class="quick-grid">
        <label class="field"><span>Reps</span>
          <input type="text" inputmode="numeric" name="reps" id="qs-reps" value="" placeholder="${last?.reps ?? ''}" autocomplete="off"></label>
        <label class="field"><span>Weight (${state.unit}) <span class="hint">optional</span></span>
          <input type="text" inputmode="decimal" name="weight" id="qs-weight" value="" placeholder="${lastWeight == null ? '' : esc(String(Math.round(lastWeight * 100) / 100))}" autocomplete="off"></label>
      </div>
      ${last ? `<button type="button" class="same-btn" data-action="quick-set-same" data-reps="${last.reps ?? ''}" data-weight="${lastWeight == null ? '' : Math.round(lastWeight * 100) / 100}">↺ Same as last time</button>` : ''}
      <div class="field-error" id="qs-error" aria-live="polite"></div>
      <p class="hint no-margin">Added to today’s session (a new session is started if there isn’t one today).</p>
      <div class="btn-row"><button type="button" class="btn ghost" data-action="quick-set-close">Cancel</button>
        <button type="submit" class="btn primary">Add set</button></div>
    </form>
    ${cmp ? compareCardHtml(cmp) : `<p class="muted small">${history.length ? 'Log this exercise in another session to see a comparison.' : `${esc(c.name)} hasn’t logged this exercise yet.`}</p>`}
    ${historyHtml}`;
}

function toggleQuickSet(open) {
  const form = document.getElementById('quick-set');
  if (!form) return;
  form.hidden = !open;
  main.querySelector('[data-action="quick-set-open"]')?.setAttribute('aria-expanded', String(open));
  if (open) { form.querySelector('#qs-reps').focus(); form.querySelector('#qs-error').textContent = ''; }
}

// "+" on Exercise history: add one set to today's session for this client.
async function saveQuickSet(form) {
  const c = selectedClient();
  if (!c) return;
  const err = form.querySelector('#qs-error');
  const reps = parseNumberInput(form.elements.reps.value, { whole: true });
  const weight = parseNumberInput(form.elements.weight.value, { whole: false });
  const problems = [];
  if (!reps.ok) problems.push(`Reps: ${reps.error}`);
  else if (reps.value == null) problems.push('Reps: enter the number of reps');
  if (!weight.ok) problems.push(`Weight: ${weight.error}`);
  const mark = (el, bad) => (bad ? el.setAttribute('aria-invalid', 'true') : el.removeAttribute('aria-invalid'));
  mark(form.elements.reps, !reps.ok || reps.value == null);
  mark(form.elements.weight, !weight.ok);
  if (problems.length) { err.textContent = problems.join(' · '); return; }
  const name = form.dataset.name;
  // Typo check against the last set logged for this exercise (the grey hint).
  const same = form.querySelector('[data-action="quick-set-same"]');
  if (same) {
    const odd = [];
    const prev = { reps: same.dataset.reps === '' ? null : Number(same.dataset.reps), weight: same.dataset.weight === '' ? null : Number(same.dataset.weight) };
    for (const [field, value] of [['reps', reps.value], ['weight', weight.value]]) {
      const p = prev[field];
      if (value == null || p == null || value <= 0 || p <= 0) continue;
      if (value > p * 3) odd.push({ exercise: name, set: 0, field, value, previous: p, direction: 'higher' });
      else if (value * 3 < p) odd.push({ exercise: name, set: 0, field, value, previous: p, direction: 'lower' });
    }
    if (odd.length && !(await confirmUnusual(odd, state.unit, true))) return;
  }
  const sessions = await db.getByClient('workouts', c.id);
  const today = todayStr();
  const set = { reps: reps.value, weight: weight.value };
  // No saved session today, but a new session for today is being logged (unsaved)?
  // Then the set belongs to that session: add it there, so saving it later includes the set.
  const newKey = draftKey(c.id, 'new');
  const newDraft = await db.getMeta(newKey, null);
  if (newDraft && newDraft.date === today && !sessions.some((w) => w.date === today)) {
    const merged = addSetToToday([{ ...newDraft, id: 'new', clientId: c.id, date: today }], {
      clientId: c.id, name, set, unit: state.unit, today, newId, now: Date.now(),
    });
    await db.setMeta(newKey, { ...newDraft, exercises: merged.exercises });
    await render();
    await alertDialog('Added to the session in progress',
      '<p>You have an unsaved session for today, so the set was added to it. <strong>Open it from the Sessions tab and tap Save</strong> to keep it.</p>');
    return;
  }
  const session = addSetToToday(sessions, {
    clientId: c.id, name, set, unit: state.unit, today, newId, now: Date.now(),
  });
  // If that session has unsaved edits (a draft), add the set there too, so saving the
  // draft later can't drop it. Both are written together (all or nothing).
  const key = draftKey(c.id, session.id);
  const draft = await db.getMeta(key, null);
  const meta = [];
  if (draft) {
    const merged = addSetToToday([{ ...draft, id: session.id, clientId: c.id, date: today }], {
      clientId: c.id, name, set, unit: state.unit, today, newId, now: Date.now(),
    });
    meta.push({ key, value: { ...draft, exercises: merged.exercises } });
  }
  await db.putWithMeta('workouts', session, meta);
  toast('Set added to today’s session');
  await render();
  await afterChange(`Set added: ${name} · ${c.name}`, c.id);
}

// ===================================================================
// Settings, backup & restore
// ===================================================================

function snapshotRow(sn) {
  return `<button class="row row-button" data-action="restore-snapshot" data-id="${esc(sn.id)}">
    <div class="row-main">
      <div class="row-title">${esc(sn.reason || 'Snapshot')}</div>
      <div class="row-sub">${plural(sn.counts.clients, 'client')} · ${plural(sn.counts.workouts, 'session')} · ${plural(sn.counts.plans, 'workout')} · ${sn.counts.bodyweights} body-weight entries</div>
    </div>
    <div class="row-side"><span class="date">${esc(shortTime(sn.createdAt))}</span></div>
  </button>`;
}

// "20:58" for today, otherwise "5 Dec, 20:58".
function shortTime(ts) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return todayStr(d) === todayStr() ? time : `${formatDateShort(todayStr(d))}, ${time}`;
}

async function viewSettings() {
  const [snap, snapshots] = await Promise.all([getImportSnapshotInfo(), listAutoSnapshots()]);
  let usage = '';
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.usage != null) usage = `<li>Space used by the app: ${Math.max(1, Math.round(est.usage / 1024))} KB</li>`;
  } catch { /* not available */ }
  const persistText = state.persist === true
    ? '✅ The phone has agreed to keep this app’s data permanently.'
    : state.persist === 'unsupported'
      ? '⚠️ This browser can’t promise to keep the data permanently. Back up often.'
      : `⚠️ <strong>Not guaranteed.</strong> The phone may clear this app’s data if storage runs low. Back up often.
         <button class="btn small secondary" data-action="ask-persist">Ask again</button>`;
  return `<h1>Settings</h1>
    <h2>Units</h2>
    <div class="segmented" role="group" aria-label="Preferred unit">
      ${UNITS.map((u) => `<button data-action="set-unit" data-unit="${u}" class="${u === state.unit ? 'on' : ''}">${u === 'kg' ? 'Kilograms (kg)' : 'Pounds (lb)'}</button>`).join('')}
    </div>
    <p class="hint">Used for new entries and for showing weights. Saved records keep the unit they were entered in, so switching never changes your data.</p>

    <h2>Backup file</h2>
    ${backupLine()}
    <div class="notice warn"><strong>Backup files contain your clients’ data</strong> (names, contact details, notes, sessions, workouts and body weight) and are not encrypted.
      Save them somewhere private, such as a folder in your iCloud Drive. Don’t send them by email or messaging apps.</div>
    <p class="hint">“Back up now” opens the share sheet: choose <strong>Save to Files</strong>, pick a private folder, then tap Save.
      The file is named like client-log-backup-${todayStr()}.json.</p>
    <button class="btn secondary block" data-action="download-backup">Download backup file</button>
    <p class="hint">Use this if the share sheet doesn’t work.</p>
    <label class="btn secondary block">Import backup file…
      <input type="file" id="import-file" class="visually-hidden" accept=".json,application/json,text/plain"></label>
    <p class="hint">Import checks the whole file first and saves your current data before replacing anything.</p>

    <h2>Restore a snapshot</h2>
    <p class="hint">The app saves a snapshot inside itself after every change and keeps the last ${AUTO_SNAPSHOT_LIMIT}.
      Snapshots stay on this phone, so they don’t replace backup files.</p>
    ${snapshots.length
      ? `<div class="list">${snapshots.map(snapshotRow).join('')}</div>`
      : '<p class="muted small">No snapshots yet. One is saved automatically each time you change a client, session, workout or body weight.</p>'}
    ${snap ? `<button class="btn ghost block" data-action="undo-import">Undo last restore</button>
      <p class="hint">Brings back the data from just before the last restore (${esc(formatDateTime(snap.createdAt))}: ${plural(snap.counts.clients, 'client')}, ${plural(snap.counts.workouts, 'session')}, ${plural(snap.counts.plans, 'workout')}).</p>` : ''}

    <h2>Storage on this phone</h2>
    <ul class="status-list">
      <li>${state.installed ? '✅ Running as an installed app.' : '⚠️ Running in the browser. Install it: in Safari tap Share → “Add to Home Screen”.'}</li>
      <li>${persistText}</li>
      ${usage}
      <li>Your data is stored only on this device. The app never sends it anywhere.</li>
    </ul>

    <h2>About</h2>
    <p class="muted small">Client Log v${APP_VERSION}</p>`;
}

// "Back up now": one tap opens the share sheet (Save to Files). Where sharing files
// isn't possible, the file is downloaded instead.
async function exportBackup() {
  const file = await makeBackupFile();
  if (!file) return;
  const shareable = shareableFile(file);
  if (shareable) await shareBackup(shareable);
  else await downloadBackup(file);
}

async function makeBackupFile() {
  try {
    return backupToFile(await buildBackup());
  } catch (err) {
    await alertDialog('Backup failed', `<p>${esc(err.message)}</p>`);
    return null;
  }
}

async function shareBackup(file) {
  try {
    await shareFile(file);
    await recordBackup('Backup saved');
  } catch (err) {
    if (err.name === 'AbortError') {
      // iPhone reports "cancelled" both when the sheet is closed and sometimes after Save to Files.
      const saved = await askYesNo('Did you save the file?',
        `<p>The share sheet closed. If you chose <strong>Save to Files</strong> and saved <strong>${esc(file.name)}</strong>, tap Yes.</p>`,
        'Yes, saved', 'No');
      if (saved) await recordBackup('Backup recorded');
      else toast('Not backed up. Last backup unchanged.');
      return;
    }
    if (err.name === 'NotAllowedError') {
      // The phone wants a fresh tap before opening the share sheet.
      if (await confirmDialog('Backup ready', `<p>Your backup file <strong>${esc(file.name)}</strong> is ready.</p>`, 'Open share sheet')) {
        await shareBackup(file);
      }
      return;
    }
    const download = await confirmDialog('Share sheet didn’t open', `<p>${esc(err.message)}</p><p>Download the backup file instead?</p>`, 'Download backup file');
    if (download) await downloadBackup(file);
  }
}

// "Download backup file": a plain download, then ask whether it worked.
async function downloadBackup(file) {
  file = file || await makeBackupFile();
  if (!file) return;
  downloadFile(file);
  const saved = await askYesNo('Did the file download?',
    `<p>Check that <strong>${esc(file.name)}</strong> was saved (on iPhone: the Files app → Downloads).</p>`,
    'Yes, it downloaded', 'No');
  if (saved) await recordBackup('Backup recorded');
  else toast('Not backed up. Last backup unchanged.');
}

async function recordBackup(message) {
  await markBackedUp();
  state.lastBackupAt = Date.now();
  state.changesSinceBackup = 0;
  toast(message);
  await render();
}

async function askYesNo(title, bodyHtml, yesLabel, noLabel) {
  const value = await showModal(title, bodyHtml, [
    { label: noLabel, value: false, kind: 'ghost' },
    { label: yesLabel, value: true, kind: 'primary' },
  ]);
  return value === true;
}

async function restoreSnapshot(id) {
  const list = await listAutoSnapshots();
  const sn = list.find((x) => x.id === id);
  if (!sn) { toast('That snapshot no longer exists'); return; }
  const [cc, wc, bc, pc] = await Promise.all([db.count('clients'), db.count('workouts'), db.count('bodyweights'), db.count('plans')]);
  const ok = await confirmDialog('Restore this snapshot?',
    `<p>Snapshot from <strong>${esc(formatDateTime(sn.createdAt))}</strong> (${esc(sn.reason || '')}): ${plural(sn.counts.clients, 'client')}, ${plural(sn.counts.workouts, 'session')}, ${plural(sn.counts.plans, 'workout')}, ${sn.counts.bodyweights} body-weight entries.</p>
     <p>This will <strong>replace everything</strong> currently in the app (${plural(cc, 'client')}, ${plural(wc, 'session')}, ${plural(pc, 'workout')}, ${bc} body-weight entries).</p>
     <p>Your current data is saved first. If you change your mind, use <strong>Undo last restore</strong>.</p>`,
    'Replace and restore', true);
  if (!ok) return;
  try {
    await restoreAutoSnapshot(id);
  } catch (err) {
    await alertDialog('Restore failed', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`);
    return;
  }
  await loadState();
  updateDock();
  toast('Snapshot restored');
  await go('#/clients');
  await afterChange('Snapshot restored');
}

async function importBackup(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  let obj;
  try {
    obj = JSON.parse(await file.text());
  } catch {
    await alertDialog('Can’t read this file', '<p>This isn’t a Client Log backup file. <strong>Nothing was changed.</strong></p>');
    return;
  }
  const v = validateBackup(obj);
  if (!v.ok) {
    await alertDialog('This backup has problems', `<p><strong>Nothing was changed.</strong> Problems found:</p>
      <ul>${v.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`);
    return;
  }
  const [cc, wc, bc, pc] = await Promise.all([db.count('clients'), db.count('workouts'), db.count('bodyweights'), db.count('plans')]);
  const when = v.exportedAt ? formatDateTime(v.exportedAt) : 'an unknown date';
  const ok = await confirmDialog('Restore this backup?',
    `<p>Backup from <strong>${esc(when)}</strong>: ${plural(v.counts.clients, 'client')}, ${plural(v.counts.workouts, 'session')}, ${plural(v.counts.plans, 'workout')}, ${v.counts.bodyweights} body-weight entries.</p>
     <p>This will <strong>replace everything</strong> currently on this phone (${plural(cc, 'client')}, ${plural(wc, 'session')}, ${plural(pc, 'workout')}, ${bc} body-weight entries).</p>
     <p>Your current data is saved first. If you change your mind, use <strong>Undo last restore</strong> in Settings.</p>`,
    'Replace and restore', true);
  if (!ok) return;
  try {
    await restoreBackup(obj);
  } catch (err) {
    await alertDialog('Restore failed', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`);
    return;
  }
  await loadState();
  updateDock();
  toast('Backup restored');
  await go('#/clients');
  await afterChange('Backup file restored');
}

async function undoImport() {
  const snap = await getImportSnapshotInfo();
  if (!snap) return;
  const ok = await confirmDialog('Undo last restore?',
    `<p>This replaces the current data with what was in the app just before the last restore (${esc(formatDateTime(snap.createdAt))}).</p>`,
    'Undo restore', true);
  if (!ok) return;
  try {
    await undoLastImport();
  } catch (err) {
    await alertDialog('Undo failed', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`);
    return;
  }
  await loadState();
  updateDock();
  toast('Restore undone');
  await go('#/clients');
  await afterChange('Restore undone');
}

// ===================================================================
// Client switcher, dialogs and messages
// ===================================================================

let modalResolve = null;
let modalButtons = [];

function closeOverlay() {
  const resolve = modalResolve;
  modalResolve = null;
  overlayRoot.innerHTML = '';
  document.body.classList.remove('no-scroll');
  if (resolve) resolve(null);
}

function openSwitcher() {
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="Switch client">
      <div class="row-between"><h2 class="no-margin">Switch client</h2><button class="btn ghost small" data-action="close-overlay">Close</button></div>
      ${state.clients.some((c) => !c.archived) ? '<input type="search" id="switcher-search" class="search" placeholder="Search clients" autocomplete="off" aria-label="Search clients">' : ''}
      <div id="switcher-list">${switcherListHtml('')}</div>
      <a class="btn secondary block" href="#/client/new">+ New client</a>
    </div>`;
  document.body.classList.add('no-scroll');
}

function switcherListHtml(query) {
  const q = query.trim().toLowerCase();
  const list = state.clients.filter((c) => !c.archived && (!q || c.name.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!state.clients.some((c) => !c.archived)) return '<p class="muted">No clients yet.</p>';
  if (!list.length) return `<p class="muted">No clients match “${esc(query)}”.</p>`;
  return list.map((c) => `<button class="switch-item${c.id === state.selectedId ? ' selected' : ''}" data-action="switch-client" data-id="${esc(c.id)}">
      <span class="avatar-sm" aria-hidden="true">${esc(initials(c.name))}</span>
      <span class="row-main">${esc(c.name)}${c.goal ? `<span class="row-sub">${esc(c.goal)}</span>` : ''}</span>
      ${c.id === state.selectedId ? '<span class="badge">Current</span>' : ''}
    </button>`).join('');
}

async function switchClient(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return;
  closeOverlay();
  if (!(await confirmLeavePlan())) return;
  if (logger) { flushDraft(); logger = null; }
  await selectClient(id);
  state.weekOffset = 0;
  const [page, sub] = routeParts();
  if (page === 'client' && sub !== 'new') await go(`#/client/${encodeURIComponent(id)}`);
  else if ((page === 'session' || page === 'workout') && sub !== 'new') await go('#/sessions');
  else if (page === 'plan' || page === 'exercise') await go('#/workouts');
  else if (page === 'bodyweight' && sub !== 'new') await go('#/progress/body');
  else if (page === 'progress' && sub === 'exercises') await go('#/progress/exercises');
  else await render();
  toast(`Switched to ${c.name}`);
}

function showModal(title, bodyHtml, buttons) {
  closeOverlay();
  return new Promise((resolve) => {
    modalButtons = buttons;
    overlayRoot.innerHTML = `<div class="backdrop"></div>
      <div class="modal" role="alertdialog" aria-modal="true" aria-label="${esc(title)}">
        <h2>${esc(title)}</h2>
        <div>${bodyHtml}</div>
        <div class="btn-row">${buttons.map((b, i) => `<button class="btn ${b.kind || ''}" data-action="modal-button" data-i="${i}">${esc(b.label)}</button>`).join('')}</div>
      </div>`;
    document.body.classList.add('no-scroll');
    modalResolve = resolve;
  });
}

async function confirmDialog(title, bodyHtml, okLabel, danger = false) {
  const value = await showModal(title, bodyHtml, [
    { label: 'Cancel', value: false, kind: 'ghost' },
    { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' },
  ]);
  return value === true;
}

function alertDialog(title, bodyHtml) {
  return showModal(title, bodyHtml, [{ label: 'OK', value: true, kind: 'primary' }]);
}

let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

// ===================================================================
// Event handling
// ===================================================================

const actions = {
  'open-switcher': () => openSwitcher(),
  'close-overlay': () => closeOverlay(),
  'switch-client': (el) => switchClient(el.dataset.id),
  'modal-button': (el) => {
    const button = modalButtons[Number(el.dataset.i)];
    const resolve = modalResolve;
    modalResolve = null;
    closeOverlay();
    if (resolve) resolve(button ? button.value : null);
  },
  'toggle-show-archived': () => {
    state.showArchived = !state.showArchived;
    document.getElementById('client-list').innerHTML = clientListHtml();
  },
  'toggle-archive': (el) => toggleArchive(el.dataset.id),
  'delete-client': (el) => deleteClient(el.dataset.id),
  'export': () => exportBackup(),
  'download-backup': () => downloadBackup(),
  'restore-snapshot': (el) => restoreSnapshot(el.dataset.id),
  'undo-import': () => undoImport(),
  'set-unit': async (el) => {
    state.unit = el.dataset.unit;
    await db.setMeta('unit', state.unit);
    toast(`Showing weights in ${state.unit}`);
    await render();
  },
  'ask-persist': async () => {
    await checkStorage();
    toast(state.persist === true ? 'Storage is now guaranteed' : 'The phone still hasn’t agreed. Keep backing up.');
    await render();
  },
  'pick-unit': (el) => {
    const group = el.closest('.weight-row');
    group.querySelector('input[name="unit"]').value = el.dataset.unit;
    group.querySelectorAll('[data-action="pick-unit"]').forEach((b) => b.classList.toggle('on', b === el));
  },
  'delete-bodyweight': (el) => deleteBodyWeight(el.dataset.id),
  'repeat-last': () => repeatLastWorkout(),
  'log-workout': () => logWorkout(),
  'week-prev': () => { state.weekOffset -= 1; return render(); },
  'week-next': () => { state.weekOffset = Math.min(0, state.weekOffset + 1); return render(); },
  // Workout logger
  'add-exercise': () => addExercise(),
  'remove-exercise': (el) => removeExercise(Number(el.dataset.ex)),
  'add-set': (el) => addSet(Number(el.dataset.ex)),
  'remove-set': (el) => removeSet(Number(el.dataset.ex), Number(el.dataset.set)),
  'step': (el) => stepValue(el),
  'save-workout': () => saveWorkout(),
  'cancel-workout': () => cancelWorkout(),
  'delete-workout': () => deleteWorkout(),
  'discard-draft': () => discardDraft(),
  'use-hint': (el) => useHint(Number(el.dataset.ex), Number(el.dataset.set)),
  // Workouts (saved plans)
  'plan-reorder': async () => {
    state.reorderPlans = !state.reorderPlans;
    await render();
    if (!state.reorderPlans) await recordReorder();
  },
  'plan-move': (el) => movePlan(el.dataset.id, Number(el.dataset.d)),
  'start-plan': (el) => startPlan(el.dataset.id),
  'plan-ex-add': (el) => planAddExercise(el.dataset.name),
  'plan-ex-move': (el) => planMoveExercise(Number(el.dataset.i), Number(el.dataset.d)),
  'plan-ex-remove': (el) => planRemoveExercise(Number(el.dataset.i)),
  'plan-save': () => savePlan(),
  'plan-cancel': () => cancelPlanEdit(),
  'plan-delete': () => deletePlan(),
  // Exercise history
  'quick-set-open': () => toggleQuickSet(document.getElementById('quick-set')?.hidden ?? false),
  'quick-set-close': () => toggleQuickSet(false),
  'quick-set-same': (el) => {
    const form = el.closest('form');
    form.elements.reps.value = el.dataset.reps;
    form.elements.weight.value = el.dataset.weight;
  },
};

const PLAN_ACTIONS = new Set(['plan-ex-add', 'plan-ex-move', 'plan-ex-remove', 'plan-save', 'plan-cancel', 'plan-delete']);
const LOGGER_ACTIONS = new Set(['use-hint', 'add-exercise', 'remove-exercise', 'add-set', 'remove-set', 'step', 'save-workout', 'cancel-workout', 'delete-workout', 'discard-draft']);
const SLOW_ACTIONS = new Set(['save-workout', 'delete-workout', 'delete-client', 'toggle-archive', 'export', 'undo-import', 'switch-client', 'delete-bodyweight', 'repeat-last', 'log-workout', 'download-backup', 'restore-snapshot',
  'plan-move', 'start-plan', 'plan-save', 'plan-delete', 'plan-cancel']);

async function onClick(e) {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const name = el.dataset.action;
  const fn = actions[name];
  if (!fn) return;
  e.preventDefault();
  if (LOGGER_ACTIONS.has(name) && !logger) return;
  if (PLAN_ACTIONS.has(name) && !planEdit) return;
  if (SLOW_ACTIONS.has(name)) {
    if (busy) return;
    busy = true;
    try { await fn(el, e); } catch (err) { console.error(err); await alertDialog('Something went wrong', `<p>${esc(err.message)}</p>`); } finally { busy = false; }
  } else {
    try { await fn(el, e); } catch (err) { console.error(err); toast(err.message); }
  }
}

function onInput(e) {
  const el = e.target;
  if (el.id === 'client-search') {
    state.search = el.value;
    document.getElementById('client-list').innerHTML = clientListHtml();
  } else if (el.id === 'switcher-search') {
    document.getElementById('switcher-list').innerHTML = switcherListHtml(el.value);
  } else if (el.id === 'plan-name' && planEdit) {
    planEdit.name = el.value;
    planEdit.dirty = true;
  } else if (el.id === 'plan-search' && planEdit) {
    planEdit.query = el.value;
    document.getElementById('plan-suggestions').innerHTML = planSuggestionsHtml(planEdit);
  } else if (el.id === 'bw-weight') {
    showBodyWeightError(el, bodyWeightError(el.value, false));
  } else if (logger && el.dataset.field) {
    updateLoggerField(el);
  }
}

function onChange(e) {
  const el = e.target;
  if (el.id === 'import-file') importBackup(el).catch((err) => alertDialog('Import failed', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`));
  else if (logger && el.dataset.field === 'date') updateLoggerField(el);
}

// Tapping a number box that already has a number selects all of it, so typing REPLACES
// the old number instead of adding digits to it ("8" + typing 10 must give 10, not 810).
// Runs when a box is focused AND on every tap (a second tap on a box that is already focused
// doesn't focus it again, but must still select, or typing would add digits again).
function onFocusIn(e) {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || !['numeric', 'decimal'].includes(el.inputMode) || !el.value) return;
  const selectAll = () => { if (document.activeElement === el) { try { el.setSelectionRange(0, el.value.length); } catch { el.select(); } } };
  selectAll();
  setTimeout(selectAll, 0); // iPhone moves the cursor after focusing; select again just after
  el.addEventListener('mouseup', (ev) => ev.preventDefault(), { once: true }); // keep the selection on tap release
}

// Enter in the workout editor's search box adds the typed exercise.
function onKeyDown(e) {
  if (e.key === 'Enter' && e.target.id === 'plan-search' && planEdit) {
    e.preventDefault();
    planAddExercise(e.target.value);
  }
}

async function onSubmit(e) {
  e.preventDefault();
  if (busy) return;
  busy = true;
  try {
    const form = e.target;
    if (form.dataset.form === 'client') await saveClient(form);
    else if (form.dataset.form === 'bodyweight') await saveBodyWeight(form);
    else if (form.dataset.form === 'quick-set') await saveQuickSet(form);
  } catch (err) {
    console.error(err);
    await alertDialog('Couldn’t save', `<p>${esc(err.message)}</p>`);
  } finally {
    busy = false;
  }
}
