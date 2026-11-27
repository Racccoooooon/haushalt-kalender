'use strict';

/* ---------- Grundlagen ---------- */

const COLORS = [
  ['salbei', '#6F9C7E', 'Salbei'],
  ['himmel', '#5E8FCB', 'Himmel'],
  ['lavendel', '#8E7FC7', 'Lavendel'],
  ['rose', '#CF7F99', 'Rosé'],
  ['ocker', '#C3912F', 'Ocker'],
  ['petrol', '#2F8189', 'Petrol'],
  ['koralle', '#D46F4E', 'Koralle'],
  ['schiefer', '#717C8E', 'Schiefer'],
];
const MAX_REC_SECONDS = 300;
const AUTO_LOCK_MS = 2 * 60 * 1000;

const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const todayIso = () => iso(new Date());
const addDays = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; };
const startOfWeek = d => addDays(d, -((d.getDay() + 6) % 7));
const fmt = (s, o) => parse(s).toLocaleDateString('de-DE', o);
const fmtShort = s => fmt(s, { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtLong = s => fmt(s, { weekday: 'long', day: 'numeric', month: 'long' });
const colorOf = key => (COLORS.find(c => c[0] === key) || COLORS[0])[1];
const fmtDur = sec => `${Math.floor(sec / 60)}:${pad(Math.floor(sec % 60))}`;
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* privater Modus */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* egal */ } },
};

function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y) / 86400000 + 1) / 7);
}

const isOverdue = e => (e.virtual ? e.vstate === 'overdue' : e.status === 'planned' && e.date < todayIso());
const isMissed = e => e.virtual && e.vstate === 'missed';
const statusClass = e => (e.status === 'done' ? 'done' : isOverdue(e) ? 'overdue' : isMissed(e) ? 'missed' : 'planned');
const statusLabel = e => (e.status === 'done' ? 'Erledigt' : isOverdue(e) ? 'Überfällig' : isMissed(e) ? 'Verpasst' : 'Geplant');
const statusRank = e => (isOverdue(e) ? 0 : isMissed(e) ? 3 : e.status === 'planned' ? 1 : 2);

/* ---------- Wiederholungen ---------- */

const WD = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const wdIdx = d => (d.getDay() + 6) % 7;
const dayDiff = (a, b) => Math.round((parse(a) - parse(b)) / 86400000);

// r.start = ab wann die Regel gilt, r.anchor = Bezugstag für Takt und Monatstag
function occursRaw(r, ds) {
  if (!r || ds < r.start || (r.until && ds > r.until)) return false;
  const anchor = r.anchor || r.start;
  const d = parse(ds), st = parse(anchor);
  if (r.freq === 'daily') return dayDiff(ds, anchor) % r.interval === 0;
  if (r.freq === 'weekly') {
    if (!r.days.includes(wdIdx(d))) return false;
    return Math.round((startOfWeek(d) - startOfWeek(st)) / (7 * 86400000)) % r.interval === 0;
  }
  if (r.freq === 'monthly') {
    const m = (d.getFullYear() - st.getFullYear()) * 12 + d.getMonth() - st.getMonth();
    if (m % r.interval) return false;
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return d.getDate() === Math.min(st.getDate(), last);
  }
  return false;
}
const occurs = (r, ds) => occursRaw(r, ds) && !(r.skips || []).includes(ds);

// Eine geänderte Regel gilt ab ihrem Start; davor gelten die alten Abschnitte weiter.
function ruleFor(n, ds) {
  if (n.recur && ds >= n.recur.start) return n.recur;
  return (n.recurPast || []).find(r => ds >= r.start && (!r.until || ds <= r.until)) || null;
}
const occursNote = (n, ds) => { const r = ruleFor(n, ds); return !!r && occurs(r, ds); };
const firstStart = n => [n.recur, ...(n.recurPast || [])].filter(Boolean).reduce((m, r) => (r.start < m ? r.start : m), '9999');
const lastUntil = n => (n.recur ? n.recur.until : null);

// Übersprungene Termine zählen hier mit: Ein übersprungener Termin ist erledigt, kein Grund, den vorigen wieder rot zu zeigen.
function nextOccNote(n, afterDs, limit = 800) {
  let d = addDays(parse(afterDs), 1);
  for (let i = 0; i < limit; i++, d = addDays(d, 1)) {
    const ds = iso(d);
    if (lastUntil(n) && ds > lastUntil(n)) return null;
    if (occursRaw(ruleFor(n, ds), ds)) return ds;
  }
  return null;
}

function virtualFor(n, ds) {
  if (!(n.recur || n.recurPast?.length) || !occursNote(n, ds)) return null;
  if (S.entries.some(e => e.noteId === n.id && e.date === ds)) return null;
  const today = todayIso();
  let vstate = 'planned';
  if (ds < today) {
    const nx = nextOccNote(n, ds);
    vstate = nx && nx <= today ? 'missed' : 'overdue';
  }
  return { id: `v|${n.id}|${ds}`, noteId: n.id, date: ds, status: 'planned', virtual: true, vstate };
}

function entriesForDay(ds) {
  const list = S.entries.filter(e => e.date === ds && noteById(e.noteId));
  for (const n of S.notes) { const v = virtualFor(n, ds); if (v) list.push(v); }
  return list;
}

// Für „Offen“: pro wiederkehrender Notiz der überfällige und der nächste Termin
function recurringOpen() {
  const out = [];
  const today = todayIso();
  for (const n of S.notes) {
    if (!n.recur && !n.recurPast?.length) continue;
    const from = firstStart(n);
    let d = parse(today);
    for (let i = 0; i < 400; i++, d = addDays(d, -1)) {
      const ds = iso(d);
      if (ds < from) break;
      if (ds === today) continue;
      if (occursNote(n, ds)) { const v = virtualFor(n, ds); if (v && v.vstate === 'overdue') out.push(v); break; }
    }
    if (!n.recur) continue;
    d = parse(today);
    for (let i = 0; i < 800; i++, d = addDays(d, 1)) {
      const ds = iso(d);
      if (n.recur.until && ds > n.recur.until) break;
      const v = virtualFor(n, ds);
      if (v) { out.push(v); break; }
    }
  }
  return out;
}

function recurText(r) {
  if (!r) return '';
  const n = r.interval;
  let t;
  if (r.freq === 'daily') t = n === 1 ? 'Jeden Tag' : `Alle ${n} Tage`;
  else if (r.freq === 'weekly') t = `${n === 1 ? 'Jede Woche' : `Alle ${n} Wochen`} am ${[...r.days].sort().map(i => WD[i]).join(', ')}`;
  else t = `${n === 1 ? 'Jeden Monat' : `Alle ${n} Monate`} am ${parse(r.anchor || r.start).getDate()}.`;
  return r.until ? `${t}, bis ${fmtShort(r.until)}` : t;
}

const ICON_REPEAT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3.5 20 6.5l-3 3"/><path d="M4 12v-1.5a4 4 0 0 1 4-4h12M7 20.5l-3-3 3-3"/><path d="M20 12v1.5a4 4 0 0 1-4 4H4"/></svg>';

const ICON = {
  cal: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
  list: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.75" cy="6.5" r="1.25"/><circle cx="4.75" cy="12" r="1.25"/><circle cx="4.75" cy="17.5" r="1.25"/></svg>',
  left: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5 8 12l6.5 6.5"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 5.5 6.5 6.5-6.5 6.5"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9.5 6 6 6-6"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5.5 12.5 4 4 9-9"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
  camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.8l1.4-2h4.6l1.4 2h1.8A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.5" r="3.5"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H5m6-6.5L4.5 12l6.5 6.5"/></svg>',
};

/* ---------- Zustand ---------- */

const S = {
  screen: 'loading',      // loading | profiles | lock | app
  profiles: [],
  profile: null,
  lockTarget: null,
  notes: [],
  entries: [],
  diary: new Map(),
  view: store.get('hk.view', 'calendar'),
  calMode: store.get('hk.calMode', 'month'),
  cursor: new Date(),
  selected: null,
  addStatus: 'done',
  dayMedia: [],
  openNote: null,
  rec: null,
  urls: [],
  hiddenAt: 0,
  pinInput: '',
};

const appEl = $('#app');
const sheetLayer = $('#sheet-layer');
const modalLayer = $('#modal-layer');

/* ---------- PIN ---------- */

async function hashPin(pin, salt, algo = crypto.subtle ? 'sha256' : 'fnv') {
  const data = new TextEncoder().encode(`${salt}:${pin}`);
  if (algo === 'sha256') {
    if (!crypto.subtle) throw new Error('algo');
    const buf = await crypto.subtle.digest('SHA-256', data);
    return { algo: 'sha256', hash: [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('') };
  }
  let h = 2166136261;
  for (let r = 0; r < 4000; r++) for (const b of data) { h ^= b; h = Math.imul(h, 16777619) >>> 0; }
  return { algo: 'fnv', hash: h.toString(16) };
}

async function makePin(pin) {
  const salt = uid();
  const { algo, hash } = await hashPin(pin, salt);
  return { salt, algo, hash };
}

async function checkPin(profile, pin) {
  const p = profile.pin;
  if (!p) return true;
  const { hash } = await hashPin(pin, p.salt, p.algo);
  return hash === p.hash;
}

/* ---------- Daten laden ---------- */

async function loadProfiles() {
  S.profiles = (await DB.all('profiles')).sort((a, b) => a.createdAt - b.createdAt);
}

async function loadProfileData() {
  const pid = S.profile.id;
  const [notes, entries, diary] = await Promise.all([
    DB.byProfile('notes', pid), DB.byProfile('entries', pid), DB.byProfile('diary', pid),
  ]);
  S.notes = notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
  S.entries = entries;
  S.diary = new Map(diary.map(d => [d.date, d]));
}

const noteById = id => S.notes.find(n => n.id === id);
const hasDiary = ds => { const d = S.diary.get(ds); return !!d && (!!(d.text || '').trim() || d.mediaCount > 0); };

function entriesByDate(days) {
  const map = new Map();
  for (const d of days) {
    const ds = iso(d);
    const list = entriesForDay(ds).sort(sortEntries);
    if (list.length) map.set(ds, list);
  }
  return map;
}

function sortEntries(a, b) {
  return statusRank(a) - statusRank(b) || noteById(a.noteId).title.localeCompare(noteById(b.noteId).title, 'de');
}

function nextColor() {
  const used = new Map(COLORS.map(c => [c[0], 0]));
  S.notes.forEach(n => used.set(n.color, (used.get(n.color) || 0) + 1));
  return COLORS.reduce((best, c) => (used.get(c[0]) < used.get(best[0]) ? c : best))[0];
}

/* ---------- Rendering: Rahmen ---------- */

function render() {
  if (S.screen === 'profiles') return renderProfiles();
  if (S.screen === 'lock') return renderLock();
  if (S.screen === 'app') return renderApp();
  appEl.innerHTML = '';
}

function avatar(p, size = '') {
  return `<span class="avatar ${size}" style="--c:${colorOf(p.color)}" aria-hidden="true">${esc((p.name || '?').trim().charAt(0).toUpperCase())}</span>`;
}

function renderProfiles() {
  document.body.dataset.screen = 'profiles';
  const has = S.profiles.length > 0;
  appEl.innerHTML = `
    <section class="welcome">
      <div class="welcome-mark" aria-hidden="true">${ICON.cal}</div>
      <h1 class="welcome-title">Haushalt</h1>
      <p class="welcome-lead">${has ? 'Wähle dein Profil.' : 'Halte fest, wann du was im Haushalt gemacht hast, und schreib Tagebuch. Leg zuerst dein Profil an.'}</p>
      ${has ? `<ul class="plist">${S.profiles.map(p => `
        <li><button class="pbtn" data-action="pick-profile" data-id="${p.id}">
          ${avatar(p, 'lg')}<span class="pname">${esc(p.name)}</span>
          ${p.pin ? `<span class="plock" title="Mit PIN geschützt">${ICON.lock}<span class="sr">mit PIN</span></span>` : ''}
        </button></li>`).join('')}</ul>` : ''}
      <button class="btn ${has ? 'ghost' : 'primary'} wide" data-action="new-profile">${ICON.plus}Neues Profil</button>
      <button class="link-btn" data-action="cloud-restore">Profil aus Online-Sicherung zurückholen</button>
      <p class="fineprint">Jedes Profil hat eigene Notizen und ein eigenes Tagebuch. Die Daten liegen auf diesem Gerät, mit Online-Sicherung zusätzlich in deinem privaten Speicher.</p>
    </section>`;
}

function renderLock() {
  document.body.dataset.screen = 'lock';
  const p = S.lockTarget;
  const blocked = Date.now() < pinState(p.id).until;
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'];
  appEl.innerHTML = `
    <section class="lock">
      ${avatar(p, 'xl')}
      <h1 class="lock-name">${esc(p.name)}</h1>
      <p class="lock-hint" id="lock-hint">${blocked ? 'Zu viele Versuche. Warte kurz und versuch es dann nochmal.' : 'Gib deine 4-stellige PIN ein.'}</p>
      <div class="pin-dots" id="pin-dots" aria-hidden="true">${[0, 1, 2, 3].map(i => `<span class="${i < S.pinInput.length ? 'on' : ''}"></span>`).join('')}</div>
      <div class="pinpad" role="group" aria-label="Ziffernblock">
        ${keys.map(k => k === '' ? '<span></span>' : k === 'del'
          ? `<button class="pkey fn" data-action="pin-del" aria-label="Letzte Ziffer löschen">${ICON.back}</button>`
          : `<button class="pkey" data-action="pin-key" data-k="${k}" ${blocked ? 'disabled' : ''}>${k}</button>`).join('')}
      </div>
      <div class="lock-links">
        <button class="btn link" data-action="to-profiles">Anderes Profil wählen</button>
        <button class="btn link muted" data-action="pin-forgot">PIN vergessen?</button>
      </div>
    </section>`;
}

function renderApp() {
  document.body.dataset.screen = 'app';
  const p = S.profile;
  appEl.innerHTML = `
    <header class="topbar">
      <span class="topbar-title">${S.view === 'calendar' ? 'Kalender' : 'Notizen'}</span>
      <button class="avatar-btn" data-action="profile-menu" aria-label="Profil ${esc(p.name)}: Einstellungen und Backup${backupDue() ? ', Backup empfohlen' : ''}">${avatar(p)}${backupDue() ? '<i class="due-dot" aria-hidden="true"></i>' : ''}</button>
    </header>
    ${installHintHTML()}
    <main id="view" class="view view-${S.view}"></main>
    <nav class="tabbar" aria-label="Bereiche">
      <button class="tab" data-action="tab" data-tab="calendar" aria-current="${S.view === 'calendar' ? 'page' : 'false'}">${ICON.cal}<span>Kalender</span></button>
      <button class="tab" data-action="tab" data-tab="notes" aria-current="${S.view === 'notes' ? 'page' : 'false'}">${ICON.list}<span>Notizen</span></button>
    </nav>`;
  renderView();
}

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

function installHintHTML() {
  if (!isIOS() || isStandalone()) return '';
  if (Date.now() - store.get('hk.hintHidden', 0) < 14 * 86400000) return '';
  return `<aside class="install-hint">
    <p><b>Wichtig:</b> Füge die App über <b>Teilen</b> und dann <b>„Zum Home-Bildschirm“</b> hinzu und öffne sie nur von dort. Im Safari-Tab speichert das iPhone deine Daten getrennt und kann sie nach einiger Zeit löschen.</p>
    <button class="btn soft sm" data-action="hide-hint">Verstanden</button>
  </aside>`;
}

function renderView() {
  const el = $('#view');
  if (!el) return;
  const y = window.scrollY;
  el.innerHTML = S.view === 'calendar' ? calendarHTML() : notesHTML();
  window.scrollTo(0, y);
}

/* ---------- Kalender ---------- */

function chip(e) {
  const n = noteById(e.noteId);
  return `<span class="chip ${statusClass(e)}${e.virtual ? ' rep' : ''}" style="--c:${colorOf(n.color)}"><span class="chip-t">${esc(n.title)}</span></span>`;
}

function calendarHTML() {
  const c = S.cursor;
  const today = todayIso();
  let days, title, sub;
  if (S.calMode === 'month') {
    const first = new Date(c.getFullYear(), c.getMonth(), 1);
    const last = new Date(c.getFullYear(), c.getMonth() + 1, 0);
    const start = startOfWeek(first);
    const end = addDays(startOfWeek(last), 6);
    days = [];
    for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
    title = c.toLocaleDateString('de-DE', { month: 'long' });
    sub = String(c.getFullYear());
  } else {
    const s = startOfWeek(c);
    days = [...Array(7)].map((_, i) => addDays(s, i));
    const e = days[6];
    title = `KW ${isoWeek(s)}`;
    sub = `${s.toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })} bis ${e.toLocaleDateString('de-DE', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  }
  const byDate = entriesByDate(days);
  const unit = S.calMode === 'month' ? 'Monat' : 'Woche';
  const head = `
    <div class="cal-head">
      <h1 class="cal-title"><span>${esc(title)}</span><small>${esc(sub)}</small></h1>
      <div class="cal-tools">
        <div class="seg" role="group" aria-label="Ansicht">
          <button data-action="cal-mode" data-mode="month" aria-pressed="${S.calMode === 'month'}">Monat</button>
          <button data-action="cal-mode" data-mode="week" aria-pressed="${S.calMode === 'week'}">Woche</button>
        </div>
        <div class="cal-nav">
          <button class="icon-btn" data-action="cal-prev" aria-label="Vorherige ${unit}">${ICON.left}</button>
          <button class="btn soft sm" data-action="cal-today">Heute</button>
          <button class="icon-btn" data-action="cal-next" aria-label="Nächste ${unit}">${ICON.right}</button>
        </div>
      </div>
    </div>`;

  const label = (ds, list) => {
    const parts = [fmtLong(ds)];
    if (list.length) parts.push(`${list.length} ${list.length === 1 ? 'Notiz' : 'Notizen'}`);
    const od = list.filter(isOverdue).length;
    if (od) parts.push(`${od} überfällig`);
    if (hasDiary(ds)) parts.push('Tagebucheintrag');
    return esc(parts.join(', '));
  };

  let body;
  if (S.calMode === 'month') {
    const wd = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
    body = `
      <div class="month" role="grid" aria-label="${esc(title)} ${esc(sub)}">
        <div class="wdays" role="row">${wd.map(w => `<span role="columnheader">${w}</span>`).join('')}</div>
        <div class="mgrid">${days.map(d => {
          const ds = iso(d);
          const list = byDate.get(ds) || [];
          const more = list.length - 3;
          const cls = ['day', d.getMonth() !== c.getMonth() && 'out', ds === today && 'today', ds === S.selected && 'sel', list.some(isOverdue) && 'has-overdue'].filter(Boolean).join(' ');
          return `<button class="${cls}" data-action="open-day" data-date="${ds}" aria-label="${label(ds, list)}">
            <span class="num">${d.getDate()}${hasDiary(ds) ? '<i class="dot"></i>' : ''}</span>
            <span class="chips">${list.slice(0, 3).map(chip).join('')}${more > 0 ? `<span class="more">+${more}</span>` : ''}</span>
          </button>`;
        }).join('')}</div>
      </div>`;
  } else {
    body = `<div class="week">${days.map(d => {
      const ds = iso(d);
      const list = byDate.get(ds) || [];
      const di = S.diary.get(ds);
      const text = (di?.text || '').trim();
      const cls = ['wrow', ds === today && 'today', ds === S.selected && 'sel'].filter(Boolean).join(' ');
      return `<button class="${cls}" data-action="open-day" data-date="${ds}" aria-label="${label(ds, list)}">
        <span class="wdate"><span class="wd">${d.toLocaleDateString('de-DE', { weekday: 'short' }).replace('.', '')}</span><span class="wn">${d.getDate()}</span></span>
        <span class="wcontent">
          ${list.length ? `<span class="chips wide">${list.map(chip).join('')}</span>` : '<span class="wempty">Nichts eingetragen</span>'}
          ${hasDiary(ds) ? `<span class="wdiary"><i class="dot"></i>${text ? esc(text.slice(0, 90)) + (text.length > 90 ? '…' : '') : 'Tagebuch mit Medien'}</span>` : ''}
        </span>
      </button>`;
    }).join('')}</div>`;
  }

  const legend = `
    <div class="legend" aria-label="Legende">
      <span><span class="chip done" style="--c:var(--accent)"><span class="chip-t">Erledigt</span></span></span>
      <span><span class="chip planned" style="--c:var(--accent)"><span class="chip-t">Geplant</span></span></span>
      <span><span class="chip overdue"><span class="chip-t">Überfällig</span></span></span>
      ${S.notes.some(n => n.recur) ? '<span><span class="chip missed"><span class="chip-t">Verpasst</span></span></span>' : ''}
      <span class="lg-dot"><i class="dot"></i>Tagebuch</span>
    </div>`;

  const hint = S.notes.length === 0
    ? `<p class="cal-hint"><b>So geht's:</b> Tippe auf einen Tag. Dort trägst du ein, was du gemacht hast oder vorhast, und schreibst dein Tagebuch.</p>` : '';

  return head + hint + `<div class="cal-body" id="cal-body">${body}</div>` + legend;
}

/* ---------- Notizen ---------- */

function notesHTML() {
  const open = [...S.entries.filter(e => e.status === 'planned' && noteById(e.noteId)), ...recurringOpen()].sort((a, b) => statusRank(a) - statusRank(b) || a.date.localeCompare(b.date));
  const openList = open.length
    ? `<ul class="olist">${open.map(e => {
        const n = noteById(e.noteId);
        const od = isOverdue(e);
        return `<li class="orow ${od ? 'overdue' : ''}" style="--c:${colorOf(n.color)}">
          <button class="check" data-action="toggle-entry" data-id="${e.id}" aria-label="${esc(n.title)} am ${fmtShort(e.date)} als erledigt markieren">${ICON.check}</button>
          <button class="o-main" data-action="goto-day" data-date="${e.date}">
            <span class="o-title"><i class="sw"></i>${esc(n.title)}${e.virtual ? `<span class="rep-ic" title="Wiederkehrend">${ICON_REPEAT}<span class="sr">wiederkehrend</span></span>` : ''}</span>
            <span class="o-date">${od ? 'Überfällig seit' : 'Geplant für'} ${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}</span>
          </button>
        </li>`;
      }).join('')}</ul>`
    : '<p class="empty">Nichts offen. Wenn du eine Notiz als „geplant“ einträgst, erscheint sie hier, bis du sie abhakst.</p>';

  const list = S.notes.length
    ? `<div class="nlist">${S.notes.map(noteCard).join('')}</div>`
    : `<div class="empty-card"><p class="empty-title">Noch keine Notizen</p><p>Leg eine Notiz an, zum Beispiel „Bettwäsche gewechselt“. Danach trägst du die Tage ein, an denen du es gemacht hast. Jeder Tag erscheint im Kalender.</p><button class="btn primary" data-action="new-note">${ICON.plus}Erste Notiz anlegen</button></div>`;

  return `
    <section class="sec">
      <div class="sec-head"><h2>Offen</h2>${open.length ? `<span class="count">${open.length}</span>` : ''}</div>
      ${openList}
    </section>
    <section class="sec">
      <div class="sec-head"><h2>Deine Notizen</h2>${S.notes.length ? `<button class="btn primary sm" data-action="new-note">${ICON.plus}Neue Notiz</button>` : ''}</div>
      ${list}
    </section>`;
}

function noteCard(n) {
  const es = S.entries.filter(e => e.noteId === n.id).sort((a, b) => b.date.localeCompare(a.date));
  const done = es.filter(e => e.status === 'done');
  const planned = es.length - done.length;
  const overdue = es.filter(isOverdue).length;
  const isOpen = S.openNote === n.id;
  const metaParts = [done[0] ? `Zuletzt am ${fmtShort(done[0].date)}` : 'Noch nie erledigt'];
  if (planned) metaParts.push(`${planned} geplant`);
  const nextV = n.recur ? recurringOpen().filter(v => v.noteId === n.id && !isOverdue(v))[0] : null;
  const overdueV = n.recur || n.recurPast?.length ? recurringOpen().filter(v => v.noteId === n.id && isOverdue(v)).length : 0;
  const def = todayIso();
  return `
    <article class="note ${isOpen ? 'open' : ''}" style="--c:${colorOf(n.color)}">
      <button class="note-head" data-action="toggle-note" data-id="${n.id}" aria-expanded="${isOpen}">
        <i class="sw lg"></i>
        <span class="n-text"><span class="n-title">${esc(n.title)}</span><span class="n-meta">${esc(metaParts.join(', '))}</span>${n.recur ? `<span class="n-rep">${ICON_REPEAT}${esc(recurText(n.recur))}</span>` : ''}</span>
        ${overdue + overdueV ? `<span class="badge-od">${overdue + overdueV} überfällig</span>` : ''}
        <span class="chev">${ICON.down}</span>
      </button>
      ${isOpen ? `
      <div class="note-body">
        <form class="add-date" data-submit="add-date" data-id="${n.id}" novalidate>
          <label class="field"><span>Datum</span><input type="date" name="date" value="${def}" required></label>
          <fieldset class="seg" aria-label="Status">
            <label><input type="radio" name="status" value="done" checked><span>Erledigt</span></label>
            <label><input type="radio" name="status" value="planned"><span>Geplant</span></label>
          </fieldset>
          <button class="btn primary">Datum hinzufügen</button>
        </form>
        ${n.recur ? `<p class="next-occ">${ICON_REPEAT}<span>${esc(recurText(n.recur))}. ${nextV ? `Nächster Termin: <button class="link-inline" data-action="goto-day" data-date="${nextV.date}">${fmt(nextV.date, { weekday: 'short' })} ${fmtShort(nextV.date)}</button>` : 'Keine weiteren Termine.'}</span></p>` : ''}
        <ul class="dlist">${es.length ? es.map(e => `
          <li class="drow ${statusClass(e)}">
            <button class="check ${e.status === 'done' ? 'on' : ''}" data-action="toggle-entry" data-id="${e.id}" aria-label="${e.status === 'done' ? 'Als geplant markieren' : 'Als erledigt markieren'}">${ICON.check}</button>
            <button class="d-date" data-action="goto-day" data-date="${e.date}">${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}</button>
            <span class="tag">${statusLabel(e)}</span>
            <button class="icon-btn sm" data-action="delete-entry" data-id="${e.id}" aria-label="Datum ${fmtShort(e.date)} löschen">${ICON.x}</button>
          </li>`).join('') : `<li class="empty">${n.recur ? 'Noch nichts abgehakt. Die wiederkehrenden Termine stehen im Kalender, dort hakst du sie ab.' : 'Noch keine Daten. Trag oben ein, wann du das gemacht hast oder machen willst.'}</li>`}
        </ul>
        <div class="note-actions">
          <button class="btn ghost sm" data-action="edit-note" data-id="${n.id}">Bearbeiten</button>
          <button class="btn danger sm" data-action="delete-note" data-id="${n.id}">Notiz löschen</button>
        </div>
      </div>` : ''}
    </article>`;
}

/* ---------- Tagesansicht ---------- */

function relLabel(ds) {
  const t = todayIso();
  if (ds === t) return 'Heute';
  if (ds === iso(addDays(new Date(), -1))) return 'Gestern';
  if (ds === iso(addDays(new Date(), 1))) return 'Morgen';
  return String(parse(ds).getFullYear());
}

async function openDay(ds) {
  if (S.rec) stopRec();
  S.selected = ds;
  S.addStatus = ds <= todayIso() ? 'done' : 'planned';
  S.dayMedia = await DB.mediaFor(S.profile.id, ds);
  const di = S.diary.get(ds);
  if (di && (di.mediaCount || 0) !== S.dayMedia.length) {
    di.mediaCount = S.dayMedia.length;
    await DB.put('diary', di);
  }
  sheetLayer.innerHTML = `
    <div class="backdrop" data-action="close-sheet"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div class="grabber" aria-hidden="true"></div>
      <header class="sheet-head">
        <div><p class="sheet-sub">${relLabel(ds)}</p><h2 id="sheet-title">${esc(fmtLong(ds))}</h2></div>
        <button class="icon-btn" data-action="close-sheet" aria-label="Tag schließen">${ICON.x}</button>
      </header>
      <div class="sheet-body">
        <section class="ssec">
          <h3>Notizen</h3>
          <div id="day-tasks"></div>
        </section>
        <section class="ssec">
          <h3>Tagebuch</h3>
          <label class="sr" for="diary-text">Tagebucheintrag</label>
          <textarea id="diary-text" rows="5" placeholder="Was war heute los?">${esc(di?.text || '')}</textarea>
          <p class="saved" id="saved-ind" aria-live="polite"></p>
          <div id="media-area"></div>
        </section>
      </div>
    </div>`;
  sheetLayer.hidden = false;
  document.body.classList.add('sheet-open');
  renderDayTasks();
  renderMedia();
  renderView();
  requestAnimationFrame(() => sheetLayer.classList.add('in'));
  $('.sheet-head .icon-btn', sheetLayer).focus({ preventScroll: true });
}

function renderDayTasks() {
  const el = $('#day-tasks');
  if (!el) return;
  const ds = S.selected;
  const list = entriesForDay(ds).sort((a, b) => noteById(a.noteId).title.localeCompare(noteById(b.noteId).title, 'de'));
  const quick = S.notes.filter(n => !list.some(e => e.noteId === n.id));
  el.innerHTML = `
    ${list.length ? `<ul class="dlist">${list.map(e => {
      const n = noteById(e.noteId);
      return `<li class="drow ${statusClass(e)}" style="--c:${colorOf(n.color)}">
        <button class="check ${e.status === 'done' ? 'on' : ''}" data-action="toggle-entry" data-id="${e.id}" aria-label="${esc(n.title)}: ${e.status === 'done' ? 'als geplant markieren' : 'als erledigt markieren'}">${ICON.check}</button>
        <span class="d-title"><i class="sw"></i>${esc(n.title)}${e.virtual ? `<span class="rep-ic" title="Wiederkehrend">${ICON_REPEAT}<span class="sr">wiederkehrend</span></span>` : ''}</span>
        <span class="tag">${statusLabel(e)}</span>
        <button class="icon-btn sm" data-action="delete-entry" data-id="${e.id}" aria-label="${e.virtual ? `${esc(n.title)}: diesen Termin überspringen` : `${esc(n.title)} von diesem Tag entfernen`}">${ICON.x}</button>
      </li>`;
    }).join('')}</ul>` : '<p class="empty">Für diesen Tag ist noch keine Notiz eingetragen.</p>'}
    <div class="add-box">
      <div class="add-row">
        <span class="add-label">Eintragen als</span>
        <div class="seg sm" role="group" aria-label="Status für neue Einträge">
          <button data-action="add-status" data-s="done" aria-pressed="${S.addStatus === 'done'}">Erledigt</button>
          <button data-action="add-status" data-s="planned" aria-pressed="${S.addStatus === 'planned'}">Geplant</button>
        </div>
      </div>
      ${quick.length ? `<div class="quick">${quick.map(n => `<button class="qchip" data-action="quick-add" data-id="${n.id}" style="--c:${colorOf(n.color)}">${ICON.plus}${esc(n.title)}</button>`).join('')}</div>` : ''}
      <form class="inline-new" data-submit="day-new-note" novalidate>
        <label class="sr" for="day-new-title">Neue Notiz</label>
        <input id="day-new-title" name="title" maxlength="60" autocomplete="off" placeholder="${S.notes.length ? 'Oder neue Notiz …' : 'z. B. Wäsche gemacht'}">
        <button class="btn primary">Eintragen</button>
      </form>
    </div>`;
}

function renderMedia() {
  const el = $('#media-area');
  if (!el) return;
  S.urls.forEach(u => URL.revokeObjectURL(u));
  S.urls = [];
  const url = b => { const u = URL.createObjectURL(b); S.urls.push(u); return u; };
  const photos = S.dayMedia.filter(m => m.type === 'photo').sort((a, b) => a.createdAt - b.createdAt);
  const memos = S.dayMedia.filter(m => m.type === 'audio').sort((a, b) => a.createdAt - b.createdAt);
  const recording = S.rec && S.rec.date === S.selected;
  el.innerHTML = `
    ${photos.length ? `<div class="photos">${photos.map((m, i) => `
      <button class="photo" data-action="view-photo" data-id="${m.id}" aria-label="Foto ${i + 1} öffnen"><img src="${url(m.blob)}" alt="" loading="lazy"></button>`).join('')}</div>` : ''}
    ${memos.length ? `<ul class="memos">${memos.map((m, i) => `
      <li class="memo"><span class="memo-label">${ICON.mic}Sprachmemo ${i + 1}<small>${fmtDur(m.duration || 0)}</small></span>
        <audio controls preload="metadata" src="${url(m.blob)}"></audio>
        <button class="icon-btn sm" data-action="delete-media" data-id="${m.id}" aria-label="Sprachmemo ${i + 1} löschen">${ICON.x}</button>
      </li>`).join('')}</ul>` : ''}
    ${recording ? `
      <div class="recbar" role="status">
        <span class="rec-dot" aria-hidden="true"></span>
        <span class="rec-time" id="rec-time">0:00</span><span class="rec-max">von ${fmtDur(MAX_REC_SECONDS)}</span>
        <button class="btn danger sm" data-action="rec-stop">Aufnahme beenden</button>
      </div>` : `
      <div class="media-actions">
        <button class="btn soft" data-action="add-photo">${ICON.camera}Foto hinzufügen</button>
        <button class="btn soft" data-action="rec-start">${ICON.mic}Sprachmemo aufnehmen</button>
      </div>`}`;
}

function closeSheet() {
  if (sheetLayer.hidden) return;
  flushDiary();
  if (S.rec) stopRec();
  sheetLayer.classList.remove('in');
  document.body.classList.remove('sheet-open');
  const done = () => {
    sheetLayer.hidden = true;
    sheetLayer.innerHTML = '';
    S.urls.forEach(u => URL.revokeObjectURL(u));
    S.urls = [];
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 220);
  const ds = S.selected;
  S.selected = null;
  renderView();
  const target = ds && document.querySelector(`[data-date="${ds}"]`);
  if (target) target.focus({ preventScroll: true });
}

/* ---------- Tagebuch speichern ---------- */

let diaryTimer = null;

function diaryRecord(ds) {
  return S.diary.get(ds) || { id: `${S.profile.id}|${ds}`, profileId: S.profile.id, date: ds, text: '', mediaCount: 0, updatedAt: Date.now() };
}

async function saveDiaryText(ds, text) {
  const rec = { ...diaryRecord(ds), text, updatedAt: Date.now() };
  S.diary.set(ds, rec);
  await DB.put('diary', rec);
  const ind = $('#saved-ind');
  if (ind && S.selected === ds) ind.innerHTML = `${ICON.check}Gespeichert`;
  renderView();
}

function flushDiary() {
  if (!diaryTimer) return;
  clearTimeout(diaryTimer);
  diaryTimer = null;
  const ta = $('#diary-text');
  if (ta && S.selected) saveDiaryText(S.selected, ta.value);
}

document.addEventListener('input', e => {
  if (e.target.id !== 'diary-text') return;
  const ds = S.selected;
  const ind = $('#saved-ind');
  if (ind) ind.textContent = 'Wird gespeichert …';
  clearTimeout(diaryTimer);
  diaryTimer = setTimeout(() => { diaryTimer = null; saveDiaryText(ds, e.target.value); }, 500);
});

async function changeMediaCount(ds, delta) {
  const rec = diaryRecord(ds);
  const ta = $('#diary-text');
  const text = ta && S.selected === ds ? ta.value : rec.text;
  const next = { ...rec, text, mediaCount: Math.max(0, (rec.mediaCount || 0) + delta), updatedAt: Date.now() };
  S.diary.set(ds, next);
  await DB.put('diary', next);
}

/* ---------- Medien ---------- */

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const u = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(u); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(u); reject(new Error('Bild')); };
    img.src = u;
  });
}

async function compressImage(file) {
  let src;
  try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { src = await loadImage(file); }
  const w0 = src.width, h0 = src.height;
  const sc = Math.min(1, 1600 / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * sc);
  c.height = Math.round(h0 * sc);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Bild'))), 'image/jpeg', 0.82));
}

async function addMedia(ds, type, blob, duration = 0) {
  const m = { id: uid(), profileId: S.profile.id, date: ds, type, blob, mime: blob.type, duration, createdAt: Date.now() };
  await DB.put('media', m);
  await changeMediaCount(ds, 1);
  if (S.selected === ds) { S.dayMedia.push(m); renderMedia(); }
  renderView();
}

async function handlePhotos(files) {
  const ds = S.selected;
  if (!ds || !files.length) return;
  let failed = 0;
  for (const f of files) {
    let blob;
    try { blob = await compressImage(f); } catch { failed++; continue; }
    try { await addMedia(ds, 'photo', blob); } catch (err) { toast(saveErrorText(err, 'Das Foto')); return; }
  }
  if (failed) toast(`${failed} ${failed === 1 ? 'Foto konnte' : 'Fotos konnten'} nicht gelesen werden. Versuch es mit einem JPEG- oder PNG-Bild.`);
}

async function startRec() {
  if (S.rec || S.recStarting) return;
  S.recStarting = true;
  try { await startRecInner(); } finally { S.recStarting = false; }
}

async function startRecInner() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    toast('Sprachmemos funktionieren hier nicht. Die App braucht dafür eine sichere Verbindung (HTTPS) und einen aktuellen Browser.');
    return;
  }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch {
    toast('Kein Zugriff aufs Mikrofon. Erlaube den Zugriff in den Einstellungen und versuch es nochmal.');
    return;
  }
  const types = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
  const mime = types.find(t => MediaRecorder.isTypeSupported?.(t));
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  const date = S.selected;
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  mr.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
  mr.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    const rec = S.rec;
    clearInterval(rec?.timer);
    const duration = rec ? (Date.now() - rec.start) / 1000 : 0;
    S.rec = null;
    const blob = new Blob(chunks, { type: mr.mimeType || mime || 'audio/mp4' });
    try {
      if (blob.size) { await addMedia(date, 'audio', blob, duration); toast('Sprachmemo gespeichert'); } else renderMedia();
    } catch (err) {
      toast(saveErrorText(err, 'Das Sprachmemo'));
      renderMedia();
    }
    resolveDone();
  };
  mr.start(1000);
  S.rec = { mr, start: Date.now(), date, done, timer: setInterval(tickRec, 250) };
  renderMedia();
}

function tickRec() {
  if (!S.rec) return;
  const sec = (Date.now() - S.rec.start) / 1000;
  const t = $('#rec-time');
  if (t) t.textContent = fmtDur(sec);
  if (sec >= MAX_REC_SECONDS) { stopRec(); toast('Die Aufnahme wurde nach 5 Minuten automatisch beendet und gespeichert.'); }
}

function stopRec() {
  if (!S.rec) return Promise.resolve();
  const { done, mr } = S.rec;
  if (mr.state !== 'inactive') mr.stop();
  return done;
}

function saveErrorText(err, what) {
  if (err && err.name === 'QuotaExceededError') return `${what} konnte nicht gespeichert werden: Der Speicher ist voll. Lösche alte Fotos oder Sprachmemos und versuch es nochmal.`;
  return `${what} konnte nicht gespeichert werden. Versuch es nochmal.`;
}

function viewPhoto(id) {
  const m = S.dayMedia.find(x => x.id === id);
  if (!m) return;
  const u = URL.createObjectURL(m.blob);
  openModal(`
    <div class="lightbox">
      <img src="${u}" alt="Foto vom ${esc(fmtLong(m.date))}">
      <div class="lb-actions">
        <button class="btn danger" data-action="delete-media" data-id="${m.id}">Foto löschen</button>
        <button class="btn soft" data-action="close-modal">Schließen</button>
      </div>
    </div>`, { wide: true, onClose: () => URL.revokeObjectURL(u) });
}

async function deleteMedia(id) {
  const m = S.dayMedia.find(x => x.id === id);
  if (!m) return;
  const ok = await confirmDialog({
    title: m.type === 'photo' ? 'Foto löschen?' : 'Sprachmemo löschen?',
    text: m.type === 'photo' ? 'Das Foto wird aus dem Tagebuch dieses Tages entfernt.' : 'Das Sprachmemo wird aus dem Tagebuch dieses Tages entfernt.',
    ok: m.type === 'photo' ? 'Foto löschen' : 'Sprachmemo löschen',
  });
  if (!ok) return;
  await DB.del('media', id);
  await changeMediaCount(m.date, -1);
  S.dayMedia = S.dayMedia.filter(x => x.id !== id);
  renderMedia();
  renderView();
  toast(m.type === 'photo' ? 'Foto gelöscht' : 'Sprachmemo gelöscht', async () => {
    await DB.put('media', m);
    await changeMediaCount(m.date, 1);
    if (S.selected === m.date) { S.dayMedia.push(m); renderMedia(); }
    renderView();
  });
}

/* ---------- Notizen & Einträge ändern ---------- */

async function createNote(title, color, recur = null) {
  const n = { id: uid(), profileId: S.profile.id, title: title.trim(), color: color || nextColor(), recur, createdAt: Date.now() };
  await DB.put('notes', n);
  S.notes.push(n);
  S.notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
  return n;
}

async function addEntry(noteId, date, status) {
  if (S.entries.some(e => e.noteId === noteId && e.date === date)) {
    toast(`„${noteById(noteId).title}“ ist am ${fmtShort(date)} schon eingetragen.`);
    return null;
  }
  const e = { id: uid(), profileId: S.profile.id, noteId, date, status, createdAt: Date.now() };
  await DB.put('entries', e);
  S.entries.push(e);
  if (status === 'done') await offerResolvePlanned(e);
  return e;
}

// Wird etwas später erledigt als geplant, fragen, ob der offene Termin damit erledigt ist.
async function offerResolvePlanned(doneEntry) {
  const n = noteById(doneEntry.noteId);
  const real = S.entries.filter(x => x.noteId === doneEntry.noteId && x.status === 'planned' && x.date < doneEntry.date && isOverdue(x));
  const virt = recurringOpen().filter(v => v.noteId === doneEntry.noteId && isOverdue(v) && v.date < doneEntry.date);
  const open = [...real, ...virt].sort((a, b) => a.date.localeCompare(b.date));
  if (!open.length) return;
  const dates = open.map(x => `${fmt(x.date, { weekday: 'short' })} ${fmtShort(x.date)}`).join(', ');
  const ok = await confirmDialog({
    title: 'Geplanten Termin damit erledigt?',
    text: `„${n.title}“ war für ${dates} geplant. Wenn das mit dem ${fmtShort(doneEntry.date)} erledigt ist, entferne ich den offenen Termin. Sonst bleibt er als überfällig stehen.`,
    ok: open.length === 1 ? 'Ja, Termin ist erledigt' : 'Ja, Termine sind erledigt',
    cancel: 'Nein, offen lassen',
    danger: false,
  });
  if (!ok) return;
  await DB.bulk('entries', { del: real.map(x => x.id) });
  S.entries = S.entries.filter(x => !real.includes(x));
  if (virt.length) {
    for (const v of virt) { const r = ruleFor(n, v.date); r.skips = [...(r.skips || []), v.date]; }
    await DB.put('notes', n);
  }
  refreshAll();
  toast(open.length === 1 ? 'Offener Termin entfernt' : `${open.length} offene Termine entfernt`, async () => {
    await DB.bulk('entries', { put: real });
    S.entries.push(...real);
    if (virt.length) {
      for (const v of virt) { const r = ruleFor(n, v.date); r.skips = (r.skips || []).filter(x => x !== v.date); }
      await DB.put('notes', n);
    }
    refreshAll();
  });
}

function refreshAll() {
  renderView();
  renderDayTasks();
}

const busyEntries = new Set();
async function toggleEntry(id) {
  if (busyEntries.has(id)) return; // Doppeltippen nicht doppelt speichern
  busyEntries.add(id);
  try { await toggleEntryInner(id); } finally { busyEntries.delete(id); }
}

async function toggleEntryInner(id) {
  if (id.startsWith('v|')) {
    const [, noteId, date] = id.split('|');
    await addEntry(noteId, date, 'done');
    refreshAll();
    return;
  }
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  e.status = e.status === 'done' ? 'planned' : 'done';
  await DB.put('entries', e);
  refreshAll();
  if (e.status === 'done') await offerResolvePlanned(e);
}

async function skipOccurrence(id) {
  const [, noteId, date] = id.split('|');
  const n = noteById(noteId);
  const ok = await confirmDialog({
    title: `Termin am ${fmtShort(date)} überspringen?`,
    text: `„${n.title}“ fällt an diesem Tag aus. Die anderen Termine der Wiederholung bleiben.`,
    ok: 'Termin überspringen',
  });
  if (!ok) return;
  const rule = ruleFor(n, date);
  rule.skips = [...(rule.skips || []), date];
  await DB.put('notes', n);
  refreshAll();
  toast(`Termin am ${fmtShort(date)} übersprungen`, async () => {
    rule.skips = rule.skips.filter(x => x !== date);
    await DB.put('notes', n);
    refreshAll();
  });
}

async function deleteEntry(id) {
  if (id.startsWith('v|')) return skipOccurrence(id);
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  const ok = await confirmDialog({
    title: `${noteById(e.noteId).title} am ${fmtShort(e.date)} entfernen?`,
    text: occursNote(noteById(e.noteId), e.date)
      ? 'Der Eintrag wird entfernt. Weil die Notiz sich wiederholt, steht an diesem Tag danach wieder der geplante Termin.'
      : 'Der Eintrag verschwindet aus dem Kalender und aus der Notiz. Die Notiz selbst bleibt erhalten.',
    ok: 'Eintrag entfernen',
  });
  if (!ok) return;
  await DB.del('entries', id);
  S.entries = S.entries.filter(x => x.id !== id);
  refreshAll();
  toast(`${noteById(e.noteId).title} am ${fmtShort(e.date)} entfernt`, async () => {
    await DB.put('entries', e);
    S.entries.push(e);
    refreshAll();
  });
}

function noteForm(n) {
  const sel = n?.color || nextColor();
  return `
    <label class="field"><span>Name</span><input name="title" maxlength="60" required autocomplete="off" value="${esc(n?.title || '')}" placeholder="z. B. Bettwäsche gewechselt"></label>
    <fieldset class="field"><legend>Farbe</legend>${swatches(sel)}</fieldset>
    ${recurFields(n?.recur)}
    ${n ? '' : `
    <fieldset class="field opt first-date">
      <legend>Erstes Datum (optional)</legend>
      <div class="row">
        <input type="date" name="date" aria-label="Datum">
        <div class="seg sm">
          <label><input type="radio" name="status" value="done" checked><span>Erledigt</span></label>
          <label><input type="radio" name="status" value="planned"><span>Geplant</span></label>
        </div>
      </div>
    </fieldset>`}`;
}

function recurFields(r) {
  const freq = r?.freq || '';
  const start = r?.anchor || r?.start || todayIso();
  const days = r?.days || [wdIdx(new Date())];
  return `
    <fieldset class="field opt recur" data-freq="${freq}">
      <legend>Wiederholen</legend>
      <div class="row">
        <select name="freq" aria-label="Wie oft">
          <option value="" ${freq === '' ? 'selected' : ''}>Nicht wiederholen</option>
          <option value="daily" ${freq === 'daily' ? 'selected' : ''}>Nach Tagen</option>
          <option value="weekly" ${freq === 'weekly' ? 'selected' : ''}>An Wochentagen</option>
          <option value="monthly" ${freq === 'monthly' ? 'selected' : ''}>Jeden Monat am selben Tag</option>
        </select>
        <select name="interval" class="r-more" aria-label="Abstand">${[1, 2, 3, 4].map(i => `<option value="${i}" ${(r?.interval || 1) === i ? 'selected' : ''}>${intervalLabel(freq || 'weekly', i)}</option>`).join('')}</select>
      </div>
      <div class="r-days r-weekly" role="group" aria-label="Wochentage">${WD.map((w, i) => `<label class="dchk"><input type="checkbox" name="rday" value="${i}" ${days.includes(i) ? 'checked' : ''}><span>${w}</span></label>`).join('')}</div>
      <div class="row r-more">
        <label class="field"><span>Ab</span><input type="date" name="rstart" value="${start}"></label>
        <label class="field"><span>Bis (optional)</span><input type="date" name="runtil" value="${r?.until || ''}"></label>
      </div>
      <p class="help r-more">Die Termine erscheinen im Kalender als geplant. Dort hakst du sie ab oder überspringst einzelne.</p>
    </fieldset>`;
}

function intervalLabel(freq, i) {
  const u = { daily: ['Jeden Tag', 'Tage'], weekly: ['Jede Woche', 'Wochen'], monthly: ['Jeden Monat', 'Monate'] }[freq];
  return i === 1 ? u[0] : `Alle ${i} ${u[1]}`;
}

function readRecur(fd) {
  const freq = fd.get('freq');
  if (!freq) return null;
  const start = fd.get('rstart') || todayIso();
  let days = fd.getAll('rday').map(Number);
  if (freq === 'weekly' && !days.length) days = [wdIdx(parse(start))];
  return { freq, interval: Number(fd.get('interval')) || 1, days, start, anchor: start, until: fd.get('runtil') || null, skips: [] };
}

function recurError(fd) {
  const freq = fd.get('freq');
  if (!freq) return '';
  if (freq === 'weekly' && !fd.getAll('rday').length) return 'Wähle mindestens einen Wochentag.';
  const st = fd.get('rstart'), un = fd.get('runtil');
  if (un && st && un < st) return 'Das Enddatum liegt vor dem Startdatum.';
  return '';
}

const recurKey = r => r && JSON.stringify([r.freq, r.interval, r.freq === 'weekly' ? [...r.days].sort() : [], r.anchor || r.start, r.until || null]);
const sameRecur = (a, b) => recurKey(a) === recurKey(b);

document.addEventListener('change', e => {
  const fs = e.target.closest('.recur');
  if (!fs) return;
  if (e.target.name === 'freq') {
    fs.dataset.freq = e.target.value;
    const sel = fs.querySelector('[name=interval]');
    [...sel.options].forEach((o, i) => { o.textContent = intervalLabel(e.target.value || 'weekly', i + 1); });
  }
});

function swatches(sel) {
  return `<div class="swatches">${COLORS.map(([k, hex, name]) => `
    <label class="swatch" title="${name}"><input type="radio" name="color" value="${k}" ${k === sel ? 'checked' : ''}><span style="--c:${hex}"></span><span class="sr">${name}</span></label>`).join('')}</div>`;
}

async function newNoteDialog() {
  const fd = await formDialog({ title: 'Neue Notiz', body: noteForm(null), ok: 'Notiz anlegen', validate: recurError });
  if (!fd) return;
  const title = fd.get('title').trim();
  if (!title) return;
  if (S.notes.some(n => n.title.toLowerCase() === title.toLowerCase())) { toast(`Es gibt schon eine Notiz „${title}“.`); return; }
  const n = await createNote(title, fd.get('color'), readRecur(fd));
  const date = fd.get('date');
  if (date) await addEntry(n.id, date, fd.get('status') || 'done');
  S.openNote = n.id;
  renderView();
  toast(`Notiz „${n.title}“ angelegt`);
}

async function editNoteDialog(id) {
  const n = noteById(id);
  const fd = await formDialog({ title: 'Notiz bearbeiten', body: noteForm(n), ok: 'Änderungen speichern', validate: recurError });
  if (!fd) return;
  const title = fd.get('title').trim();
  if (!title) return;
  if (S.notes.some(x => x.id !== id && x.title.toLowerCase() === title.toLowerCase())) { toast(`Es gibt schon eine Notiz „${title}“.`); return; }
  n.title = title;
  n.color = fd.get('color') || n.color;
  const r = readRecur(fd);
  if (!sameRecur(r, n.recur)) {
    // Eine geänderte Regel gilt erst ab heute. Der alte Abschnitt bleibt für die Vergangenheit stehen,
    // damit verpasste, überfällige und erledigte Termine erhalten bleiben.
    const today = todayIso();
    const old = n.recur;
    if (old && old.start < today) {
      const until = iso(addDays(parse(today), -1));
      n.recurPast = [...(n.recurPast || []), { ...old, until: old.until && old.until < until ? old.until : until }];
    }
    if (r && old && r.start < today) r.start = today;
    if (r && old) r.skips = (old.skips || []).filter(d => d >= r.start);
    n.recur = r;
  }
  await DB.put('notes', n);
  S.notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
  renderView();
  toast('Änderungen gespeichert');
}

async function deleteNote(id) {
  const n = noteById(id);
  const es = S.entries.filter(e => e.noteId === id);
  const ok = await confirmDialog({
    title: `„${n.title}“ löschen?`,
    text: es.length ? `Die Notiz und alle ${es.length} eingetragenen ${es.length === 1 ? 'Datum' : 'Daten'} verschwinden aus dem Kalender${n.recur ? ', ebenso die wiederkehrenden Termine' : ''}.` : n.recur ? 'Die Notiz und ihre wiederkehrenden Termine verschwinden aus dem Kalender.' : 'Die Notiz wird gelöscht.',
    ok: 'Notiz löschen',
  });
  if (!ok) return;
  await DB.del('notes', id);
  await DB.bulk('entries', { del: es.map(e => e.id) });
  S.notes = S.notes.filter(x => x.id !== id);
  S.entries = S.entries.filter(e => e.noteId !== id);
  if (S.openNote === id) S.openNote = null;
  renderView();
  toast(`„${n.title}“ gelöscht`, async () => {
    await DB.put('notes', n);
    await DB.bulk('entries', { put: es });
    S.notes.push(n);
    S.notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
    S.entries.push(...es);
    renderView();
  });
}

/* ---------- Profile ---------- */

function profileForm(p) {
  return `
    <label class="field"><span>Name</span><input name="name" maxlength="30" required autocomplete="off" value="${esc(p?.name || '')}" placeholder="z. B. Felix"></label>
    <fieldset class="field"><legend>Farbe</legend>${swatches(p?.color || COLORS[S.profiles.length % COLORS.length][0])}</fieldset>
    ${p ? '' : `
    <fieldset class="field opt">
      <legend>PIN (optional)</legend>
      <p class="help">Mit PIN lässt sich dein Profil in der App nur mit dieser PIN öffnen. Leer lassen, wenn du keine willst.</p>
      <div class="row">
        <input name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="4 Ziffern" aria-label="PIN">
        <input name="pin2" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="Wiederholen" aria-label="PIN wiederholen">
      </div>
    </fieldset>`}`;
}

function pinError(pin, pin2) {
  if (!/^\d{4}$/.test(pin)) return 'Die PIN muss aus genau 4 Ziffern bestehen.';
  if (pin !== pin2) return 'Die beiden PINs stimmen nicht überein.';
  return '';
}

async function newProfileDialog() {
  const fd = await formDialog({
    title: 'Neues Profil', body: profileForm(null), ok: 'Profil anlegen',
    validate: f => {
      if (!f.get('name').trim()) return 'Gib einen Namen ein.';
      const pin = f.get('pin'), pin2 = f.get('pin2');
      if (pin || pin2) return pinError(pin, pin2);
      return '';
    },
  });
  if (!fd) return;
  const p = { id: uid(), name: fd.get('name').trim(), color: fd.get('color'), pin: null, createdAt: Date.now() };
  if (fd.get('pin')) p.pin = await makePin(fd.get('pin'));
  await DB.put('profiles', p);
  await loadProfiles();
  await enterProfile(p);
}

async function pickProfile(id) {
  const p = S.profiles.find(x => x.id === id);
  if (!p) return;
  if (p.pin) { S.lockTarget = p; S.pinInput = ''; S.screen = 'lock'; render(); return; }
  await enterProfile(p);
}

async function enterProfile(p) {
  S.profile = p;
  S.lockTarget = null;
  S.pinInput = '';
  hideToast();
  store.set('hk.lastProfile', p.id);
  await loadProfileData();
  S.screen = 'app';
  render();
}

async function pinKey(k) {
  const pid = S.lockTarget.id;
  if (Date.now() < pinState(pid).until || S.pinInput.length >= 4) return;
  S.pinInput += k;
  updatePinDots();
  if (S.pinInput.length < 4) return;
  let ok = false;
  try { ok = await checkPin(S.lockTarget, S.pinInput); } catch {
    S.pinInput = '';
    updatePinDots();
    $('#lock-hint').textContent = 'Die PIN kann hier nicht geprüft werden. Öffne die App über ihre sichere Adresse (HTTPS) oder diesen Computer.';
    return;
  }
  if (ok) { setPinState(pid, { fails: 0, until: 0 }); await enterProfile(S.lockTarget); return; }
  const st = pinState(pid);
  st.fails++;
  S.pinInput = '';
  const dots = $('#pin-dots');
  dots.classList.remove('shake');
  void dots.offsetWidth;
  dots.classList.add('shake');
  updatePinDots();
  if (st.fails >= 5) {
    setPinState(pid, { fails: 0, until: Date.now() + 30000 });
    renderLock();
    setTimeout(() => { if (S.screen === 'lock') renderLock(); }, 30000);
  } else {
    setPinState(pid, st);
    $('#lock-hint').textContent = 'Falsche PIN. Versuch es nochmal.';
  }
}

function pinState(pid) { return store.get(`hk.pin.${pid}`, { fails: 0, until: 0 }); }
function setPinState(pid, st) { store.set(`hk.pin.${pid}`, st); }

function updatePinDots() {
  const dots = $('#pin-dots');
  if (dots) [...dots.children].forEach((d, i) => d.classList.toggle('on', i < S.pinInput.length));
}

async function lockNow() {
  if (!S.profile?.pin) return;
  await stopRec();
  closeSheet();
  closeModal();
  S.lockTarget = S.profile;
  S.profile = null;
  S.pinInput = '';
  S.screen = 'lock';
  hideToast();
  render();
}

function profileMenu() {
  const p = S.profile;
  openModal(`
    <div class="menu">
      <div class="menu-head">${avatar(p, 'lg')}<div><p class="menu-name">${esc(p.name)}</p><p class="menu-sub">${p.pin ? 'Mit PIN geschützt' : 'Ohne PIN'}</p></div></div>
      <div class="menu-group">
        <button class="mitem" data-action="switch-profile">Profil wechseln</button>
        ${p.pin ? '<button class="mitem" data-action="lock-now">Jetzt sperren</button>' : ''}
      </div>
      <div class="menu-group">
        <button class="mitem" data-action="edit-profile">Name und Farbe ändern</button>
        <button class="mitem" data-action="pin-set">${p.pin ? 'PIN ändern' : 'PIN festlegen'}</button>
        ${p.pin ? '<button class="mitem" data-action="pin-remove">PIN entfernen</button>' : ''}
      </div>
      <div class="menu-group">
        <button class="mitem" data-action="cloud"><span>Online-Sicherung<small class="msub ${cloudState().error ? 'err' : ''}">${esc(cloudStatusText())}</small></span>${!cloudState().on || cloudState().warn ? '<span class="due">Empfohlen</span>' : ''}</button>
      </div>
      <div class="menu-group">
        <button class="mitem" data-action="export">Backup als Datei speichern</button>
        <button class="mitem" data-action="import">Backup-Datei wiederherstellen</button>
        <p class="help">${cloudState().on ? 'Zusätzlich zur Online-Sicherung kannst du eine Datei speichern, zum Beispiel in iCloud Drive.' : `${p.lastBackupAt ? `Letztes Backup am ${new Date(p.lastBackupAt).toLocaleDateString('de-DE')}.` : 'Noch kein Backup gespeichert.'} Ohne Online-Sicherung liegen deine Daten nur auf diesem Gerät. Speichere dann etwa einmal im Monat ein Backup.`}</p>
      </div>
      <div class="menu-group">
        <button class="mitem danger" data-action="delete-profile">Profil löschen</button>
      </div>
      <button class="btn soft wide" data-action="close-modal">Schließen</button>
    </div>`);
}

async function requireCurrentPin() {
  const p = S.profile;
  if (!p.pin) return true;
  const fd = await formDialog({
    title: 'Aktuelle PIN',
    body: '<label class="field"><span>Aktuelle PIN</span><input name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="current-password" required></label>',
    ok: 'Weiter',
    validate: async f => {
      try { return (await checkPin(p, f.get('pin'))) ? '' : 'Falsche PIN.'; } catch { return 'Die PIN kann hier nicht geprüft werden.'; }
    },
  });
  return !!fd;
}

async function setPin() {
  if (!(await requireCurrentPin())) return;
  const fd = await formDialog({
    title: S.profile.pin ? 'Neue PIN' : 'PIN festlegen',
    body: `<p class="help">Die PIN wird beim Öffnen der App abgefragt und nach 2 Minuten im Hintergrund erneut. Sie schützt vor Mitnutzern dieses Geräts, verschlüsselt die Daten aber nicht.</p>
      <div class="row"><input name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="4 Ziffern" aria-label="Neue PIN" required>
      <input name="pin2" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="Wiederholen" aria-label="PIN wiederholen" required></div>`,
    ok: 'PIN speichern',
    validate: f => pinError(f.get('pin'), f.get('pin2')),
  });
  if (!fd) return;
  S.profile.pin = await makePin(fd.get('pin'));
  await DB.put('profiles', S.profile);
  await loadProfiles();
  toast('PIN gespeichert');
}

async function removePin() {
  if (!(await requireCurrentPin())) return;
  S.profile.pin = null;
  await DB.put('profiles', S.profile);
  await loadProfiles();
  toast('PIN entfernt');
}

async function editProfile() {
  const fd = await formDialog({ title: 'Profil bearbeiten', body: profileForm(S.profile), ok: 'Änderungen speichern', validate: f => (f.get('name').trim() ? '' : 'Gib einen Namen ein.') });
  if (!fd) return;
  S.profile.name = fd.get('name').trim();
  S.profile.color = fd.get('color') || S.profile.color;
  await DB.put('profiles', S.profile);
  await loadProfiles();
  render();
  toast('Änderungen gespeichert');
}

async function removeProfile(p, { undo }) {
  const snap = undo ? await DB.snapshotProfile(p.id) : null;
  await DB.del('profiles', p.id); // zuerst das Profil, damit nie ein leeres Profil übrig bleibt
  await DB.replaceProfileData(p.id);
  store.del('hk.lastProfile');
  store.del(`hk.pin.${p.id}`);
  S.profile = null;
  S.lockTarget = null;
  await loadProfiles();
  S.screen = 'profiles';
  render();
  toast(`Profil „${p.name}“ gelöscht`, snap && (async () => {
    await DB.put('profiles', p);
    await DB.replaceProfileData(p.id, snap);
    await loadProfiles();
    if (S.screen === 'profiles') render();
  }));
}

async function deleteProfile() {
  if (!(await requireCurrentPin())) return;
  const p = S.profile;
  await stopRec();
  const ok = await confirmDialog({
    title: `Profil „${p.name}“ löschen?`,
    text: 'Alle Notizen, Tagebucheinträge, Fotos und Sprachmemos dieses Profils werden von diesem Gerät gelöscht. Direkt danach kannst du das noch kurz rückgängig machen, später nicht mehr.',
    ok: 'Profil löschen',
  });
  if (!ok) return;
  closeSheet();
  await removeProfile(p, { undo: true });
}

async function forgotPin() {
  const p = S.lockTarget;
  const ok = await confirmDialog({
    title: 'PIN vergessen?',
    text: `Ohne PIN lässt sich „${p.name}“ nicht mehr öffnen. Du kannst das Profil nur löschen und neu anlegen. Alle Daten dieses Profils gehen dabei verloren. ${typeof pCloud === 'function' && pCloud(p.id)?.enabled ? 'Die Online-Sicherung bleibt erhalten. Zurückholen bringt aber auch die alte PIN zurück.' : 'Hast du ein Backup gespeichert, kannst du es im neuen Profil über „Backup-Datei wiederherstellen“ zurückholen.'}`,
    ok: 'Profil löschen',
  });
  if (!ok) return;
  await removeProfile(p, { undo: false });
}

/* ---------- Backup ---------- */

const blobToDataURL = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); });

async function exportDialog() {
  const media = await DB.byProfile('media', S.profile.id);
  const mb = media.reduce((sum, m) => sum + (m.blob?.size || 0), 0) / 1048576;
  const fd = await formDialog({
    title: 'Backup speichern',
    body: `<p class="help">Das Backup enthält nur das Profil „${esc(S.profile.name)}“. Es ist eine Datei, die du an einem sicheren Ort ablegst, zum Beispiel in iCloud Drive.</p>
      <fieldset class="field choice">
        <label><input type="radio" name="mode" value="all" checked><span><b>Alles</b><small>Mit ${media.length} Fotos und Sprachmemos, etwa ${Math.max(0.1, mb * 1.37).toFixed(1).replace('.', ',')} MB</small></span></label>
        <label><input type="radio" name="mode" value="text"><span><b>Nur Text</b><small>Notizen, Daten und Tagebuchtexte, ohne Fotos und Sprachmemos. Klein und schnell.</small></span></label>
      </fieldset>`,
    ok: 'Backup speichern',
  });
  if (!fd) return;
  await exportBackup(fd.get('mode') === 'all' ? media : []);
}

async function exportBackup(media) {
  const p = S.profile;
  const data = {
    app: 'haushalt-kalender', version: 1, exportedAt: new Date().toISOString(),
    profile: { name: p.name, color: p.color },
    notes: S.notes, entries: S.entries, diary: [...S.diary.values()],
    media: await Promise.all(media.map(async m => ({ ...m, blob: undefined, data: await blobToDataURL(m.blob) }))),
  };
  const name = `haushalt-backup-${p.name.replace(/[^\wäöüÄÖÜß-]+/g, '_')}-${todayIso()}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ files: [file], title: 'Haushalt-Backup' }); await markBackup(); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  await markBackup();
  toast('Backup gespeichert');
}

async function markBackup() {
  S.profile.lastBackupAt = Date.now();
  await DB.put('profiles', S.profile);
  if (S.screen === 'app') renderApp();
}

function backupDue() {
  const p = S.profile;
  if (!p || (!S.notes.length && !S.diary.size)) return false;
  const cs = typeof cloudState === 'function' ? cloudState(p.id) : { on: false };
  if (cs.on) return cs.warn;
  return !p.lastBackupAt || Date.now() - p.lastBackupAt > 30 * 86400000;
}

function validRecur(r) {
  const isDate = x => /^\d{4}-\d{2}-\d{2}$/.test(x);
  if (!r || !['daily', 'weekly', 'monthly'].includes(r.freq) || !isDate(r.start)) return null;
  return {
    freq: r.freq, interval: Math.min(4, Math.max(1, Number(r.interval) || 1)),
    days: Array.isArray(r.days) ? r.days.map(Number).filter(d => d >= 0 && d <= 6) : [],
    start: r.start, anchor: isDate(r.anchor) ? r.anchor : r.start, until: isDate(r.until) ? r.until : null,
    skips: Array.isArray(r.skips) ? r.skips.filter(isDate) : [],
  };
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('Diese Datei ist kein Backup der Haushalt-App.'); return; }
  if (data?.app !== 'haushalt-kalender' || !Array.isArray(data.notes) || !Array.isArray(data.entries)) { toast('Diese Datei ist kein Backup der Haushalt-App.'); return; }
  const p = S.profile;
  const when = data.exportedAt ? new Date(data.exportedAt).toLocaleDateString('de-DE') : 'unbekannt';
  const ok = await confirmDialog({
    title: 'Backup wiederherstellen?',
    text: `Backup vom ${when} mit ${data.notes.length} Notizen. Alle aktuellen Daten von „${p.name}“ werden dadurch ersetzt. Direkt danach kannst du das noch rückgängig machen.`,
    ok: 'Daten ersetzen',
  });
  if (!ok) return;
  const noteMap = new Map();
  const notes = data.notes.map(n => { const id = uid(); noteMap.set(n.id, id); return { id, profileId: p.id, title: String(n.title || 'Ohne Namen').slice(0, 60), color: COLORS.some(c => c[0] === n.color) ? n.color : nextColor(), recur: validRecur(n.recur), recurPast: (Array.isArray(n.recurPast) ? n.recurPast.map(validRecur).filter(Boolean) : []), createdAt: n.createdAt || Date.now() }; });
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
  const entries = data.entries.filter(e => noteMap.has(e.noteId) && isDate(e.date)).map(e => ({ id: uid(), profileId: p.id, noteId: noteMap.get(e.noteId), date: e.date, status: e.status === 'planned' ? 'planned' : 'done', createdAt: e.createdAt || Date.now() }));
  const diary = (data.diary || []).filter(d => isDate(d.date)).map(d => ({ id: `${p.id}|${d.date}`, profileId: p.id, date: d.date, text: String(d.text || ''), mediaCount: 0, updatedAt: d.updatedAt || Date.now() }));
  const diaryMap = new Map(diary.map(d => [d.date, d]));
  const media = [];
  for (const m of data.media || []) {
    if (!isDate(m.date) || typeof m.data !== 'string' || !m.data.startsWith('data:')) continue;
    let blob;
    try { blob = await (await fetch(m.data)).blob(); } catch { continue; }
    media.push({ id: uid(), profileId: p.id, date: m.date, type: m.type === 'audio' ? 'audio' : 'photo', blob, mime: blob.type, duration: m.duration || 0, createdAt: m.createdAt || Date.now() });
    if (!diaryMap.has(m.date)) { const d = { id: `${p.id}|${m.date}`, profileId: p.id, date: m.date, text: '', mediaCount: 0, updatedAt: Date.now() }; diary.push(d); diaryMap.set(m.date, d); }
    diaryMap.get(m.date).mediaCount++;
  }
  const before = await DB.snapshotProfile(p.id);
  try {
    await DB.replaceProfileData(p.id, { notes, entries, diary, media });
  } catch (err) {
    toast(err?.name === 'QuotaExceededError'
      ? 'Wiederherstellen abgebrochen: Der Speicher reicht nicht. Deine bisherigen Daten sind unverändert.'
      : 'Wiederherstellen abgebrochen. Deine bisherigen Daten sind unverändert.');
    return;
  }
  await loadProfileData();
  render();
  toast('Backup wiederhergestellt', async () => {
    await DB.replaceProfileData(p.id, before);
    await loadProfileData();
    render();
  });
}

/* ---------- Modals & Toast ---------- */

let modalClose = null;

function openModal(html, { wide = false, onClose } = {}) {
  closeModal();
  modalLayer.innerHTML = `<div class="backdrop" data-action="close-modal"></div><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  modalLayer.hidden = false;
  modalClose = onClose || null;
  requestAnimationFrame(() => modalLayer.classList.add('in'));
  const f = modalLayer.querySelector('input:not([type=radio]):not([type=hidden]), button.btn.primary, .modal button');
  if (f) f.focus({ preventScroll: true });
}

function closeModal() {
  if (modalLayer.hidden) return;
  modalLayer.classList.remove('in');
  modalLayer.hidden = true;
  modalLayer.innerHTML = '';
  const cb = modalClose;
  modalClose = null;
  if (cb) cb();
}

function confirmDialog({ title, text, ok, cancel = 'Abbrechen', danger = true }) {
  return new Promise(resolve => {
    openModal(`
      <h2 class="m-title">${esc(title)}</h2>
      <p class="m-text">${esc(text)}</p>
      <div class="m-actions">
        <button class="btn soft" data-r="0">${esc(cancel)}</button>
        <button class="btn ${danger ? 'danger solid' : 'primary'}" data-r="1">${esc(ok)}</button>
      </div>`, { onClose: () => resolve(false) });
    modalLayer.querySelectorAll('[data-r]').forEach(b => b.addEventListener('click', () => {
      modalClose = null;
      closeModal();
      resolve(b.dataset.r === '1');
    }));
  });
}

function formDialog({ title, body, ok, validate }) {
  return new Promise(resolve => {
    openModal(`
      <form class="m-form" novalidate>
        <h2 class="m-title">${esc(title)}</h2>
        ${body}
        <p class="m-error" role="alert"></p>
        <div class="m-actions">
          <button type="button" class="btn soft" data-cancel>Abbrechen</button>
          <button class="btn primary">${esc(ok)}</button>
        </div>
      </form>`, { onClose: () => resolve(null) });
    const form = $('.m-form', modalLayer);
    $('[data-cancel]', form).addEventListener('click', () => closeModal());
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const fd = new FormData(form);
      const errEl = $('.m-error', form);
      const required = [...form.querySelectorAll('[required]')].find(i => !i.value.trim());
      if (required) {
        const label = required.closest('.field')?.querySelector('span, legend')?.textContent || required.getAttribute('aria-label') || 'das Feld';
        errEl.textContent = `Bitte fülle „${label}“ aus.`;
        required.focus();
        return;
      }
      const err = validate ? await validate(fd) : '';
      if (err) { errEl.textContent = err; return; }
      modalClose = null;
      closeModal();
      resolve(fd);
    });
  });
}

let toastTimer = null;

function hideToast() {
  clearTimeout(toastTimer);
  $('#toast').classList.remove('show');
  $('#toast').innerHTML = '';
}

function toast(msg, undo) {
  const el = $('#toast');
  const pid = S.profile?.id || null;
  clearTimeout(toastTimer);
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button class="toast-undo">Rückgängig</button>' : ''}`;
  el.classList.add('show');
  if (undo) {
    $('.toast-undo', el).addEventListener('click', async () => {
      el.classList.remove('show');
      if ((S.profile?.id || null) !== pid) return;
      await undo();
      toast('Wiederhergestellt');
    }, { once: true });
  }
  toastTimer = setTimeout(() => el.classList.remove('show'), undo ? 7000 : 3500);
}

/* ---------- Kalender-Navigation ---------- */

function shiftCal(dir) {
  const c = S.cursor;
  S.cursor = S.calMode === 'month' ? new Date(c.getFullYear(), c.getMonth() + dir, 1) : addDays(c, 7 * dir);
  renderView();
}

/* ---------- Ereignisse ---------- */

const actions = {
  'new-profile': newProfileDialog,
  'pick-profile': el => pickProfile(el.dataset.id),
  'pin-key': el => pinKey(el.dataset.k),
  'pin-del': () => { S.pinInput = S.pinInput.slice(0, -1); updatePinDots(); },
  'to-profiles': async () => { S.lockTarget = null; S.pinInput = ''; await loadProfiles(); S.screen = 'profiles'; render(); },
  tab: el => { S.view = el.dataset.tab; store.set('hk.view', S.view); renderApp(); window.scrollTo(0, 0); },
  'cal-mode': el => {
    S.calMode = el.dataset.mode;
    store.set('hk.calMode', S.calMode);
    const now = new Date();
    if (S.calMode === 'week' && S.cursor.getFullYear() === now.getFullYear() && S.cursor.getMonth() === now.getMonth()) S.cursor = now;
    renderView();
  },
  'cal-prev': () => shiftCal(-1),
  'cal-next': () => shiftCal(1),
  'cal-today': () => { S.cursor = new Date(); renderView(); },
  'open-day': el => openDay(el.dataset.date),
  'goto-day': el => {
    S.view = 'calendar';
    store.set('hk.view', S.view);
    S.cursor = parse(el.dataset.date);
    renderApp();
    openDay(el.dataset.date);
  },
  'close-sheet': closeSheet,
  'close-modal': closeModal,
  'toggle-entry': el => toggleEntry(el.dataset.id),
  'delete-entry': el => deleteEntry(el.dataset.id),
  'toggle-note': el => { S.openNote = S.openNote === el.dataset.id ? null : el.dataset.id; renderView(); },
  'new-note': newNoteDialog,
  'edit-note': el => editNoteDialog(el.dataset.id),
  'delete-note': el => deleteNote(el.dataset.id),
  'add-status': el => { S.addStatus = el.dataset.s; renderDayTasks(); },
  'quick-add': async el => {
    const e = await addEntry(el.dataset.id, S.selected, S.addStatus);
    if (e) refreshAll();
  },
  'add-photo': () => $('#photo-input').click(),
  'view-photo': el => viewPhoto(el.dataset.id),
  'delete-media': el => deleteMedia(el.dataset.id),
  'rec-start': startRec,
  'rec-stop': stopRec,
  'profile-menu': profileMenu,
  'switch-profile': async () => { closeModal(); await stopRec(); closeSheet(); S.profile = null; hideToast(); await loadProfiles(); S.screen = 'profiles'; render(); },
  'pin-forgot': forgotPin,
  'hide-hint': () => { store.set('hk.hintHidden', Date.now()); $('.install-hint')?.remove(); },
  'lock-now': lockNow,
  'edit-profile': () => { closeModal(); editProfile(); },
  'pin-set': () => { closeModal(); setPin(); },
  'pin-remove': () => { closeModal(); removePin(); },
  export: () => { closeModal(); exportDialog(); },
  import: () => { closeModal(); $('#import-input').click(); },
  'delete-profile': () => { closeModal(); deleteProfile(); },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) { e.preventDefault(); fn(el, e); }
});

const submits = {
  'add-date': async form => {
    const fd = new FormData(form);
    const date = fd.get('date');
    if (!date) { toast('Wähle zuerst ein Datum.'); return; }
    const e = await addEntry(form.dataset.id, date, fd.get('status'));
    if (e) { renderView(); toast(`${fmtShort(date)} eingetragen`); }
  },
  'day-new-note': async form => {
    const title = new FormData(form).get('title').trim();
    if (!title) { toast('Gib einen Namen für die neue Notiz ein, zum Beispiel „Wäsche gemacht“.'); $('#day-new-title')?.focus(); return; }
    let n = S.notes.find(x => x.title.toLowerCase() === title.toLowerCase());
    if (!n) n = await createNote(title);
    const e = await addEntry(n.id, S.selected, S.addStatus);
    if (e) { refreshAll(); toast(`„${n.title}“ eingetragen und unter Notizen angelegt`); }
    $('#day-new-title')?.focus();
  },
};

document.addEventListener('submit', e => {
  const form = e.target.closest('[data-submit]');
  if (!form) return;
  e.preventDefault();
  submits[form.dataset.submit]?.(form);
});

// PIN-Felder: nur Ziffern
document.addEventListener('input', e => {
  if (e.target.inputMode === 'numeric') e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
});

// Datum in der Zukunft → Status automatisch auf „geplant“
document.addEventListener('change', e => {
  if (e.target.name === 'date' && e.target.type === 'date') {
    const form = e.target.form;
    const v = e.target.value;
    if (!form || !v) return;
    const target = form.querySelector(`input[name=status][value=${v > todayIso() ? 'planned' : 'done'}]`);
    if (target) target.checked = true;
  }
});

$('#photo-input').addEventListener('change', e => { handlePhotos([...e.target.files]); e.target.value = ''; });
$('#import-input').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importBackup(f); });

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!modalLayer.hidden) closeModal();
    else if (!sheetLayer.hidden) closeSheet();
    return;
  }
  if (S.screen === 'lock' && modalLayer.hidden) {
    if (/^\d$/.test(e.key)) pinKey(e.key);
    else if (e.key === 'Backspace') actions['pin-del']();
  }
});

// Wischen im Kalender
let touch = null;
document.addEventListener('touchstart', e => {
  if (S.screen !== 'app' || S.view !== 'calendar' || !e.target.closest('#cal-body')) { touch = null; return; }
  touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
}, { passive: true });
document.addEventListener('touchend', e => {
  if (!touch) return;
  const dx = e.changedTouches[0].clientX - touch.x;
  const dy = e.changedTouches[0].clientY - touch.y;
  touch = null;
  if (Math.abs(dx) > 60 && Math.abs(dy) < 50) shiftCal(dx < 0 ? 1 : -1);
});

// Automatisch sperren nach 2 Minuten im Hintergrund
window.addEventListener('pagehide', flushDiary);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    S.hiddenAt = Date.now();
    flushDiary();
    if (S.profile?.pin) document.body.classList.add('privacy');
    return;
  }
  document.body.classList.remove('privacy');
  if (S.screen === 'app' && S.profile?.pin && S.hiddenAt && Date.now() - S.hiddenAt > AUTO_LOCK_MS) lockNow();
  else if (S.screen === 'app') renderView(); // „heute“ kann sich geändert haben
});

/* ---------- Start ---------- */

async function init() {
  try {
    await openDB();
  } catch {
    appEl.innerHTML = '<section class="welcome"><h1 class="welcome-title">Speicher nicht verfügbar</h1><p class="welcome-lead">Dieser Browser erlaubt keinen lokalen Speicher, zum Beispiel im privaten Modus. Öffne die App in einem normalen Fenster.</p></section>';
    return;
  }
  navigator.storage?.persist?.().catch(() => {});
  await loadProfiles();
  const last = S.profiles.find(p => p.id === store.get('hk.lastProfile', null));
  if (last && !last.pin) await enterProfile(last);
  else if (last && last.pin) {
    S.lockTarget = last;
    S.screen = 'lock';
    render();
    const wait = pinState(last.id).until - Date.now();
    if (wait > 0) setTimeout(() => { if (S.screen === 'lock') renderLock(); }, wait);
  }
  else { S.screen = 'profiles'; render(); }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
