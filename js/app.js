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
  listAutoSnapshots, restoreAutoSnapshot, ensureBaselineSnapshot, REMIND_AFTER_CHANGES, AUTO_SNAPSHOT_LIMIT, SET_NOTE_MAX,
} from './backup.js';
import {
  esc, newId, todayStr, isDateStr, formatDate, formatDateShort, formatDateTime,
  relativeDate, addDays, parseDate, daysSinceDate, foldText,
} from './util.js';
import { CloudError, makeCode, readCode, cloudReady, saveCopy, listCopies, openCopy, deleteCopies } from './cloud.js';
import { UNITS, convert, fmtNum, fmtWeight, weightStep, parseNumberInput } from './units.js';
import {
  REST_DEFAULT, REST_DEFAULT_CHOICES, REST_CHOICES, startRest, remainingMs, fractionLeft, adjustRest, setRestLength, fmtCountdown, fmtRest,
} from './timer.js';
import {
  workoutVolume, groupByMonth, monthStats, setCount,
  exerciseKey, loggedExercises, lastDone, exerciseHistory, planHistory, compareLatest, addSetToToday, sessionStatus, SESSION_IDLE_MS,
  unusualSets, UNUSUAL_FACTOR, exerciseSets, restGaps, previousSet, groupDays, exerciseRecords, daySummary, setsSummaryLines,
} from './workouts.js';
import { EXERCISE_LIBRARY, suggestExercises, normalizeName } from './exercises.js';
import { hasNumbers, isTimedName, wantsTime, secsParts, fmtSecs, readTime, repsToTime, MAX_SECS } from './timed.js';
import { renameExercise, similarExercises } from './names.js';
import { packStatus, adjustFor, readCount, commonSizes, PACK_MAX } from './packages.js';
import { PUSH_URL, VAPID_PUBLIC_KEY } from './push-config.js';

const APP_VERSION = '2.5.0';

const main = document.getElementById('main');
const clientSwitch = document.getElementById('client-switch');
const dockAction = document.getElementById('dock-action');
const overlayRoot = document.getElementById('overlay-root');
const toastEl = document.getElementById('toast');
const restPillEl = document.getElementById('rest-pill');
const fabEl = document.getElementById('fab');
const fabRowEl = document.getElementById('fab-row');
const fabSameEl = document.getElementById('fab-same');
const updateBannerEl = document.getElementById('update-banner');
let swRegistration = null;

const state = {
  clients: [],
  selectedId: null,
  unit: 'kg',
  lastBackupAt: null,
  changesSinceBackup: 0, // client / workout / body-weight changes since the last external backup
  lastSetAt: null,       // when the last set was logged (no backup popup while training)
  installed: false,
  persist: 'unknown', // true | false | 'unsupported'
  search: '',
  showArchived: false,
  reorderPlans: false,   // Workouts tab: showing the up/down buttons
  reorderedFor: null,    // client whose workouts were reordered but not yet recorded as a change
};

let logger = null;       // the session currently being logged
let planEdit = null;     // the workout plan currently being edited
let draftTimer = null;
let clientSummaries = null;
let renderCount = 0;
let lastHash = '';
let prevHash = ''; // the screen before this one (for the ‹ back button)
let busy = false;        // stops double-taps from saving twice

// Updates: a new version's service worker downloads all its files, then takes over this page.
// If an older version was running (not the very first install), show "Update ready".
// Listened for first thing, before start-up waits for anything, so the moment can't be missed.
// It may even have taken over before this code ran: so the app also asks the service worker
// which version it is, and if that isn't this one, shows the banner too.
// APP_BUILD must match CACHE in sw.js (a test checks this): bump both together.
const APP_BUILD = 'client-log-v42';
if ('serviceWorker' in navigator) {
  const hadOldVersion = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadOldVersion) updateBannerEl.hidden = false;
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'version' && e.data.version !== APP_BUILD) updateBannerEl.hidden = false;
  });
  navigator.serviceWorker.controller?.postMessage({ type: 'version?' });
}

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
  await loadRestTimer().catch((err) => console.error('Timer not loaded', err));
  await refreshLive();
  updateDock();
  setInterval(tickLive, 1000);
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('click', onFocusIn);
  document.addEventListener('pointerdown', onSwipeDown);
  document.addEventListener('pointermove', onSwipeMove, { passive: false });
  document.addEventListener('pointerup', onSwipeUp);
  document.addEventListener('pointercancel', onSwipeUp);
  // Any tap keeps the rest alert sound unlocked (iPhone only lets sound start from a tap).
  document.addEventListener('touchend', unlockSound, { passive: true, capture: true });
  document.addEventListener('click', unlockSound, { capture: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { flushDraft(); scheduleRestPush({ leaving: true }); cloudSync({ leaving: true }); }
    else {
      if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {}); // may need a tap; tried anyway
      updateRestPill(); // back from the lock screen: the time left is worked out from the clock
      holdScreen(); // iPhone drops the "keep screen on" when the app is left
      cloudSync();
      maybeBackupPrompt('open').catch((err) => console.error(err));
      swRegistration?.update().catch(() => {}); // look for a new version when the app comes back
    }
  });
  window.addEventListener('pagehide', () => { flushDraft(); scheduleRestPush({ leaving: true }); });
  watchViewport();
  db.onDataChange(cloudTouched);
  window.addEventListener('online', () => cloudSync());
  window.addEventListener('hashchange', render);
  if (!location.hash) history.replaceState(null, '', '#/clients');
  await render();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js')
      .then((reg) => { swRegistration = reg; })
      .catch((err) => console.warn('Offline mode unavailable:', err));
  }
  cloudSync(); // anything not saved to the cloud last time
  maybeBackupPrompt('open').catch((err) => console.error(err));
}

async function loadState() {
  state.clients = await db.getAll('clients');
  state.unit = await db.getMeta('unit', 'kg');
  const sel = await db.getMeta('selectedClientId', null);
  state.selectedId = state.clients.some((c) => c.id === sel) ? sel : null;
  state.lastBackupAt = await db.getMeta('lastBackupAt', null);
  state.changesSinceBackup = await db.getMeta('changesSinceBackup', await db.getMeta('workoutsSinceBackup', 0));
  state.lastSetAt = await db.getMeta('lastSetAt', null);
  soundPrefs.sound = (await db.getMeta('timerSound', true)) !== false; // this phone only, not in backups
  soundPrefs.warn = (await db.getMeta('restWarn', true)) !== false;
  pushState.sub = await db.getMeta('pushSub', null); // this phone only, not in backups
  Object.assign(cloud, await db.getMeta('cloudBackup', {})); // this phone only, not in backups (holds the recovery code)
  const savedRest = await db.getMeta('restDefault', REST_DEFAULT); // also re-read after a restore
  restDefault = REST_DEFAULT_CHOICES.includes(savedRest) ? savedRest : REST_DEFAULT;
}

// The "Time to back up" popup. Never while training: not while a rest timer runs or within
// 10 minutes of logging a set. A popup that comes due then (every 10th change) waits, and is shown
// on the Clients screen, or when the app is opened with no set logged in the last hour.
// Otherwise it is asked at most once a day while a backup is due (10 changes or 7 days).
const QUIET_AFTER_SET = 10 * 60 * 1000;
const QUIET_ON_OPEN = 60 * 60 * 1000;
let backupPromptOpen = false;

function trainingNow(now = Date.now()) {
  return !!(rest && !rest.done) || (state.lastSetAt != null && now - state.lastSetAt < QUIET_AFTER_SET);
}

// Held back on the Clients screen while training: look again when the quiet time is over.
let backupRecheck = null;
function recheckBackupLater() {
  clearTimeout(backupRecheck);
  const now = Date.now();
  const until = Math.max(state.lastSetAt != null ? state.lastSetAt + QUIET_AFTER_SET : 0, rest && !rest.done ? rest.endsAt : 0);
  backupRecheck = setTimeout(() => {
    if (main.querySelector('#client-list')) maybeBackupPrompt('clients').catch((err) => console.error(err));
  }, Math.max(1000, until - now + 1000));
}

// where: 'open' (app opened or brought back), 'clients' (Clients screen shown), 'change' (10th change)
async function maybeBackupPrompt(where) {
  if (where === 'clients' && trainingNow()) { recheckBackupLater(); return; }
  if (backupPromptOpen || trainingNow()) return;
  if (where === 'open' && state.lastSetAt != null && Date.now() - state.lastSetAt < QUIET_ON_OPEN) return;
  if (overlayRoot.innerHTML || logger || planEdit) return; // never on top of a sheet or a form being filled in
  const { due, days } = currentBackupStatus();
  const pending = await db.getMeta('backupPromptPending', false);
  if (!due) { if (pending) await db.delMeta('backupPromptPending'); return; }
  const today = todayStr();
  if (!pending && (await db.getMeta('lastBackupReminder', null)) === today) return;
  if (backupPromptOpen || trainingNow() || overlayRoot.innerHTML) return; // re-check after waiting
  backupPromptOpen = true;
  try {
    await db.delMeta('backupPromptPending');
    await db.setMeta('lastBackupReminder', today);
    const why = days == null
      ? 'You haven’t made a backup file yet.'
      : state.changesSinceBackup >= REMIND_AFTER_CHANGES
        ? `You’ve made <strong>${state.changesSinceBackup} changes</strong> since your last backup.`
        : `Your last backup was <strong>${days} days ago</strong>.`;
    const ok = await confirmDialog('Time to back up',
      `<p>${why}</p><p>A backup file protects your clients’ records if this phone is lost or its storage is cleared.</p>
       ${cloud.on ? '' : '<p class="small muted">Tired of this reminder? Turn on <strong>Cloud backup</strong> in Settings and it happens by itself.</p>'}`,
      'Back up now');
    if (ok) await exportBackup();
  } finally {
    backupPromptOpen = false;
  }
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
  await refreshLive();
  updateDock();
}

const CHEVRONS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 9l5-5 5 5"/><path d="M7 15l5 5 5-5"/></svg>';

function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

// ===================================================================
// Live session: the first set of the day starts it; "End" in the client bar closes it
// ===================================================================
let live = null; // { clientId, startedAt, lastAt, endedAt, live } for the selected client, today

async function refreshLive() {
  const c = selectedClient();
  if (!c) { live = null; return; }
  try {
    const st = sessionStatus(await db.getByClient('workouts', c.id), c.id, todayStr(), Date.now());
    live = st ? { clientId: c.id, startedAt: st.startedAt, lastAt: st.lastAt, endedAt: st.endedAt, live: st.live } : null;
  } catch (err) { console.error(err); live = null; }
}

function fmtClock(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// Every second: move the session clock on; after an hour with no set, the session is over.
function tickLive() {
  if (!live?.live) return;
  const now = Date.now();
  if (now - live.lastAt >= SESSION_IDLE_MS) { refreshLive().then(updateDock); return; }
  const el = dockAction.querySelector('.live-clock');
  if (el) el.textContent = fmtClock(now - live.startedAt);
}

async function endSession() {
  const c = selectedClient();
  if (!c) return;
  const now = Date.now();
  const today = todayStr();
  const sessions = await db.getByClient('workouts', c.id);
  const st = sessionStatus(sessions, c.id, today, now);
  if (!st?.live) { await refreshLive(); updateDock(); toast('No session running'); return; }
  const sum = daySummary(sessions, today, state.unit, today);
  const pack = packStatus(c, sessions, today);
  const ok = await confirmDialog('End session?', `<p><strong>${esc(c.name)}</strong> · ${esc(fmtDuration(now - st.startedAt))}</p>
    <p>${plural(sum.sets, 'set')} · ${plural(sum.exercises, 'exercise')} · ${Math.round(sum.volume).toLocaleString('en-GB')} ${state.unit}${sum.prs ? ` · ${plural(sum.prs, 'PR')}` : ''}</p>
    ${pack ? `<p>Package: <strong class="${packTone(pack).trim()}">${packLeftText(pack)}</strong></p>` : ''}
    <p class="small muted">Logging another set today carries the session on.</p>`, 'End session');
  if (!ok) return;
  const w = await db.get('workouts', st.session.id);
  if (!w) return;
  w.endedAt = Math.max(now, st.lastAt);
  w.updatedAt = now;
  await db.put('workouts', w);
  if (rest && rest.clientId === c.id) stopRestTimer();
  await go('#/today');
  toast(`Session ended · ${fmtDuration(w.endedAt - st.startedAt)}`);
  await afterChange(`Session ended: ${c.name} · ${formatDateShort(today)}`, c.id, `sets:${c.id}:${today}`);
}

// The bar above the tabs: current client on the left, and the pink pill on the right.
// The pill says "End 12:34" while a session is running, or "Save" while the full session form is open;
// otherwise it is hidden.
function updateDock() {
  const c = selectedClient();
  clientSwitch.innerHTML = c
    ? `<span class="avatar" aria-hidden="true">${esc(initials(c.name))}</span><span class="name">${esc(c.name)}</span>${CHEVRONS}`
    : `<span class="avatar" aria-hidden="true">?</span><span class="name none">Choose a client</span>${CHEVRONS}`;
  const running = !logger && c && live?.live && live.clientId === c.id;
  dockAction.classList.toggle('live', !!running);
  dockAction.hidden = !logger && !running; // nothing to end or save: the Today tab is right below
  if (logger) {
    dockAction.textContent = 'Save';
    dockAction.removeAttribute('aria-label');
    dockAction.dataset.action = 'save-workout';
  } else if (running) {
    dockAction.innerHTML = `<span class="live-dot" aria-hidden="true"></span>End <span class="live-clock">${fmtClock(Date.now() - live.startedAt)}</span>`;
    dockAction.dataset.action = 'end-session';
    dockAction.setAttribute('aria-label', 'End the session');
  }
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
  fabRowEl.hidden = true; // only the exercise screen shows the +
  document.body.classList.remove('has-fab');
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
        else if (parts[2] === 'package') view = await viewPackage(parts[1]);
        else view = await viewClientProfile(parts[1]);
        break;
      case 'workouts': tab = 'workouts'; view = await viewPlans(); break;
      case 'plan':
        tab = 'workouts';
        if (parts[1] === 'new') view = await viewPlanEdit(null);
        else if (parts[2] === 'edit') view = await viewPlanEdit(parts[1]);
        else if (parts[2] === 'ex') view = await viewPlanExercise(parts[1], Number(parts[3]));
        else view = await viewPlan(parts[1]);
        break;
      case 'exercises': // old address
        history.replaceState(null, '', '#/progress/exercises'); tab = 'progress'; view = await viewProgress('exercises'); break;
      case 'exercise': tab = 'workouts'; view = await viewExercise(parts[1] || ''); break;
      case 'sessions': tab = 'sessions'; view = await viewSessions(); break;
      case 'day': tab = (parts[1] || todayStr()) === todayStr() ? 'today' : 'sessions'; view = await viewDay(parts[1] || todayStr()); break;
      case 'today': tab = 'today'; view = await viewDay(todayStr()); break;
      case 'session':
      case 'workout': // old address for a logged session
        tab = 'sessions'; view = await viewLogger(parts[1] || 'new'); break;
      case 'progress':
        if (parts[1] === 'exercises' && parts[2]) { // old address of an exercise's history
          history.replaceState(null, '', `#/exercise/${encodeURIComponent(parts[2])}`);
          tab = 'workouts'; view = await viewExercise(parts[2]); break;
        }
        tab = 'progress'; view = await viewProgress(parts[1] || 'body'); break;
      case 'bodyweight': tab = 'progress'; view = await viewBodyWeightForm(parts[1] || 'new'); break;
      case 'settings': tab = 'settings'; view = await viewSettings(); break;
      default: history.replaceState(null, '', '#/clients'); tab = 'clients'; view = await viewClients();
    }
  } catch (err) {
    console.error(err);
    view = `<div class="notice danger"><strong>Something went wrong.</strong><br>${esc(err.message)}</div>`;
  }
  if (token !== renderCount) return; // a newer screen was requested meanwhile
  const { html, after, screen } = typeof view === 'string' ? { html: view } : view;
  main.innerHTML = html;
  document.body.classList.toggle('ex-screen', screen === 'ex-screen'); // exercise screen: no client bar or gear
  document.body.classList.toggle('day-screen', screen === 'day-screen');
  // Client and workout forms: hide the client bar, so nothing competes with the form's own buttons.
  document.body.classList.toggle('form-screen', (parts[0] === 'client' || parts[0] === 'plan') && (parts[1] === 'new' || parts[2] === 'edit'));
  document.querySelectorAll('[data-tab]').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  if (location.hash !== lastHash) { window.scrollTo(0, 0); prevHash = lastHash; }
  lastHash = location.hash;
  if (after) after();
  if (main.querySelector('#client-list')) maybeBackupPrompt('clients').catch((err) => console.error(err));
  if (state.reorderedFor && parts[0] !== 'workouts') { // left the Workouts tab while reordering
    state.reorderPlans = false;
    recordReorder().catch((err) => console.error(err));
  }
  await refreshLive();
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

// "last done today", not "last done Today"
function lowerToday(text) { return /^(Today|Yesterday)$/.test(text) ? text.toLowerCase() : text; }
function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }
function entries(n) { return `${n} body-weight ${n === 1 ? 'entry' : 'entries'}`; }

// A message under a form box (and red outline); null clears it.
function fieldError(input, message) {
  if (!input) return;
  const label = input.closest('.field') || input.parentElement;
  let el = label.querySelector(':scope > .field-error');
  if (!el && message) { el = document.createElement('div'); el.className = 'field-error'; el.setAttribute('aria-live', 'polite'); label.appendChild(el); }
  if (el) el.textContent = message || '';
  if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
}

// "4,250 kg" (whole number, in the preferred unit), or a dash when there's no weight.
function fmtVolume(v) {
  return v > 0 ? `${Math.round(v).toLocaleString('en-GB')} ${state.unit}` : '—';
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
  // Cloud backup working: no reminders to make a file by hand.
  if (cloudHealthy()) return { ...backupStatus({ lastBackupAt: state.lastBackupAt, changes: 0, hasData: false }), due: false };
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

function cloudWarning() {
  if (!cloud.on || cloudHealthy()) return '';
  return `<div class="notice warn"><strong>Cloud backup isn’t up to date.</strong>
    ${cloud.lastOkAt ? `The last copy is from ${esc(formatDateTime(cloud.lastOkAt))}.` : 'No copy has been saved yet.'} <a href="#/settings">Details</a></div>`;
}

function storageWarnings() {
  if (!state.installed) {
    return `<div class="notice warn"><strong>Install the app before adding clients.</strong>
      In Safari, tap the Share button, then “Add to Home Screen”, and open Liftly from your home screen.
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
  const month = todayStr().slice(0, 7);
  const monthDays = new Map(); // client → days trained this month
  for (const w of workouts) {
    if (!w.date.startsWith(month) || !w.exercises.some((e) => e.sets.length)) continue;
    if (!monthDays.has(w.clientId)) monthDays.set(w.clientId, new Set());
    monthDays.get(w.clientId).add(w.date);
  }
  const byClient = new Map();
  for (const w of workouts) { if (!byClient.has(w.clientId)) byClient.set(w.clientId, []); byClient.get(w.clientId).push(w); }
  const packs = new Map(state.clients.filter((c) => c.pack).map((c) => [c.id, packStatus(c, byClient.get(c.id) || [], todayStr())]));
  clientSummaries = { lastWorkout: latestByClient(workouts), lastBody: latestByClient(bodyweights), monthDays, packs };
  if (!state.clients.length) {
    return storageWarnings() + `<div class="empty"><h1>Welcome</h1>
      <p>No clients yet. Add your first client to start logging their sessions and body weight.</p>
      <a class="btn primary" href="#/client/new">+ Add your first client</a>
      <p class="small welcome-restore">Used Liftly before, on this phone or another?</p>
      <button class="btn secondary" data-action="cloud-restore">Restore from cloud backup</button>
      <p class="small"><a href="#/settings">Restore from a backup file</a></p></div>`;
  }
  let html = `<div class="page-head"><h1>Clients</h1><a class="btn primary small" href="#/client/new">+ New</a></div>`;
  html += cloudWarning() + storageWarnings(); // the backup bar lives in Settings (the backup reminder pop-up still comes when due)
  html += `<input type="search" class="search" id="client-search" placeholder="Search by name or goal" value="${esc(state.search)}" autocomplete="off" aria-label="Search clients">
    <div id="client-list">${clientListHtml()}</div>`;
  return html;
}

function clientListHtml() {
  const q = foldText(state.search); // accents don't matter: "huong" finds "Hương"
  const matches = (c) => !q || foldText(c.name).includes(q) || foldText(c.goal).includes(q);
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

const LATE_DAYS = 14; // no session for this long: the date is highlighted

// One client as a list row: name (pink dot if selected) + goal, body weight and sessions this month,
// with the last session's relative date on the right (highlighted after two weeks away).
function clientRow(c) {
  const w = clientSummaries.lastWorkout.get(c.id);
  const b = clientSummaries.lastBody.get(c.id);
  const monthDays = clientSummaries.monthDays?.get(c.id)?.size || 0;
  const selected = c.id === state.selectedId;
  const sub = [
    c.goal ? esc(c.goal) : '',
    b ? esc(fmtWeight(b.weight, b.unit, state.unit)) : '',
    monthDays ? `${plural(monthDays, 'session')} in ${new Date().toLocaleDateString('en-GB', { month: 'short' })}`.replace(/ /g, '\u00a0') : '', // stays on one line
  ].filter(Boolean).join(' · ');
  const late = w && !c.archived && daysSinceDate(w.date) >= LATE_DAYS;
  const pack = c.archived ? null : clientSummaries.packs?.get(c.id);
  // Swipe left: red Delete (asks before deleting). See "Swipe on set rows".
  return `<div class="swipe client-swipe" data-swipe="left" data-id="${esc(c.id)}">
    <button class="swipe-act swipe-delete" data-action="client-swipe-delete" data-id="${esc(c.id)}" tabindex="-1">Delete</button>
    <a class="row swipe-front" href="#/client/${encodeURIComponent(c.id)}"${selected ? ' aria-current="true"' : ''}>
    <div class="row-main">
      <div class="row-title">${selected ? '<span class="dot" title="Selected"></span>' : ''}${esc(c.name)}${c.archived ? '<span class="badge grey">Archived</span>' : ''}</div>
      ${sub ? `<div class="row-sub">${sub}</div>` : ''}
    </div>
    <div class="row-side"><span class="date${late ? ' late' : ''}">${w ? esc(relativeDate(w.date)) : 'No sessions'}</span>${pack ? `<span class="pack-left${packTone(pack)}">${packLeftShort(pack)}</span>` : ''}</div>
    <span class="chev" aria-hidden="true">›</span>
  </a></div>`;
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
  if (state.selectedId !== id && !c.archived) await selectClient(id); // an archived client is only looked at, not made current
  const [workouts, bodyweights] = await Promise.all([db.getByClient('workouts', id), db.getByClient('bodyweights', id)]);
  sortRecent(workouts);
  sortRecent(bodyweights);
  const contact = [
    c.phone ? (/\d/.test(c.phone) ? `<a href="tel:${esc(c.phone.replace(/[^\d+]/g, ''))}">${esc(c.phone)}</a>` : esc(c.phone)) : '',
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
    ${packCardHtml(c, packStatus(c, workouts, todayStr()))}
    <a class="btn secondary block" href="#/bodyweight/new">Add body weight</a>
    <h2>Recent sessions</h2>
    ${workouts.length
      ? dayList(groupDays(workouts).slice(0, 3)) + '<a class="btn ghost block" href="#/sessions">See all sessions</a>'
      : '<p class="muted">No sessions yet. Tap <strong>Today</strong> below to log the first sets.</p>'}
    <h2>Body weight</h2>
    ${bodyweights.length
      ? `<div class="list">${bodyweights.slice(0, 3).map((b, i) => bodyWeightRow(b, bodyweights[i + 1])).join('')}</div>` + '<a class="btn ghost block" href="#/progress/body">See all progress</a>'
      : '<p class="muted">No body-weight entries yet.</p>'}`;
}

async function saveClient(form) {
  const fd = new FormData(form);
  const name = String(fd.get('name') || '').trim();
  const email = String(fd.get('email') || '').trim();
  const phone = String(fd.get('phone') || '').trim();
  const problems = [
    !name && ['name', 'Please enter a name'],
    email && !/^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/.test(email) && ['email', 'Check the email, e.g. name@gmail.com'],
    phone && !/\d/.test(phone) && ['phone', 'A phone number needs digits'],
  ].filter(Boolean);
  for (const f of ['name', 'email', 'phone']) fieldError(form.elements[f], problems.find((p) => p[0] === f)?.[1]);
  if (problems.length) { form.elements[problems[0][0]].focus(); return; }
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
  if (!c.archived && state.selectedId === id) await selectClient(null); // archived: no longer the current client
  toast(c.archived ? `${c.name} unarchived` : `${c.name} archived`);
  await go(`#/client/${encodeURIComponent(id)}`);
  await afterChange(`${c.archived ? 'Client unarchived' : 'Client archived'}: ${c.name}`, c.id);
}

async function deleteClient(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return;
  const [w, b, p] = await Promise.all([db.getByClient('workouts', id), db.getByClient('bodyweights', id), db.getByClient('plans', id)]);
  const ok = await confirmDialog(`Delete ${c.name}?`,
    `<p>This permanently deletes <strong>${esc(c.name)}</strong>, ${plural(w.length, 'session')}, ${plural(p.length, 'workout')} and ${entries(b.length)}.</p>
     <p><strong>This can’t be undone.</strong> For privacy, the client is also removed from the app’s automatic snapshots.
     ${cloud.on ? 'Older encrypted cloud copies still contain them, and are deleted within 30 days.' : ''}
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
// Session packages (the counting is in packages.js)
// ===================================================================

const packTone = (st) => (st.out ? ' out' : st.low ? ' low' : '');
// "7 left", "2 over"; and in full: "7 sessions left", "2 sessions over the package"
const packLeftShort = (st) => (st.left >= 0 ? `${st.left}\u00a0left` : `${-st.left}\u00a0over`);
const packLeftText = (st) => (st.left >= 0 ? `${plural(st.left, 'session')} left` : `${plural(-st.left, 'session')} over`);

function packBarHtml(st) {
  const { used, n } = st.current;
  return `<svg class="pack-bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect class="pack-bar-bg" width="100" height="6"/><rect class="pack-bar-used" width="${Math.round((used / n) * 1000) / 10}" height="6"/></svg>`;
}

// "13 of 20 used", and any package already paid for after this one
function packUsedText(st) {
  const i = st.packs.indexOf(st.current);
  const later = st.packs.slice(i + 1).reduce((n, p) => n + p.n, 0);
  return `${st.current.used} of ${st.current.n} used${later ? ` · then ${later} more` : ''}`;
}

// Client profile: the number left, or a button to add the first package.
function packCardHtml(c, st) {
  if (!st) return `<button class="btn secondary block" data-action="pack-new" data-id="${esc(c.id)}">Add session package</button>`;
  return `<a class="card pack-card${packTone(st)}" href="#/client/${encodeURIComponent(c.id)}/package">
      <span class="pack-row"><span class="pack-big">${packLeftText(st)}</span><span class="chev" aria-hidden="true">›</span></span>
      ${packBarHtml(st)}
      <span class="pack-sub">${esc(packUsedText(st))}${st.out ? ' · time to renew' : ''}</span></a>`;
}

// Today: which session of the package this is, in one line.
function packLineHtml(c, st) {
  if (!st) return '';
  const now = st.todayCounted ? st.days[0]?.no : st.next;
  const text = now ? `Session ${now.no} of ${now.of}` : !st.out ? 'Package' : st.left < 0 ? 'Over the package' : 'Package used up';
  return `<a class="pack-line${packTone(st)}" href="#/client/${encodeURIComponent(c.id)}/package">
      <span>${text}</span><span class="pack-line-left">${packLeftShort(st)}${st.low || st.out ? ' · renew' : ''}</span><span class="chev" aria-hidden="true">›</span></a>`;
}

let packDaysShown = 30;
let packDaysFor = null;

// The whole record: packages bought, and every day that used a session (to settle any question).
async function viewPackage(id) {
  const c = state.clients.find((x) => x.id === id);
  if (!c) return notFound('client');
  if (state.selectedId !== id && !c.archived) await selectClient(id);
  if (packDaysFor !== id) { packDaysFor = id; packDaysShown = 30; }
  const st = packStatus(c, await db.getByClient('workouts', id), todayStr());
  const back = `<a class="btn ghost block" href="#/client/${encodeURIComponent(id)}">Back to ${esc(c.name)}</a>`;
  const head = `<h1>Package</h1><p class="subtitle">For ${esc(c.name)}</p>`;
  const act = (action, label, cls) => `<button class="btn ${cls}" data-action="${action}" data-id="${esc(id)}">${label}</button>`;
  if (!st) {
    return `${head}<p>No package yet. Add one and Liftly counts it down: every day you log a set for ${esc(c.name)} uses one session.</p>
      ${act('pack-new', 'Add session package', 'primary block')}${back}`;
  }
  const dayRows = st.days.slice(0, packDaysShown).map((d) => {
    const side = d.no ? `${d.no.no}\u00a0/\u00a0${d.no.of}` : d.over ? 'Over' : '';
    const inner = `<div class="row-main"><div class="row-title">${esc(formatDate(d.date))}</div>${d.missed ? '<div class="row-sub">Missed, counted</div>' : ''}</div>
      <div class="row-side"><span class="date">${side}</span></div><span class="chev" aria-hidden="true">›</span>`;
    return d.missed ? `<button class="row row-button" data-action="pack-unmiss" data-id="${esc(id)}" data-date="${d.date}">${inner}</button>`
      : `<a class="row" href="#/day/${d.date}">${inner}</a>`;
  }).join('');
  const more = st.days.length - packDaysShown;
  return `${head}
    <div class="card pack-card${packTone(st)}">
      <span class="pack-big">${packLeftText(st)}</span>
      ${packBarHtml(st)}
      <span class="pack-sub">${esc(packUsedText(st))}</span>
    </div>
    ${act('pack-renew', 'Renew', 'primary block')}
    <div class="btn-row">${act('pack-missed', 'Missed session', 'secondary')}${act('pack-fix', 'Fix the count', 'secondary')}</div>
    <h2>Sessions used</h2>
    ${dayRows ? `<div class="list">${dayRows}</div>` : `<p class="muted">None since ${esc(formatDateShort(st.first))}. Every day with a logged set uses one.</p>`}
    ${more > 0 ? '<button class="btn ghost block" data-action="pack-more">Show older sessions</button>' : ''}
    ${st.adjust ? `<p class="hint">Set by hand: ${st.adjust > 0 ? `${plural(st.adjust, 'session')} used that ${st.adjust === 1 ? 'isn’t' : 'aren’t'} logged in Liftly` : `${plural(-st.adjust, 'logged session')} not counted`}.</p>` : ''}
    <h2>Packages bought</h2>
    <div class="list">${[...st.packs].reverse().map((p) => `<button class="row row-button" data-action="pack-edit" data-id="${esc(id)}" data-pack="${esc(p.id)}">
        <div class="row-main"><div class="row-title">${plural(p.n, 'session')}</div><div class="row-sub">Bought ${esc(formatDateShort(p.date))}</div></div>
        <div class="row-side"><span class="date">${p.used >= p.n ? 'Used up' : `${p.used} used`}</span></div><span class="chev" aria-hidden="true">›</span></button>`).join('')}</div>
    ${back}`;
}

// ---------- The package sheet: add, renew, edit, missed session, fix the count ----------

const PACK_TITLES = { new: 'Add session package', renew: 'Renew package', edit: 'Edit package', missed: 'Missed session', fix: 'Fix the count' };
let packSheetSessions = []; // the client's sessions, for the live numbers in the sheet

async function openPackSheet(clientId, mode, packId = null) {
  const c = state.clients.find((x) => x.id === clientId);
  if (!c) return;
  packSheetSessions = await db.getByClient('workouts', clientId);
  const today = todayStr();
  const st = packStatus(c, packSheetSessions, today);
  const entry = mode === 'edit' ? st?.packs.find((p) => p.id === packId) : null;
  if ((mode === 'edit' && !entry) || (mode !== 'new' && !st)) { await render(); return; }
  const n = entry?.n ?? (mode === 'renew' ? st.packs.at(-1).n : ''); // a renewal is usually the same size
  const field = (label, input) => `<label class="field"><span>${label}</span>${input}<span class="field-error" aria-live="polite"></span></label>`;
  const number = (name, value, extra = '') => `<input type="text" inputmode="numeric" name="${name}" value="${esc(value)}" maxlength="4" autocomplete="off" enterkeyhint="done"${extra}>`;
  const sizeAndDate = () => `<div class="field"><label for="pack-n">Sessions</label>
        <div class="pack-sizes">${commonSizes(state.clients).map((x) => `<button type="button" class="suggest" data-action="pack-size" data-n="${x}">${x}</button>`).join('')}${number('n', n, ' id="pack-n" placeholder="Other" aria-label="Number of sessions"')}</div>
        <span class="field-error" aria-live="polite"></span></div>
      ${field('Bought on', `<input type="date" name="date" value="${entry?.date || today}" max="${today}">`)}`;
  const body = {
    new: () => `${sizeAndDate()}${field('Sessions left now', number('left', ''))}`,
    renew: sizeAndDate,
    edit: sizeAndDate,
    missed: () => `<p class="small">Uses one session although ${esc(c.name)} didn’t train, for example when they cancelled too late.</p>
      ${field('Day', `<input type="date" name="date" value="${today}" min="${st.first}" max="${today}">`)}`,
    fix: () => `<p class="small">Liftly counts ${packLeftText(st)}. If that’s wrong, enter the right number.</p>${field('Sessions left now', number('left', Math.max(0, st.left)))}`,
  }[mode]();
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <form class="sheet set-sheet pack-sheet" role="dialog" aria-modal="true" aria-label="${PACK_TITLES[mode]}" data-form="pack" data-mode="${mode}" data-id="${esc(clientId)}" data-pack="${esc(packId || '')}" novalidate>
      <div class="row-between"><h2 class="no-margin">${PACK_TITLES[mode]}</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">Cancel</button></div>
      ${body}
      <p class="hint" id="pack-hint" aria-live="polite"></p>
      <button type="submit" class="btn primary block">${{ new: 'Add package', renew: 'Renew', missed: 'Count it' }[mode] || 'Save'}</button>
      ${mode === 'edit' ? '<button type="button" class="btn danger-outline block" data-action="pack-delete">Delete this package</button>' : ''}
    </form>`;
  document.body.classList.add('no-scroll');
  updatePackSheet(overlayRoot.querySelector('form'));
}

// What the client's package would be after saving this sheet: { pack } or { problems: [[field, message]] }.
function packFromSheet(form, c) {
  const { mode } = form.dataset;
  const today = todayStr();
  const f = form.elements;
  const old = c.pack || { bought: [], adjust: 0, missed: [] };
  const pack = { bought: old.bought.map((b) => ({ ...b })), adjust: old.adjust || 0, missed: [...(old.missed || [])] };
  const problems = [];
  const date = f.date?.value;
  if (f.date && !isDateStr(date)) problems.push(['date', 'Choose a date']);
  else if (f.date && date > today) problems.push(['date', 'This day is in the future']);
  if (mode === 'missed') {
    const st = packStatus(c, packSheetSessions, today);
    const day = !problems.length && st.days.find((d) => d.date === date);
    if (day) problems.push(['date', day.missed ? 'This day is already counted as missed' : 'A session is logged on this day, so it already counts']);
    else if (!problems.length && date < st.first) problems.push(['date', `Before the first package (${formatDateShort(st.first)})`]);
    pack.missed.push(date);
    pack.missed.sort();
  } else if (mode === 'fix') {
    const st = packStatus(c, packSheetSessions, today);
    const left = readCount(f.left.value, 0, st.total);
    if (left == null) problems.push(['left', `A whole number from 0 to ${st.total}`]);
    else pack.adjust = adjustFor(st, left);
  } else {
    const n = readCount(f.n.value, 1, PACK_MAX);
    if (n == null) problems.push(['n', f.n.value.trim() ? `A whole number from 1 to ${PACK_MAX}` : 'How many sessions?']);
    if (mode === 'edit') {
      const b = pack.bought.find((x) => x.id === form.dataset.pack);
      if (b) { b.n = n; b.date = date; }
    } else pack.bought.push({ id: newId(), n, date });
    if (mode === 'renew' && !problems.length && date < packStatus(c, packSheetSessions, today).first) problems.push(['date', 'Before the first package. Check the date']);
    if (mode === 'new' && !problems.length) {
      const counted = packStatus({ ...c, pack }, packSheetSessions, today);
      if (f.left.dataset.touched) {
        const left = readCount(f.left.value, 0, n);
        if (left == null) problems.push(['left', `A whole number from 0 to ${n}`]);
        else pack.adjust = adjustFor(counted, left);
      }
    }
  }
  return problems.length ? { problems } : { pack };
}

// While typing: fill in "left now" from the logged sessions, and say what the result will be.
function updatePackSheet(form) {
  const c = state.clients.find((x) => x.id === form.dataset.id);
  if (!c) return;
  const { mode } = form.dataset;
  const f = form.elements;
  form.querySelectorAll('.pack-sizes .suggest').forEach((b) => b.classList.toggle('on', b.dataset.n === f.n?.value.trim()));
  if (mode === 'new' && !f.left.dataset.touched) f.left.value = '';
  const r = packFromSheet(form, c);
  showPackProblems(form, r.problems || [], false);
  const st = r.pack ? packStatus({ ...c, pack: r.pack }, packSheetSessions, todayStr()) : null;
  let hint = '';
  if (st && mode === 'new') {
    if (!f.left.dataset.touched) f.left.value = String(Math.max(0, st.left));
    const days = plural(st.days.length, 'session');
    hint = `${st.days.length ? `Liftly has ${days} logged since ${formatDateShort(st.first)}.` : `No sessions logged since ${formatDateShort(st.first)}.`}${f.left.dataset.touched ? '' : ' Change “left now” if some were done before you used Liftly.'}`;
  } else if (st && (mode === 'renew' || mode === 'edit')) hint = `After this: ${packLeftText(st)}.`;
  form.querySelector('#pack-hint').textContent = hint;
}

// Messages under the boxes. Without `add` only clears the ones that are fixed (while typing).
function showPackProblems(form, problems, add = true) {
  for (const name of ['n', 'date', 'left']) {
    const input = form.elements[name];
    if (!input) continue;
    const message = problems.find((p) => p[0] === name)?.[1] || '';
    if (message && !add) continue;
    input.closest('.field').querySelector('.field-error').textContent = message;
    if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  }
}

async function savePackSheet(form) {
  const c = await db.get('clients', form.dataset.id);
  if (!c) { closeOverlay(); return; }
  const r = packFromSheet(form, c);
  showPackProblems(form, r.problems || []);
  if (r.problems) { form.elements[r.problems[0][0]].focus(); return; }
  const what = { new: 'Package added', renew: 'Package renewed', edit: 'Package changed', missed: 'Missed session counted', fix: 'Count fixed' }[form.dataset.mode];
  const { mode } = form.dataset;
  await savePack(c, r.pack, what);
  if (mode === 'new') await go(`#/client/${encodeURIComponent(c.id)}/package`);
}

// Saves the client's package (null = none), redraws, and says how many are left.
async function savePack(c, pack, what) {
  const next = { ...c, updatedAt: Date.now() };
  if (pack) next.pack = pack; else delete next.pack;
  await db.put('clients', next);
  state.clients = await db.getAll('clients');
  closeOverlay();
  await render();
  const st = packStatus(next, await db.getByClient('workouts', c.id), todayStr());
  toast(st ? `${what} · ${packLeftText(st)}` : what);
  await afterChange(`${what}: ${c.name}`, c.id);
}

async function deletePackEntry(form) {
  const c = await db.get('clients', form.dataset.id);
  const entry = c?.pack?.bought.find((b) => b.id === form.dataset.pack);
  if (!entry) { closeOverlay(); await render(); return; }
  const last = c.pack.bought.length === 1;
  const ok = await confirmDialog('Delete this package?', `<p><strong>${plural(entry.n, 'session')}</strong>, bought ${esc(formatDateShort(entry.date))}.</p>
    <p>${last ? `${esc(c.name)} will have no package, so nothing is counted.${c.pack.missed?.length ? ` ${plural(c.pack.missed.length, 'missed session')} will be forgotten too.` : ''}` : 'Use this only if it was added by mistake. Used-up packages can stay.'}
    Logged sessions are not touched.</p>`, 'Delete package', true);
  if (!ok) return;
  await savePack(c, last ? null : { ...c.pack, bought: c.pack.bought.filter((b) => b !== entry) }, 'Package deleted');
}

async function removeMissed(clientId, date) {
  const c = await db.get('clients', clientId);
  if (!c?.pack?.missed?.includes(date)) { await render(); return; }
  if (!(await confirmDialog('Give this session back?', `<p>${esc(formatDate(date))} was counted as missed. ${esc(c.name)} gets the session back.</p>`, 'Give it back'))) return;
  await savePack(c, { ...c.pack, missed: c.pack.missed.filter((d) => d !== date) }, 'Session given back');
}

// ===================================================================
// Sessions tab: one row per day (read-only summary)
// ===================================================================

const draftKey = (clientId, workoutId) => `draft:${clientId}:${workoutId}`;

function dayVolume(day) {
  return day.sessions.reduce((v, w) => v + workoutVolume(w, state.unit), 0);
}

function dayRow(day) {
  const sets = day.exercises.reduce((n, e) => n + e.sets.length, 0);
  const names = day.exercises.map((e) => e.name);
  const title = names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2} more` : '');
  return `<a class="row" href="#/day/${day.date}">
    <div class="row-main">
      <div class="row-title">${esc(formatDate(day.date))}</div>
      <div class="row-sub">${plural(day.exercises.length, 'exercise')} · ${plural(sets, 'set')}${title ? ` · ${esc(title)}` : ''}</div>
    </div>
    <div class="row-side"><span class="volume">${esc(fmtVolume(dayVolume(day)))}</span><span class="date">${esc(relativeDate(day.date))}</span></div>
  </a>`;
}

function dayList(days) {
  return `<div class="list">${days.map(dayRow).join('')}</div>`;
}

// Unsaved sessions from the full session form (e.g. from before the update): never lost silently.
async function draftNotices(clientId) {
  const keys = (await db.getAll('meta')).map((m) => m.key).filter((k) => k.startsWith(`draft:${clientId}:`));
  return keys.map((k) => {
    const id = k.slice(`draft:${clientId}:`.length);
    return `<a class="notice" href="#/session/${encodeURIComponent(id)}"><strong>Unsaved session changes.</strong> Tap to open, then save or discard them.</a>`;
  }).join('');
}

async function viewSessions() {
  const c = selectedClient();
  if (!c) return noClientView();
  const days = groupDays(await db.getByClient('workouts', c.id));
  return `<h1>Sessions</h1>
    <p class="subtitle">For ${esc(c.name)} · one row per day · volume in ${state.unit}</p>
    ${await draftNotices(c.id)}
    ${days.length
      ? groupByMonth(days).map((g) => `<div class="month-head">${esc(g.label)}</div>${dayList(g.items)}`).join('')
      : `<div class="empty"><p>No sessions logged for ${esc(c.name)} yet.</p><p>Tap <strong>Today</strong> below to start. Sets you log on one day form that day’s session.</p></div>`}
    <a class="btn ghost block" href="#/session/new">+ Log a past day (full form)</a>`;
}

// ---------- One day: its exercises (today: also add an exercise or start a workout) ----------

function fmtDuration(ms) {
  if (ms == null) return '--';
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h\u00a0${String(m % 60).padStart(2, '0')}m`;
}
function fmtRestLong(ms) {
  if (ms == null) return '--';
  const sec = Math.round(ms / 1000);
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m\u00a0${String(sec % 60).padStart(2, '0')}s`;
}

// Mon–Sun strip for the week containing `date`; days with sets are marked, the shown day is boxed.
function dayWeekHtml(date, trainedDates, today) {
  const monday = addDays(date, -((parseDate(date).getDay() + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const letters = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  return `<nav class="wk" aria-label="Week">
    <a class="wk-arrow" href="#/day/${addDays(monday, -7)}" aria-label="Previous week">‹</a>
    ${days.map((x, i) => `<a class="wk-day${x === date ? ' on' : ''}${trainedDates.has(x) ? ' trained' : ''}${x === today ? ' today' : ''}${x > today ? ' future' : ''}"
        href="#/day/${x}" aria-label="${esc(formatDate(x))}${trainedDates.has(x) ? ', trained' : ''}"${x === date ? ' aria-current="date"' : ''}>
        <span class="wk-l">${letters[i]}</span><span class="wk-n">${Number(x.slice(8))}</span></a>`).join('')}
    ${addDays(monday, 7) > today ? '<span class="wk-arrow off" aria-hidden="true">›</span>'
      : `<a class="wk-arrow" href="#/day/${addDays(monday, 7)}" aria-label="Next week">›</a>`}
  </nav>`;
}

async function viewDay(date) {
  const c = selectedClient();
  if (!c) return noClientView();
  if (!isDateStr(date)) return notFound('day');
  const today = todayStr();
  const isToday = date === today;
  const [sessions, plans] = await Promise.all([db.getByClient('workouts', c.id), isToday ? clientPlans(c.id) : []]);
  const day = groupDays(sessions.filter((w) => w.date === date))[0];
  const sum = daySummary(sessions, date, state.unit, today);
  const nowTs = Date.now();
  const st = isToday ? sessionStatus(sessions, c.id, today, nowTs) : null;
  if (st?.live) sum.sessionMs = nowTs - st.startedAt; // running: time so far
  const trained = new Set(sessions.filter((w) => w.exercises.some((e) => e.sets.length)).map((w) => w.date));
  const u = state.unit;
  const stat = (label, value, cls, href) => `<${href ? `a href="${href}"` : 'div'} class="tstat">
      <span class="tstat-l">${label}${href ? ' <span aria-hidden="true">›</span>' : ''}</span>
      <span class="tstat-v ${cls}">${value}</span></${href ? 'a' : 'div'}>`;
  const statsHtml = !sum.sets ? '' : `<section class="card tstats" aria-label="Day summary">
      ${stat('Sets', sum.sets, 'c-pink')}
      ${stat('Repetitions', sum.reps, '')}
      ${stat('Exercises', sum.exercises, '')}
      ${stat('Volume', `${Math.round(sum.volume).toLocaleString('en-GB')} <small>${u}</small>`, '')}
      ${stat('Session time', fmtDuration(sum.sessionMs), '')}
      ${stat('Avg rest', fmtRestLong(sum.avgRestMs), '')}
      ${stat('Started', sum.startedAt ? esc(clockTime(sum.startedAt)) : '--', 'c-muted')}
      ${stat('PRs', `${sum.prs ? TROPHY : ''}${sum.prs}`, 'c-pink')}
    </section>`;
  const detailsHtml = sum.details.length ? `<h2>Set details</h2>
    <div class="card tdetails">${sum.details.map((d) => `<a class="tdet" href="#/exercise/${encodeURIComponent(d.name)}">
        <span class="tdet-name">${esc(d.name)}</span>
        ${setsSummaryLines(d.sets, u, (n) => fmtNum(n, 2)).map((l) => `<span class="tdet-line">${esc(l)}</span>`).join('')}
      </a>`).join('')}</div>` : '';
  const notes = day ? day.sessions.filter((w) => w.note).map((w) => `<p class="pre small">${esc(w.note)}</p>`).join('') : '';
  const known = loggedExercises(sessions).map((x) => x.name);
  const startHtml = isToday ? startWorkoutHtml(plans, sessions, today, st) : '';
  const startFirst = !sum.sets || !!st?.live; // nothing logged yet, or mid-session: the next step comes first
  const html = `<header class="navbar">
      ${isToday ? '<span class="nav-spacer"></span>' : '<a class="nav-next" href="#/today">Today</a>'}
      <div class="nav-title"><h1 class="nav-name">${isToday ? 'Today' : esc(formatDate(date))}</h1><div class="nav-sub">${esc(c.name)}${isToday ? ` · ${esc(formatDate(date))}` : ''}</div></div>
      <span class="nav-spacer"></span>
    </header>
    ${dayWeekHtml(date, trained, today)}
    ${await draftNotices(c.id)}
    ${isToday ? coachNoteHtml(c) + packLineHtml(c, packStatus(c, sessions, today)) : ''}
    ${startFirst ? startHtml : ''}
    ${statsHtml}
    ${st?.live ? `<button class="btn primary block end-btn" data-action="end-session"><span class="live-dot" aria-hidden="true"></span>End session</button>
      <p class="hint center">Session running since ${esc(clockTime(st.startedAt))}. It also ends by itself after an hour with no sets.</p>` : ''}
    ${sum.endedAt != null && !st?.live ? `<p class="hint center">Session ended at ${esc(clockTime(sum.endedAt))}.${isToday ? ' Log another set to carry it on.' : ''}</p>` : ''}
    ${detailsHtml || (isToday ? '' : '<p class="muted center">Nothing logged on this day.</p>')}
    ${notes ? `<div class="card"><p class="small muted no-margin">Notes</p>${notes}</div>` : ''}
    ${isToday ? `
      ${startFirst ? '' : startHtml}
      <h2>${sum.sets || plans.length ? 'Or log one exercise' : 'Log an exercise'}</h2>
      <input type="search" id="day-search" class="search" placeholder="Search or type a new exercise" autocomplete="off" autocapitalize="words" maxlength="80" aria-label="Exercise">
      <div id="day-suggestions">${daySuggestionsHtml(known, '')}</div>` : ''}
    ${day ? `<p class="hint">To change the date or note, or fix many sets at once:
      ${day.sessions.map((w, i) => `<a href="#/session/${encodeURIComponent(w.id)}">Edit session${day.sessions.length > 1 ? ` ${i + 1}` : ''}</a>`).join(' · ')}</p>` : ''}`;
  return { html, after: () => { dayKnown = known; }, screen: 'day-screen' };
}

// Where a workout picks up: its first exercise without a set today. { index, name, done } (done = sets in all).
function planResume(plan, sessions, today) {
  const left = plan.exercises.findIndex((name) => !exerciseSets(sessions, name, today).length);
  return { index: left < 0 ? 0 : left, name: plan.exercises[left < 0 ? 0 : left], started: plan.exercises.some((name) => exerciseSets(sessions, name, today).length), done: left < 0 };
}

// Today: one big button for the workout that comes next (or the one under way), the others as small ones.
function startWorkoutHtml(plans, sessions, today, st) {
  const usable = plans.filter((p) => p.exercises.length);
  if (!usable.length) return '';
  const hist = planHistory(usable, sessions, today);
  const link = (p, i) => `#/plan/${encodeURIComponent(p.id)}/ex/${i}`;
  const now = st?.live ? usable.find((p) => p.id === hist.todayId) : null;
  const main = now || usable.find((p) => p.id === hist.nextId);
  let html = '';
  if (main) {
    const r = planResume(main, sessions, today);
    if (!(now && r.done)) {
      const last = hist.lastDone.get(main.id);
      html += `<a class="start-card" href="${link(main, r.index)}">
          <span class="start-main"><span class="start-title">${now ? 'Continue' : 'Start'} ${esc(main.name)}</span>
          <span class="start-sub">${now ? `Next: ${esc(r.name)}` : `${plural(main.exercises.length, 'exercise')} · ${last ? `last done ${esc(lowerToday(relativeDate(last)))}` : 'not done yet'}`}</span></span>
          <span class="start-go" aria-hidden="true">›</span></a>`;
    }
  }
  const others = usable.filter((p) => p !== main);
  if (others.length && !now && !main) html += '<h2>Start another workout</h2>';
  if (others.length && !now) html += `<div class="suggestions start-others">${others.map((p) => `<a class="suggest" href="${link(p, 0)}">${esc(p.name)}</a>`).join('')}</div>`;
  return html;
}

// Coaching notes (injuries, limits) where they matter: while training. Two lines; tap to read it all.
function coachNoteHtml(c) {
  if (!c?.notes?.trim()) return '';
  return `<button class="coach-note" data-action="toggle-note" aria-expanded="false" aria-label="Coaching notes for ${esc(c.name)}: ${esc(c.notes)}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8v5M12 16.5v.01"/><circle cx="12" cy="12" r="9"/></svg>
    <span class="coach-text">${esc(c.notes.trim())}</span></button>`;
}

let dayKnown = [];
function daySuggestionsHtml(known, query) {
  const typed = query.trim().replace(/\s+/g, ' ');
  const matches = suggestExercises(known, query);
  let html = '';
  if (typed && !matches.some((m) => normalizeName(m.name) === normalizeName(typed))) html += `<a class="suggest new" href="#/exercise/${encodeURIComponent(typed)}">+ ${esc(typed)}</a>`;
  html += matches.map((m) => `<a class="suggest${m.mine ? '' : ' lib'}" href="#/exercise/${encodeURIComponent(m.name)}">${esc(m.name)}</a>`).join('');
  return html ? `<div class="suggestions">${!typed && matches.length ? '<p class="hint">Used before by this client (type to search all exercises):</p>' : ''}${html}</div>` : '';
}

// ===================================================================
// Session form (full): only for "Edit session", "Log a past day" and older unsaved drafts
// ===================================================================

const blankSet = () => ({ reps: null, weight: null });
const blankExercise = () => ({ name: '', sets: [blankSet()] });

async function viewLogger(workoutId) {
  let client;
  let existing = null;
  if (workoutId === 'new') {
    client = selectedClient();
    if (!client) return noClientView();
  } else {
    existing = await db.get('workouts', workoutId);
    if (!existing) return notFound('session');
    client = state.clients.find((x) => x.id === existing.clientId);
    if (!client) return notFound('client');
    if (state.selectedId !== client.id) await selectClient(client.id);
  }
  const key = draftKey(client.id, existing ? existing.id : 'new');
  const draft = await db.getMeta(key, null);
  const data = draft || (existing
    ? JSON.parse(JSON.stringify({ date: existing.date, unit: existing.unit, note: existing.note || '', exercises: existing.exercises }))
    : { date: todayStr(), unit: state.unit, note: '', exercises: [blankExercise()] });
  const names = await exerciseNames();
  const L = { key, clientId: client.id, existing, data, dirty: !!draft, saved: false };
  const html = `<h1>${existing ? 'Edit session' : 'New session'}</h1>
    <p class="subtitle">For ${esc(client.name)} · tap <strong>Save</strong> below when done</p>
    ${draft ? '<div class="notice">Your unsaved changes were restored. <button class="link-btn" data-action="discard-draft">Discard them</button></div>' : ''}
    <label class="field"><span>Date</span><input type="date" data-field="date" value="${esc(data.date)}" max="${todayStr()}"></label>
    <div id="exercises">${exercisesHtml(data)}</div>
    <button class="btn secondary block" data-action="add-exercise">+ Add exercise</button>
    <label class="field"><span>Session note <span class="hint">optional</span></span>
      <textarea data-field="note" rows="3" placeholder="How did it go? Anything to remember next time?">${esc(data.note)}</textarea></label>
    <div class="btn-row">
      <button class="btn ghost" data-action="cancel-workout">${existing ? 'Discard changes' : 'Cancel'}</button>
      ${existing ? '<button class="btn danger-outline" data-action="delete-workout">Delete session</button>' : ''}
    </div>
    <datalist id="exercise-names">${names.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>`;
  return { html, after: () => { logger = L; } };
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
  for (const n of EXERCISE_LIBRARY) { const k = n.toLowerCase(); if (!seen.has(k)) seen.set(k, n); } // built-in list
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

function numText(v) { return v == null ? '' : String(v); }

// In the full form: does this set get a Seconds box instead of Reps?
function timedSet(ex, s) { return s.secs != null || s._raw?.secs != null || (s.reps == null && s._raw?.reps == null && isTimedName(ex.name)); }

function exercisesHtml(data) {
  if (!data.exercises.length) return '<p class="muted">No exercises yet. Tap “+ Add exercise”.</p>';
  return data.exercises.map((ex, i) => `<section class="card exercise">
      <div class="ex-head">
        <span class="ex-num">${i + 1}</span>
        <input type="text" data-field="ex-name" data-ex="${i}" value="${esc(ex.name)}" list="exercise-names"
          placeholder="Exercise (e.g. Squat)" autocomplete="off" autocapitalize="words" aria-label="Exercise ${i + 1} name">
        <button class="icon-btn" data-action="remove-exercise" data-ex="${i}" aria-label="Remove exercise ${i + 1}">🗑</button>
      </div>
      ${ex.sets.length ? `<div class="set-grid set-head"><span>#</span><span>${ex.sets.every((s) => timedSet(ex, s)) ? 'Seconds' : ex.sets.some((s) => timedSet(ex, s)) ? 'Reps / sec' : 'Reps'}</span><span>Weight (${esc(data.unit)})</span><span></span></div>` : ''}
      ${ex.sets.map((s, j) => `<div class="set-grid set-row">
        <span class="set-num">${j + 1}</span>
        ${stepper(i, j, timedSet(ex, s) ? 'secs' : 'reps', s, 'numeric')}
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
  const label = field === 'secs' ? 'seconds' : field;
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
  for (const [field, label] of [['reps', 'Reps'], ['secs', 'Seconds'], ['weight', 'Weight']]) {
    const raw = set._raw?.[field];
    if (raw == null) continue;
    const error = (parseNumberInput(raw, { whole: field !== 'weight' }).error || 'Check this number').replace('1 rep', field === 'secs' ? '1 second' : '1 rep');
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
      const r = parseNumberInput(el.value, { whole: f !== 'weight' });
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
  const step = k === 'reps' ? 1 : k === 'secs' ? 5 : weightStep(logger.data.unit);
  const start = set[k] ?? set.hint?.[k] ?? 0; // an empty box with a grey hint steps from the hint
  const next = Math.min(k === 'secs' ? MAX_SECS : Infinity, Math.max(k === 'weight' ? 0 : 1, Math.round((start + Number(el.dataset.d) * step) * 100) / 100));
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
  ex.sets.push(last ? { reps: last.reps, weight: last.weight, ...(last.secs != null ? { secs: last.secs } : {}), ...(last.hint ? { hint: { ...last.hint } } : {}) } : blankSet());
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
  const hasData = ex.name.trim() || ex.sets.some(hasNumbers);
  if (hasData && !(await confirmDialog('Remove exercise?', `<p>Remove <strong>${esc(ex.name || `exercise ${i + 1}`)}</strong> and its sets from this session?</p>`, 'Remove', true))) return;
  logger.data.exercises.splice(i, 1);
  redrawExercises();
  markDirty();
}

async function saveWorkout() {
  const L = logger;
  const d = L.data;
  if (!isDateStr(d.date)) { toast('Please choose a date'); return; }
  if (d.date > todayStr()) { toast('That date is in the future'); main.querySelector('[data-field="date"]')?.focus(); return; }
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
      // (a set logged one at a time keeps the time it was logged)
      sets: e.sets.filter(hasNumbers).map((s) => ({ reps: s.reps, weight: s.weight, ...(s.secs != null ? { secs: s.secs } : {}), ...(s.at != null ? { at: s.at } : {}), ...(s.note ? { note: s.note } : {}) })),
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
  await go(`#/day/${workout.date}`);
  await afterChange(`${isNew ? 'Session logged' : 'Session edited'}: ${clientName(L.clientId)}`, L.clientId);
}

// "This is much higher/lower than last time (X). Save anyway?"
async function confirmUnusual(odd, unit, quick = false) {
  const fmt = (o, v) => (o.field === 'weight' ? `${fmtNum(v, 2)} ${unit}` : o.field === 'secs' ? fmtSecs(v) : `${v} reps`);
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
//  Sets logged for one client on one day count as ONE change (`coalesceKey`): their snapshot is
//  updated in place, so a workout doesn't push older snapshots out or prompt every 10 sets.
async function afterChange(reason, clientId = null, coalesceKey = null) {
  try {
    const r = await takeAutoSnapshot(reason, clientId, coalesceKey);
    if (r?.coalesced) return; // same day's logging: already counted
  } catch (err) {
    console.error('Snapshot not saved', err);
    // Keep an "Undo" that is showing (e.g. after a swipe delete): the message goes next to it.
    if (toastUndo) undoToast('Saved, but the automatic snapshot failed', toastUndo);
    else toast('Saved, but the automatic snapshot failed');
  }
  state.changesSinceBackup += 1;
  await db.setMeta('changesSinceBackup', state.changesSinceBackup);
  const n = state.changesSinceBackup;
  if (n >= REMIND_AFTER_CHANGES && n % REMIND_AFTER_CHANGES === 0) {
    await db.setMeta('backupPromptPending', true); // shown now, or later if training (see maybeBackupPrompt)
    await render(); // refresh the backup banner
    await maybeBackupPrompt('change');
  }
}

async function cancelWorkout() {
  const L = logger;
  if (L.dirty && !(await confirmDialog('Discard changes?', '<p>Anything you entered on this screen will be lost.</p>', 'Discard', true))) return;
  L.saved = true; // stops the draft being saved again
  await db.delMeta(L.key);
  logger = null;
  await go(L.existing ? `#/day/${L.existing.date}` : '#/sessions');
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
    <p class="small muted">If you change your mind, use Settings → Undo a mistake.</p>`, 'Delete', true))) return;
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
      <label class="field"><span>Date</span><input type="date" name="date" value="${esc(entry?.date || todayStr())}" max="${todayStr()}"></label>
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
  if (date > todayStr()) { fieldError(form.elements.date, 'That date is in the future'); form.elements.date.focus(); return; }
  fieldError(form.elements.date, null);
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
    <p class="small muted">If you change your mind, use Settings → Undo a mistake.</p>`, 'Delete', true))) return;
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
function statsGrid(workouts) {
  const m = monthStats(workouts, state.unit);
  return `<div class="stats">
    <div class="stat"><div class="stat-label">Sessions this month</div><div class="stat-value">${m.sessions}</div></div>
    <div class="stat"><div class="stat-label">Volume this month</div>
      <div class="stat-value">${m.volume > 0 ? `${Math.round(m.volume).toLocaleString('en-GB')}<span class="unit">${state.unit}</span>` : '—'}</div></div>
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
    ${statsGrid(allWorkouts)}${tabs}`;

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
      if (entries.length >= 2) {
        body += lineChartHtml('Body weight', entries.slice(0, 30).reverse().map((b) => ({ date: b.date, value: Math.round(convert(b.weight, b.unit, state.unit) * 10) / 10 })), (v) => `${fmtNum(v, 1)}\u00a0${state.unit}`);
      }
      body += bodyWeightList(entries);
    }
    return head + body;
  }

  // Exercises: every exercise this client has logged; tap one for its history.
  const list = loggedExercises(allWorkouts);
  const same = similarExercises(list, await db.getMeta('notSameExercise', []))[0];
  const hint = same ? `<div class="notice"><p><strong>${esc(same.other)}</strong> and <strong>${esc(same.keep)}</strong> look like the same exercise.</p>
      <div class="btn-row"><button class="btn primary small" data-action="ex-rename" data-name="${esc(same.other)}" data-to="${esc(same.keep)}">Merge…</button>
      <button class="btn ghost small" data-action="ex-not-same" data-pair="${esc(same.id)}">They’re different</button></div></div>` : '';
  return head + hint + (list.length ? exerciseListHtml(list)
    : `<div class="empty"><p>No exercises logged for ${esc(c.name)} yet.</p><p>Tap <strong>Today</strong> below to start.</p></div>`);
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
  const hist = planHistory(plans, sessions, todayStr());
  const tag = (p) => (p.id === hist.todayId ? '<span class="badge">Today</span>' : p.id === hist.lastId ? '<span class="badge grey">Last time</span>' : p.id === hist.nextId ? '<span class="badge">Next</span>' : '');
  const sub = (p) => [plural(p.exercises.length, 'exercise'), hist.lastDone.has(p.id) ? `last done ${lowerToday(relativeDate(hist.lastDone.get(p.id)))}` : 'not done yet'].join(' · ');
  const reorder = state.reorderPlans && plans.length > 1;
  const rows = plans.map((p, i) => reorder
    ? `<div class="row">
        <div class="row-main"><div class="row-title">${esc(p.name)}</div>
          <div class="row-sub">${plural(p.exercises.length, 'exercise')}</div></div>
        <button class="icon-btn" data-action="plan-move" data-id="${esc(p.id)}" data-d="-1" aria-label="Move ${esc(p.name)} up"${i === 0 ? ' disabled' : ''}>↑</button>
        <button class="icon-btn" data-action="plan-move" data-id="${esc(p.id)}" data-d="1" aria-label="Move ${esc(p.name)} down"${i === plans.length - 1 ? ' disabled' : ''}>↓</button>
      </div>`
    : `<a class="row${p.id === hist.lastId ? ' plan-last' : ''}" href="#/plan/${encodeURIComponent(p.id)}">
        <div class="row-main"><div class="row-title">${esc(p.name)}${tag(p)}</div>
          <div class="row-sub">${esc(sub(p))}</div></div>
        <span class="chev" aria-hidden="true">›</span>
      </a>`).join('');
  return `<div class="page-head"><h1>Workouts</h1>
      ${plans.length > 1 ? `<button class="btn small secondary" data-action="plan-reorder">${reorder ? 'Done' : 'Reorder'}</button>` : ''}</div>
    <p class="subtitle">For ${esc(c.name)}</p>
    ${plans.length
      ? `<div class="list">${rows}</div>`
      : `<p class="muted">No workouts yet. A workout is a saved list of exercises, such as Push, Pull or Legs, that you can start in one tap.</p>`}
    <a class="btn secondary block" href="#/plan/new">+ New workout</a>`;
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
  const today = todayStr();
  const rows = plan.exercises.map((name, i) => {
    const todaySets = exerciseSets(sessions, name, today).length;
    const last = lastDone(sessions, name);
    const lastSets = !todaySets && last ? exerciseSets(sessions, name, last).map((it) => ({ reps: it.set.reps, ...(it.set.secs != null ? { secs: it.set.secs } : {}), weight: !it.set.weight ? null : convert(it.set.weight, it.unit, state.unit) })) : []; // 0 kg = body weight only: no "0 kg"
    const lastLine = setsSummaryLines(lastSets, state.unit, (n) => fmtNum(n, 2)).join(' · ');
    const side = todaySets ? `<span class="date done">Today · ${plural(todaySets, 'set')}</span>`
      : `<span class="date${last ? '' : ' never'}">${last ? esc(relativeDate(last)) : 'Never'}</span>`;
    return `<a class="row" href="#/plan/${encodeURIComponent(plan.id)}/ex/${i}">
      <div class="row-main"><div class="row-title">${esc(name)}</div>${lastLine ? `<div class="row-sub one-line">${esc(lastLine)}</div>` : ''}</div>
      <div class="row-side">${side}</div>
      <span class="chev" aria-hidden="true">›</span>
    </a>`;
  }).join('');
  const r = planResume(plan, sessions, today);
  const startBtn = r.started && r.done
    ? '<a class="btn primary block" href="#/today">All exercises done · See today</a>'
    : `<a class="btn primary block" href="#/plan/${encodeURIComponent(plan.id)}/ex/${r.index}">${r.started ? `Continue: ${esc(r.name)}` : 'Start this workout'}</a>`;
  return `<div class="page-head"><h1>${esc(plan.name)}</h1>
      <a class="btn small secondary" href="#/plan/${encodeURIComponent(plan.id)}/edit">Edit</a></div>
    <p class="subtitle">For ${esc(c.name)} · ${plural(plan.exercises.length, 'exercise')}</p>
    ${plan.exercises.length
      ? `${coachNoteHtml(c)}${startBtn}
         <div class="list">${rows}</div>`
      : `<p class="muted">This workout has no exercises yet.</p>
         <a class="btn primary block" href="#/plan/${encodeURIComponent(plan.id)}/edit">Add exercises</a>`}
    ${plan.exercises.length ? `<button class="btn secondary block" data-action="plan-copy" data-id="${esc(plan.id)}">Copy to another client</button>` : ''}`;
}

// ---------- Copy a workout to other clients ----------
// Copies only the workout's name and its list of exercise names: never anyone's sets, reps or weights.

// ---------- Rename an exercise, or merge it into another (names.js) ----------

let renameData = null; // everything the open sheet needs: { clients, workouts, plans, drafts }

async function openRenameSheet(name, to = '') {
  const c = selectedClient();
  if (!c) return;
  const [workouts, plans, meta] = await Promise.all([db.getAll('workouts'), db.getAll('plans'), db.getAll('meta')]);
  renameData = { clients: state.clients, workouts, plans, drafts: meta.filter((m) => String(m.key).startsWith('draft:')) };
  const uses = (list) => list.some((x) => exerciseKey(x) === exerciseKey(name));
  const others = state.clients.filter((x) => x.id !== c.id
    && (workouts.some((w) => w.clientId === x.id && uses(w.exercises.map((e) => e.name))) || plans.some((p) => p.clientId === x.id && uses(p.exercises))));
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <form class="sheet set-sheet" role="dialog" aria-modal="true" aria-label="Rename or merge" data-form="ex-rename" data-name="${esc(name)}" data-id="${esc(c.id)}" novalidate>
      <div class="row-between"><h2 class="no-margin">Rename or merge</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">Cancel</button></div>
      <label class="field"><span>New name for “${esc(name)}”</span>
        <input type="text" name="to" value="${esc(to || name)}" maxlength="80" autocomplete="off" autocapitalize="words" enterkeyhint="done"></label>
      <div class="suggestions" id="rename-list"></div>
      ${others.length ? `<label class="row check-row"><input type="checkbox" name="all" value="1">
        <span class="row-main"><span class="row-title">Also for ${others.length === 1 ? esc(others[0].name) : `${others.length} other clients`}</span></span></label>` : ''}
      <p class="hint" id="rename-hint" aria-live="polite"></p>
      <button type="submit" class="btn primary block">Rename</button>
    </form>`;
  document.body.classList.add('no-scroll');
  updateRenameSheet(overlayRoot.querySelector('form'));
}

// What the sheet would do now. A name that exists (for this client first) is a merge, and keeps its spelling.
function renamePlan(form) {
  const { name: from, id } = form.dataset;
  const typed = form.elements.to.value.trim().replace(/\s+/g, ' ');
  const mine = renameData.workouts.filter((w) => w.clientId === id);
  const names = [...mine.flatMap((w) => w.exercises.map((e) => e.name)), ...renameData.plans.filter((p) => p.clientId === id).flatMap((p) => p.exercises)];
  const sameKey = exerciseKey(typed) === exerciseKey(from);
  const existing = sameKey ? null : names.find((n) => exerciseKey(n) === exerciseKey(typed));
  const to = existing ? existing.trim().replace(/\s+/g, ' ') : typed;
  const ids = form.elements.all?.checked ? state.clients.map((c) => c.id) : [id];
  return { from, to, ids, merge: !!existing, changed: !!to && to !== from };
}

function updateRenameSheet(form) {
  const r = renamePlan(form);
  const known = loggedExercises(renameData.workouts.filter((w) => w.clientId === form.dataset.id)).sort((a, b) => b.count - a.count).map((x) => x.name);
  // Before anything is typed, offer the client's other exercises to merge into.
  const found = suggestExercises(known, r.changed ? form.elements.to.value : '', { exclude: [r.from], limit: 6 }).slice(0, 6);
  form.querySelector('#rename-list').innerHTML = found.filter((x) => exerciseKey(x.name) !== exerciseKey(r.to))
    .map((x) => `<button type="button" class="suggest" data-action="rename-pick" data-name="${esc(x.name)}">${esc(x.name)}</button>`).join('');
  const button = form.querySelector('[type=submit]');
  button.textContent = r.merge ? 'Merge' : 'Rename';
  button.disabled = !r.changed;
  let hint = 'Type a new name, or pick an exercise to merge into.';
  if (r.changed) {
    const { workouts, plans } = renameExercise(renameData, r.ids, r.from, r.to, 0);
    const what = [plural(new Set(workouts.map((w) => `${w.clientId} ${w.date}`)).size, 'session'), plans.length ? plural(plans.length, 'workout') : ''].filter(Boolean).join(' and ');
    hint = r.merge ? `${what} will move into “${r.to}”. One history, one chart, one set of records.` : `Changes the name in ${what}.`;
  }
  form.querySelector('#rename-hint').textContent = hint;
}

async function saveRename(form) {
  const r = renamePlan(form);
  if (!r.changed) return;
  // Fresh from storage: something may have been logged since the sheet opened.
  const [clients, workouts, plans, meta] = await Promise.all(['clients', 'workouts', 'plans', 'meta'].map((s) => db.getAll(s)));
  const before = { clients, workouts, plans, meta };
  const after = renameExercise({ clients, workouts, plans, drafts: meta.filter((m) => String(m.key).startsWith('draft:')) }, r.ids, r.from, r.to, Date.now());
  await db.putAcross(after);
  if (rest && r.ids.includes(rest.clientId) && exerciseKey(rest.exercise) === exerciseKey(r.from)) { rest = { ...rest, exercise: r.to }; saveRest(); drawRestPill(); }
  state.clients = await db.getAll('clients');
  closeOverlay();
  const planChanged = after.plans.some((p) => p.id === currentPlanId || location.hash.startsWith(`#/plan/${encodeURIComponent(p.id)}/`));
  if (location.hash.startsWith('#/exercise/') || (planChanged && r.merge)) await go(`#/exercise/${encodeURIComponent(r.to)}`);
  else await render();
  const message = r.merge ? `Merged into ${r.to}` : `Renamed to ${r.to}`;
  undoToast(message, () => undoRename(before, after, r));
  await afterChange(`${message} · ${r.ids.length > 1 ? 'all clients' : clientName(r.ids[0])}`, r.ids.length > 1 ? null : r.ids[0]);
}

// Puts the old records back, but only if none of them changed since (e.g. a set logged meanwhile).
async function putBack(before, after) {
  const old = { clients: [], workouts: [], plans: [], meta: [] };
  for (const store of Object.keys(old)) {
    const id = store === 'meta' ? 'key' : 'id';
    const now = new Map((await db.getAll(store)).map((x) => [x[id], x]));
    for (const rec of after[store]) {
      if (JSON.stringify(now.get(rec[id])) !== JSON.stringify(rec)) {
        toast('Something changed since. Use Settings → Undo a mistake');
        return false;
      }
      old[store].push(before[store].find((x) => x[id] === rec[id]));
    }
  }
  await db.putAcross(old);
  return true;
}

async function undoRename(before, after, r) {
  if (!(await putBack(before, after))) return;
  if (rest && r.ids.includes(rest.clientId) && rest.exercise === r.to && !r.merge) { rest = { ...rest, exercise: r.from }; saveRest(); drawRestPill(); }
  state.clients = await db.getAll('clients');
  if (location.hash.startsWith('#/exercise/')) await go(`#/exercise/${encodeURIComponent(r.from)}`);
  else await render();
  toast('Undone');
  await afterChange(`Rename undone: ${r.from}`, r.ids.length > 1 ? null : r.ids[0]);
}

async function openCopyPlan(planId) {
  const plan = await db.get('plans', planId);
  if (!plan) { toast('That workout no longer exists'); return; }
  const others = state.clients.filter((c) => c.id !== plan.clientId && !c.archived).sort((a, b) => a.name.localeCompare(b.name));
  if (!others.length) {
    await alertDialog('No other clients', '<p>Add another client first, then copy this workout to them.</p>');
    return;
  }
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <form class="sheet copy-sheet" role="dialog" aria-modal="true" aria-label="Copy workout" data-form="copy-plan" data-id="${esc(plan.id)}" novalidate>
      <div class="row-between"><h2 class="no-margin">Copy “${esc(plan.name)}”</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">Cancel</button></div>
      <p class="hint">Copies the name and the ${plural(plan.exercises.length, 'exercise')} only: no sets, reps or weights. Pick one or more clients.</p>
      <div class="list check-list">${others.map((c) => `<label class="row check-row">
        <input type="checkbox" name="to" value="${esc(c.id)}">
        <span class="row-main"><span class="row-title">${esc(c.name)}</span></span></label>`).join('')}</div>
      <div class="field-error" id="copy-error" aria-live="polite"></div>
      <button type="submit" class="btn primary block">Copy</button>
    </form>`;
  document.body.classList.add('no-scroll');
}

// A name not yet used by this client's workouts: "Push", else "Push (2)", "Push (3)"…
function freePlanName(name, plans) {
  const taken = new Set(plans.map((p) => exerciseKey(p.name)));
  if (!taken.has(exerciseKey(name))) return name;
  for (let n = 2; ; n++) if (!taken.has(exerciseKey(`${name} (${n})`))) return `${name} (${n})`;
}

async function copyPlan(form) {
  const plan = await db.get('plans', form.dataset.id);
  if (!plan) { closeOverlay(); toast('That workout no longer exists'); return; }
  const ids = [...form.querySelectorAll('input[name="to"]:checked')].map((i) => i.value)
    .filter((id) => state.clients.some((c) => c.id === id) && id !== plan.clientId);
  if (!ids.length) { form.querySelector('#copy-error').textContent = 'Pick at least one client'; return; }
  const now = Date.now();
  const renamed = [];
  for (const id of ids) {
    const plans = await clientPlans(id);
    const name = freePlanName(plan.name, plans);
    if (name !== plan.name) renamed.push(`${clientName(id)}: “${name}”`);
    await db.put('plans', {
      id: newId(), clientId: id, name, exercises: [...plan.exercises],
      order: plans.reduce((m, p) => Math.max(m, (p.order ?? 0) + 1), 0), createdAt: now, updatedAt: now,
    });
  }
  closeOverlay();
  const names = ids.map(clientName);
  toast(`Copied to ${ids.length === 1 ? names[0] : plural(ids.length, 'client')}${renamed.length ? ` · named ${renamed.join(', ')} (name taken)` : ''}`);
  await afterChange(`Workout copied: ${plan.name} → ${names.join(', ')}`);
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
  const typed = E.query.trim().replace(/\s+/g, ' ');
  const inPlan = new Set(E.exercises.map(normalizeName));
  const matches = suggestExercises(E.known, E.query, { exclude: E.exercises });
  const exact = typed && (inPlan.has(normalizeName(typed)) || matches.some((m) => normalizeName(m.name) === normalizeName(typed)));
  let html = '';
  if (typed && !exact) {
    html += `<button class="suggest new" data-action="plan-ex-add" data-name="${esc(typed)}">+ Add “${esc(typed)}”</button>`;
  }
  html += matches.map((m) => `<button class="suggest${m.mine ? '' : ' lib'}" data-action="plan-ex-add" data-name="${esc(m.name)}">+ ${esc(m.name)}</button>`).join('');
  if (typed && inPlan.has(normalizeName(typed))) html += `<p class="muted small">“${esc(typed)}” is already in this workout.</p>`;
  if (!html) html = '<p class="muted small">Start typing, e.g. “bench”, “lat pull” or “db curl”, to see suggestions.</p>';
  return `<div class="suggestions">${!typed && matches.length ? '<p class="hint">Used before by this client (type to search all exercises):</p>' : ''}${html}</div>`;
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
  const nameEl = document.getElementById('plan-name');
  if (!name) { toast('Give the workout a name'); fieldError(nameEl, 'Give the workout a name'); nameEl?.focus(); return; }
  fieldError(nameEl, null);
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
     <p class="small muted">If you change your mind, use Settings → Undo a mistake.</p>`, 'Delete', true);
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

// ---------- Compared to previous (shared) ----------

// "▲ +2 (+20%)": pink up = better, grey down = less, grey = no change.
function changeHtml(ch, fmt) {
  if (ch.diff == null) return '<span class="chg same">—</span>';
  if (ch.dir === 'same') return '<span class="chg same">– No change</span>';
  const sign = ch.dir === 'up' ? '+' : '−';
  // Each piece stays whole ("▲ +1.6", "−940 kg", "(+4%)"); a line may only break between pieces.
  const pct = ch.pct == null ? '' : ` <span class="nowrap">(${sign}${Math.abs(ch.pct)}%)</span>`;
  return `<span class="chg ${ch.dir}"><span class="nowrap"><span aria-hidden="true">${ch.dir === 'up' ? '▲' : '▼'}</span><span class="visually-hidden">${ch.dir === 'up' ? 'Up' : 'Down'}</span>\u00a0${sign}${esc(fmt(Math.abs(ch.diff)))}</span>${pct}</span>`;
}

// Two by two, so today's sets stay on screen. The bar fills up toward last time's number
// (full = matched or beaten), which is what matters halfway through an exercise.
// Drawn as SVG: the page's security rules (CSP) block inline style="…".
function compareCardHtml(cmp, today) {
  const u = state.unit;
  const whole = (v) => Math.round(v).toLocaleString('en-GB');
  const rows = cmp.timed ? [
    ['Sets', cmp.sets, whole],
    ['Total time', cmp.time, fmtSecs],
    ['Longest', cmp.longest, fmtSecs],
    ['Average', cmp.avgTime, fmtSecs],
  ] : [
    ['Sets', cmp.sets, whole],
    ['Reps', cmp.reps, whole],
    ['Volume', cmp.volume, (v) => `${whole(v)} ${u}`],
    [`${u} per rep`, cmp.perRep, (v) => fmtNum(v, 1)],
  ];
  const sets = cmp.partial; // still training: sets show how many are done, the rest compares set for set
  const fill = (ch) => ch === cmp.sets && sets ? Math.round((sets.done / sets.all) * 100) : (ch.now == null || !ch.before ? 0 : Math.max(4, Math.min(100, Math.round((ch.now / ch.before) * 100))));
  return `<div class="card compare">
    <div class="compare-head">Compared to previous <span class="compare-sub">${cmp.partial ? (cmp.partial.done === 1 ? 'first set' : `first ${cmp.partial.done} sets`) : cmp.latestDate === today ? 'today' : esc(formatDateShort(cmp.latestDate))} vs ${esc(formatDateShort(cmp.previousDate))}</span></div>
    <div class="compare-grid">${rows.map(([label, ch, fmt]) => `<div class="compare-cell">
      <svg class="compare-bar${fill(ch) >= 100 ? ' full' : ''}" viewBox="0 0 6 100" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="${100 - fill(ch)}" width="6" height="${fill(ch)}"/></svg>
      <span class="compare-text"><span class="compare-line"><span class="compare-now">${ch.now == null ? '—' : esc(fmt(ch.now))}</span> <span class="compare-label">${esc(label)}</span></span>
      ${ch === cmp.sets && sets ? `<span class="chg same">of ${sets.all} last time</span>` : changeHtml(ch, fmt)}</span>
    </div>`).join('')}</div>
  </div>`;
}


// ---------- Exercise screen: one exercise at a time ----------
//
// Shows one exercise for the selected client: today's sets, "Compared to previous", then
// earlier days. The floating + adds a set straight away (no session-level Save): all of a
// client's sets on one day form that day's session, created automatically.

// "14:32"
function clockTime(ts) {
  return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

const TROPHY = '<svg class="trophy" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 3h10v2h3v3a4 4 0 0 1-4 4h-.3A5 5 0 0 1 13 14.9V18h3v3H8v-3h3v-3.1A5 5 0 0 1 8.3 12H8a4 4 0 0 1-4-4V5h3V3zm0 4H6v1a2 2 0 0 0 1 1.7V7zm10 0v2.7A2 2 0 0 0 18 8V7h-1z"/></svg>';

function setRowHtml(it, n, rest, name, pr = false) {
  const w = it.set.weight == null ? null : convert(it.set.weight, it.unit, state.unit);
  const time = it.set.at != null ? clockTime(it.set.at) : '';
  const ref = `data-session="${esc(it.sessionId)}" data-ex="${it.ex}" data-set="${it.idx}" data-name="${esc(name)}"`;
  // Swipe right: Repeat (green). Swipe left: Delete (red). Tap: edit. See "Swipe on set rows".
  return `<div class="swipe" ${ref} data-reps="${it.set.reps ?? ''}" data-secs="${it.set.secs ?? ''}" data-weight="${it.set.weight ?? ''}" data-unit="${esc(it.unit)}" data-note="${esc(it.set.note || '')}">
    <button class="swipe-act swipe-repeat" data-action="swipe-repeat" tabindex="-1">↻ Repeat</button>
    <button class="swipe-act swipe-delete" data-action="swipe-delete" tabindex="-1">Delete</button>
    <button class="hset" data-action="edit-set" ${ref}
      aria-label="Set ${n}: ${it.set.secs != null ? esc(fmtSecs(it.set.secs)) : `${it.set.reps ?? 'no'} reps`}${w == null ? '' : `, ${esc(fmtNum(w, 2))} ${state.unit}`}${pr ? ', personal record' : ''}${it.set.note ? `. Note: ${esc(it.set.note)}` : ''}. Tap to edit or delete. Swipe right to repeat, left to delete.">
    <span class="hset-num">${n}</span>
    <span class="hset-when"><span class="hset-time">${esc(time)}${pr ? TROPHY : ''}</span>${rest != null ? `<span class="hset-rest">rest ${esc(fmtRest(rest))}</span>` : ''}</span>
    <span class="hset-reps">${it.set.secs != null ? `${secsParts(it.set.secs).value}<small>${secsParts(it.set.secs).unit}</small>` : `${it.set.reps == null ? '—' : it.set.reps}<small>rep</small>`}</span>
    <span class="hset-weight">${w == null ? '—' : esc(fmtNum(w, 2))}<small>${w == null ? '' : state.unit}</small></span>
    <span class="hset-chev" aria-hidden="true">›</span>
    ${it.set.note ? `<span class="hset-note">${esc(it.set.note)}</span>` : ''}
  </button></div>`;
}

function setListHtml(items, name, prSets = new Set()) {
  const rests = restGaps(items);
  return items.map((it, i) => setRowHtml(it, i + 1, rests[i], name, prSets.has(`${it.sessionId}:${it.ex}:${it.idx}`))).join('');
}

// The exercise's real spelling (the most recent one used), or the name as given.
function exerciseDisplayName(sessions, rawName) {
  const items = exerciseSets(sessions, rawName);
  if (!items.length) return rawName.trim().replace(/\s+/g, ' ');
  const last = items[items.length - 1];
  return sessions.find((w) => w.id === last.sessionId).exercises[last.ex].name.trim();
}

// Which tab of the exercise screen is open (Sets / Chart / Records). Back to Sets for a new exercise.
// Only the latest days are drawn at first; "Show older days" adds more (long histories stay fast).
const DAYS_SHOWN = 8;
let exTab = { name: '', tab: 'sets', days: DAYS_SHOWN };

const ICONS = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
  sets: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6v12M3 9v6M18 6v12M21 9v6M6 12h12"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 20h18"/><path d="M4 16l5-5 4 3 7-8"/><path d="M16 6h4v4"/></svg>',
  timer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9.5 2.5h5"/></svg>',
  records: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 3h10v2h3v3a4 4 0 0 1-4 4h-.3A5 5 0 0 1 13 14.9V18h3v3H8v-3h3v-3.1A5 5 0 0 1 8.3 12H8a4 4 0 0 1-4-4V5h3V3zm0 4H6v1a2 2 0 0 0 1 1.7V7zm10 0v2.7A2 2 0 0 0 18 8V7h-1z"/></svg>',
  same: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/></svg>',
};

function dayHeading(date, today) {
  if (date === today) return 'Today';
  return relativeDate(date) === 'Yesterday' ? 'Yesterday' : formatDate(date);
}

function exTabsHtml(tab, name = "") {
  const t = (id, label) => `<button class="ex-tab${tab === id ? ' on' : ''}" data-action="ex-tab" data-t="${id}" aria-pressed="${tab === id}" aria-label="${label}">${ICONS[id]}${tab === id ? `<span>${label}</span>` : ''}</button>`;
  return `<div class="ex-tabs" role="group" aria-label="Exercise views">
    ${t('sets', 'Sets')}${t('chart', 'Chart')}
    <button class="ex-tab" data-action="rest-settings" data-name="${esc(name || '')}" aria-label="Rest timer settings">${ICONS.timer}</button>
    ${t('records', 'Records')}
  </div>`;
}

function setsTabHtml(c, sessions, name, today, rec) {
  const todayItems = exerciseSets(sessions, name, today);
  const history = exerciseHistory(sessions, name);
  const cmp = compareLatest(history, state.unit, today, !!sessionStatus(sessions, c.id, today, Date.now())?.live);
  const earlierDates = [...new Set(history.filter((h) => h.date < today).map((h) => h.date))];
  const dayBlock = (date, items, empty) => `<section class="xday">
      <a class="xday-head" href="#/day/${esc(date)}"><span>${esc(dayHeading(date, today))} <span aria-hidden="true">›</span></span>${rec.prDays.has(date) ? `<span class="pr-badge">${TROPHY} Volume</span>` : ''}</a>
      <div class="xlist">${items.length ? setListHtml(items, name, rec.prSets) : `<p class="xempty">${empty}</p>`}</div>
    </section>`;
  // "Compared to previous" first, then today's sets, then earlier days.
  const shown = earlierDates.slice(0, exTab.days);
  return `${cmp ? compareCardHtml(cmp, today) : ''}
    ${dayBlock(today, exerciseSets(sessions, name, today), 'No sets yet today. Tap <strong>+</strong> to log one.')}
    ${shown.map((date) => dayBlock(date, exerciseSets(sessions, name, date), 'No sets recorded')).join('')}
    ${earlierDates.length > shown.length ? `<button class="btn ghost block" data-action="more-days">Show older days (${earlierDates.length - shown.length})</button>` : ''}
    ${!todayItems.length && !earlierDates.length ? `<p class="muted small center">${esc(c.name)} hasn’t logged this exercise yet.</p>` : ''}`;
}

// A small line chart (inline SVG, no library), oldest day on the left.
function lineChartHtml(title, points, fmt) {
  const pts = points.filter((p) => p.value != null);
  if (pts.length < 2) return `<section class="card chart"><div class="chart-title">${esc(title)}</div><p class="muted small no-margin">Log this exercise on at least two days to see a chart.</p></section>`;
  const W = 320; const H = 140; const P = 10;
  const vals = pts.map((p) => p.value);
  let lo = Math.min(...vals); let hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  // Spaced by real time, so a two-week gap looks like one.
  const t = pts.map((p) => parseDate(p.date).getTime());
  const span = t[t.length - 1] - t[0];
  const x = (i) => P + ((span ? (t[i] - t[0]) / span : i / (pts.length - 1)) * (W - 2 * P));
  const y = (v) => H - P - ((v - lo) * (H - 2 * P)) / (hi - lo);
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  return `<section class="card chart">
    <div class="chart-title">${esc(title)} <span class="chart-now">${esc(fmt(last.value))}</span></div>
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="${esc(title)} from ${esc(formatDateShort(pts[0].date))} to ${esc(formatDateShort(last.date))}">
      <polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
      ${pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3.5" fill="var(--accent)"/>`).join('')}
    </svg>
    <div class="chart-axis"><span>${esc(formatDateShort(pts[0].date))}</span><span>min ${esc(fmt(Math.min(...vals)))} · max ${esc(fmt(Math.max(...vals)))}</span><span>${esc(formatDateShort(last.date))}</span></div>
  </section>`;
}

function chartTabHtml(rec) {
  const u = state.unit;
  const recent = rec.days.slice(-20);
  if (rec.best.secs) {
    return `${lineChartHtml('Longest set per day', recent.map((d) => ({ date: d.date, value: d.longest ?? null })), fmtSecs)}
      ${lineChartHtml('Total time per day', recent.map((d) => ({ date: d.date, value: d.secs ?? null })), fmtSecs)}
      ${rec.best.weight?.value ? lineChartHtml('Heaviest weight per day', recent.map((d) => ({ date: d.date, value: d.topWeight })), (v) => `${fmtNum(v, 1)} ${u}`) : ''}`;
  }
  return `${lineChartHtml('Heaviest weight per day', recent.map((d) => ({ date: d.date, value: d.topWeight })), (v) => `${fmtNum(v, 1)} ${u}`)}
    ${lineChartHtml('Total volume per day', recent.map((d) => ({ date: d.date, value: d.volume || null })), (v) => `${Math.round(v).toLocaleString('en-GB')} ${u}`)}
    ${rec.days.length > 20 ? '<p class="hint">Showing the last 20 days.</p>' : ''}`;
}

function recordsTabHtml(rec) {
  const u = state.unit;
  const row = (label, r, fmt) => `<div class="rec-row"><span class="rec-label">${esc(label)}</span>
      <span class="rec-val">${r ? esc(fmt(r)) : '—'}</span><span class="rec-date">${r ? esc(formatDateShort(r.date)) : ''}</span></div>`;
  if (rec.best.secs) {
    return `<section class="card records">
      ${row('Longest set', rec.best.secs, (r) => fmtSecs(r.value))}
      ${row('Longest day in total', rec.best.daySecs, (r) => fmtSecs(r.value))}
      ${rec.best.weight?.value ? row('Heaviest weight', rec.best.weight, (r) => `${fmtNum(r.value, 2)} ${u}`) : ''}
      ${rec.best.reps ? row('Most reps in a set', rec.best.reps, (r) => `${r.value} reps`) : ''}
    </section>
    <p class="hint">${TROPHY} marks a set that beat every earlier set (longer or heavier).</p>`;
  }
  return `<section class="card records">
    ${row('Heaviest weight', rec.best.weight, (r) => `${fmtNum(r.value, 2)} ${u}`)}
    ${row('Most reps in a set', rec.best.reps, (r) => `${r.value} reps`)}
    ${row('Best set (reps × weight)', rec.best.setVolume, (r) => `${r.reps} × ${fmtNum(r.weight, 2)} ${u}`)}
    ${row('Best day volume', rec.best.dayVolume, (r) => `${Math.round(r.value).toLocaleString('en-GB')} ${u}`)}
  </section>
  <p class="hint">${TROPHY} marks a set that beat every earlier set (heavier, or more reps × weight). A “Volume” badge marks a day with the most total volume so far.</p>`;
}

// Planks logged before Liftly had time: "were those reps seconds?"
function repsNoticeHtml(c, sessions, name, stay) {
  const sets = exerciseSets(sessions, name).map((it) => it.set);
  const old = sets.filter((s) => s.reps != null && s.secs == null);
  const pair = `${c.id}|${exerciseKey(name)}`;
  if (!old.length || stay.includes(pair) || !(isTimedName(name) || sets.some((s) => s.secs != null))) return '';
  const button = (each, label) => `<button class="btn secondary small" data-action="reps-to-time" data-name="${esc(name)}" data-each="${each}">${label}</button>`;
  return `<div class="notice"><p>${plural(old.length, 'earlier set')} saved as reps, like “${old[old.length - 1].reps} rep”. What were they?</p>
    <div class="btn-row">${button(1, 'Seconds')}${button(60, 'Minutes')}<button class="btn ghost small" data-action="reps-stay" data-pair="${esc(pair)}">Reps</button></div></div>`;
}

async function convertReps(name, each) {
  const c = selectedClient();
  if (!c) return;
  const [workouts, metaAll] = await Promise.all([db.getAll('workouts'), db.getAll('meta')]);
  // Unsaved edits of these sessions change too, or saving them later would bring the reps back.
  const drafts = metaAll.filter((m) => String(m.key).startsWith(`draft:${c.id}:`) && m.value?.exercises);
  const after = { clients: [], plans: [], workouts: repsToTime(workouts, c.id, name, each, Date.now()),
    meta: drafts.flatMap((m) => repsToTime([{ ...m.value, clientId: c.id }], c.id, name, each, 0).map((x) => ({ ...m, value: { ...m.value, exercises: x.exercises } }))) };
  await db.putAcross(after);
  await render();
  const n = after.workouts.length;
  undoToast(`${plural(n, 'session')} changed to time`, async () => {
    if (!(await putBack({ clients: [], plans: [], workouts, meta: metaAll }, after))) return;
    await render();
    toast('Undone');
    await afterChange(`Time undone: ${name}`, c.id);
  });
  await afterChange(`${name} changed to time · ${c.name}`, c.id);
}

async function viewExercise(rawName, ctx = null) {
  currentPlanId = null;
  const c = selectedClient();
  if (!c) return noClientView();
  const sessions = await db.getByClient('workouts', c.id);
  const name = exerciseDisplayName(sessions, rawName);
  if (!name) return notFound('exercise');
  if (exTab.name !== exerciseKey(name)) exTab = { name: exerciseKey(name), tab: 'sets', days: DAYS_SHOWN };
  const today = todayStr();
  const rec = exerciseRecords(sessions, name, state.unit, today);

  // Moving through a workout: "Next ›" in the top bar ("Finish" on the last exercise).
  const base = ctx ? `#/plan/${encodeURIComponent(ctx.plan.id)}/ex/` : '';
  const last = ctx && ctx.index >= ctx.plan.exercises.length - 1;
  const nextHref = ctx ? (last ? `#/day/${today}` : `${base}${ctx.index + 1}`) : '';
  const backHref = ctx ? `#/plan/${encodeURIComponent(ctx.plan.id)}` : '#/progress/exercises';
  const sub = [c.name, ctx ? ctx.plan.name : '', ctx ? `${ctx.index + 1} of ${ctx.plan.exercises.length}` : ''].filter(Boolean).join(' · ');

  const body = exTab.tab === 'chart' ? chartTabHtml(rec) : exTab.tab === 'records' ? recordsTabHtml(rec) + (rec.days.length ? `<button class="btn secondary block" data-action="ex-rename" data-name="${esc(name)}">Rename or merge</button>` : '') : repsNoticeHtml(c, sessions, name, await db.getMeta('repsStay', [])) + setsTabHtml(c, sessions, name, today, rec);
  const html = `<header class="navbar">
      <a class="nav-btn" href="${backHref}" data-action="nav-back" aria-label="Back">${ICONS.back}</a>
      <div class="nav-title"><h1 class="nav-name">${esc(name)}</h1><div class="nav-sub">${esc(sub)} · ${state.unit}</div></div>
      ${ctx ? `<a class="nav-next" href="${nextHref}">${last ? 'Finish' : 'Next ›'}</a>` : '<span class="nav-spacer"></span>'}
    </header>
    ${exTabsHtml(exTab.tab, name)}
    ${exTab.tab === 'sets' ? coachNoteHtml(c) : ''}
    <div class="ex-body">${body}</div>`;
  return { html, after: () => { if (exTab.tab === 'sets') showFab(name); }, screen: 'ex-screen' }; // + only on the Sets tab
}

let currentPlanId = null; // the workout being trained through (FB 1 → Next), saved on its session

async function viewPlanExercise(id, index) {
  const plan = await db.get('plans', id);
  if (!plan) return notFound('workout');
  if (!state.clients.some((x) => x.id === plan.clientId)) return notFound('client');
  if (state.selectedId !== plan.clientId) await selectClient(plan.clientId);
  if (!plan.exercises.length) return `<h1>${esc(plan.name)}</h1><p class="muted">This workout has no exercises yet.</p>
    <a class="btn primary block" href="#/plan/${encodeURIComponent(plan.id)}/edit">Add exercises</a>`;
  const i = Math.min(Math.max(0, Number.isInteger(index) ? index : 0), plan.exercises.length - 1);
  const html = await viewExercise(plan.exercises[i], { plan, index: i });
  currentPlanId = plan.id;
  return html;
}

// The big green + (only on the exercise screen).
function showFab(name) {
  fabRowEl.hidden = false;
  document.body.classList.add('has-fab');
  fabEl.dataset.name = name;
  fabEl.setAttribute('aria-label', `Log a set of ${name}`);
  fabSameEl.dataset.name = name;
}

// Small round button next to the +: log the same reps and weight as the last set of this exercise.
async function repeatLastSet(name) {
  const c = selectedClient();
  if (!c) return;
  const sessions = await db.getByClient('workouts', c.id);
  const prev = previousSet(sessions, name);
  if (!prev || !hasNumbers(prev.set)) { toast('No earlier set to copy yet. Tap + to log one.'); return; }
  await logNewSet(c, name, { reps: prev.set.reps, weight: prev.set.weight, ...(prev.set.secs != null ? { secs: prev.set.secs } : {}), ...(prev.set.note ? { note: prev.set.note } : {}) }, prev.unit, 'Same as last set', true);
}

// ---------- The set sheet: add a set, or edit / delete one ----------

// mode 'add': empty boxes with last set as grey hints. mode 'edit': the set's numbers.
// `prev` (last set before this one, in the sheet's unit) is used for the typo check.
async function openSetSheet({ mode, name, sessionId = null, ex = null, idx = null, values = null }) {
  const c = selectedClient();
  if (!c) return;
  const sessions = await db.getByClient('workouts', c.id);
  let unit = state.unit;
  let current = null;
  if (mode === 'edit') {
    const w = sessions.find((x) => x.id === sessionId);
    current = w?.exercises[ex]?.sets[idx];
    if (!current || exerciseKey(w.exercises[ex].name) !== exerciseKey(name)) { toast('That set no longer exists'); await render(); return; }
    unit = w.unit; // edit in the unit it was saved in, so nothing is converted by accident
  }
  const p = previousSet(sessions, name, mode === 'edit' ? { sessionId, ex, idx } : null);
  const prev = p ? { reps: p.set.reps, secs: p.set.secs ?? null, weight: p.set.weight == null ? null : Math.round(convert(p.set.weight, p.unit, unit) * 100) / 100 } : null;
  const v = values || (current ? { reps: numText(current.reps), weight: numText(current.weight), note: current.note || '', ...timeBoxes(current.secs) } : { reps: '', weight: '', note: '', min: '', sec: '' });
  const timed = values ? values.timed : current ? current.secs != null : wantsTime(name, exerciseSets(sessions, name).map((it) => it.set));
  const grey = mode === 'add' && prev?.secs != null ? timeBoxes(prev.secs) : { min: '', sec: '' };
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <form class="sheet set-sheet" role="dialog" aria-modal="true" aria-label="${mode === 'add' ? 'Log a set' : 'Edit set'}" data-form="set-sheet" novalidate
      data-mode="${mode}" data-name="${esc(name)}" data-unit="${unit}" data-session="${esc(sessionId || '')}" data-ex="${ex ?? ''}" data-set="${idx ?? ''}"
      data-prev-reps="${prev?.reps ?? ''}" data-prev-secs="${prev?.secs ?? ''}" data-timed="${timed ? '1' : ''}" data-prev-weight="${prev?.weight ?? ''}" data-prev-note="${esc(p?.set.note || '')}">
      <div class="row-between"><h2 class="no-margin">${mode === 'add' ? esc(name) : `Edit set · ${esc(name)}`}</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">Cancel</button></div>
      <div class="segmented kind-switch">
        <button type="button" data-action="sheet-kind" data-timed="" class="${timed ? '' : 'on'}" aria-pressed="${!timed}">Reps</button>
        <button type="button" data-action="sheet-kind" data-timed="1" class="${timed ? 'on' : ''}" aria-pressed="${timed}">Time</button></div>
      <div class="quick-grid">
        <div class="field time-field"${timed ? '' : ' hidden'}><span class="time-label">Time</span><div class="stepper">
          <button type="button" data-action="sheet-step" data-k="secs" data-d="-1" aria-label="5 seconds less">−</button>
          <input type="text" inputmode="numeric" name="min" id="ss-min" value="${esc(v.min)}" placeholder="${grey.min}" maxlength="3" autocomplete="off" aria-label="Minutes"><span class="time-unit">min</span>
          <input type="text" inputmode="numeric" name="sec" id="ss-sec" value="${esc(v.sec)}" placeholder="${grey.sec}" maxlength="4" autocomplete="off" aria-label="Seconds"><span class="time-unit">sec</span>
          <button type="button" data-action="sheet-step" data-k="secs" data-d="1" aria-label="5 seconds more">+</button></div></div>
        <div class="field reps-field"${timed ? ' hidden' : ''}><label for="ss-reps">Reps</label><div class="stepper">
          <button type="button" data-action="sheet-step" data-k="reps" data-d="-1" aria-label="Less reps">−</button>
          <input type="text" inputmode="numeric" name="reps" id="ss-reps" value="${esc(v.reps)}" placeholder="${mode === 'add' ? esc(numText(prev?.reps)) : ''}" autocomplete="off">
          <button type="button" data-action="sheet-step" data-k="reps" data-d="1" aria-label="More reps">+</button></div></div>
        <div class="field"><label for="ss-weight">Weight (${unit})</label><div class="stepper">
          <button type="button" data-action="sheet-step" data-k="weight" data-d="-1" aria-label="Less weight">−</button>
          <input type="text" inputmode="decimal" name="weight" id="ss-weight" value="${esc(v.weight)}" placeholder="${mode === 'add' ? esc(numText(prev?.weight)) : ''}" autocomplete="off">
          <button type="button" data-action="sheet-step" data-k="weight" data-d="1" aria-label="More weight">+</button></div></div>
      </div>
      <label class="field note-field"><span>Note <span class="hint">optional</span></span>
        <input type="text" name="note" id="ss-note" value="${esc(v.note || '')}" maxlength="${SET_NOTE_MAX}" placeholder="e.g. slow tempo, left knee sore" autocomplete="off" autocapitalize="sentences" enterkeyhint="done"></label>
      ${mode === 'add' && prev ? `<button type="button" class="same-btn" data-action="sheet-same">↺ Same as last set: ${esc([prev.secs != null ? fmtSecs(prev.secs) : prev.reps ?? '—', prev.weight ? `${fmtNum(prev.weight, 2)}\u00a0${unit}` : ''].filter(Boolean).join(' × '))}${prev.weight || prev.secs != null ? '' : ' reps'}</button>` : ''}
      <div class="field-error" id="ss-error" aria-live="polite"></div>
      <button type="submit" class="btn primary block">${mode === 'add' ? 'Save set' : 'Save changes'}</button>
      ${mode === 'edit' ? '<button type="button" class="btn danger-outline block" data-action="delete-set">Delete set</button>' : ''}
    </form>`;
  document.body.classList.add('no-scroll');
  const first = overlayRoot.querySelector(timed ? '#ss-sec' : '#ss-reps');
  if (first) first.focus();
}

// Seconds -> what the Min and Sec boxes show.
function timeBoxes(secs) {
  if (secs == null) return { min: '', sec: '' };
  return { min: secs >= 60 ? String(Math.floor(secs / 60)) : '', sec: String(secs % 60) };
}

// Reps | Time at the top of the set sheet.
function sheetKind(form, timed) {
  form.dataset.timed = timed ? '1' : '';
  form.querySelector('.time-field').hidden = !timed;
  form.querySelector('.reps-field').hidden = timed;
  form.querySelectorAll('.kind-switch button').forEach((b) => { const on = !!b.dataset.timed === timed; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  form.querySelector('#ss-error').textContent = '';
  form.elements[timed ? 'sec' : 'reps'].focus();
}

// The time in the sheet. Adding with both boxes empty means the grey time; one box typed means only that.
function sheetTime(form) {
  const { min, sec } = form.elements;
  const empty = !min.value.trim() && !sec.value.trim();
  return empty && form.dataset.mode === 'add' ? readTime(min.placeholder, sec.placeholder) : readTime(min.value, sec.value);
}

// One line of text: spaces tidied, at most SET_NOTE_MAX characters.
function cleanNote(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, SET_NOTE_MAX);
}

// − / + in the set sheet: from the number typed, or from the grey hint if the box is empty.
function sheetStep(el) {
  const form = el.closest('form');
  const k = el.dataset.k;
  if (k === 'secs') {
    const t = sheetTime(form);
    const boxes = timeBoxes(Math.min(MAX_SECS, Math.max(5, ((t.ok ? t.value : null) ?? 0) + Number(el.dataset.d) * 5)));
    for (const b of ['min', 'sec']) { form.elements[b].value = boxes[b]; form.elements[b].removeAttribute('aria-invalid'); }
    if (!form.elements.weight.value && form.elements.weight.placeholder) form.elements.weight.value = form.elements.weight.placeholder;
    return;
  }
  const input = form.elements[k];
  const typed = parseNumberInput(input.value, { whole: k === 'reps' });
  const hint = parseNumberInput(input.placeholder, { whole: k === 'reps' });
  const start = (typed.ok ? typed.value : null) ?? (hint.ok ? hint.value : null) ?? 0;
  const step = k === 'reps' ? 1 : weightStep(form.dataset.unit);
  const next = Math.max(k === 'reps' ? 1 : 0, Math.round((start + Number(el.dataset.d) * step) * 100) / 100);
  input.value = numText(next);
  input.removeAttribute('aria-invalid');
  // Stepping one box keeps the other one's hint too: "last set, but 2.5 kg heavier" is one tap.
  const other = form.elements[k === 'reps' ? 'weight' : 'reps'];
  if (!other.value && other.placeholder) other.value = other.placeholder;
}

function sheetSame(form) {
  const secs = form.dataset.prevSecs;
  sheetKind(form, secs !== '');
  const boxes = timeBoxes(secs === '' ? null : Number(secs));
  form.elements.min.value = boxes.min;
  form.elements.sec.value = boxes.sec;
  form.elements.reps.value = form.dataset.prevReps;
  form.elements.weight.value = form.dataset.prevWeight;
  if (!form.elements.note.value.trim()) form.elements.note.value = form.dataset.prevNote; // a note already typed stays
}

// Reads and checks the two boxes. Returns { reps, weight } or null (message shown).
// Adding a set: a box left empty means the grey number in it (the last set's). For no weight, type 0.
// Editing a set: empty means empty.
function readSheet(form) {
  const err = form.querySelector('#ss-error');
  const typed = (k) => (form.dataset.mode === 'add' && !form.elements[k].value.trim() ? form.elements[k].placeholder : form.elements[k].value);
  const timed = !!form.dataset.timed;
  const reps = timed ? { ok: true, value: null } : parseNumberInput(typed('reps'), { whole: true });
  const time = timed ? sheetTime(form) : { ok: true, value: null };
  const weight = parseNumberInput(typed('weight'), { whole: false });
  const problems = [];
  if (!reps.ok) problems.push(`Reps: ${reps.error}`);
  if (!time.ok) problems.push(`Time: ${time.error}`);
  if (timed && time.ok && time.value == null) problems.push('Enter the time');
  if (!weight.ok) problems.push(`Weight: ${weight.error}`);
  if (!timed && reps.ok && weight.ok && reps.value == null && weight.value == null) problems.push('Enter the reps (and weight, if any)');
  const mark = (el, bad) => (bad ? el.setAttribute('aria-invalid', 'true') : el.removeAttribute('aria-invalid'));
  mark(form.elements.reps, !reps.ok || (reps.value == null && weight.value == null));
  for (const b of ['min', 'sec']) mark(form.elements[b], timed && (!time.ok || time.value == null));
  mark(form.elements.weight, !weight.ok);
  if (problems.length) { err.textContent = problems.join(' · '); return null; }
  const note = cleanNote(form.elements.note?.value);
  return { reps: reps.value, weight: weight.value, ...(timed ? { secs: time.value } : {}), ...(note ? { note } : {}) };
}

// Typo check: much higher or lower than the set before? Returns true to go ahead.
async function confirmNotTypo(form, value) {
  const prev = {
    reps: form.dataset.prevReps === '' ? null : Number(form.dataset.prevReps),
    weight: form.dataset.prevWeight === '' ? null : Number(form.dataset.prevWeight),
    secs: form.dataset.prevSecs === '' ? null : Number(form.dataset.prevSecs),
  };
  const odd = [];
  for (const field of ['reps', 'secs', 'weight']) {
    const v = value[field];
    const p = prev[field];
    if (v == null || p == null || v <= 0 || p <= 0) continue;
    if (v > p * UNUSUAL_FACTOR) odd.push({ exercise: form.dataset.name, set: 0, field, value: v, previous: p, direction: 'higher' });
    else if (v * UNUSUAL_FACTOR < p) odd.push({ exercise: form.dataset.name, set: 0, field, value: v, previous: p, direction: 'lower' });
  }
  return !odd.length || confirmUnusual(odd, form.dataset.unit, true);
}

async function saveSetSheet(form) {
  const c = selectedClient();
  if (!c) return;
  const value = readSheet(form);
  if (!value) return;
  const { mode, name } = form.dataset;
  const reopen = { mode, name, sessionId: form.dataset.session || null, ex: form.dataset.ex === '' ? null : Number(form.dataset.ex),
    idx: form.dataset.set === '' ? null : Number(form.dataset.set), values: { timed: !!form.dataset.timed, min: form.elements.min.value, sec: form.elements.sec.value, reps: form.elements.reps.value, weight: form.elements.weight.value, note: form.elements.note?.value || '' } };
  if (!(await confirmNotTypo(form, value))) { await openSetSheet(reopen); return; } // "Go back": keep what was typed
  // The message says what was saved, since some of it may not have been typed.
  const what = [value.secs != null ? fmtSecs(value.secs) : value.reps == null ? '' : value.weight ? value.reps : plural(value.reps, 'rep'), value.weight ? `${fmtNum(value.weight, 2)}\u00a0${state.unit}` : ''].filter(Boolean).join(' × ');
  if (mode === 'add') await logNewSet(c, name, value, state.unit, `Set saved${what ? ` · ${what}` : ''}`);
  else await editSet(c, reopen, value);
}

// Saves a new set at once, in today's session for this client (created if needed),
// with the time it was logged. Then starts the rest timer.
// `unit` is the unit `value.weight` is in (a repeated set keeps the unit it was logged in).
async function logNewSet(c, name, value, unit = state.unit, message = 'Set saved', repeated = false) {
  const now = Date.now();
  const today = todayStr();
  const sessions = await db.getByClient('workouts', c.id);
  const set = { ...value, at: now };
  const before = sessionStatus(sessions, c.id, today, now);
  if (!before) message = `Session started · ${message}`;
  else if (!before.live) message = `Session carried on · ${message}`;
  const session = addSetToToday(sessions, { clientId: c.id, name, set, unit, today, newId, now });
  if (currentPlanId && !session.planId) session.planId = currentPlanId; // logged through a saved workout
  // If that session has unsaved edits in the full session form (a draft), add the set there too,
  // so saving the draft later can't drop it. Both are written together.
  const key = draftKey(c.id, session.id);
  const draft = await db.getMeta(key, null);
  const meta = [];
  if (draft) {
    const merged = addSetToToday([{ ...draft, id: session.id, clientId: c.id, date: today }], { clientId: c.id, name, set, unit, today, newId, now });
    meta.push({ key, value: { ...draft, exercises: merged.exercises } });
  }
  await db.putWithMeta('workouts', session, meta);
  state.lastSetAt = now; // no backup popup for the next 10 minutes
  db.setMeta('lastSetAt', now).catch((err) => console.error(err));
  closeOverlay();
  await startRestTimer(name, c.id);
  await render();
  // A repeated set brings its note along; one tap takes it off again (it may not be true of this set).
  if (repeated && set.note) undoToast(`${message} + note`, () => removeCopiedNote(c, session.id, name, now), 'Remove note');
  else toast(message);
  await afterChange(`Sets logged: ${c.name} · ${formatDateShort(today)}`, c.id, `sets:${c.id}:${today}`);
}

async function removeCopiedNote(c, sessionId, name, at) {
  const w = await db.get('workouts', sessionId);
  const ex = w ? w.exercises.findIndex((e) => exerciseKey(e.name) === exerciseKey(name) && e.sets.some((x) => x.at === at)) : -1;
  if (ex < 0) { toast('That set no longer exists'); return; }
  const idx = w.exercises[ex].sets.findIndex((x) => x.at === at);
  const set = w.exercises[ex].sets[idx];
  await editSet(c, { sessionId, name, ex, idx }, { reps: set.reps, weight: set.weight, secs: set.secs }, 'Note removed');
}

// Finds the set again (it may have changed since the sheet opened) and checks that the
// session has no unsaved edits in the full session form, which would overwrite this change.
async function findSetForChange(c, ref) {
  const w = await db.get('workouts', ref.sessionId);
  const e = w?.exercises[ref.ex];
  if (!w || w.clientId !== c.id || !e || exerciseKey(e.name) !== exerciseKey(ref.name) || !e.sets[ref.idx]) {
    closeOverlay(); toast('That set no longer exists'); await render(); return null;
  }
  if (await db.getMeta(draftKey(c.id, w.id), null)) {
    closeOverlay();
    await alertDialog('Unsaved session edits', `<p>This day’s session has unsaved changes in <strong>Edit session</strong>. Open it from the Sessions tab and save or discard them first.</p>`);
    return null;
  }
  return w;
}

async function editSet(c, ref, value, message = 'Set updated') {
  const w = await findSetForChange(c, ref);
  if (!w) return;
  const set = w.exercises[ref.ex].sets[ref.idx];
  const changed = { ...set, reps: value.reps, weight: value.weight }; // keeps its time
  if (value.secs != null) changed.secs = value.secs; else delete changed.secs;
  if (value.note) changed.note = value.note; else delete changed.note;
  w.exercises[ref.ex].sets[ref.idx] = changed;
  w.updatedAt = Date.now();
  await db.put('workouts', w);
  closeOverlay();
  await render();
  toast(message);
  await afterChange(`Sets logged: ${c.name} · ${formatDateShort(w.date)}`, c.id, `sets:${c.id}:${w.date}`);
}

async function deleteSet(form) {
  const c = selectedClient();
  if (!c) return;
  const ref = { name: form.dataset.name, sessionId: form.dataset.session, ex: Number(form.dataset.ex), idx: Number(form.dataset.set) };
  if (!(await confirmDialog('Delete this set?', `<p>This set of <strong>${esc(ref.name)}</strong> will be deleted.</p>
    <p class="small muted">If you change your mind, use Settings → Undo a mistake.</p>`, 'Delete', true))) return;
  const w = await findSetForChange(c, ref);
  if (!w) return;
  w.exercises[ref.ex].sets.splice(ref.idx, 1);
  if (!w.exercises[ref.ex].sets.length) w.exercises.splice(ref.ex, 1);
  w.updatedAt = Date.now();
  // A day with no sets left (and no note) has no session any more.
  if (!w.exercises.length && !w.note) await db.del('workouts', w.id);
  else await db.put('workouts', w);
  closeOverlay();
  await render();
  toast('Set deleted');
  await afterChange(`Sets logged: ${c.name} · ${formatDateShort(w.date)}`, c.id, `sets:${c.id}:${w.date}`);
}

// ---------- Swipe on set rows (and client rows) ----------
//
// Set rows: swipe left → red Delete; swipe right → Repeat. Client rows (data-swipe="left"):
// swipe left only → red Delete, which always asks first. A short swipe snaps the row open (tap the
// coloured button); a long swipe (past FULL_SWIPE of the row) does it straight away.
// A swipe only starts after a clearly sideways move, so scrolling up and down never triggers it.

const SWIPE_START = 12;     // px sideways before it counts as a swipe
const SWIPE_OPEN = 88;      // px the row stays open to show its button
const FULL_SWIPE = 0.55;    // share of the row width: letting go past this does the action
let swipe = null;           // the touch in progress: { row, id, x, y, base, dx, active }
let openRow = null;         // a row left open, showing its button
let swipeClickBlock = 0;    // time until which the click that ends a swipe is ignored

function rowOffset(row) { return Number(row.dataset.offset || 0); }

function setRowOffset(row, px) {
  row.dataset.offset = String(px);
  row.querySelector('.hset, .swipe-front').style.transform = px ? `translateX(${px}px)` : '';
  row.classList.toggle('show-repeat', px > 0);
  row.classList.toggle('show-delete', px < 0);
  row.classList.toggle('armed', Math.abs(px) > row.offsetWidth * FULL_SWIPE);
}

function closeOpenRow() {
  if (openRow && openRow.isConnected) setRowOffset(openRow, 0);
  openRow = null;
}

function onSwipeDown(e) {
  const row = e.target.closest('.swipe');
  if (!row || !e.target.closest('.hset, .swipe-front') || (e.pointerType === 'mouse' && e.button !== 0)) return;
  if (openRow && openRow !== row) closeOpenRow();
  swipe = { row, id: e.pointerId, x: e.clientX, y: e.clientY, base: rowOffset(row), dx: 0, active: false };
}

function onSwipeMove(e) {
  if (!swipe || e.pointerId !== swipe.id) return;
  const dx = e.clientX - swipe.x;
  const dy = e.clientY - swipe.y;
  if (!swipe.active) {
    if (Math.abs(dy) > SWIPE_START && Math.abs(dy) >= Math.abs(dx)) { swipe = null; return; } // scrolling
    if (Math.abs(dx) < SWIPE_START || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    swipe.active = true;
    swipe.row.classList.add('dragging');
    try { swipe.row.setPointerCapture(e.pointerId); } catch { /* not supported */ }
  }
  e.preventDefault();
  swipe.dx = dx;
  const w = swipe.row.offsetWidth;
  const max = swipe.row.dataset.swipe === 'left' ? 0 : w; // client rows: left only
  setRowOffset(swipe.row, Math.max(-w, Math.min(max, swipe.base + dx)));
}

function onSwipeUp(e) {
  if (!swipe || e.pointerId !== swipe.id) return;
  const { row, active } = swipe;
  swipe = null;
  if (!active) return; // a tap: the click opens the set as usual
  row.classList.remove('dragging');
  unlockSound(); // still inside the touch, so iPhone allows the timer's beep later
  swipeClickBlock = Date.now() + 400;
  if (e.type === 'pointercancel') { setRowOffset(row, 0); openRow = null; return; }
  const px = rowOffset(row);
  if (Math.abs(px) > row.offsetWidth * FULL_SWIPE) {
    // Full swipe: slide all the way, then do it.
    setRowOffset(row, px < 0 ? -row.offsetWidth : row.offsetWidth);
    openRow = null;
    const action = px < 0 ? 'swipe-delete' : 'swipe-repeat';
    setTimeout(() => runSwipeAction(action, row), 180);
  } else if (Math.abs(px) > SWIPE_OPEN * 0.5) {
    setRowOffset(row, px < 0 ? -SWIPE_OPEN : SWIPE_OPEN); // snap open: tap the button
    openRow = row;
  } else {
    setRowOffset(row, 0); // snap back
    openRow = null;
  }
}

async function runSwipeAction(action, row) {
  if (busy) { setRowOffset(row, 0); return; }
  busy = true;
  try {
    if (row.classList.contains('client-swipe')) await deleteClient(row.dataset.id); // asks first
    else await (action === 'swipe-delete' ? swipeDelete(row) : swipeRepeat(row));
  } catch (err) {
    console.error(err);
    await alertDialog('Something went wrong', `<p>${esc(err.message)}</p>`);
  } finally {
    busy = false;
    if (row.isConnected) setRowOffset(row, 0);
  }
}

const rowRef = (row) => ({ name: row.dataset.name, sessionId: row.dataset.session, ex: Number(row.dataset.ex), idx: Number(row.dataset.set) });

// Delete at once (no question), with "Undo" for 5 seconds.
async function swipeDelete(row) {
  const c = selectedClient();
  if (!c) return;
  const ref = rowRef(row);
  const w = await findSetForChange(c, ref);
  if (!w) return;
  const before = structuredClone(w);
  const removedSet = w.exercises[ref.ex].sets[ref.idx];
  const exName = w.exercises[ref.ex].name;
  w.exercises[ref.ex].sets.splice(ref.idx, 1);
  const exGone = !w.exercises[ref.ex].sets.length;
  if (exGone) w.exercises.splice(ref.ex, 1);
  w.updatedAt = Math.max(Date.now(), (before.updatedAt || 0) + 1);
  const sessionGone = !w.exercises.length && !w.note; // a day with no sets left has no session any more
  if (sessionGone) await db.del('workouts', w.id);
  else await db.put('workouts', w);
  await render();
  undoToast('Set deleted', () => undoSwipeDelete(c, { before, after: sessionGone ? null : w, ref, removedSet, exName, exGone }));
  await afterChange(`Sets logged: ${c.name} · ${formatDateShort(w.date)}`, c.id, `sets:${c.id}:${w.date}`);
}

// Puts the set back where it was. If nothing else changed in that session meanwhile, the session
// is restored exactly; otherwise the set is put back into the session as it is now.
async function undoSwipeDelete(c, { before, after, ref, removedSet, exName, exGone }) {
  if (await db.getMeta(draftKey(c.id, before.id), null)) {
    await alertDialog('Couldn’t undo', '<p>This day’s session now has unsaved changes in <strong>Edit session</strong>. Save or discard them, then add the set again.</p>');
    return;
  }
  const cur = await db.get('workouts', before.id);
  let restored;
  if (!cur ? after === null : (after && cur.updatedAt === after.updatedAt)) {
    restored = before;
  } else {
    restored = cur ? structuredClone(cur) : { ...structuredClone(before), exercises: [] };
    const i = Math.min(ref.ex, restored.exercises.length);
    const same = restored.exercises[i];
    if (!exGone && same && exerciseKey(same.name) === exerciseKey(exName)) same.sets.splice(Math.min(ref.idx, same.sets.length), 0, removedSet);
    else restored.exercises.splice(i, 0, { name: exName, sets: [removedSet] });
    restored.updatedAt = Date.now();
  }
  await db.put('workouts', restored);
  await render();
  toast('Set restored');
  await afterChange(`Sets logged: ${c.name} · ${formatDateShort(restored.date)}`, c.id, `sets:${c.id}:${restored.date}`);
}

// Log the same reps and weight again, today, and start the rest timer.
async function swipeRepeat(row) {
  const c = selectedClient();
  if (!c) return;
  const reps = row.dataset.reps === '' ? null : Number(row.dataset.reps);
  const weight = row.dataset.weight === '' ? null : Number(row.dataset.weight);
  const secs = row.dataset.secs === '' ? null : Number(row.dataset.secs);
  if (!hasNumbers({ reps, weight, secs })) return;
  unlockSound();
  const note = cleanNote(row.dataset.note);
  await logNewSet(c, row.dataset.name, { reps, weight, ...(secs != null ? { secs } : {}), ...(note ? { note } : {}) }, row.dataset.unit || state.unit, 'Set repeated', true);
}

// ===================================================================
// Settings, backup & restore
// ===================================================================

function snapshotRow(sn) {
  return `<button class="row row-button" data-action="restore-snapshot" data-id="${esc(sn.id)}">
    <div class="row-main">
      <div class="row-title">${esc(sn.reason || 'Snapshot')}</div>
      <div class="row-sub">${plural(sn.counts.clients, 'client')} · ${plural(sn.counts.workouts, 'session')} · ${plural(sn.counts.plans, 'workout')} · ${entries(sn.counts.bodyweights)}</div>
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
  const persistText = state.persist === 'unsupported'
      ? '⚠️ This browser can’t promise to keep the data permanently. Back up often.'
      : `⚠️ <strong>Not guaranteed.</strong> The phone may clear this app’s data if storage runs low. Back up often.
         <button class="btn small secondary" data-action="ask-persist">Ask again</button>`;
  return `<h1>Settings</h1>
    <h2>Units</h2>
    <div class="segmented" role="group" aria-label="Preferred unit">
      ${UNITS.map((u) => `<button data-action="set-unit" data-unit="${u}" class="${u === state.unit ? 'on' : ''}">${u === 'kg' ? 'Kilograms (kg)' : 'Pounds (lb)'}</button>`).join('')}
    </div>
    <p class="hint">Switching never changes saved records.</p>

    <h2>Rest timer</h2>
    <div id="rest-settings">${restSettingsHtml()}</div>

    <h2>Cloud backup</h2>
    <div id="cloud-section">${cloudSectionHtml()}</div>

    <h2>Backup file</h2>
    ${backupLine()}
    <p class="hint">A spare copy you keep yourself: choose <strong>Save to Files</strong>, then a private folder. <strong>It isn’t encrypted</strong> and holds your clients’ details, so don’t send it by email or chat.</p>
    <label class="btn secondary block">Import backup file…
      <input type="file" id="import-file" class="visually-hidden" accept=".json,application/json,text/plain"></label>

    <h2>Undo a mistake</h2>
    ${snapshots.length
      ? `<details class="more"><summary>Go back to an earlier point (last ${snapshots.length})</summary>
          <p class="hint">Saved on this phone after each change. Choosing one puts all your data back to that moment.</p>
          <div class="list">${snapshots.map(snapshotRow).join('')}</div></details>`
      : '<p class="muted small">Nothing to go back to yet.</p>'}
    ${snap ? `<button class="btn ghost block" data-action="undo-import">Undo last restore</button>
      <p class="hint">Brings back the data from just before the last restore (${esc(formatDateTime(snap.createdAt))}: ${plural(snap.counts.clients, 'client')}, ${plural(snap.counts.workouts, 'session')}, ${plural(snap.counts.plans, 'workout')}).</p>` : ''}

    ${state.installed && state.persist === true ? '' : `<h2>Storage on this phone</h2>
    <ul class="status-list">
      ${state.installed ? '' : '<li>⚠️ Running in the browser. Install it: in Safari tap Share → “Add to Home Screen”.</li>'}
      ${state.persist === true ? '' : `<li>${persistText}</li>`}
    </ul>`}

    <h2>About</h2>
    <div class="card version-card"><span>App version</span><strong id="app-version">${APP_VERSION}</strong></div>`;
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

// Where sharing isn't possible: a plain download, then ask whether it worked.
async function downloadBackup(file) {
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
    `<p>Snapshot from <strong>${esc(formatDateTime(sn.createdAt))}</strong> (${esc(sn.reason || '')}): ${plural(sn.counts.clients, 'client')}, ${plural(sn.counts.workouts, 'session')}, ${plural(sn.counts.plans, 'workout')}, ${entries(sn.counts.bodyweights)}.</p>
     <p>This will <strong>replace everything</strong> currently in the app (${plural(cc, 'client')}, ${plural(wc, 'session')}, ${plural(pc, 'workout')}, ${entries(bc)}).</p>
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
    await alertDialog('Can’t read this file', '<p>This isn’t a Liftly (Client Log) backup file. <strong>Nothing was changed.</strong></p>');
    return;
  }
  if (await confirmAndRestore(obj)) toast('Backup restored');
}

// Checks a backup, asks, saves the current data for "Undo last restore", then replaces everything.
// Used for backup files and cloud copies. Returns true if it was restored.
async function confirmAndRestore(obj, reason = 'Backup file restored') {
  const v = validateBackup(obj);
  if (!v.ok) {
    await alertDialog('This backup has problems', `<p><strong>Nothing was changed.</strong> Problems found:</p>
      <ul>${v.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`);
    return false;
  }
  const [cc, wc, bc, pc] = await Promise.all([db.count('clients'), db.count('workouts'), db.count('bodyweights'), db.count('plans')]);
  const when = v.exportedAt ? formatDateTime(v.exportedAt) : 'an unknown date';
  const ok = await confirmDialog('Restore this backup?',
    `<p>Backup from <strong>${esc(when)}</strong>: ${plural(v.counts.clients, 'client')}, ${plural(v.counts.workouts, 'session')}, ${plural(v.counts.plans, 'workout')}, ${entries(v.counts.bodyweights)}.</p>
     <p>This will <strong>replace everything</strong> currently on this phone (${plural(cc, 'client')}, ${plural(wc, 'session')}, ${plural(pc, 'workout')}, ${entries(bc)}).</p>
     <p>Your current data is saved first. If you change your mind, use <strong>Undo last restore</strong> in Settings.</p>`,
    'Replace and restore', true);
  if (!ok) return false;
  try {
    await restoreBackup(obj);
  } catch (err) {
    await alertDialog('Restore failed', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`);
    return false;
  }
  await loadState();
  updateDock();
  await go('#/clients');
  await afterChange(reason);
  return true;
}

// ===================================================================
// Cloud backup: automatic and encrypted (cloud.js does the encrypting and sending)
// ===================================================================
//
// Every change to the records marks the cloud copy as out of date. It is sent 15 seconds after the
// last change, when the app is left, when it is opened again, and when the internet comes back, until
// it works. An empty app is never sent, so a cleared phone can't replace good copies with nothing.

const CLOUD_WAIT = 15 * 1000;
const CLOUD_RETRY = 5 * 60 * 1000;
const CLOUD_LATE = 2 * 24 * 60 * 60 * 1000; // changes not saved for this long: show a warning

const cloud = { on: false, code: null, lastOkAt: null, dirtySince: null, error: null }; // saved in meta "cloudBackup"
let cloudSeq = 0; // counts changes, to notice one made while a copy was being sent
let cloudTimer = null;
let cloudRunning = null;
let newCloudCode = null; // shown in the "turn on" sheet, not in use yet

const saveCloudState = () => db.setMeta('cloudBackup', { on: cloud.on, code: cloud.code, lastOkAt: cloud.lastOkAt, dirtySince: cloud.dirtySince, error: cloud.error });
const cloudHealthy = () => Boolean(cloud.on && cloud.lastOkAt && (!cloud.dirtySince || Date.now() - cloud.dirtySince < CLOUD_LATE));

function deviceName() {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'Browser';
}

function cloudTouched() {
  cloudSeq += 1;
  if (!cloud.on) return;
  if (!cloud.dirtySince) { cloud.dirtySince = Date.now(); saveCloudState().catch((err) => console.error(err)); }
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(cloudSync, CLOUD_WAIT);
}

// Sends a copy if anything changed. Never throws: returns 'ok', 'nothing', 'empty' or 'failed'.
function cloudSync({ leaving = false, force = false } = {}) {
  if (!cloud.on || !cloud.code || (!cloud.dirtySince && !force)) return Promise.resolve('nothing');
  if (cloudRunning) return cloudRunning;
  clearTimeout(cloudTimer);
  cloudRunning = (async () => {
    const seq = cloudSeq;
    const code = cloud.code;
    try {
      const backup = await buildBackup();
      if (!backup.data.clients.length) { cloud.dirtySince = null; return 'empty'; }
      await saveCopy(code, backup, deviceName(), { leaving });
      if (cloud.code !== code) return 'nothing'; // turned off meanwhile
      cloud.lastOkAt = Date.now();
      cloud.error = null;
      if (cloudSeq === seq) cloud.dirtySince = null;
      else cloudTimer = setTimeout(cloudSync, CLOUD_WAIT);
      return 'ok';
    } catch (err) {
      console.warn('Cloud backup not saved', err);
      cloud.error = err instanceof CloudError ? err.message : 'Something went wrong while saving.';
      if (!cloud.dirtySince) cloud.dirtySince = Date.now();
      cloudTimer = setTimeout(cloudSync, CLOUD_RETRY);
      return 'failed';
    } finally {
      cloudRunning = null;
      if (cloud.on) await saveCloudState().catch((err) => console.error(err));
      refreshCloudSection();
    }
  })();
  refreshCloudSection();
  return cloudRunning;
}

function refreshCloudSection() {
  const el = document.getElementById('cloud-section');
  if (el) el.innerHTML = cloudSectionHtml();
}

function cloudSectionHtml() {
  if (!cloud.on) {
    return `<p class="hint">Saves a copy by itself after every change, so losing this phone doesn’t mean losing your clients’ history.
        It is encrypted on this phone first: only your recovery code can open it.</p>
      <button class="btn primary block" data-action="cloud-on">Turn on cloud backup</button>
      <button class="btn secondary block" data-action="cloud-restore">Restore from cloud backup</button>`;
  }
  const status = cloudRunning ? 'Saving a copy…'
    : cloud.dirtySince && cloud.error ? cloud.error
      : cloud.dirtySince ? 'New changes will be saved in a moment.' : 'Everything is saved.';
  return `<div class="backup-line${cloudHealthy() ? '' : ' warn'}">
      <div>${cloud.lastOkAt ? `Last copy: ${esc(formatDateTime(cloud.lastOkAt))}` : 'No copy yet'}<div class="note">${esc(status)}</div></div>
      <button class="btn small primary" data-action="cloud-now">Save now</button>
    </div>
    <button class="btn secondary block" data-action="cloud-code">Show recovery code</button>
    <button class="btn secondary block" data-action="cloud-restore">Restore an earlier copy</button>
    <button class="btn ghost block" data-action="cloud-off">Turn off cloud backup</button>
    <p class="hint">Keeps the last copy of each day for 30 days, and always the newest one.</p>`;
}

function codeSheet({ title, code, turnOn }) {
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <div class="sheet code-sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="row-between"><h2 class="no-margin">${esc(title)}</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">${turnOn ? 'Cancel' : 'Done'}</button></div>
      <p class="code-box" id="cloud-code" aria-label="Recovery code">${code.split('-').map((g) => `<span>${esc(g)}</span>`).join('')}</p>
      <p>This is the <strong>only key</strong> to your cloud backup. Save it where you can reach it without this phone:
        the iPhone <strong>Passwords</strong> app, a note in iCloud, or on paper.</p>
      <p><strong>If you lose it, nobody can open the backup.</strong> There is no “forgot code”.</p>
      <div class="btn-row"><button type="button" class="btn secondary" data-action="cloud-copy-code">Copy code</button>
        ${navigator.share ? '<button type="button" class="btn secondary" data-action="cloud-share-code">Share…</button>' : ''}</div>
      ${turnOn ? '<button type="button" class="btn primary block" data-action="cloud-confirm">I’ve saved it · Turn on</button><div class="field-error" id="cloud-error" aria-live="polite"></div>' : ''}
    </div>`;
  document.body.classList.add('no-scroll');
}

async function openCloudOn() {
  let ready;
  try { ready = await cloudReady(); } catch (err) { await alertDialog('No connection', `<p>${esc(err.message)}</p>`); return; }
  if (!ready) { await alertDialog('Not set up yet', '<p>The backup service hasn’t been updated yet, so cloud backup can’t be turned on.</p>'); return; }
  newCloudCode = await makeCode();
  codeSheet({ title: 'Your recovery code', code: newCloudCode, turnOn: true });
}

// Saves the first copy, opens it again to prove it can be restored, and only then switches on.
async function confirmCloudOn() {
  const code = newCloudCode;
  const err = document.getElementById('cloud-error');
  const btn = overlayRoot.querySelector('[data-action="cloud-confirm"]');
  if (!code || !btn) return;
  btn.disabled = true; btn.textContent = 'Saving the first copy…'; err.textContent = '';
  try {
    const backup = await buildBackup();
    const seq = cloudSeq;
    if (backup.data.clients.length) {
      const saved = await saveCopy(code, backup, deviceName());
      const back = await openCopy(code, saved.id);
      if (JSON.stringify(back) !== JSON.stringify(backup)) throw new CloudError('damaged', 'The copy didn’t come back the same. Please try again.');
    }
    Object.assign(cloud, { on: true, code, lastOkAt: backup.data.clients.length ? Date.now() : null, dirtySince: cloudSeq === seq ? null : Date.now(), error: null });
    await saveCloudState();
    newCloudCode = null;
    closeOverlay();
    refreshCloudSection();
    toast('Cloud backup is on · first copy checked');
  } catch (e) {
    console.error(e);
    btn.disabled = false; btn.textContent = 'Try again';
    err.textContent = e instanceof CloudError ? e.message : 'Something went wrong. Nothing was turned on.';
  }
}

const shownCode = () => newCloudCode || cloud.code;

async function copyCloudCode() {
  try { await navigator.clipboard.writeText(shownCode()); toast('Code copied. Now paste it somewhere safe.'); }
  catch { toast('Couldn’t copy. Write the code down instead.'); }
}

async function shareCloudCode() {
  try { await navigator.share({ title: 'Liftly recovery code', text: `Liftly recovery code: ${shownCode()}` }); }
  catch (err) { if (err.name !== 'AbortError') toast('Couldn’t open sharing. Copy the code instead.'); }
}

async function turnCloudOff() {
  if (!(await confirmDialog('Turn off cloud backup?', '<p>New changes will be saved only on this phone. You’ll need to make backup files yourself again.</p>', 'Turn off', true))) return;
  const wipe = await askYesNo('Delete the cloud copies too?',
    '<p>If you keep them, your <strong>recovery code</strong> can still open them later. This phone will forget the code.</p>', 'Delete copies', 'Keep them');
  if (wipe) {
    try { await deleteCopies(cloud.code); } catch (err) {
      await alertDialog('Not deleted', `<p>${esc(err.message)}</p><p>Cloud backup is still on.</p>`);
      return;
    }
  }
  clearTimeout(cloudTimer);
  Object.assign(cloud, { on: false, code: null, lastOkAt: null, dirtySince: null, error: null });
  await saveCloudState();
  refreshCloudSection();
  toast(wipe ? 'Cloud backup off · copies deleted' : 'Cloud backup off');
}

// Restore: with this phone's own code, or one typed in (a new phone).
let restoreCode = null;
let restoreCopies = [];

async function openCloudRestore() {
  if (cloud.on) { await showCopies(cloud.code); return; }
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <form class="sheet code-sheet" role="dialog" aria-modal="true" aria-label="Restore from cloud backup" data-form="cloud-code" novalidate>
      <div class="row-between"><h2 class="no-margin">Restore from cloud</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">Cancel</button></div>
      <label class="field"><span>Recovery code</span>
        <input type="text" name="code" id="cloud-code-input" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="60"></label>
      <p class="hint">The 24 letters and numbers you saved when you turned cloud backup on.</p>
      <div class="field-error" id="cloud-error" aria-live="polite"></div>
      <button type="submit" class="btn primary block">Find my backup</button>
    </form>`;
  document.body.classList.add('no-scroll');
  document.getElementById('cloud-code-input').focus();
}

async function submitCloudCode(form) {
  const err = form.querySelector('#cloud-error');
  err.textContent = '';
  const code = await readCode(form.elements.code.value);
  if (!code) { err.textContent = 'That isn’t a valid code. Check for a missing or mistyped letter.'; form.elements.code.focus(); return; }
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  try { await showCopies(code, true); } catch (e) { err.textContent = e.message; } finally { btn.disabled = false; }
}

async function showCopies(code, throwErrors = false) {
  let copies;
  try { copies = await listCopies(code); } catch (err) {
    if (throwErrors) throw err;
    await alertDialog('Couldn’t open the cloud backup', `<p>${esc(err.message)}</p>`);
    return;
  }
  restoreCode = code;
  restoreCopies = copies;
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="Cloud copies">
      <div class="row-between"><h2 class="no-margin">Choose a copy</h2>
        <button type="button" class="btn ghost small" data-action="close-overlay">Cancel</button></div>
      <div class="copies">${copies.map((v, i) => `<button class="switch-item" data-action="cloud-pick" data-id="${v.id}">
        <span class="row-main">${esc(formatDateTime(v.at))}<span class="row-sub">${[v.clients == null ? '' : plural(v.clients, 'client'), v.sessions == null ? '' : plural(v.sessions, 'session'), esc(v.device)].filter(Boolean).join(' · ')}</span></span>
        ${i === 0 ? '<span class="badge">Newest</span>' : ''}</button>`).join('')}</div>
    </div>`;
  document.body.classList.add('no-scroll');
}

async function restoreCopy(id) {
  const code = restoreCode;
  if (!code || !restoreCopies.some((v) => v.id === id)) return;
  toast('Opening the copy…');
  let obj;
  try { obj = await openCopy(code, id); } catch (err) {
    await alertDialog('Couldn’t open this copy', `<p><strong>Nothing was changed.</strong> ${esc(err.message)}</p>`);
    return;
  }
  if (!(await confirmAndRestore(obj, 'Cloud copy restored'))) return;
  if (!cloud.on && state.installed) { // a new phone: carry on backing up with the same code
    Object.assign(cloud, { on: true, code, lastOkAt: Date.now(), dirtySince: null, error: null });
    await saveCloudState();
    toast('Restored · cloud backup is on for this phone');
  } else toast('Cloud copy restored');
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
// Rest timer (pill above the bottom bar, on every screen)
// ===================================================================
//
// Saved in meta as timestamps (see timer.js), so it survives the phone locking, the app being
// in the background, or a reload. It only beeps if the app is open when it reaches 0:
// iPhone doesn't let a web app alert you while it is closed or the screen is locked.

let rest = null;            // { startedAt, endsAt, duration, exercise, clientId, done? }
let restDefault = REST_DEFAULT; // seconds; every set starts here (Settings → Default rest time)
let restTick = null;
let restHideTimer = null;
let restMoreOpen = false;
const RING = 2 * Math.PI * 16; // ring circumference (radius 16)

async function loadRestTimer() {
  // Older versions remembered a length per exercise. No longer used: every exercise starts at the default.
  if ((await db.getMeta('restDurations', null)) != null) await db.delMeta('restDurations');
  rest = await db.getMeta('restTimer', null);
  if (rest && Date.now() - rest.endsAt > 60 * 1000) { rest = null; await db.delMeta('restTimer'); } // long finished
  drawRestPill();
}

function saveRest() {
  (rest ? db.setMeta('restTimer', rest) : db.delMeta('restTimer')).catch((err) => console.error('Timer not saved', err));
}

async function setRestDefault(seconds) {
  if (!REST_DEFAULT_CHOICES.includes(seconds)) return;
  restDefault = seconds;
  await db.setMeta('restDefault', seconds);
}

const restLabel = (s) => (s < 120 ? `${s}\u00a0s` : `${s / 60}\u00a0min`); // no-break space: "30 s" stays together

// Rest length for a set: this exercise for this client, else this client's default, else the app's.
function restFor(clientId, exercise) {
  const c = state.clients.find((x) => x.id === clientId);
  return c?.restByExercise?.[exerciseKey(exercise || '')] ?? c?.restDefault ?? restDefault;
}

async function saveClientRest(clientId, change) {
  const c = await db.get('clients', clientId);
  if (!c) return;
  const next = { ...c, updatedAt: Date.now() };
  if ('client' in change) { if (change.client) next.restDefault = change.client; else delete next.restDefault; }
  if ('exercise' in change) {
    const map = { ...(c.restByExercise || {}) };
    const key = exerciseKey(change.exercise);
    if (change.seconds) map[key] = change.seconds; else delete map[key];
    if (Object.keys(map).length) next.restByExercise = map; else delete next.restByExercise;
  }
  await db.put('clients', next);
  state.clients = await db.getAll('clients');
  await afterChange(`Rest time changed: ${c.name}`, c.id);
}

async function startRestTimer(exercise, clientId) {
  rest = startRest({ now: Date.now(), duration: restFor(clientId, exercise), exercise, clientId });
  restMoreOpen = false;
  clearTimeout(restHideTimer);
  saveRest();
  drawRestPill();
  holdScreen();
  scheduleRestPush(); // send the end time now, while the app is surely running
}

function stopRestTimer() {
  releaseScreen();
  if (rest && !rest.done) cancelRestPush(); // skipped / closed early
  rest = null;
  restMoreOpen = false;
  clearTimeout(restHideTimer);
  saveRest();
  drawRestPill();
}

function adjustRestTimer(seconds) {
  if (!rest || rest.done) return;
  rest = adjustRest(rest, seconds, Date.now()); // this rest only
  saveRest();
  updateRestPill();
  scheduleRestPush(); // new end time
}

function chooseRestLength(seconds) {
  if (!rest) return;
  rest = { ...setRestLength(rest, seconds), done: false };
  if (rest.endsAt < Date.now()) rest.endsAt = Date.now(); // that long has already passed: ends now
  saveRest(); // this rest only; the next set starts at the default again
  drawRestPill();
  scheduleRestPush(); // new end time
}

// Builds the pill. Called when the timer starts, stops or changes shape.
function drawRestPill() {
  clearInterval(restTick);
  restTick = null;
  if (!rest) { restPillEl.hidden = true; restPillEl.innerHTML = ''; document.body.classList.remove('has-rest'); return; }
  restPillEl.hidden = false;
  document.body.classList.add('has-rest');
  restPillEl.innerHTML = `
    ${restMoreOpen ? `<div class="rest-more">
      ${rest.done ? '' : `<div class="rest-choices rest-adjusts">
        <button data-action="rest-adjust" data-d="-15" aria-label="15 seconds less">−15 s</button>
        <button data-action="rest-adjust" data-d="15" aria-label="15 seconds more">+15 s</button>
      </div>`}
      <div class="rest-choices">${REST_CHOICES.map((s) => `<button data-action="rest-length" data-s="${s}" class="${rest.duration === s ? 'on' : ''}">${s < 120 ? `${s}s` : `${s / 60} min`}</button>`).join('')}</div>
      ${rest.clientId && rest.exercise && rest.duration !== restFor(rest.clientId, rest.exercise)
        ? `<button class="btn secondary block small rest-keep" data-action="rest-keep">Always ${restLabel(rest.duration)} for ${esc(rest.exercise)} (${esc(clientName(rest.clientId))})</button>` : ''}
      <p class="rest-note">These change this rest only; the next set of ${esc(rest.exercise)} starts at ${restLabel(restFor(rest.clientId, rest.exercise))}. iPhone can’t alert you while the app is closed or the screen is locked; the timer still keeps time.</p>
    </div>` : ''}
    <div class="rest-main">
      <button class="rest-ring" data-action="rest-more" aria-expanded="${restMoreOpen}" aria-label="Rest timer options">
        <svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="16" class="ring-bg"/><circle cx="20" cy="20" r="16" class="ring-fg" stroke-dasharray="${RING}"/></svg>
      </button>
      <button class="rest-label" data-action="rest-more" aria-expanded="${restMoreOpen}">
        <span class="rest-time" role="timer" aria-live="off"></span><span class="rest-kicker"></span>
      </button>
      <button class="rest-x" data-action="rest-skip" aria-label="${rest.done ? 'Close rest timer' : 'Skip rest'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>`;
  updateRestPill();
  if (!rest.done) restTick = setInterval(updateRestPill, 250);
}

// Every 250 ms: work out the time left from the clock (never by counting ticks).
function updateRestPill() {
  if (!rest) return;
  const now = Date.now();
  const left = remainingMs(rest, now);
  const timeEl = restPillEl.querySelector('.rest-time');
  const ring = restPillEl.querySelector('.ring-fg');
  const label = restPillEl.querySelector('.rest-label');
  if (!timeEl) return;
  timeEl.textContent = rest.done ? '0:00' : fmtCountdown(left);
  ring.style.strokeDashoffset = String(RING * (1 - fractionLeft(rest, now)));
  label.querySelector('.rest-kicker').textContent = rest.done ? `Rest over · ${rest.exercise}` : `Next set · ${rest.exercise}`;
  // App open near the end: it will beep itself, so call off the notification.
  if (!rest.done && left <= 2500 && document.visibilityState === 'visible') cancelRestPush();
  // 3-second warning: one soft tick, once, only while the app is open.
  if (!rest.done && !rest.warned && left > 0 && left <= 3000 && soundPrefs.warn && document.visibilityState === 'visible') {
    rest.warned = true;
    saveRest();
    playTick();
  }
  if (!rest.done && left === 0) finishRest(now);
}

function finishRest(now) {
  // Beep and flash only if the app is open right as it ends (not when coming back later).
  const live = document.visibilityState === 'visible' && now - rest.endsAt < 2000;
  rest = { ...rest, done: true };
  saveRest();
  drawRestPill();
  releaseScreen();
  if (live) {
    if (soundPrefs.sound) playAlert();
    restPillEl.classList.remove('flash');
    void restPillEl.offsetWidth; // restart the animation
    restPillEl.classList.add('flash');
  }
  restHideTimer = setTimeout(stopRestTimer, 8000);
}

// Sound: iPhone only allows it after a tap, so every tap "unlocks" it (see the listeners in init).
// audioSession "playback" (newer iOS) lets it play even when the phone is on silent.
// It can only play while the app is open on screen: iPhone pauses web apps in the background.
// iPhone can put the sound to sleep ("suspended", or "interrupted" after a call, Siri, a notification
// or other audio). Each tap wakes it (or makes a new one), and the alert also has a back-up:
// an <audio> player unlocked on a tap, used if the main sound is still asleep at the end of a rest.
const soundPrefs = { sound: true, warn: true }; // Settings → Rest timer sound (this phone only)
let audioCtx = null;
let alertWavUrl = null;

function unlockSound() {
  // "transient" = short alert sounds. "playback" (music) made iPhone show a Now Playing music bar
  // that opened the wrong app when tapped.
  try { if (navigator.audioSession) navigator.audioSession.type = 'transient'; } catch { /* older iOS */ }
  try {
    if (audioCtx && (audioCtx.state === 'closed' || audioCtx.state === 'interrupted')) {
      try { audioCtx.close(); } catch { /* already closed */ }
      audioCtx = null;
    }
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
    // A silent sample during the tap keeps iPhone's sound switched on.
    const b = audioCtx.createBuffer(1, 1, 22050);
    const src = audioCtx.createBufferSource();
    src.buffer = b;
    src.connect(audioCtx.destination);
    src.start(0);
  } catch { /* no sound on this device */ }
  // (No <audio> back-up player any more: on iPhone it created a Now Playing music bar.)
  try { if ('mediaSession' in navigator) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } } catch { /* ignore */ }
}

// The alert as a sound file (3 rising beeps, twice), made once, for the back-up player.
function wavUrl(samples, rate) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
let silentUrl = null;
function silentWavUrl() { return silentUrl || (silentUrl = wavUrl(new Float32Array(2205), 22050)); }
function alertWav() {
  if (alertWavUrl) return alertWavUrl;
  const rate = 22050;
  const out = new Float32Array(Math.round(rate * 2.0));
  for (const round of [0, 1.0]) {
    [880, 1175, 1568].forEach((f, i) => {
      const start = Math.round((0.05 + round + i * 0.22) * rate);
      const len = Math.round(0.18 * rate);
      for (let k = 0; k < len && start + k < out.length; k++) {
        const t = k / rate;
        const ph = (t * f) % 1;
        const tri = 4 * Math.abs(ph - 0.5) - 1;
        const env = Math.min(1, t / 0.015, (0.18 - t) / 0.04);
        out[start + k] += tri * 0.8 * Math.max(0, env);
      }
    });
  }
  return (alertWavUrl = wavUrl(out, rate));
}

function tone(freq, start, length, peak) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = 'triangle';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.015);
  gain.gain.setValueAtTime(peak, start + length - 0.04);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(gain).connect(audioCtx.destination);
  osc.start(start);
  osc.stop(start + length + 0.02);
}

// Wakes the main sound if it is asleep; true if it is running.
async function soundAwake() {
  if (!audioCtx || audioCtx.state === 'closed') return false;
  if (audioCtx.state !== 'running') {
    try { await Promise.race([audioCtx.resume(), new Promise((r) => setTimeout(r, 300))]); } catch { /* still asleep */ }
  }
  return audioCtx.state === 'running';
}

// End of rest: 3 rising beeps, twice (~2 s). Main sound, or the back-up player if that is asleep.
async function playAlert() {
  window.restBeeps = (window.restBeeps || 0) + 1; // lets automated tests see it happened
  if (await soundAwake()) {
    try {
      const t = audioCtx.currentTime + 0.05;
      for (const round of [0, 1.0]) {
        [880, 1175, 1568].forEach((f, i) => tone(f, t + round + i * 0.22, 0.18, 0.9));
      }
      return;
    } catch { /* try the back-up */ }
  }
}

// 3 seconds left: one short, soft tick.
async function playTick() {
  window.restTicks = (window.restTicks || 0) + 1;
  if (!(await soundAwake())) return;
  try { tone(1046, audioCtx.currentTime + 0.02, 0.08, 0.4); } catch { /* ignore */ }
}

// Keep the screen on while a rest timer runs, so the phone doesn't lock (and silence the alert).
let wakeLock = null;
async function holdScreen() {
  if (!('wakeLock' in navigator) || wakeLock || document.visibilityState !== 'visible' || !rest || rest.done) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { wakeLock = null; /* not allowed right now (e.g. low battery mode) */ }
}
function releaseScreen() {
  const lock = wakeLock;
  wakeLock = null;
  lock?.release().catch(() => {});
}

async function setSoundPref(key, on) {
  soundPrefs[key] = on;
  await db.setMeta(key === 'sound' ? 'timerSound' : 'restWarn', on);
}

// ===================================================================
// iPhone: keep the bottom bar at the bottom
// After a system pop-up (e.g. the notification permission) or the keyboard closing, iPhone
// sometimes keeps a too-short "layout" screen height, so position: fixed; bottom: 0 lands
// mid-screen. We measure how far the real visible bottom is below that, and move the bar down.
// ===================================================================
function watchViewport() {
  const vv = window.visualViewport;
  const root = document.documentElement;
  let raf = 0;
  const typing = () => {
    const el = document.activeElement;
    return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  };
  const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
  const place = () => {
    raf = 0;
    let fix = 0;
    if (!typing()) { // while typing, the keyboard really does cover the bottom: leave it
      // (A "visible area" based correction was removed in 1.8.3: it includes iPhone's scroll offset
      //  and pushed the bar below the screen edge.)
      // The layout is short. A home-screen app always fills the whole screen (portrait only),
      // so the real bottom is the screen height: move the bar down by the gap, never further.
      //    The gap can be anything from ~300 pt to over half the screen (seen: ~490 pt), so no
      //    upper limit; only skip a status-bar-sized one (~50 pt).
      if (standalone() && window.screen?.height > window.screen?.width) {
        const gap = Math.round(window.screen.height - window.innerHeight);
        if (gap > 100) fix = Math.max(fix, Math.min(gap, window.screen.height - 150));
      }
    }
    fix = fix > 2 ? fix : 0;
    root.style.setProperty('--vv-fix', `${fix}px`);
  };
  const schedule = () => { if (!raf) raf = requestAnimationFrame(place); };
  // Nudge iPhone to recalculate its layout (a no-op scroll), then measure.
  const nudge = () => { window.scrollTo(window.scrollX, window.scrollY); setTimeout(schedule, 50); setTimeout(schedule, 400); };
  vv?.addEventListener('resize', schedule);
  vv?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', nudge);
  window.addEventListener('pageshow', nudge);
  document.addEventListener('focusout', () => setTimeout(nudge, 100));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') nudge(); });
  window.addEventListener('focus', nudge); // back from a system pop-up
  schedule();
}

// ===================================================================
// Rest alert when the app is closed (push notification)
// iPhone freezes a web app as soon as you leave it, so it can't beep. Instead, when you leave
// during a rest, the app asks the push service (worker/) to send "Rest over" at the end time.
// Coming back cancels it, so you never get the beep AND a notification.
// ===================================================================
const pushState = { sub: null, scheduled: false, scheduledFor: null };

function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

function postPush(path, body, { leaving = false } = {}) {
  // Plain text (not JSON) so the browser sends it straight away without an extra permission
  // check first; "keepalive" lets it finish even if iPhone is freezing the app right now.
  return fetch(`${PUSH_URL}${path}`, {
    method: 'POST', keepalive: leaving, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body),
  });
}

// Tell the service when this rest ends. Sent when the rest starts or changes (app open, so it
// reliably goes out), and again when you leave the app, just in case.
function scheduleRestPush({ leaving = false } = {}) {
  if (!PUSH_URL || !pushState.sub || !rest || rest.done || rest.endsAt - Date.now() < 3000) return;
  if (leaving && pushState.scheduledFor === rest.endsAt) return; // already sent for this end time
  pushState.scheduled = true;
  pushState.scheduledFor = rest.endsAt;
  postPush('/schedule', { subscription: pushState.sub, endsAt: rest.endsAt, title: 'Rest over', body: `Next set · ${rest.exercise}` }, { leaving })
    .then((r) => { if (!r.ok) pushState.scheduledFor = null; })
    .catch((err) => { pushState.scheduledFor = null; console.warn('Rest alert not scheduled', err); });
}

function cancelRestPush() {
  if (!pushState.scheduled || !pushState.sub) return;
  pushState.scheduled = false;
  pushState.scheduledFor = null;
  postPush('/cancel', { endpoint: pushState.sub.endpoint }).catch(() => {});
}

async function enablePush() {
  if (!PUSH_URL || !VAPID_PUBLIC_KEY) { toast('The alert service isn’t set up yet.'); return; }
  if (!pushSupported()) { toast('This phone or browser can’t show notifications from Liftly.'); return; }
  if (!isStandalone()) { toast('Open Liftly from your home screen to turn this on.'); return; }
  const permission = await Notification.requestPermission(); // must run straight from the tap
  window.scrollTo(window.scrollX, window.scrollY); // the system pop-up can leave the bottom bar too high
  if (permission !== 'granted') { toast('Notifications are off for Liftly. Turn them on in iPhone Settings → Notifications → Liftly.'); await refreshRestSettings(); return; }
  try {
    const reg = await navigator.serviceWorker.ready;
    const key = Uint8Array.from(atob(VAPID_PUBLIC_KEY.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((VAPID_PUBLIC_KEY.length + 3) % 4)), (c) => c.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    pushState.sub = sub.toJSON();
    await db.setMeta('pushSub', pushState.sub);
    toast('Rest alerts on. Leave the app during a rest to get one.');
  } catch (err) {
    console.error(err);
    toast('Couldn’t turn on alerts. Try again in a moment.');
  }
  await refreshRestSettings();
}

async function disablePush() {
  cancelRestPush();
  try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); await sub?.unsubscribe(); } catch { /* ignore */ }
  pushState.sub = null;
  await db.setMeta('pushSub', null);
  await refreshRestSettings();
}

function pushSettingsHtml() {
  const on = Boolean(pushState.sub);
  let note = 'When you leave the app during a rest, you get a “Rest over” notification at the end. Only the end time and exercise name are sent, never client details.';
  let disabled = false;
  if (!PUSH_URL || !VAPID_PUBLIC_KEY) { note = 'Not set up yet: the alert service needs to be switched on once (see worker/README.md).'; disabled = true; }
  else if (!pushSupported()) { note = 'This phone or browser can’t show notifications from a web app (iPhone needs iOS 16.4 or later).'; disabled = true; }
  else if (!isStandalone()) { note = 'Open Liftly from your home screen (not Safari) to turn this on.'; disabled = true; }
  else if (Notification.permission === 'denied') { note = 'Notifications are blocked. Turn them on in iPhone Settings → Notifications → Liftly, then come back here.'; disabled = true; }
  return `<div class="toggle-row"><span><strong>Alert when the app is closed</strong><span class="hint block">${note}</span></span>
    <button class="switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" aria-label="Alert when the app is closed" data-action="rest-push" ${disabled && !on ? 'disabled' : ''}><span></span></button></div>
    ${on ? '<button class="btn secondary block" data-action="rest-push-test">🔔 Send a test notification</button>' : ''}`;
}

let restCtx = { exercise: null }; // the exercise the rest settings were opened from (exercise screen)

function restSettingsHtml() {
  const c = selectedClient();
  const ex = restCtx.exercise;
  const seg = (label, action, current, inherit, extra = '') => `<div class="segmented wrap" role="group" aria-label="${esc(label)}">
      <button data-action="${action}" data-s="0"${extra} class="inherit${current == null ? ' on' : ''}">${esc(inherit).replace(/ \(/, ' <span class="nowrap">(') + (inherit.includes('(') ? '</span>' : '')}</button>
      ${REST_DEFAULT_CHOICES.map((s) => `<button data-action="${action}" data-s="${s}"${extra} class="${s === current ? 'on' : ''}">${restLabel(s)}</button>`).join('')}
    </div>`;
  const clientRest = c?.restDefault ?? null;
  const exRest = c && ex ? (c.restByExercise?.[exerciseKey(ex)] ?? null) : null;
  const layers = `${c && ex ? `<h3 class="rest-h">${esc(ex)} · ${esc(c.name)}</h3>
      ${seg(`Rest for ${ex}`, 'set-rest-ex', exRest, `Same as ${c.name} (${restLabel(clientRest ?? restDefault)})`, ` data-name="${esc(ex)}"`)}` : ''}
    ${c ? `<h3 class="rest-h">${esc(c.name)}’s default</h3>
      ${seg(`${c.name}'s rest`, 'set-rest-client', clientRest, `App default (${restLabel(restDefault)})`)}` : ''}
    <h3 class="rest-h">App default</h3>`;
  const sw = (key, label, hint) => `<div class="toggle-row"><span><strong>${label}</strong><span class="hint block">${hint}</span></span>
    <button class="switch${soundPrefs[key] ? ' on' : ''}" role="switch" aria-checked="${soundPrefs[key]}" aria-label="${label}" data-action="rest-pref" data-k="${key}"><span></span></button></div>`;
  return `${layers}<div class="segmented wrap" role="group" aria-label="Default rest time">
      ${REST_DEFAULT_CHOICES.map((s) => `<button data-action="set-rest-default" data-s="${s}" class="${s === restDefault ? 'on' : ''}">${restLabel(s)}</button>`).join('')}
    </div>
    <p class="hint">After a set, the timer uses the exercise’s own rest for that client if set, else the client’s default, else the app default. Tapping the timer changes only the current rest.</p>
    ${sw('sound', 'Timer sound', 'Beeps when the rest is over.')}
    ${sw('warn', '3-second warning', 'A short tick 3 seconds before the end.')}
    ${pushSettingsHtml()}
    <button class="btn secondary block" data-action="rest-test-sound">▶ Test sound</button>
    <p class="hint">The beep only plays while the app is open on screen, and the screen stays on during a rest. If you hear nothing, turn the volume up.</p>`;
}

function openRestSettings(exercise = null) {
  restCtx = { exercise };
  closeOverlay();
  overlayRoot.innerHTML = `<div class="backdrop" data-action="close-overlay"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="Rest timer">
      <div class="row-between"><h2 class="no-margin">Rest timer</h2><button class="btn ghost small" data-action="close-overlay">Done</button></div>
      <div id="rest-settings">${restSettingsHtml()}</div>
    </div>`;
  document.body.classList.add('no-scroll');
}

// Redraw the rest settings wherever they're shown (sheet or Settings page).
async function refreshRestSettings() {
  const box = document.getElementById('rest-settings');
  if (box) box.innerHTML = restSettingsHtml();
  else await render();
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
  const q = foldText(query);
  const list = state.clients.filter((c) => !c.archived && (!q || foldText(c.name).includes(q)))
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
  const [page, sub] = routeParts();
  if (page === 'client' && sub !== 'new') await go(`#/client/${encodeURIComponent(id)}`);
  else if ((page === 'session' || page === 'workout') && sub !== 'new') await go('#/sessions');
  else if (page === 'plan') await go('#/workouts');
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
let toastUndo = null; // what "Undo" in the toast does, while it is showing

function toast(message) {
  toastUndo = null;
  toastEl.classList.remove('has-action');
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

// A toast with an "Undo" button, shown for 5 seconds.
function undoToast(message, onUndo, label = 'Undo') {
  toastUndo = onUndo;
  toastEl.innerHTML = `<span>${esc(message)}</span><button class="toast-undo" data-action="toast-undo">${esc(label)}</button>`;
  toastEl.classList.add('show', 'has-action');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastUndo = null;
    toastEl.classList.remove('show', 'has-action');
  }, 5000);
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
  'cloud-on': () => openCloudOn(),
  'cloud-confirm': () => confirmCloudOn(),
  'cloud-copy-code': () => copyCloudCode(),
  'cloud-share-code': () => shareCloudCode(),
  'cloud-code': () => { newCloudCode = null; codeSheet({ title: 'Your recovery code', code: cloud.code, turnOn: false }); },
  'cloud-now': async () => {
    const r = await cloudSync({ force: true });
    toast(r === 'ok' ? 'Copy saved to the cloud' : r === 'empty' ? 'Nothing to save yet' : cloud.error || 'Not saved');
  },
  'cloud-off': () => turnCloudOff(),
  'cloud-restore': () => openCloudRestore(),
  'cloud-pick': (el) => restoreCopy(Number(el.dataset.id)),
  'export': () => exportBackup(),
  'restore-snapshot': (el) => restoreSnapshot(el.dataset.id),
  'undo-import': () => undoImport(),
  'set-unit': async (el) => {
    state.unit = el.dataset.unit;
    await db.setMeta('unit', state.unit);
    toast(`Showing weights in ${state.unit}`);
    await render();
  },
  'set-rest-default': async (el) => {
    await setRestDefault(Number(el.dataset.s));
    toast(`Rest timer starts at ${restLabel(restDefault)}`);
    await refreshRestSettings();
  },
  'rest-settings': (el) => openRestSettings(el.dataset.name || null),
  'set-rest-ex': async (el) => {
    const c = selectedClient(); if (!c) return;
    const s = Number(el.dataset.s) || null;
    await saveClientRest(c.id, { exercise: el.dataset.name, seconds: s });
    toast(s ? `${el.dataset.name}: rest ${restLabel(s)} for ${c.name}` : `${el.dataset.name}: uses ${c.name}’s default`);
    await refreshRestSettings();
  },
  'set-rest-client': async (el) => {
    const c = selectedClient(); if (!c) return;
    const s = Number(el.dataset.s) || null;
    await saveClientRest(c.id, { client: s });
    toast(s ? `${c.name}: rest ${restLabel(s)}` : `${c.name}: uses the app default`);
    await refreshRestSettings();
  },
  'rest-keep': async () => {
    if (!rest?.clientId) return;
    await saveClientRest(rest.clientId, { exercise: rest.exercise, seconds: rest.duration });
    toast(`${rest.exercise}: rest ${restLabel(rest.duration)} from now on`);
    drawRestPill();
  },
  'rest-pref': async (el) => { await setSoundPref(el.dataset.k, !soundPrefs[el.dataset.k]); await refreshRestSettings(); },
  'rest-test-sound': () => { playAlert(); },
  'rest-push': async () => { if (pushState.sub) await disablePush(); else await enablePush(); },
  'rest-push-test': async () => {
    if (!pushState.sub) return;
    try {
      const r = await postPush('/schedule', { subscription: pushState.sub, endsAt: Date.now() + 10000, title: 'Test from Liftly', body: 'Rest alerts work. Lock the phone or go home now.' });
      toast(r.ok ? 'Test sent: go to the home screen, it arrives in about 10 seconds.' : `The alert service said no (${r.status}).`);
    } catch (err) { toast('Couldn’t reach the alert service. Check the internet connection.'); }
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
  'end-session': () => endSession(),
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
  'plan-ex-add': (el) => planAddExercise(el.dataset.name),
  'plan-ex-move': (el) => planMoveExercise(Number(el.dataset.i), Number(el.dataset.d)),
  'plan-ex-remove': (el) => planRemoveExercise(Number(el.dataset.i)),
  'plan-save': () => savePlan(),
  'plan-cancel': () => cancelPlanEdit(),
  'plan-delete': () => deletePlan(),
  // Exercise history
  'add-set-open': (el) => openSetSheet({ mode: 'add', name: el.dataset.name }),
  'repeat-last': (el) => repeatLastSet(el.dataset.name),
  'ex-rename': (el) => openRenameSheet(el.dataset.name, el.dataset.to),
  'rename-pick': (el) => { const f = el.closest('form'); f.elements.to.value = el.dataset.name; updateRenameSheet(f); },
  'ex-not-same': async (el) => { await db.setMeta('notSameExercise', [...await db.getMeta('notSameExercise', []), el.dataset.pair]); await render(); },
  'more-days': async () => { exTab.days += 20; await render(); },
  'toggle-note': (el) => { const open = el.classList.toggle('open'); el.setAttribute('aria-expanded', String(open)); },
  'sheet-step': (el) => sheetStep(el),
  'ex-tab': async (el) => { exTab.tab = el.dataset.t; await render(); },
  'nav-back': (el) => {
    // Back to wherever the exercise was opened from; the link's own address if there's no history.
    if (prevHash && prevHash !== location.hash) history.back();
    else location.hash = el.getAttribute('href');
  },
  'edit-set': (el) => openSetSheet({ mode: 'edit', name: el.dataset.name, sessionId: el.dataset.session, ex: Number(el.dataset.ex), idx: Number(el.dataset.set) }),
  'sheet-kind': (el) => sheetKind(el.closest('form'), !!el.dataset.timed),
  'reps-to-time': (el) => convertReps(el.dataset.name, Number(el.dataset.each)),
  'reps-stay': async (el) => { await db.setMeta('repsStay', [...await db.getMeta('repsStay', []), el.dataset.pair]); await render(); },
  'sheet-same': (el) => sheetSame(el.closest('form')),
  'delete-set': (el) => deleteSet(el.closest('form')),
  // Buttons revealed by swiping a set row, and Undo in the toast
  'swipe-delete': (el) => { openRow = null; return swipeDelete(el.closest('.swipe')); },
  'client-swipe-delete': async (el) => {
    const row = el.closest('.swipe');
    openRow = null;
    await deleteClient(el.dataset.id); // asks first
    if (row?.isConnected) setRowOffset(row, 0); // kept: close the row again
  },
  'plan-copy': (el) => openCopyPlan(el.dataset.id),
  // Session packages
  'pack-new': (el) => openPackSheet(el.dataset.id, 'new'),
  'pack-renew': (el) => openPackSheet(el.dataset.id, 'renew'),
  'pack-edit': (el) => openPackSheet(el.dataset.id, 'edit', el.dataset.pack),
  'pack-missed': (el) => openPackSheet(el.dataset.id, 'missed'),
  'pack-fix': (el) => openPackSheet(el.dataset.id, 'fix'),
  'pack-size': (el) => { const f = el.closest('form'); f.elements.n.value = el.dataset.n; updatePackSheet(f); },
  'pack-delete': (el) => deletePackEntry(el.closest('form')),
  'pack-unmiss': (el) => removeMissed(el.dataset.id, el.dataset.date),
  'pack-more': async () => { packDaysShown += 30; await render(); },
  'swipe-repeat': (el) => { openRow = null; return swipeRepeat(el.closest('.swipe')); },
  'reload-app': async () => {
    // Nothing typed may be lost by reloading:
    if (overlayRoot.innerHTML) { toast('Save or close the open box first, then tap Update'); return; } // set box, dialog...
    if (!(await confirmLeavePlan())) return; // unsaved workout edits: asks "Discard changes?"
    clearTimeout(draftTimer); // an unsaved session form is kept as a draft
    if (logger && logger.dirty && !logger.saved) await db.setMeta(logger.key, logger.data);
    location.reload();
  },
  'toast-undo': async () => {
    const undo = toastUndo;
    toastUndo = null;
    clearTimeout(toastTimer);
    toastEl.classList.remove('show', 'has-action');
    if (undo) await undo();
  },
  // Rest timer
  'rest-adjust': (el) => adjustRestTimer(Number(el.dataset.d)),
  'rest-skip': () => stopRestTimer(),
  'rest-more': () => { restMoreOpen = !restMoreOpen; drawRestPill(); },
  'rest-length': (el) => chooseRestLength(Number(el.dataset.s)),
};

const PLAN_ACTIONS = new Set(['plan-ex-add', 'plan-ex-move', 'plan-ex-remove', 'plan-save', 'plan-cancel', 'plan-delete']);
const LOGGER_ACTIONS = new Set(['use-hint', 'add-exercise', 'remove-exercise', 'add-set', 'remove-set', 'step', 'save-workout', 'cancel-workout', 'delete-workout', 'discard-draft']);
const SLOW_ACTIONS = new Set(['cloud-on', 'cloud-confirm', 'cloud-now', 'cloud-off', 'cloud-restore', 'cloud-pick', 'end-session', 'save-workout', 'delete-workout', 'delete-client', 'toggle-archive', 'export', 'undo-import', 'switch-client', 'delete-bodyweight', 'add-set-open', 'edit-set', 'delete-set', 'restore-snapshot',
  'plan-move', 'plan-save', 'plan-delete', 'plan-cancel', 'client-swipe-delete', 'plan-copy', 'reps-to-time', 'reps-stay', 'ex-rename', 'ex-not-same', 'pack-new', 'pack-renew', 'pack-edit', 'pack-missed', 'pack-fix', 'pack-delete', 'pack-unmiss', 'swipe-delete', 'swipe-repeat', 'toast-undo', 'repeat-last']);

async function onClick(e) {
  // The click that ends a swipe is not a tap. A tap on an open row's set closes the row.
  if (openRow && !openRow.isConnected) openRow = null; // the screen was redrawn
  if (e.target.closest('.swipe .hset, .swipe .swipe-front')) {
    if (Date.now() < swipeClickBlock) { e.preventDefault(); return; }
    if (openRow) { e.preventDefault(); closeOpenRow(); return; }
  } else if (openRow && !e.target.closest('.swipe-act')) {
    closeOpenRow();
  }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const name = el.dataset.action;
  const fn = actions[name];
  if (!fn) return;
  e.preventDefault();
  if (name === 'add-set-open' || name === 'swipe-repeat' || name === 'repeat-last' || name.startsWith('rest-')) unlockSound(); // during the tap (see onSubmit)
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
  } else if (el.id === 'day-search') {
    document.getElementById('day-suggestions').innerHTML = daySuggestionsHtml(dayKnown, el.value);
  } else if (el.form?.dataset.form === 'ex-rename') {
    updateRenameSheet(el.form);
  } else if (el.form?.dataset.form === 'pack') {
    if (el.name === 'left') el.dataset.touched = '1'; // typed by hand: no longer filled in for them
    updatePackSheet(el.form);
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
  } else if (e.key === 'Enter' && e.target.id === 'day-search' && e.target.value.trim()) {
    e.preventDefault();
    go(`#/exercise/${encodeURIComponent(e.target.value.trim().replace(/\s+/g, ' '))}`);
  }
}

async function onSubmit(e) {
  e.preventDefault();
  // iPhone only lets sound start during a tap, so unlock it now, before any saving (which waits).
  if (e.target.dataset.form === 'set-sheet') unlockSound();
  if (busy) return;
  busy = true;
  try {
    const form = e.target;
    if (form.dataset.form === 'client') await saveClient(form);
    else if (form.dataset.form === 'bodyweight') await saveBodyWeight(form);
    else if (form.dataset.form === 'set-sheet') await saveSetSheet(form);
    else if (form.dataset.form === 'copy-plan') await copyPlan(form);
    else if (form.dataset.form === 'cloud-code') await submitCloudCode(form);
    else if (form.dataset.form === 'pack') await savePackSheet(form);
    else if (form.dataset.form === 'ex-rename') await saveRename(form);
  } catch (err) {
    console.error(err);
    await alertDialog('Couldn’t save', `<p>${esc(err.message)}</p>`);
  } finally {
    busy = false;
  }
}
