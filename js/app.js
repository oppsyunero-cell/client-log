// app.js — the screens and what happens when you tap things.
//
// How it works, in short:
//  - The part of the address after "#" says which screen to show, e.g. "#/clients"
//    or "#/workout/new". render() reads it and draws that screen.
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
} from './workouts.js';

const APP_VERSION = '1.0.0';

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
};

let logger = null;       // the workout currently being logged
let pendingRepeat = null; // a copied workout waiting to open in the logger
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
// The pill says "Log Workout", or "Save" while a workout is open in the logger.
function updateDock() {
  const c = selectedClient();
  clientSwitch.innerHTML = c
    ? `<span class="avatar" aria-hidden="true">${esc(initials(c.name))}</span><span class="name">${esc(c.name)}</span>${CHEVRONS}`
    : `<span class="avatar" aria-hidden="true">?</span><span class="name none">Choose a client</span>${CHEVRONS}`;
  if (logger) {
    dockAction.textContent = 'Save';
    dockAction.dataset.action = 'save-workout';
  } else {
    dockAction.textContent = 'Log Workout';
    dockAction.dataset.action = 'log-workout';
  }
}

// Green "Log Workout" pill: start a new workout for the current client.
async function logWorkout() {
  if (!selectedClient()) {
    openSwitcher();
    toast('Choose a client first');
    return;
  }
  await go('#/workout/new');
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

async function render() {
  const token = ++renderCount;
  if (logger) { flushDraft(); logger = null; }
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
      case 'workouts': tab = 'workouts'; view = await viewWorkouts(); break;
      case 'workout': tab = 'workouts'; view = await viewLogger(parts[1] || 'new'); break;
      case 'progress': tab = 'progress'; view = await viewProgress(parts[1] || 'body', parts[2]); break;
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
  document.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  if (location.hash !== lastHash) window.scrollTo(0, 0);
  lastHash = location.hash;
  if (after) after();
  updateDock();
}

function notFound(what) {
  return `<div class="empty"><p>This ${what} no longer exists.</p><a class="btn primary" href="#/clients">Back to clients</a></div>`;
}

function noClientView() {
  if (!state.clients.length) {
    return `<div class="empty"><h1>No clients yet</h1><p>Add a client first, then you can log their workouts and progress.</p>
      <a class="btn primary" href="#/client/new">+ Add your first client</a></div>`;
  }
  return `<div class="empty"><h1>Choose a client</h1>
    <p>Tap <strong>Choose a client</strong> in the bar at the bottom to pick who you're working with.</p></div>`;
}

// ---------- Shared bits ----------

const sortRecent = (list) => list.sort((a, b) => (a.date === b.date ? (b.createdAt || 0) - (a.createdAt || 0) : (a.date < b.date ? 1 : -1)));

function workoutTitle(w) {
  const names = w.exercises.map((e) => e.name).filter(Boolean);
  if (!names.length) return 'Workout';
  return names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2} more` : '');
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

// "4,250 kg" (whole number, in the preferred unit), or a dash when there's no weight.
function fmtVolume(v) {
  return v > 0 ? `${Math.round(v).toLocaleString('en-GB')} ${state.unit}` : '—';
}

// One workout as a list row: date + exercise count on the left, volume + relative date on the right.
function workoutRow(w) {
  const sets = setCount(w);
  return `<a class="row" href="#/workout/${encodeURIComponent(w.id)}">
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
      <p>No clients yet. Add your first client to start logging their workouts and body weight.</p>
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
// with the last workout's relative date on the right.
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
    <div class="row-side"><span class="date">${w ? esc(relativeDate(w.date)) : 'No workouts'}</span></div>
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
    <h2>Recent workouts</h2>
    ${workouts.length
      ? workoutList(workouts.slice(0, 3)) + (workouts.length > 3 ? `<a class="btn ghost block" href="#/workouts">See all ${workouts.length} workouts</a>` : '')
      : '<p class="muted">No workouts yet. Tap <strong>Log Workout</strong> below to record the first one.</p>'}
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
  const [w, b] = await Promise.all([db.getByClient('workouts', id), db.getByClient('bodyweights', id)]);
  const ok = await confirmDialog(`Delete ${c.name}?`,
    `<p>This permanently deletes <strong>${esc(c.name)}</strong>, ${plural(w.length, 'workout')} and ${plural(b.length, 'body-weight entry').replace('entrys', 'entries')}.</p>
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
// Workouts tab
// ===================================================================

const draftKey = (clientId, workoutId) => `draft:${clientId}:${workoutId}`;

async function viewWorkouts() {
  const c = selectedClient();
  if (!c) return noClientView();
  const workouts = sortRecent(await db.getByClient('workouts', c.id));
  const draft = await db.getMeta(draftKey(c.id, 'new'), null);
  return `<h1>Workouts</h1>
    <p class="subtitle">For ${esc(c.name)} · volume in ${state.unit}</p>
    ${draft ? '<a class="notice" href="#/workout/new"><strong>Unsaved workout in progress.</strong> Tap to continue.</a>' : ''}
    ${workouts.length ? repeatButton(workouts[0]) : ''}
    ${workouts.length
      ? groupByMonth(workouts).map((g) => `<div class="month-head">${esc(g.label)}</div>${workoutList(g.items)}`).join('')
      : `<div class="empty"><p>No workouts logged for ${esc(c.name)} yet.</p><p>Tap <strong>Log Workout</strong> below to start.</p></div>`}`;
}

function repeatButton(last) {
  return `<button class="btn secondary block" data-action="repeat-last">
    Repeat last workout <span class="hint">(${esc(formatDateShort(last.date))})</span></button>`;
}

// Opens a new workout pre-filled with a copy of the client's most recent one.
async function repeatLastWorkout() {
  const c = selectedClient();
  if (!c) return;
  const last = latestWorkout(await db.getByClient('workouts', c.id));
  if (!last) { toast('No previous workout to repeat'); return; }
  const key = draftKey(c.id, 'new');
  if (await db.getMeta(key, null)) {
    const ok = await confirmDialog('Replace unsaved workout?',
      '<p>You have an unsaved workout in progress. Replace it with a copy of the last workout?</p>', 'Replace', true);
    if (!ok) return;
    await db.delMeta(key);
  }
  pendingRepeat = { clientId: c.id, data: repeatWorkoutData(last, todayStr()) };
  await go('#/workout/new');
}

// ===================================================================
// Workout logger
// ===================================================================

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
    if (!existing) return notFound('workout');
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
  const html = `<h1>${existing ? 'Edit workout' : 'New workout'}</h1>
    <p class="subtitle">For ${esc(client.name)} · tap <strong>Save</strong> below when done</p>
    ${repeated ? `<div class="notice">Copied from the workout on <strong>${esc(formatDate(repeated.repeatedFrom))}</strong>. Change any numbers, then save.</div>` : ''}
    ${draft ? '<div class="notice">Your unsaved changes were restored. <button class="link-btn" data-action="discard-draft">Discard them</button></div>' : ''}
    <label class="field"><span>Date</span><input type="date" data-field="date" value="${esc(data.date)}"></label>
    <div id="exercises">${exercisesHtml(data)}</div>
    <button class="btn secondary block" data-action="add-exercise">+ Add exercise</button>
    <label class="field"><span>Workout note <span class="hint">optional</span></span>
      <textarea data-field="note" rows="3" placeholder="How did it go? Anything to remember next time?">${esc(data.note)}</textarea></label>
    <div class="btn-row">
      <button class="btn ghost" data-action="cancel-workout">${existing ? 'Discard changes' : 'Cancel'}</button>
      ${existing ? '<button class="btn danger-outline" data-action="delete-workout">Delete workout</button>' : ''}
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
      <div class="field-error set-error" id="err-${i}-${j}" aria-live="polite">${esc(setErrorText(s))}</div>`).join('')}
      <button class="btn small secondary" data-action="add-set" data-ex="${i}">+ Add set</button>
    </section>`).join('');
}

// A set may carry `_raw`: text typed into a box that isn't a valid number yet.
// It is kept (so the box still shows what was typed) but never saved to a workout.
function stepper(i, j, field, set, mode) {
  const label = field === 'reps' ? 'reps' : 'weight';
  const raw = set._raw?.[field];
  return `<div class="stepper">
    <button data-action="step" data-ex="${i}" data-set="${j}" data-k="${field}" data-d="-1" aria-label="Less ${label}">−</button>
    <input type="text" inputmode="${mode}" data-field="${field}" data-ex="${i}" data-set="${j}" value="${esc(raw ?? numText(set[field]))}"
      autocomplete="off" aria-label="Set ${j + 1} ${label}" aria-describedby="err-${i}-${j}"${raw != null ? ' aria-invalid="true"' : ''}>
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
  const next = Math.max(0, Math.round(((set[k] ?? 0) + Number(el.dataset.d) * step) * 100) / 100);
  set[k] = next;
  setRaw(set, k, null);
  const input = main.querySelector(`input[data-field="${k}"][data-ex="${i}"][data-set="${j}"]`);
  if (input) { input.value = numText(next); input.removeAttribute('aria-invalid'); }
  showSetError(i, j, set);
  markDirty();
}

function addSet(i) {
  const ex = logger.data.exercises[i];
  const last = ex.sets[ex.sets.length - 1];
  ex.sets.push(last ? { reps: last.reps, weight: last.weight } : blankSet()); // copies the previous set's numbers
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
  if (hasData && !(await confirmDialog('Remove exercise?', `<p>Remove <strong>${esc(ex.name || `exercise ${i + 1}`)}</strong> and its sets from this workout?</p>`, 'Remove', true))) return;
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
  const exercises = d.exercises
    .map((e) => ({ name: e.name.trim(), sets: e.sets.filter((s) => s.reps != null || s.weight != null).map((s) => ({ reps: s.reps, weight: s.weight })) }))
    .filter((e) => e.name || e.sets.length);
  if (exercises.some((e) => !e.name)) { toast('Give every exercise a name'); return; }
  if (!exercises.length) { toast('Add at least one exercise'); return; }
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
  toast('Workout saved');
  await go('#/workouts');
  await afterChange(`${isNew ? 'Workout logged' : 'Workout edited'}: ${clientName(L.clientId)}`, L.clientId);
}

function clientName(id) {
  return state.clients.find((c) => c.id === id)?.name || 'client';
}

// Runs after every saved change to a client, workout or body weight, and after any restore:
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
  await go(L.existing ? '#/workouts' : `#/client/${encodeURIComponent(L.clientId)}`);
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
  if (!(await confirmDialog('Delete this workout?', `<p>The workout from <strong>${esc(formatDate(L.existing.date))}</strong> will be deleted.</p>
    <p class="small muted">If you change your mind, use Settings → Restore a snapshot.</p>`, 'Delete', true))) return;
  L.saved = true;
  await db.del('workouts', L.existing.id);
  await db.delMeta(L.key);
  logger = null;
  toast('Workout deleted');
  await go('#/workouts');
  await afterChange(`Workout deleted: ${clientName(L.clientId)}`, L.clientId);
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

function setText(s, unit) {
  if (s.reps != null && s.weight != null) return `${s.reps} × ${fmtWeight(s.weight, unit, state.unit)}`;
  if (s.reps != null) return `${s.reps} reps`;
  return fmtWeight(s.weight, unit, state.unit);
}

// Heaviest weight; if equal, more reps. Sets without weight count by reps.
function bestSet(sets, unit) {
  let best = null;
  for (const s of sets) {
    const w = s.weight == null ? -1 : convert(s.weight, unit, 'kg');
    const bw = best ? (best.weight == null ? -1 : convert(best.weight, unit, 'kg')) : -2;
    if (w > bw || (w === bw && (s.reps || 0) > (best.reps || 0))) best = s;
  }
  return best;
}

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

async function viewProgress(tab, exerciseKey) {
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

  // Exercise history: group every set by exercise name (ignoring capital letters).
  const workouts = allWorkouts;
  const groups = new Map();
  for (const w of workouts) {
    for (const e of w.exercises) {
      const key = e.name.trim().toLowerCase();
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { name: e.name.trim(), sessions: [] });
      groups.get(key).sessions.push({ workout: w, sets: e.sets });
    }
  }
  if (!groups.size) {
    return head + `<div class="empty"><p>No exercises logged for ${esc(c.name)} yet.</p><p>Tap <strong>Log Workout</strong> below to start.</p></div>`;
  }
  const key = exerciseKey && groups.has(exerciseKey) ? exerciseKey : groups.keys().next().value; // default: most recent
  const g = groups.get(key);
  const options = [...groups.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name))
    .map(([k, v]) => `<option value="${esc(k)}"${k === key ? ' selected' : ''}>${esc(v.name)} (${v.sessions.length})</option>`).join('');
  let best = null;
  for (const s of g.sessions) {
    const b = bestSet(s.sets, s.workout.unit);
    if (!b) continue;
    const cand = { set: b, unit: s.workout.unit, date: s.workout.date };
    const w = (x) => (x.set.weight == null ? -1 : convert(x.set.weight, x.unit, 'kg'));
    if (!best || w(cand) > w(best) || (w(cand) === w(best) && (cand.set.reps || 0) > (best.set.reps || 0))) best = cand;
  }
  const rows = g.sessions.map((s) => {
    const b = bestSet(s.sets, s.workout.unit);
    return `<a class="row" href="#/workout/${encodeURIComponent(s.workout.id)}">
      <div class="row-main">
        <div class="row-title">${b ? `Best set: <span class="yellow">${esc(setText(b, s.workout.unit))}</span>` : esc(formatDate(s.workout.date))}</div>
        <div class="row-sub">${s.sets.length ? s.sets.map((x) => esc(setText(x, s.workout.unit))).join(', ') : 'No sets recorded'}</div>
      </div>
      <div class="row-side"><span class="date">${esc(relativeDate(s.workout.date))}</span></div>
    </a>`;
  }).join('');
  return head + `<label class="field"><span>Exercise</span><select id="exercise-picker">${options}</select></label>
    ${best ? `<div class="notice">Best ever: <strong>${esc(setText(best.set, best.unit))}</strong> on ${esc(formatDateShort(best.date))}</div>` : ''}
    <div class="list">${rows}</div>`;
}

// ===================================================================
// Settings, backup & restore
// ===================================================================

function snapshotRow(sn) {
  return `<button class="row row-button" data-action="restore-snapshot" data-id="${esc(sn.id)}">
    <div class="row-main">
      <div class="row-title">${esc(sn.reason || 'Snapshot')}</div>
      <div class="row-sub">${plural(sn.counts.clients, 'client')} · ${plural(sn.counts.workouts, 'workout')} · ${sn.counts.bodyweights} body-weight entries</div>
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
    <div class="notice warn"><strong>Backup files contain your clients’ data</strong> (names, contact details, notes, workouts and body weight) and are not encrypted.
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
      : '<p class="muted small">No snapshots yet. One is saved automatically each time you change a client, workout or body weight.</p>'}
    ${snap ? `<button class="btn ghost block" data-action="undo-import">Undo last restore</button>
      <p class="hint">Brings back the data from just before the last restore (${esc(formatDateTime(snap.createdAt))}: ${plural(snap.counts.clients, 'client')}, ${plural(snap.counts.workouts, 'workout')}).</p>` : ''}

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
  const [cc, wc, bc] = await Promise.all([db.count('clients'), db.count('workouts'), db.count('bodyweights')]);
  const ok = await confirmDialog('Restore this snapshot?',
    `<p>Snapshot from <strong>${esc(formatDateTime(sn.createdAt))}</strong> (${esc(sn.reason || '')}): ${plural(sn.counts.clients, 'client')}, ${plural(sn.counts.workouts, 'workout')}, ${sn.counts.bodyweights} body-weight entries.</p>
     <p>This will <strong>replace everything</strong> currently in the app (${plural(cc, 'client')}, ${plural(wc, 'workout')}, ${bc} body-weight entries).</p>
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
  const [cc, wc, bc] = await Promise.all([db.count('clients'), db.count('workouts'), db.count('bodyweights')]);
  const when = v.exportedAt ? formatDateTime(v.exportedAt) : 'an unknown date';
  const ok = await confirmDialog('Restore this backup?',
    `<p>Backup from <strong>${esc(when)}</strong>: ${plural(v.counts.clients, 'client')}, ${plural(v.counts.workouts, 'workout')}, ${v.counts.bodyweights} body-weight entries.</p>
     <p>This will <strong>replace everything</strong> currently on this phone (${plural(cc, 'client')}, ${plural(wc, 'workout')}, ${bc} body-weight entries).</p>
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
  if (logger) { flushDraft(); logger = null; }
  await selectClient(id);
  state.weekOffset = 0;
  const [page, sub] = routeParts();
  if (page === 'client' && sub !== 'new') await go(`#/client/${encodeURIComponent(id)}`);
  else if (page === 'workout' && sub !== 'new') await go('#/workouts');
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
};

const LOGGER_ACTIONS = new Set(['add-exercise', 'remove-exercise', 'add-set', 'remove-set', 'step', 'save-workout', 'cancel-workout', 'delete-workout', 'discard-draft']);
const SLOW_ACTIONS = new Set(['save-workout', 'delete-workout', 'delete-client', 'toggle-archive', 'export', 'undo-import', 'switch-client', 'delete-bodyweight', 'repeat-last', 'log-workout', 'download-backup', 'restore-snapshot']);

async function onClick(e) {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const name = el.dataset.action;
  const fn = actions[name];
  if (!fn) return;
  e.preventDefault();
  if (LOGGER_ACTIONS.has(name) && !logger) return;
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
  } else if (el.id === 'bw-weight') {
    showBodyWeightError(el, bodyWeightError(el.value, false));
  } else if (logger && el.dataset.field) {
    updateLoggerField(el);
  }
}

function onChange(e) {
  const el = e.target;
  if (el.id === 'import-file') importBackup(el).catch((err) => alertDialog('Import failed', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`));
  else if (el.id === 'exercise-picker') go(`#/progress/exercises/${encodeURIComponent(el.value)}`);
  else if (logger && el.dataset.field === 'date') updateLoggerField(el);
}

async function onSubmit(e) {
  e.preventDefault();
  if (busy) return;
  busy = true;
  try {
    const form = e.target;
    if (form.dataset.form === 'client') await saveClient(form);
    else if (form.dataset.form === 'bodyweight') await saveBodyWeight(form);
  } catch (err) {
    console.error(err);
    await alertDialog('Couldn’t save', `<p>${esc(err.message)}</p>`);
  } finally {
    busy = false;
  }
}
