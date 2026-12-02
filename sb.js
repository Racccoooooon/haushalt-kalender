'use strict';
// Konten über den eigenen Server (Supabase): Anmelde-E-Mail und PIN, Abgleich aller Daten zwischen den Geräten
// und geteilte Termine mit Einladungen. Ohne eingetragenen Server (config.js) bleibt alles wie vorher.
// Jedes Konto hat eine öffentliche ID (handle, zum Teilen, frei wählbar) und eine private Anmelde-E-Mail (login).
//
// Pro Profil auf diesem Gerät: hk.acct.<pid> = { uid, handle, login, at, rt, exp, rev, lastHash, mediaDone, lastSyncAt, lastError }.
// Der Server speichert dieselbe Fassung wie die GitHub-Sicherung (cloudDoc), Fotos und Sprachmemos im privaten Speicher.

const SB = {
  // Zum Testen auf diesem Computer lässt sich ein Test-Server eintragen, in der veröffentlichten App nie
  url: () => ((testHost() && store.get('hk.sb.url', '')) || (typeof SB_CFG !== 'undefined' ? SB_CFG.url : '') || '').replace(/\/+$/, ''),
  key: () => (testHost() && store.get('hk.sb.key', '')) || (typeof SB_CFG !== 'undefined' ? SB_CFG.key : '') || '',
};
function testHost() { return location.hostname === 'localhost' || location.hostname === '127.0.0.1'; }
const sbOn = () => !!(SB.url() && SB.key());
const acctKey = pid => `hk.acct.${pid}`;
const acct = pid => (pid && sbOn() && store.get(acctKey(pid), null)) || null;
const setAcct = (pid, a) => store.set(acctKey(pid), a);
const patchAcct = (pid, ch) => { const a = store.get(acctKey(pid), null); if (a) setAcct(pid, { ...a, ...ch }); };
const PIN_LEN = 6;
// Neue PINs: mit Konto immer 6 Ziffern
const newPinLen = pid => (sbOn() || acct(pid) ? PIN_LEN : 4);

const AUTO_ID = /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;
// Öffentliche ID, dieselbe Regel wie auf dem Server: 3 bis 32 Zeichen aus Buchstaben, Zahlen, Punkt, Bindestrich, Unterstrich
function handleError(h) {
  if (!h) return 'Gib eine öffentliche ID ein.';
  if (h.length < 3) return 'Die öffentliche ID braucht mindestens 3 Zeichen.';
  if (h.length > 32) return 'Die öffentliche ID darf höchstens 32 Zeichen haben.';
  if (!/^[A-Za-z0-9._-]+$/.test(h)) return 'Die öffentliche ID darf nur Buchstaben ohne Umlaute, Zahlen, Punkt, Bindestrich und Unterstrich enthalten.';
  return '';
}
// Anmelde-E-Mail: wird später auch für die Zwei-Faktor-Anmeldung gebraucht
const emailNorm = e => String(e || '').trim().toLowerCase();
function emailError(e) {
  if (!e) return 'Gib deine E-Mail-Adresse ein.';
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return 'Das sieht nicht nach einer E-Mail-Adresse aus.';
  return '';
}

/* ---------- Verbindung ---------- */

function sbErrText(status) {
  if (status === 0) return T('Keine Verbindung zum Server. Der Abgleich wird nachgeholt, sobald du online bist.');
  if (status === 401 || status === 403) return T('Die Anmeldung ist abgelaufen. Melde dich im Profilmenü neu an.');
  if (status === 429) return T('Der Server bremst gerade. Der Abgleich läuft in ein paar Minuten von selbst weiter.');
  return T('Der Server hat den Abgleich abgelehnt (Fehler {s}). Er wird später erneut versucht.', { s: status });
}

async function sbFetch(path, opts = {}) {
  let res;
  try { res = await fetch(`${SB.url()}${path}`, { cache: 'no-store', ...opts, headers: { apikey: SB.key(), ...(opts.headers || {}) } }); }
  catch { throw new CloudError(sbErrText(0), 0); }
  return res;
}

// Server-Funktion „account“: Konto anlegen, anmelden, PIN ändern
async function sbAccount(body, token) {
  const res = await sbFetch('/functions/v1/account', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || SB.key()}` }, body: JSON.stringify(body) });
  let out = null;
  try { out = await res.json(); } catch { /* leer */ }
  if (!res.ok && !out?.error) throw new CloudError(sbErrText(res.status), res.status);
  return out || {};
}

const sessionOf = s => ({ at: s.access_token, rt: s.refresh_token, exp: s.expires_at || Math.floor(Date.now() / 1000) + 3600 });
const refreshing = new Map();
async function sbToken(pid) {
  const a = acct(pid);
  if (!a) throw new CloudError(sbErrText(401), 401);
  if (a.needLogin) throw new CloudError(sbErrText(401), 401);
  if (a.exp - 90 > Date.now() / 1000) return a.at;
  if (!refreshing.has(pid)) {
    refreshing.set(pid, (async () => {
      const res = await sbFetch('/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: a.rt }) });
      if (res.status === 400 || res.status === 401 || res.status === 403) { patchAcct(pid, { needLogin: true }); throw new CloudError(sbErrText(401), 401); }
      if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
      patchAcct(pid, sessionOf(await res.json()));
    })().finally(() => refreshing.delete(pid)));
  }
  await refreshing.get(pid);
  return acct(pid).at;
}

async function sbRpc(pid, fn, args = {}) {
  for (let i = 0; i < 2; i++) {
    const tok = await sbToken(pid);
    const res = await sbFetch(`/rest/v1/rpc/${fn}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    if (res.status === 401 && i === 0) { patchAcct(pid, { exp: 0 }); continue; }
    if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
    const t = await res.text();
    return t ? JSON.parse(t) : null;
  }
  throw new CloudError(sbErrText(401), 401);
}

// Fotos und Sprachmemos: media/<uid>/<id>
async function sbMedia(pid, method, id, blob) {
  const a = acct(pid);
  const path = `${a.uid}/${encodeURIComponent(id)}`;
  for (let i = 0; i < 2; i++) {
    const tok = await sbToken(pid);
    const res = await sbFetch(method === 'GET' ? `/storage/v1/object/authenticated/media/${path}` : `/storage/v1/object/media/${path}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, ...(blob ? { 'Content-Type': blob.type || 'application/octet-stream', 'x-upsert': 'true' } : {}) },
      ...(blob ? { body: blob } : {}),
    });
    if (res.status === 401 && i === 0) { patchAcct(pid, { exp: 0 }); continue; }
    if (method === 'GET' && (res.status === 404 || res.status === 400)) return null;
    if (method === 'DELETE' && (res.status === 404 || res.status === 400)) return null;
    if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
    return method === 'GET' ? new Uint8Array(await res.arrayBuffer()) : true;
  }
  throw new CloudError(sbErrText(401), 401);
}

/* ---------- Abgleich ---------- */

const leaving = new Set(); // Profile, die gerade abgemeldet werden: nichts mehr hochladen

function serverDoc(profile, snap) {
  const doc = cloudDoc(profile, snap);
  doc.profile = { ...doc.profile, pin: null }; // die PIN bleibt auf dem Gerät
  return doc;
}

async function acctSync(pid, depth = 0) {
  const a = acct(pid);
  if (!a || a.needLogin || leaving.has(pid)) return false;
  if (depth > 3) throw new CloudError(T('Zwei Geräte gleichen gerade gleichzeitig ab. Der Abgleich läuft gleich noch einmal.'), 409);
  if (!navigator.onLine) { patchAcct(pid, { lastError: sbErrText(0) }); updateAcctStatus(); return false; }
  try {
    let profile = await DB.get('profiles', pid);
    if (!profile) return false;
    const snap = await DB.snapshotProfile(pid);
    // 1. Neue Fotos und Sprachmemos, jede Datei einmal
    const done = new Set(acct(pid).mediaDone || []);
    for (const m of snap.media) {
      if (done.has(m.id) || !m.blob || leaving.has(pid)) continue;
      await sbMedia(pid, 'POST', m.id, m.blob);
      done.add(m.id);
      patchAcct(pid, { mediaDone: [...done] });
    }
    // 1b. Gelöschte erst nach 10 Minuten auch online entfernen (Zeit für „Rückgängig“)
    const t = tombs(pid), have = new Set(snap.media.map(m => m.id));
    for (const id of [...done]) {
      if (have.has(id) || !t[id] || Date.now() - t[id] < 600000) continue;
      await sbMedia(pid, 'DELETE', id);
      done.delete(id);
      patchAcct(pid, { mediaDone: [...done] });
    }
    // 2. Hat ein anderes Gerät inzwischen abgeglichen? Erst zusammenführen, nie blind überschreiben.
    const st = await sbRpc(pid, 'sync_state');
    if (st.handle && st.handle !== acct(pid).handle) patchAcct(pid, { handle: st.handle });
    if ((st.login || null) !== (acct(pid).login || null)) patchAcct(pid, { login: st.login || null });
    // PIN auf einem anderen Gerät geändert: einmal mit der neuen PIN anmelden, dann gilt sie auch hier
    if ((Date.parse(st.pin_at) || 0) !== (Date.parse(acct(pid).pinAt) || 0)) {
      patchAcct(pid, { needLogin: true, pinStale: true });
      throw new CloudError(T('Deine PIN wurde auf einem anderen Gerät geändert. Melde dich mit der neuen PIN neu an.'), 401);
    }
    const rev = st.rev;
    if (rev !== (acct(pid).rev || 0)) {
      const r = await sbRpc(pid, 'get_doc');
      if (r?.data) {
        await mergeRemote(pid, r.data, null, async m => sbMedia(pid, 'GET', m.id), ids => patchAcct(pid, { mediaDone: [...new Set([...(acct(pid).mediaDone || []), ...ids])] }));
      }
      patchAcct(pid, { rev: r?.rev || 0, lastHash: null });
      profile = await DB.get('profiles', pid);
      if (!profile) return false;
    }
    // 3. Eigene Fassung hochladen, wenn sich etwas geändert hat
    const doc = serverDoc(profile, await DB.snapshotProfile(pid));
    const hash = await sha256Hex(textBytes(JSON.stringify(doc)));
    if (hash !== acct(pid).lastHash) {
      if (leaving.has(pid) || !(await DB.get('profiles', pid))) return false;
      const res = await sbRpc(pid, 'put_doc', { p_data: { ...doc, savedAt: new Date().toISOString() }, p_rev: acct(pid).rev || 0 });
      if (res?.conflict) { patchAcct(pid, { rev: -1 }); return acctSync(pid, depth + 1); }
      patchAcct(pid, { rev: res.rev, lastHash: hash });
    }
    // Name und Farbe für Einladungen aktuell halten
    if (acct(pid).name !== profile.name || acct(pid).color !== profile.color) {
      await sbRpc(pid, 'set_account', { p_name: profile.name, p_color: profile.color });
      patchAcct(pid, { name: profile.name, color: profile.color });
    }
    await sharesSync(pid);
    patchAcct(pid, { lastSyncAt: Date.now(), lastError: null });
    updateAcctStatus();
    return true;
  } catch (err) {
    patchAcct(pid, { lastError: err instanceof CloudError ? err.message : T('Der Abgleich ist fehlgeschlagen. Er wird später erneut versucht.') });
    updateAcctStatus();
    throw err;
  }
}

function acctStatusText(pid = S.profile?.id) {
  const a = acct(pid);
  if (!a) return '';
  if (a.pinStale) return T('Deine PIN wurde auf einem anderen Gerät geändert. Tippe hier und gib die neue PIN ein.');
  if (a.needLogin) return T('Die Anmeldung ist abgelaufen. Tippe hier, um dich neu anzumelden.');
  const when = a.lastSyncAt ? new Date(a.lastSyncAt).toLocaleString(LOC(), { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : null;
  if (a.lastError) return `${T(a.lastError)}${when ? ' ' + T('Zuletzt abgeglichen am {w}.', { w: when }) : ''}`;
  return when ? T('Alle Geräte abgeglichen, zuletzt am {w} Uhr.', { w: when }) : T('Erster Abgleich läuft …');
}

function updateAcctStatus() {
  const el = $('#acct-status');
  if (el) { const a = acct(S.profile?.id); el.textContent = acctStatusText(); el.classList.toggle('err', !!(a?.lastError || a?.needLogin)); }
  updateBell();
}

/* ---------- Konto anlegen ---------- */

const pinInput = (name, label, len = PIN_LEN, auto = 'new-password') =>
  `<input name="${name}" type="password" inputmode="numeric" pattern="[0-9]{${len}}" maxlength="${len}" autocomplete="${auto}" placeholder="${label === 'PIN wiederholen' ? T(label) : T('{n} Ziffern', { n: len })}" aria-label="${T(label)}">`;

function acctFields({ oldPin = 0, email = true } = {}) {
  return `
    ${oldPin ? `<label class="field"><span>${T('Aktuelle PIN')}</span>${pinInput('oldpin', 'Aktuelle PIN', oldPin, 'current-password')}</label>` : ''}
    <fieldset class="field">
      <legend>${T('PIN (6 Ziffern)')}</legend>
      <p class="help">${T('Mit deiner E-Mail und PIN meldest du dich auf anderen Geräten an. Nach 5 falschen Versuchen sperrt der Server dein Konto für 15 Minuten.')}</p>
      <div class="row">${pinInput('pin', 'Neue PIN')}${pinInput('pin2', 'PIN wiederholen')}</div>
    </fieldset>
    ${email ? `<label class="field"><span>${T('Anmelde-E-Mail (privat)')}</span><input name="email" type="email" maxlength="254" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="${T('name@beispiel.de')}"></label>
    <p class="help">${T('Damit meldest du dich an. Niemand sonst sieht sie. Später wird sie auch für eine zusätzliche Bestätigung beim Anmelden gebraucht.')}</p>` : ''}
    <fieldset class="field">
      <legend>${T('Öffentliche ID (zum Teilen)')}</legend>
      <div class="seg sm id-seg">
        <label><input type="radio" name="idmode" value="auto" checked><span>${T('Automatisch')}</span></label>
        <label><input type="radio" name="idmode" value="own"><span>${T('Selbst wählen')}</span></label>
      </div>
      <p class="help id-auto">${T('Du bekommst eine ID wie „K7MQ-49TX“. Über sie laden dich andere zu Terminen ein.')}</p>
      <div class="id-own" hidden>
        <input name="handle" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="${T('Eigene öffentliche ID')}" placeholder="${T('z. B. felix.j')}">
        <p class="help">${T('3 bis 32 Zeichen: Buchstaben, Zahlen, Punkt, Bindestrich, Unterstrich. Über diese ID laden dich andere zu Terminen ein.')}</p>
      </div>
    </fieldset>
    <label class="field"><span>${T('Familien-Code')}</span><input name="code" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
    <p class="help">${T('Den Familien-Code bekommst du von der Person, die die App eingerichtet hat. Er wird nur beim Anlegen gebraucht.')}</p>`;
}

// Umschalten „Automatisch / Selbst wählen“ im gerade offenen Dialog
function wireIdMode() {
  const f = $('.m-form', modalLayer);
  if (!f) return;
  const sync = () => {
    const own = f.querySelector('input[name="idmode"]:checked')?.value === 'own';
    f.querySelector('.id-own').hidden = !own;
    f.querySelector('.id-auto').hidden = own;
    if (own) f.querySelector('input[name="handle"]')?.focus();
  };
  f.querySelectorAll('input[name="idmode"]').forEach(r => r.addEventListener('change', sync));
}

function acctFieldsError(fd) {
  const pin = fd.get('pin') || '', pin2 = fd.get('pin2') || '';
  if (!new RegExp(`^\\d{${PIN_LEN}}$`).test(pin)) return T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: PIN_LEN });
  if (pin !== pin2) return 'Die beiden PINs stimmen nicht überein.';
  const em = emailError(emailNorm(fd.get('email')));
  if (em) return em;
  if (fd.get('idmode') === 'own') { const e = handleError((fd.get('handle') || '').trim()); if (e) return e; }
  if (!(fd.get('code') || '').trim()) return 'Gib den Familien-Code ein.';
  return '';
}

const REG_ERR = {
  code: 'Der Familien-Code stimmt nicht.',
  nocode: 'Auf dem Server ist noch kein Familien-Code eingerichtet (Secret „FAMILY_CODE“).',
  taken: 'Diese öffentliche ID ist schon vergeben. Wähle eine andere.',
  invalid: 'Diese öffentliche ID erfüllt die Regeln nicht.',
  email: 'Das sieht nicht nach einer E-Mail-Adresse aus.',
  emailtaken: 'Mit dieser E-Mail gibt es schon ein Konto. Melde dich damit an oder nimm eine andere.',
  pin: 'Die PIN muss aus genau 6 Ziffern bestehen.',
  codelocked: 'Zu viele falsche Familien-Codes. Neue Konten lassen sich erst in einer Stunde wieder anlegen.',
};

let regBusy = false;
async function register(fd, name, color) {
  if (regBusy) return { error: T('Das Konto wird gerade angelegt …') };
  regBusy = true;
  try { return await registerInner(fd, name, color); } finally { regBusy = false; }
}
async function registerInner(fd, name, color) {
  if (!navigator.onLine) return { error: T('Zum Anlegen eines Kontos brauchst du Internet.') };
  $('.m-form .m-error').textContent = T('Konto wird angelegt …');
  try {
    const r = await sbAccount({ action: 'register', code: fd.get('code').trim(), pin: fd.get('pin'), email: emailNorm(fd.get('email')), handle: fd.get('idmode') === 'own' ? fd.get('handle').trim() : '', name, color });
    if (r.error) return { error: T(REG_ERR[r.error] || 'Das Konto ließ sich nicht anlegen. Versuch es gleich noch einmal.') };
    return r;
  } catch (err) { return { error: err.message }; }
}

// Neues Profil mit Konto (aus „Neues Konto“)
async function newAccountDialog() {
  let reg = null;
  const p = formDialog({
    title: 'Neues Konto',
    body: profileForm(null, { noPin: true }) + acctFields(),
    ok: 'Konto anlegen',
    validate: async fd => {
      if (!fd.get('name').trim()) return 'Gib einen Namen ein.';
      const e = acctFieldsError(fd);
      if (e) return e;
      const r = await register(fd, fd.get('name').trim(), fd.get('color'));
      if (r.error) return r.error;
      reg = r;
      return '';
    },
  });
  wireIdMode();
  const fd = await p;
  if (!fd || !reg) return;
  const prof = { id: uid(), name: fd.get('name').trim(), color: fd.get('color'), lang: fd.get('lang') === 'en' ? 'en' : 'de', pin: await makePin(fd.get('pin')), createdAt: Date.now(), metaAt: Date.now() };
  await rawPut('profiles', prof);
  setAcct(prof.id, { uid: reg.uid, handle: reg.handle, login: reg.login, ...sessionOf(reg.session), rev: 0, mediaDone: [], name: prof.name, color: prof.color });
  await loadProfiles();
  await enterProfile(prof);
  acctWelcome(reg.handle, reg.login);
  cloudSoon(500);
}

// Vorhandenes Profil bekommt ein Konto (Umstieg)
async function acctSetupDialog() {
  const p = S.profile;
  if (!p || acct(p.id)) return;
  let reg = null;
  const oldLen = p.pin ? p.pin.len || 4 : 0;
  const d = formDialog({
    title: 'Konto einrichten',
    body: `<p class="help">${T('Mit einem Konto gleichen sich deine Daten zwischen deinen Geräten ab, und du kannst andere zu Terminen einladen. Deine Daten von diesem Gerät kommen mit.')}</p>${acctFields({ oldPin: oldLen })}`,
    ok: 'Konto anlegen',
    validate: async fd => {
      if (oldLen) {
        let ok = false;
        try { ok = await checkPin(p, fd.get('oldpin') || ''); } catch { return 'Die PIN kann hier nicht geprüft werden.'; }
        if (!ok) return 'Die aktuelle PIN stimmt nicht.';
      }
      const e = acctFieldsError(fd);
      if (e) return e;
      const r = await register(fd, p.name, p.color);
      if (r.error) return r.error;
      reg = r;
      return '';
    },
  });
  wireIdMode();
  const fd = await d;
  if (!fd || !reg) return;
  p.pin = await makePin(fd.get('pin'));
  await rawPut('profiles', p);
  setAcct(p.id, { uid: reg.uid, handle: reg.handle, login: reg.login, ...sessionOf(reg.session), rev: 0, mediaDone: [], name: p.name, color: p.color });
  await loadProfiles();
  renderApp();
  acctWelcome(reg.handle, reg.login);
  cloudSoon(500);
}

// Beim Öffnen eines Profils ohne Konto einmal am Tag den Umstieg anbieten
async function acctOffer(p) {
  if (!sbOn() || acct(p.id) || S.profile?.id !== p.id) return;
  const k = `hk.acct.offer.${p.id}`;
  if (Date.now() - store.get(k, 0) < 86400000) return;
  store.set(k, Date.now());
  const ok = await confirmDialog({
    title: 'Konto einrichten?',
    text: T('Mit einem Konto meldet sich „{n}“ mit E-Mail und 6-stelliger PIN auch auf anderen Geräten an und kann andere zu Terminen einladen. Deine Daten bleiben erhalten.', { n: p.name }),
    ok: 'Konto einrichten', cancel: 'Später', danger: false,
  });
  if (ok) acctSetupDialog();
}

function acctWelcome(handle, login) {
  openModal(`
    <h2 class="m-title">${T('Dein Konto ist da')}</h2>
    <p class="m-text">${T('Deine öffentliche ID zum Teilen:')}</p>
    <p class="acct-id">${esc(handle)}</p>
    <p class="help">${T('Gib sie weiter, damit andere dich zu Terminen einladen können. Angemeldet wird mit deiner E-Mail {e} und deiner PIN, nicht mit dieser ID. Beides findest du im Profilmenü.', { e: esc(login || '') })}</p>
    <div class="m-actions">
      <button class="btn soft" data-action="acct-copy">${T('Kopieren')}</button>
      <button class="btn primary" data-action="close-modal">${T('Fertig')}</button>
    </div>`);
}

/* ---------- Anmelden auf diesem Gerät ---------- */

const LOGIN_ERR = r => {
  if (r.error === 'locked') return T('Zu viele falsche Versuche. Das Konto ist bis {t} Uhr gesperrt.', { t: new Date(r.until).toLocaleTimeString(LOC(), { hour: '2-digit', minute: '2-digit' }) });
  if (r.error === 'wrong') return T('E-Mail oder PIN stimmt nicht.');
  return T('Die Anmeldung hat nicht geklappt. Versuch es gleich noch einmal.');
};

async function acctLoginDialog() {
  let res = null;
  const fd = await formDialog({
    title: 'Mit E-Mail anmelden',
    body: `
      <label class="field"><span>${T('Anmelde-E-Mail')}</span><input name="login" type="email" maxlength="254" autocomplete="username" autocapitalize="off" spellcheck="false" required placeholder="${T('name@beispiel.de')}"></label>
      <label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>
      <p class="help">${T('Deine Termine, Notizen, dein Tagebuch, Fotos und Sprachmemos werden auf dieses Gerät geladen.')}</p>`,
    ok: 'Anmelden',
    validate: async f => {
      if (!navigator.onLine) return 'Zum Anmelden brauchst du Internet.';
      if (!/^\d{6}$/.test(f.get('pin') || '')) return T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: PIN_LEN });
      $('.m-form .m-error').textContent = T('Wird geprüft …');
      const login = (f.get('login') || '').trim();
      if (!login) return 'Gib deine E-Mail-Adresse ein.';
      try { res = await sbAccount({ action: 'login', login, pin: f.get('pin') }); } catch (err) { return err.message; }
      if (res.error) return LOGIN_ERR(res);
      const here = S.profiles.find(p => acct(p.id)?.uid === res.uid);
      if (here) return T('Dieses Konto ist auf diesem Gerät schon angemeldet („{n}“).', { n: here.name });
      return '';
    },
  });
  if (!fd || !res?.session) return;
  await acctBringHome(res, fd.get('pin'));
}

// Lädt die Daten eines Kontos auf dieses Gerät und legt das Profil an
async function acctBringHome(res, pin) {
  const tmp = `login-${res.uid}`;
  setAcct(tmp, { uid: res.uid, handle: res.handle, login: res.login || null, pinAt: res.pin_at || null, ...sessionOf(res.session) });
  toast('Daten werden geladen …');
  try {
    const [r, me] = [await sbRpc(tmp, 'get_doc'), await sbRpc(tmp, 'my_account')];
    const doc = r?.data || null;
    const pid = doc?.profile?.id || uid();
    const local = await DB.get('profiles', pid);
    const base = { uid: res.uid, handle: res.handle, login: res.login || null, ...acct(tmp), name: me?.name, color: me?.color };
    if (local) {
      // Dasselbe Profil liegt schon hier (z. B. aus der GitHub-Sicherung): verbinden und zusammenführen
      setAcct(pid, { ...base, rev: 0, mediaDone: [] });
      local.pin = await makePin(pin);
      await rawPut('profiles', local);
    } else {
      const media = [];
      const list = doc?.media || [];
      let broken = 0;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        toast(T('Fotos und Sprachmemos werden geladen: {i} von {n}', { i: i + 1, n: list.length }));
        const bytes = await sbMedia(tmp, 'GET', m.id);
        if (!bytes) { broken++; continue; }
        media.push({ ...m, profileId: pid, blob: new Blob([bytes], { type: m.mime || (m.type === 'audio' ? 'audio/mp4' : 'image/jpeg') }) });
      }
      const counts = new Map();
      media.forEach(m => counts.set(m.date, (counts.get(m.date) || 0) + 1));
      const diary = (doc?.diary || []).map(d => ({ ...d, profileId: pid, id: `${pid}|${d.date}`, mediaCount: counts.get(d.date) || 0 }));
      for (const [date, n] of counts) if (!diary.some(d => d.date === date)) diary.push({ id: `${pid}|${date}`, profileId: pid, date, text: '', mediaCount: n, updatedAt: Date.now() });
      const prof = doc?.profile || {};
      const profile = {
        id: pid, name: (prof.name || me?.name || res.handle).slice(0, 40), color: COLORS.some(c => c[0] === (prof.color || me?.color)) ? prof.color || me.color : COLORS[0][0],
        lang: prof.lang === 'en' ? 'en' : 'de', metaAt: prof.metaAt || 0, pin: await makePin(pin), createdAt: prof.createdAt || Date.now(),
        ...(prof.travel ? { travel: prof.travel } : {}),
        ...(Array.isArray(prof.tpls) ? { tpls: mergeTpls(prof.tpls, []) } : {}),
      };
      await rawPut('profiles', profile);
      await rawReplace(pid, {
        notes: (doc?.notes || []).map(n => ({ ...n, profileId: pid })),
        entries: (doc?.entries || []).map(e => ({ ...e, profileId: pid })),
        diary, media,
      });
      store.set(tombKey(pid), doc?.deleted || {});
      const plain = doc ? await sha256Hex(textBytes(JSON.stringify(serverDoc(profile, await DB.snapshotProfile(pid))))) : null;
      setAcct(pid, { ...base, rev: r?.rev || 0, lastHash: plain, mediaDone: media.map(m => m.id), lastSyncAt: Date.now() });
      if (broken) toast(broken === 1 ? T('Ein Foto oder Sprachmemo ließ sich nicht laden.') : T('{n} Fotos oder Sprachmemos ließen sich nicht laden.', { n: broken }));
    }
    store.del(acctKey(tmp));
    hideToast();
    await loadProfiles();
    // Die PIN wurde gerade eingegeben: nicht noch einmal abfragen
    const prof = S.profiles.find(p => p.id === pid);
    if (prof) await enterProfile(prof);
    toast(T('Angemeldet als „{n}“', { n: S.profile?.name || res.handle }));
    cloudSoon(500);
  } catch (err) {
    store.del(acctKey(tmp));
    toast(err instanceof CloudError ? err.message : 'Die Daten ließen sich nicht laden. Versuch es gleich noch einmal.');
  }
}

// Sitzung abgelaufen: mit der PIN neu anmelden
async function acctRelogin() {
  const p = S.profile, a = acct(p.id);
  if (!a) return;
  let res = null;
  const fd = await formDialog({
    title: 'Neu anmelden',
    body: `<p class="help">${T('Gib die PIN für {h} ein.', { h: esc(a.login || a.handle) })}</p><label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>`,
    ok: 'Anmelden',
    validate: async f => {
      if (!navigator.onLine) return 'Zum Anmelden brauchst du Internet.';
      try { res = await sbAccount({ action: 'login', login: a.login || a.handle, pin: f.get('pin') || '' }); } catch (err) { return err.message; }
      if (res.error) return LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die PIN stimmt nicht.'));
      if (res.uid !== a.uid) return 'Diese E-Mail gehört inzwischen zu einem anderen Konto.';
      return '';
    },
  });
  if (!fd || !res?.session) return;
  patchAcct(p.id, { ...sessionOf(res.session), handle: res.handle, login: res.login || null, pinAt: res.pin_at || null, needLogin: false, pinStale: false, lastError: null });
  // Neue PIN von einem anderen Gerät: ab jetzt entsperrt sie auch dieses Gerät
  if (!(await checkPin(p, fd.get('pin')))) {
    p.pin = await makePin(fd.get('pin'));
    await rawPut('profiles', p);
    await loadProfiles();
  }
  toast('Angemeldet');
  cloudSoon(300);
}

// Sperrbildschirm: Wurde die PIN auf einem anderen Gerät geändert, prüft der Server die PIN.
// Ergebnis true/false; null heißt „Server fragt nicht mit“ (kein Konto, nichts geändert oder offline): dann gilt die PIN auf dem Gerät.
async function acctNewPin(profile, pin) {
  const a = acct(profile.id);
  if (!a?.pinStale || !navigator.onLine) return null;
  if (!/^\d{6}$/.test(pin)) return false;
  try {
    const res = await sbAccount({ action: 'login', login: a.login || a.handle, pin });
    if (res.error === 'server') return null;
    if (res.error || res.uid !== a.uid || !res.session) return false;
    patchAcct(profile.id, { ...sessionOf(res.session), handle: res.handle, login: res.login || null, pinAt: res.pin_at || null, needLogin: false, pinStale: false, lastError: null });
    profile.pin = await makePin(pin);
    await rawPut('profiles', profile);
    await loadProfiles();
    cloudSoon(300);
    return true;
  } catch { return null; }
}

/* ---------- Konto im Profilmenü ---------- */

function acctMenuHTML() {
  const p = S.profile;
  if (!sbOn()) return '';
  const a = acct(p.id);
  if (!a) return `<div class="menu-group"><button class="mitem" data-action="acct-setup"><span>${T('Konto einrichten')}<small class="msub">${T('Für den Abgleich mit deinen anderen Geräten und für Einladungen zu Terminen.')}</small></span><span class="due">${T('Empfohlen')}</span></button></div>`;
  return `<div class="menu-group">
    <div class="mitem acct-row"><span>${T('Öffentliche ID (zum Teilen)')}<small class="msub acct-handle">${esc(a.handle)}</small></span><button class="btn soft sm" data-action="acct-copy">${T('Kopieren')}</button></div>
    <button class="mitem" data-action="acct-handle">${T('Öffentliche ID ändern')}</button>
    <button class="mitem" data-action="acct-email"><span>${T('Anmelde-E-Mail (privat)')}<small class="msub ${a.login ? '' : 'err'}">${a.login ? esc(a.login) : T('Noch nicht festgelegt. Bis dahin meldest du dich mit der öffentlichen ID an.')}</small></span>${a.login ? '' : `<span class="due">${T('Empfohlen')}</span>`}</button>
    <button class="mitem" ${a.needLogin ? 'data-action="acct-relogin"' : 'data-action="acct-now"'}><span>${T('Abgleich')}<small class="msub ${a.lastError || a.needLogin ? 'err' : ''}" id="acct-status">${esc(acctStatusText())}</small></span></button>
  </div>`;
}

async function acctCopy() {
  const h = acct(S.profile?.id)?.handle;
  if (!h) return;
  try { await navigator.clipboard.writeText(h); toast(T('Öffentliche ID kopiert: {h}', { h })); }
  catch { toast(T('Deine öffentliche ID: {h}', { h })); }
}

async function acctHandleDialog() {
  const pid = S.profile.id, a = acct(pid);
  let out = null;
  const fd = await formDialog({
    title: 'Öffentliche ID ändern',
    body: `<p class="help">${T('Deine jetzige ID: {h}. Bestehende Einladungen bleiben erhalten.', { h: esc(a.handle) })}</p>
      <label class="field"><span>${T('Neue öffentliche ID')}</span><input name="handle" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" required placeholder="${T('z. B. felix.j')}"></label>
      <p class="help">${T('3 bis 32 Zeichen: Buchstaben, Zahlen, Punkt, Bindestrich, Unterstrich. Über diese ID laden dich andere zu Terminen ein.')}</p>`,
    ok: 'Speichern',
    validate: async f => {
      const h = f.get('handle').trim();
      const e = handleError(h);
      if (e) return e;
      if (!navigator.onLine) return 'Zum Ändern brauchst du Internet.';
      try { out = await sbRpc(pid, 'set_handle', { p_handle: h }); } catch (err) { return err.message; }
      if (out?.error) return REG_ERR[out.error] || 'Das hat nicht geklappt.';
      return '';
    },
  });
  if (!fd || !out?.ok) return;
  patchAcct(pid, { handle: out.handle });
  toast(T('Deine öffentliche ID ist jetzt {h}', { h: out.handle }));
}

// Anmelde-E-Mail festlegen oder ändern (mit PIN)
async function acctEmailDialog() {
  const pid = S.profile.id, a = acct(pid);
  let res = null;
  const fd = await formDialog({
    title: a.login ? 'Anmelde-E-Mail ändern' : 'Anmelde-E-Mail festlegen',
    body: `<p class="help">${T('Mit dieser E-Mail und deiner PIN meldest du dich auf anderen Geräten an. Sie bleibt privat; andere sehen nur deine öffentliche ID.')}</p>
      <label class="field"><span>${T('E-Mail')}</span><input name="email" type="email" maxlength="254" autocomplete="username" autocapitalize="off" spellcheck="false" required placeholder="${T('name@beispiel.de')}" value="${esc(a.login || '')}"></label>
      <label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>`,
    ok: 'Speichern',
    validate: async f => {
      const email = emailNorm(f.get('email'));
      const e = emailError(email);
      if (e) return e;
      if (email === a.login) return 'Das ist schon deine Anmelde-E-Mail.';
      if (!navigator.onLine) return 'Zum Ändern brauchst du Internet.';
      try { res = await sbAccount({ action: 'email', email, pin: f.get('pin') || '' }, await sbToken(pid)); } catch (err) { return err.message; }
      if (res.error === 'wrong' || res.error === 'locked') return LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die PIN stimmt nicht.'));
      if (res.error) return REG_ERR[res.error] || 'Das hat nicht geklappt.';
      return '';
    },
  });
  if (!fd || !res?.login) return;
  patchAcct(pid, { login: res.login });
  toast(T('Du meldest dich jetzt mit {e} an', { e: res.login }));
}

// PIN ändern: auf dem Server und auf diesem Gerät
async function acctPinDialog() {
  const p = S.profile, pid = p.id;
  let res = null;
  const curLen = p.pin?.len || PIN_LEN;
  const fd = await formDialog({
    title: 'PIN ändern',
    body: `<label class="field"><span>${T('Aktuelle PIN')}</span>${pinInput('pin', 'Aktuelle PIN', curLen, 'current-password')}</label>
      <fieldset class="field"><legend>${T('Neue PIN (6 Ziffern)')}</legend><div class="row">${pinInput('new', 'Neue PIN')}${pinInput('new2', 'PIN wiederholen')}</div></fieldset>
      <p class="help">${T('Die neue PIN gilt danach auf allen deinen Geräten.')}</p>`,
    ok: 'PIN speichern',
    validate: async f => {
      const n = f.get('new') || '';
      if (!/^\d{6}$/.test(n)) return T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: PIN_LEN });
      if (n !== f.get('new2')) return 'Die beiden PINs stimmen nicht überein.';
      if (!navigator.onLine) return 'Zum Ändern der PIN brauchst du Internet.';
      try { res = await sbAccount({ action: 'pin', pin: f.get('pin') || '', newPin: n }, await sbToken(pid)); } catch (err) { return err.message; }
      if (res.error) return res.error === 'wrong' || res.error === 'locked' ? LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die aktuelle PIN stimmt nicht.')) : T('Die PIN ließ sich nicht ändern.');
      return '';
    },
  });
  if (!fd || !res?.session) return;
  patchAcct(pid, { ...sessionOf(res.session), pinAt: res.pin_at || null });
  p.pin = await makePin(fd.get('new'));
  await rawPut('profiles', p);
  await loadProfiles();
  toast('PIN geändert');
}

// Von diesem Gerät abmelden: Daten bleiben im Konto, auf dem Gerät verschwinden sie (mit Rückgängig)
async function acctSignOut() {
  const p = S.profile, pid = p.id, a = acct(pid);
  if (!a) return;
  let synced = false;
  try { synced = await cloudSync(pid, { force: true }) && !acct(pid)?.lastError; } catch { synced = false; }
  const ok = await confirmDialog({
    title: T('„{n}“ von diesem Gerät abmelden?', { n: p.name }),
    text: T('Das Profil und seine Daten verschwinden von diesem Gerät. In deinem Konto bleibt alles erhalten. Mit {h} und deiner PIN meldest du dich wieder an.', { h: a.login || a.handle })
      + (synced ? '' : ' ' + T('Achtung: Der letzte Abgleich hat nicht geklappt. Änderungen, die noch nicht im Konto sind, gehen verloren.')),
    ok: 'Abmelden',
  });
  if (!ok) return;
  await stopRec();
  closeSheet();
  leaving.add(pid);
  while (cloudBusy) await cloudBusy.catch(() => {});
  const keys = [acctKey(pid), tombKey(pid), pcfgKey(pid), shareKey(pid), bellKey(pid), `hk.pin.${pid}`];
  const saved = Object.fromEntries(keys.map(k => [k, store.get(k, null)]));
  const snap = await DB.snapshotProfile(pid);
  await rawBulk('profiles', { del: [pid] });
  await rawReplace(pid);
  keys.forEach(k => store.del(k));
  store.del('hk.lastProfile');
  leaving.delete(pid);
  S.profile = null;
  S.lockTarget = null;
  await loadProfiles();
  S.screen = 'profiles';
  render();
  toast(T('„{n}“ abgemeldet', { n: p.name }), async () => {
    await rawPut('profiles', p);
    await rawReplace(pid, snap);
    for (const [k, v] of Object.entries(saved)) if (v !== null) store.set(k, v);
    await loadProfiles();
    if (S.screen === 'profiles') render();
  });
}

// Konto endgültig löschen: Server-Daten weg, das Profil bleibt nur auf diesem Gerät (mit Rückgängig, solange die Meldung steht)
async function acctDeleteDialog() {
  const p = S.profile, pid = p.id, a = acct(pid);
  if (!a) return;
  const ok = await confirmDialog({
    title: T('Konto von „{n}“ löschen?', { n: p.name }),
    text: T('Dein Konto und alles, was dazu auf dem Server liegt, wird endgültig gelöscht: Abgleich, Fotos, Sprachmemos und deine geteilten Termine. Andere Geräte können sich nicht mehr anmelden. Auf diesem Gerät bleibt das Profil mit seinen Daten erhalten, ohne Konto.'),
    ok: 'Weiter',
  });
  if (!ok) return;
  let pin = '';
  const fd = await formDialog({
    title: 'Mit PIN bestätigen',
    body: `<p class="help">${T('Gib zur Sicherheit deine PIN ein.')}</p>
      <label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>`,
    ok: 'Konto löschen',
    validate: async f => {
      pin = f.get('pin') || '';
      if (!navigator.onLine) return 'Zum Löschen brauchst du Internet.';
      let res;
      try { res = await sbAccount({ action: 'login', login: a.login || a.handle, pin }); } catch (err) { return err.message; }
      if (res.error) return LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die PIN stimmt nicht.'));
      if (res.uid !== a.uid) return 'Das hat nicht geklappt.';
      patchAcct(pid, { ...sessionOf(res.session), needLogin: false });
      return '';
    },
  });
  if (!fd) return;
  closeSheet();
  toast(T('Konto von „{n}“ wird gelöscht', { n: p.name }), () => {}, async () => {
    leaving.add(pid);
    try {
      while (cloudBusy) await cloudBusy.catch(() => {});
      const res = await sbAccount({ action: 'delete', pin }, await sbToken(pid));
      if (!res?.ok) throw new Error(T('Das Konto ließ sich nicht löschen.'));
    } catch (e) {
      leaving.delete(pid);
      toast(e.message || 'Das Konto ließ sich nicht löschen.');
      return;
    }
    // Lokal: Kopien fremder geteilter Termine entfernen, eigene Teilen-Markierungen lösen, Kontodaten vergessen
    const notes = await DB.byProfile('notes', pid), entries = await DB.byProfile('entries', pid);
    for (const n of notes) if (n.shared?.id) await dropCopy(pid, n.shared.id);
    const un = x => { const { share, ...rest } = x; return rest; };
    await rawBulk('notes', { put: notes.filter(n => n.share && !n.shared).map(un) });
    await rawBulk('entries', { put: entries.filter(e => e.share && !e.shared).map(un) });
    [acctKey(pid), tombKey(pid), shareKey(pid), bellKey(pid), contactsKey(pid)].forEach(k => store.del(k));
    leaving.delete(pid);
    await loadProfiles();
    if (S.profile?.id === pid) { S.profile = S.profiles.find(x => x.id === pid) || S.profile; await loadProfileData(); }
    render();
    toast(T('Konto gelöscht. „{n}“ gibt es jetzt nur noch auf diesem Gerät.', { n: p.name }));
  });
}

/* ---------- Geteilte Termine ---------- */

// Pro Profil: { [shareId]: { rev, base } } – die zuletzt abgeglichene Fassung, für das Zusammenführen
const shareKey = pid => `hk.share.${pid}`;
const shareState = pid => store.get(shareKey(pid), {});
const setShareState = (pid, st) => store.set(shareKey(pid), st);
const SH = { pid: null, owned: [], member: [] }; // letzte Antwort des Servers für das offene Profil
const contactsKey = pid => `hk.contacts.${pid}`;

// details: nur wenn die einladende Person „Details teilen“ eingeschaltet hat, sonst null
// Art und Geburtsjahr bestimmt nur, wem die Notiz gehört (deshalb nicht in EDIT_FIELDS)
const SHARED_FIELDS = { entry: ['title', 'date', 'end', 'time', 'loc', 'details', 'type', 'born'], series: ['title', 'recur', 'recurPast', 'pause', 'type', 'born', 'text'] };
// Mitändern dürfen bei einem einzelnen Termin Datum, Uhrzeit und Ort; den Namen ändert nur, wem die Notiz gehört
const EDIT_FIELDS = { entry: ['date', 'end', 'time', 'loc', 'details'], series: ['title', 'recur', 'recurPast', 'pause', 'text'] };
// Übersprungene Tage einer Serie bleiben persönlich
const noSkips = r => (r ? (({ skips, ...rest }) => rest)(r) : null);
const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const copyNoteId = (sid, pid) => `${sid}:${pid}`;
const copyEntryId = (sid, pid) => `${sid}:${pid}:e`;

// Was zu einem geteilten Termin gehört, aus den lokalen Daten
function shareTarget(pid, sid, kind, notes, entries) {
  const copy = notes.find(n => n.shared?.id === sid);
  if (copy) {
    if (kind === 'series') return { note: copy, copy: true };
    return { note: copy, entry: entries.find(e => e.shared === sid) || null, copy: true };
  }
  if (kind === 'series') { const n = notes.find(x => x.share?.id === sid); return n ? { note: n } : null; }
  const e = entries.find(x => x.share?.id === sid);
  return e ? { note: notes.find(n => n.id === e.noteId) || null, entry: e } : null;
}

function shareData(kind, t) {
  if (!t?.note || (kind === 'entry' && !t.entry)) return null;
  // Art und Geburtsjahr reisen mit, damit ein geteilter Geburtstag auch bei den anderen ein besonderer Tag ist
  const meta = { type: typeOf(t.note), ...(t.note.born ? { born: t.note.born } : {}) };
  // Text einer Notiz: nur, wenn er beim Teilen mitgeteilt wurde (Notizen ohne Datum, ab dieser Version)
  const text = (t.copy ? t.note.shared?.text : t.note.share?.text) ? t.note.text || '' : null;
  if (kind === 'series') return { title: t.note.title, color: t.note.color, recur: noSkips(t.note.recur), recurPast: (t.note.recurPast || []).map(noSkips), pause: !!t.note.pause, text, ...meta };
  const e = t.entry;
  // Eigener Termin: die Details nur, wenn geteilt. Kopie: die geteilten Details (die privaten bleiben auf dem Gerät).
  const details = t.copy ? (typeof e.sdetails === 'string' ? e.sdetails : null) : e.dShare ? e.details || '' : null;
  return { title: t.note.title, color: t.note.color, date: e.date, end: e.end || null, time: e.time || null, loc: e.loc || null, details, ...meta };
}

// Drei-Wege-Zusammenführung: geändert hat, wer von der letzten gemeinsamen Fassung abweicht. Haben beide geändert, gewinnt dieses Gerät.
function merge3(kind, base, local, server, fields) {
  const out = { ...server };
  for (const f of SHARED_FIELDS[kind]) {
    const mine = fields.includes(f) && !eq(local?.[f], base?.[f]);
    out[f] = mine ? local[f] : server[f];
    // Haken beide gleichzeitig in derselben Liste ab, zählt jede Zeile einzeln
    if ((f === 'details' || f === 'text') && mine && !eq(server?.[f], base?.[f]) && [base?.[f], local?.[f], server?.[f]].every(x => typeof x === 'string')) out[f] = mergeLines(base[f], local[f], server[f]);
  }
  // Ältere App-Versionen kennen „jedes Jahr“ nicht und schicken die Regel als leer zurück. Das ist keine echte Änderung:
  // Hatte der gemeinsame Stand eine jährliche Regel und der Server keine mehr, bleibt die eigene Regel.
  if (kind === 'series') {
    const yearly = d => [d?.recur, ...(d?.recurPast || [])].some(r => r?.freq === 'yearly');
    if (yearly(base) && !yearly(server) && yearly(local)) { out.recur = local.recur; out.recurPast = local.recurPast; }
  }
  out.color = server.color;
  return out;
}

// Zeilenweise zusammenführen: eigene Änderungen (abgehakt, neu, gelöscht) auf den Stand vom Server übertragen
function mergeLines(base, local, server) {
  const key = l => (/^[☐☑] /.test(l) ? `c:${l.slice(2)}` : `t:${l}`);
  const count = arr => arr.reduce((m, l) => m.set(key(l), (m.get(key(l)) || 0) + 1), new Map());
  const B = base.split('\n'), L = local.split('\n');
  const out = server.split('\n');
  const bState = new Map(B.map(l => [key(l), l]));
  const bCount = count(B), lCount = count(L);
  // Gelöscht: was im Stand davor war und bei mir fehlt
  for (const [k, n] of bCount) {
    let drop = n - (lCount.get(k) || 0);
    for (let i = out.length - 1; drop > 0 && i >= 0; i--) if (key(out[i]) === k) { out.splice(i, 1); drop--; }
  }
  // Abgehakt bzw. wieder geöffnet
  for (const l of L) {
    const k = key(l), b = bState.get(k);
    if (b !== undefined && b !== l && k.startsWith('c:')) { const i = out.findIndex(x => key(x) === k); if (i >= 0) out[i] = l; }
  }
  // Neu: hinter der Zeile einfügen, die bei mir davor steht
  const seen = new Map();
  L.forEach((l, j) => {
    const k = key(l), c = (seen.get(k) || 0) + 1;
    seen.set(k, c);
    if (c <= (bCount.get(k) || 0)) return;
    const prev = j > 0 ? key(L[j - 1]) : null;
    const at = prev ? out.findIndex(x => key(x) === prev) : -1;
    out.splice(at + 1 || (prev ? out.length : 0), 0, l);
  });
  const merged = out.join('\n');
  return typeof sortLists === 'function' ? sortLists(merged) : merged;
}

// Was von anderen kommt, wird vor dem Speichern geprüft: nur gültige Werte, so wie die App sie selbst anlegt
const isDay = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && !isNaN(Date.parse(x));
const cleanRecur = r => noSkips(validRecur(r));
function cleanShare(kind, d) {
  d = d && typeof d === 'object' ? d : {};
  const out = { title: String(d.title || '').slice(0, 60), color: d.color };
  if (TYPES.includes(d.type)) out.type = d.type;
  if (Number.isInteger(d.born) && d.born >= 1900 && d.born <= new Date().getFullYear()) out.born = d.born;
  if (kind === 'series') {
    out.recur = cleanRecur(d.recur);
    out.recurPast = Array.isArray(d.recurPast) ? d.recurPast.map(cleanRecur).filter(Boolean).slice(0, 50) : [];
    out.pause = !!d.pause;
    out.text = typeof d.text === 'string' ? d.text.slice(0, 4000) : null;
    return out;
  }
  out.date = isDay(d.date) ? d.date : null;
  out.end = out.date && isDay(d.end) && d.end > out.date ? d.end : null;
  out.time = out.end ? null : validTime(d.time);
  out.loc = validLoc(d.loc);
  out.details = typeof d.details === 'string' ? d.details.slice(0, 4000) : null;
  return out;
}

async function applyShare(pid, kind, t, data) {
  data = cleanShare(kind, data);
  const n = t.note;
  let nChanged = false, eChanged = false;
  if (n && data.title && n.title !== data.title) { n.title = data.title; nChanged = true; }
  // Art und Geburtsjahr gelten nur bei Kopien; die eigene Notiz behält ihre
  if (n && t.copy && data.type && n.type !== data.type) { n.type = data.type; nChanged = true; }
  if (n && t.copy && (n.born || null) !== (data.born || null)) { if (data.born) n.born = data.born; else delete n.born; nChanged = true; }
  if (kind === 'series' && n) {
    const keepSkips = (r, all) => (r ? { ...r, skips: (all.find(x => x?.start === r.start)?.skips || []) } : r);
    const old = [n.recur, ...(n.recurPast || [])].filter(Boolean);
    const recur = keepSkips(data.recur, old), past = (data.recurPast || []).map(r => keepSkips(r, old));
    if (!eq(cleanRecur(n.recur), data.recur)) { n.recur = recur; nChanged = true; }
    if (!eq((n.recurPast || []).map(cleanRecur), data.recurPast || [])) { n.recurPast = past; nChanged = true; }
    if (!!n.pause !== !!data.pause) { if (data.pause) n.pause = true; else delete n.pause; nChanged = true; }
    // Geteilter Text: bei Kopien immer, bei der eigenen Notiz nur, wenn er mitgeteilt wird
    if ((t.copy ? n.shared?.text : n.share?.text) && data.text != null && (n.text || null) !== (data.text || null)) {
      if (data.text) n.text = data.text; else delete n.text;
      nChanged = true;
    }
  }
  if (kind === 'entry' && t.entry) {
    const e = t.entry;
    // Geteilte Details: bei der einladenden Person in details (nur wenn sie teilt), bei Eingeladenen getrennt in sdetails
    const df = t.copy ? 'sdetails' : e.dShare ? 'details' : null;
    if (df && (data.details != null || t.copy) && !eq(e[df] ?? (t.copy ? null : ''), data.details ?? (t.copy ? null : ''))) {
      if (data.details == null) delete e[df]; else e[df] = data.details;
      e[`${df}At`] = Date.now();
      eChanged = true;
    }
    for (const f of ['date', 'end', 'time', 'loc']) {
      if (f === 'date' && !data.date) continue;
      if (eq(e[f], data[f])) continue;
      if (data[f] == null) delete e[f]; else e[f] = data[f];
      if (f === 'time') e.timeAt = Date.now();
      if (f === 'loc') e.locAt = Date.now();
      eChanged = true;
    }
  }
  if (nChanged) await DB.put('notes', n);
  if (eChanged) await DB.put('entries', t.entry);
  return nChanged || eChanged;
}

async function makeCopy(pid, s) {
  const d = cleanShare(s.kind, s.data);
  if (s.kind === 'entry' && !d.date) return;
  const color = COLORS.some(c => c[0] === d.color) ? d.color : COLORS[0][0];
  const note = { id: copyNoteId(s.id, pid), profileId: pid, title: String(d.title || '').slice(0, 60) || T('Termin'), color, createdAt: Date.now(), shared: { id: s.id, kind: s.kind, owner: s.owner_name || s.owner_handle, edit: !!s.can_edit, ...(typeof d.text === 'string' ? { text: true } : {}) } };
  if (d.type) note.type = d.type;
  if (d.born) note.born = d.born;
  if (s.kind === 'series') { note.recur = d.recur || null; if (d.recurPast?.length) note.recurPast = d.recurPast; if (d.pause) note.pause = true; if (d.text) note.text = d.text; }
  await DB.put('notes', note);
  if (s.kind === 'entry') {
    const e = { id: copyEntryId(s.id, pid), profileId: pid, noteId: note.id, date: d.date, status: 'planned', createdAt: Date.now(), shared: s.id };
    if (d.end && d.end > d.date) e.end = d.end;
    if (d.time) { e.time = d.time; e.timeAt = Date.now(); }
    if (d.loc) { e.loc = d.loc; e.locAt = Date.now(); }
    if (d.details != null) { e.sdetails = d.details; e.sdetailsAt = Date.now(); }
    await DB.put('entries', e);
  }
}

async function dropCopy(pid, sid) {
  const notes = await DB.byProfile('notes', pid), entries = await DB.byProfile('entries', pid);
  const n = notes.find(x => x.shared?.id === sid);
  if (!n) return false;
  await rawBulk('entries', { del: entries.filter(e => e.noteId === n.id).map(e => e.id) });
  await rawBulk('notes', { del: [n.id] });
  return true;
}

// Gelöscht (mit Gelöscht-Markierung) und länger als eine Minute her: Rückgängig ist vorbei
const goneFor = (pid, ids) => { const t = tombs(pid); return ids.some(id => t[id] && Date.now() - t[id] > 60000); };

async function sharesSync(pid) {
  const a = acct(pid);
  if (!a) return;
  const res = await sbRpc(pid, 'sync_shares');
  if (!res) return;
  const st = shareState(pid);
  let notes = await DB.byProfile('notes', pid), entries = await DB.byProfile('entries', pid);
  let changed = false;
  const notices = [];
  const reload = async () => { notes = await DB.byProfile('notes', pid); entries = await DB.byProfile('entries', pid); };

  // Eigene geteilte Termine
  for (const s of res.owned || []) {
    if (s.deleted) { delete st[s.id]; continue; }
    const t = shareTarget(pid, s.id, s.kind, notes, entries);
    if (!t) {
      const ids = s.kind === 'series' ? [notes.find(n => n.share?.id === s.id)?.id] : [];
      // Nicht mehr da: Notiz oder Termin wurde gelöscht. Erst nach der Rückgängig-Zeit absagen.
      const gone = goneFor(pid, Object.keys(tombs(pid)).filter(id => st[s.id]?.ids?.includes(id)).concat(ids.filter(Boolean)));
      if (gone) { await sbRpc(pid, 'delete_share', { p_id: s.id }); delete st[s.id]; }
      continue;
    }
    st[s.id] = { ...(st[s.id] || {}), ids: [t.note?.id, t.entry?.id].filter(Boolean) };
    changed = (await syncOne(pid, s, t, st, true)) || changed;
    // Antworten der Eingeladenen für die Glocke
    for (const m of s.members || []) {
      if (!m.responded_at || !['accepted', 'declined', 'left'].includes(m.status)) continue;
      notices.push({ key: `${s.id}|${m.uid}|${m.status}|${m.responded_at}`, at: Date.parse(m.responded_at), kind: m.status, who: m.name || m.handle, title: s.data?.title || '' });
    }
    if (changed) await reload();
  }
  // Termine, zu denen dieses Konto eingeladen ist
  const mine = new Set();
  for (const s of res.member || []) {
    const t = shareTarget(pid, s.id, s.kind, notes, entries);
    if (s.status !== 'accepted' || s.deleted) {
      if (t?.copy) {
        await dropCopy(pid, s.id);
        changed = true;
        if (s.deleted && s.status === 'accepted') notices.push({ key: `${s.id}|deleted`, at: Date.now(), kind: 'deleted', who: s.owner_name, title: t.note.title });
        await reload();
      }
      delete st[s.id];
      continue;
    }
    mine.add(s.id);
    if (!t) {
      // Angenommen, aber noch keine Kopie hier: Wurde sie gelöscht, ist das ein Austreten. Sonst anlegen (z. B. zweites Gerät).
      const ids = [copyNoteId(s.id, pid), copyEntryId(s.id, pid)];
      if (st[s.id] && goneFor(pid, ids)) { await sbRpc(pid, 'leave_share', { p_share: s.id }); delete st[s.id]; continue; }
      if (st[s.id] && ids.some(id => tombs(pid)[id])) continue; // Rückgängig ist noch möglich
      await makeCopy(pid, s);
      st[s.id] = { rev: s.rev, base: s.data };
      changed = true;
      await reload();
      continue;
    }
    if (s.kind === 'entry' && !t.entry) {
      // Nur der Termin wurde gelöscht, die Notiz steht noch: auch das ist ein Austreten
      if (goneFor(pid, [copyEntryId(s.id, pid)])) { await sbRpc(pid, 'leave_share', { p_share: s.id }); await dropCopy(pid, s.id); delete st[s.id]; changed = true; await reload(); }
      continue;
    }
    // Rechte und Name der einladenden Person aktuell halten
    const sh = { id: s.id, kind: s.kind, owner: s.owner_name || s.owner_handle, edit: !!s.can_edit, ...(s.kind === 'series' && typeof s.data?.text === 'string' ? { text: true } : {}) };
    if (!eq(t.note.shared, sh)) { t.note.shared = sh; await DB.put('notes', t.note); changed = true; }
    changed = (await syncOne(pid, s, t, st, false)) || changed;
    if (changed) await reload();
  }
  // Ausgeladen: Die Einladung ist ganz verschwunden
  for (const n of notes.filter(x => x.shared && !mine.has(x.shared.id) && !(res.member || []).some(s => s.id === x.shared.id))) {
    await dropCopy(pid, n.shared.id);
    notices.push({ key: `${n.shared.id}|removed`, at: Date.now(), kind: 'removed', who: n.shared.owner, title: n.title });
    delete st[n.shared.id];
    changed = true;
  }
  setShareState(pid, st);
  addNotices(pid, notices);
  if (S.profile?.id === pid) {
    SH.pid = pid; SH.owned = res.owned || []; SH.member = res.member || [];
    store.set(`hk.bell.cache.${pid}`, { member: SH.member.filter(s => s.status === 'pending' && !s.deleted) });
    if (changed && S.screen === 'app') { await loadProfileData(); refreshAll(); }
    updateBell();
  }
}

async function syncOne(pid, s, t, st, owner) {
  const local = shareData(s.kind, t);
  if (!local) return false;
  const prev = st[s.id];
  const fields = owner ? SHARED_FIELDS[s.kind] : s.can_edit ? EDIT_FIELDS[s.kind] : [];
  let merged;
  if (!prev?.base) merged = owner ? { ...s.data, ...local } : s.data;
  else merged = merge3(s.kind, prev.base, local, s.data, fields);
  let changed = false;
  if (!eq(pick(merged, s.kind), pick(local, s.kind))) changed = await applyShare(pid, s.kind, t, merged);
  let rev = s.rev;
  if (fields.length && !eq(pick(merged, s.kind), pick(s.data, s.kind))) {
    const r = await sbRpc(pid, 'update_share', { p_id: s.id, p_data: merged, p_rev: s.rev });
    if (r?.conflict) return changed; // jemand anderes war schneller: in der nächsten Runde zusammenführen
    if (r?.rev) rev = r.rev;
  }
  st[s.id] = { ...(st[s.id] || {}), rev, base: merged };
  return changed;
}
const pick = (d, kind) => Object.fromEntries(SHARED_FIELDS[kind].map(f => [f, d?.[f] ?? null]));

/* ---------- Einladen ---------- */

// Was im Tagesblatt angetippt wurde: ein einzelner Termin oder (bei Wiederholung) die ganze Serie
function shareSubject(id) {
  if (id.startsWith('v|')) { const n = noteById(id.split('|')[1]); return n ? { kind: 'series', note: n } : null; }
  if (id.startsWith('n|')) { const n = noteById(id.slice(2)); return n ? { kind: 'series', note: n } : null; }
  const e = S.entries.find(x => x.id === id);
  if (!e) return null;
  const n = noteById(e.noteId);
  if (!n) return null;
  if ((n.recur || n.recurPast?.length) && e.occ) return { kind: 'series', note: n };
  return { kind: 'entry', note: n, entry: e };
}

function subjectText(sub) {
  if (sub.kind === 'series') return T('„{t}“, {w}', { t: sub.note.title, w: sub.note.recur ? recurText(sub.note.recur) : sub.note.recurPast?.length ? T('Wiederholung beendet') : T('Notiz ohne Datum') });
  const e = sub.entry;
  return T('„{t}“, {w}', { t: sub.note.title, w: isRange(e) ? fmtSpan(e) : `${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}${timeOf(e) ? `, ${fmtTime(timeOf(e))}` : ''}` });
}

const STATUS_TXT = { pending: 'Eingeladen, noch keine Antwort', accepted: 'Hat angenommen', declined: 'Hat abgelehnt', left: 'Ist ausgetreten' };

function shareBtnHTML(id) {
  if (!sbOn()) return '';
  const sub = shareSubject(id);
  if (!sub) return '';
  const copy = sub.note.shared;
  if (copy) return `<button type="button" class="btn ghost sm" data-action="share" data-id="${esc(id)}">${T('Geteilt von {n}', { n: esc(copy.owner || '') })}</button>`;
  const sid = sub.kind === 'series' ? sub.note.share?.id : sub.entry.share?.id;
  const n = sid ? (SH.owned.find(s => s.id === sid)?.members || []).filter(m => m.status === 'pending' || m.status === 'accepted').length : 0;
  return `<button type="button" class="btn ghost sm" data-action="share" data-id="${esc(id)}">${n ? T('Geteilt mit {n}', { n }) : T('Teilen')}</button>`;
}

async function shareDialog(id) {
  const pid = S.profile.id;
  const sub = shareSubject(id);
  if (!sub) return;
  if (sub.note.shared) return sharedInfo(sub);
  if (!acct(pid)) {
    const go = await confirmDialog({ title: 'Zum Teilen brauchst du ein Konto', text: 'Mit einem Konto gleichen sich deine Daten zwischen deinen Geräten ab, und du kannst andere einladen. Deine Daten von diesem Gerät kommen mit.', ok: 'Konto einrichten', cancel: 'Später', danger: false });
    if (go) acctSetupDialog();
    return;
  }
  const sid = sub.kind === 'series' ? sub.note.share?.id : sub.entry.share?.id;
  const s = sid && SH.owned.find(x => x.id === sid);
  // Notiz: der Text reist mit (neu geteilt oder schon mit Text geteilt)
  const textShare = sub.kind === 'series' && typeOf(sub.note) === 'note' && (!sid || !!sub.note.share?.text);
  const members = (s?.members || []).filter(m => m.status !== 'left' || true);
  const contacts = store.get(contactsKey(pid), []).filter(c => !members.some(m => m.handle.toLowerCase() === c.handle.toLowerCase() && m.status !== 'declined' && m.status !== 'left'));
  openModal(`
    <form class="m-form share-form" novalidate>
      <h2 class="m-title">${T(textShare ? 'Notiz teilen' : sub.kind === 'series' ? 'Serie teilen' : 'Personen einladen')}</h2>
      <p class="m-text">${esc(subjectText(sub))}</p>
      ${members.length ? `<ul class="share-list">${members.map(m => `
        <li class="share-m">
          <span class="share-who"><b>${esc(m.name || m.handle)}</b><small>${esc(m.handle)}</small><small>${T(STATUS_TXT[m.status])}</small></span>
          <button type="button" class="icon-btn sm" data-remove="${m.uid}" aria-label="${T('{n} ausladen', { n: esc(m.name || m.handle) })}" title="${T('Ausladen')}">${ICON.x}</button>
          <label class="share-edit"><input type="checkbox" data-member="${m.uid}" ${m.can_edit ? 'checked' : ''}><span>${T('Darf ändern')}</span></label>
        </li>`).join('')}</ul>` : ''}
      ${contacts.length ? `<div class="quick share-contacts">${contacts.map(c => `<button type="button" class="qchip" data-contact="${esc(c.handle)}">${ICON.plus}${esc(c.name || c.handle)}</button>`).join('')}</div>` : ''}
      <label class="field"><span>${T('Öffentliche ID der Person')}</span><input name="handle" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${T('z. B. K7MQ-49TX')}"></label>
      <label class="check-row"><input type="checkbox" name="edit"><span><b>${T('Darf ändern')}</b><small>${T(textShare ? 'Darf Name und Text mit dir ändern. Löschen und weitere Personen einladen kannst nur du.' : sub.kind === 'series' ? 'Darf Name und Wiederholung mit dir ändern. Löschen und weitere Personen einladen kannst nur du.' : 'Darf Datum, Uhrzeit und Ort mit dir ändern. Löschen und weitere Personen einladen kannst nur du.')}</small></span></label>
      <p class="help">${T(textShare ? 'Geteilt werden Name, Text und Wiederholung. Fotos und Sprachmemos bleiben privat. Die Person muss die Einladung erst annehmen.' : 'Geteilt werden Name, Datum, Uhrzeit und Ort. Deine Notizen, Fotos und Sprachmemos bleiben privat. Die Person muss die Einladung erst annehmen.')}</p>
      <p class="m-error" role="alert"></p>
      <div class="m-actions">
        <button type="button" class="btn soft" data-action="close-modal">${T('Fertig')}</button>
        <button class="btn primary">${T('Einladen')}</button>
      </div>
    </form>`);
  const form = $('.share-form', modalLayer);
  const err = msg => { $('.m-error', form).textContent = T(msg); };
  form.querySelectorAll('[data-contact]').forEach(b => b.addEventListener('click', () => { form.handle.value = b.dataset.contact; form.handle.focus(); }));
  form.querySelectorAll('[data-member]').forEach(c => c.addEventListener('change', async () => {
    try { await sbRpc(pid, 'set_member', { p_share: sid, p_user: c.dataset.member, p_can_edit: c.checked }); toast(c.checked ? 'Darf jetzt mitändern' : 'Darf jetzt nur ansehen'); cloudSoon(300); }
    catch (e) { c.checked = !c.checked; err(e.message); }
  }));
  form.querySelectorAll('[data-remove]').forEach(b => b.addEventListener('click', async () => {
    const m = members.find(x => x.uid === b.dataset.remove);
    closeModal();
    const ok = await confirmDialog({ title: T('{n} ausladen?', { n: m.name || m.handle }), text: T('„{t}“ verschwindet dann aus dem Kalender von {n}.', { t: sub.note.title, n: m.name || m.handle }), ok: 'Ausladen' });
    if (!ok) return shareDialog(id);
    // Erst nach der Rückgängig-Zeit wirklich ausladen
    toast(T('{n} wird ausgeladen', { n: m.name || m.handle }), () => {}, async () => {
      try { await sbRpc(pid, 'remove_member', { p_share: sid, p_user: m.uid }); }
      catch (e) { toast(T('{n} ließ sich nicht ausladen: {e}', { n: m.name || m.handle, e: e.message })); return; }
      await sharesSync(pid).catch(() => {});
    });
  }));
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const h = form.handle.value.trim();
    if (!h) return err('Gib die öffentliche ID der Person ein.');
    if (h.toLowerCase() === acct(pid).handle.toLowerCase()) return err('Das ist deine eigene öffentliche ID.');
    if (!navigator.onLine) return err('Zum Einladen brauchst du Internet.');
    err('Wird eingeladen …');
    try {
      const shareId = await ensureShare(pid, sub);
      const r = await sbRpc(pid, 'invite', { p_share: shareId, p_handle: h, p_can_edit: form.edit.checked });
      if (r?.error === 'not_found') return err(T('Niemand hat die öffentliche ID „{h}“.', { h }));
      if (r?.error === 'self') return err('Das ist deine eigene öffentliche ID.');
      if (r?.error) return err('Die Einladung hat nicht geklappt.');
      const list = store.get(contactsKey(pid), []).filter(c => c.handle.toLowerCase() !== r.handle.toLowerCase());
      store.set(contactsKey(pid), [{ handle: r.handle, name: r.name }, ...list].slice(0, 30));
      await sharesSync(pid).catch(() => {});
      closeModal();
      toast(T('{n} ist eingeladen', { n: r.name || r.handle }));
      shareDialog(id);
    } catch (e) { err(e.message); }
  });
}

// Legt den geteilten Termin auf dem Server an (beim ersten Einladen)
async function ensureShare(pid, sub) {
  const holder = sub.kind === 'series' ? sub.note : sub.entry;
  if (holder.share?.id) return holder.share.id;
  const id = uid();
  // Eine Notiz teilt ihren Text mit (z. B. eine Packliste). Gilt für neu geteilte, bestehende bleiben, wie sie sind.
  const text = sub.kind === 'series' && typeOf(sub.note) === 'note';
  const data = shareData(sub.kind, { note: text ? { ...sub.note, share: { text: true } } : sub.note, entry: sub.entry });
  const r = await sbRpc(pid, 'create_share', { p_id: id, p_kind: sub.kind, p_data: data });
  if (r?.error) throw new CloudError(T('Die Einladung hat nicht geklappt.'), 409);
  holder.share = { id, kind: sub.kind, ...(text ? { text: true } : {}) };
  await DB.put(sub.kind === 'series' ? 'notes' : 'entries', holder);
  const st = shareState(pid);
  st[id] = { rev: r.rev || 1, base: data, ids: [sub.note.id, sub.entry?.id].filter(Boolean) };
  setShareState(pid, st);
  return id;
}

function sharedInfo(sub) {
  const sh = sub.note.shared;
  openModal(`
    <h2 class="m-title">${T('Geteilter Termin')}</h2>
    <p class="m-text">${esc(subjectText(sub))}</p>
    <p class="help">${T(sh.edit ? '{n} hat dich eingeladen. Du darfst den Termin mitändern. Abhaken, eigene Notizen, Fotos und Sprachmemos bleiben bei dir.' : '{n} hat dich eingeladen. Ändern kann nur {n}. Abhaken, eigene Notizen, Fotos und Sprachmemos bleiben bei dir.', { n: esc(sh.owner || '') })}</p>
    <div class="m-actions">
      <button class="btn danger" data-action="share-leave" data-id="${esc(sub.note.id)}">${T('Austreten')}</button>
      <button class="btn primary" data-action="close-modal">${T('Fertig')}</button>
    </div>`);
}

// Austreten = die Kopie löschen. Der Abgleich meldet das nach der Rückgängig-Zeit dem Server.
async function shareLeave(noteId) {
  closeModal();
  const n = noteById(noteId);
  if (!n?.shared) return;
  const ok = await confirmDialog({ title: T('„{n}“ verlassen?', { n: n.title }), text: T('Der Termin verschwindet aus deinem Kalender, und du bekommst keine Änderungen von {o} mehr.', { o: n.shared.owner || '' }), ok: 'Austreten' });
  if (!ok) return;
  const es = S.entries.filter(e => e.noteId === noteId);
  await DB.del('notes', noteId);
  await DB.bulk('entries', { del: es.map(e => e.id) });
  S.notes = S.notes.filter(x => x.id !== noteId);
  S.entries = S.entries.filter(e => e.noteId !== noteId);
  refreshAll();
  toast(T('„{n}“ verlassen', { n: n.title }), async () => {
    await DB.put('notes', n);
    await DB.bulk('entries', { put: es });
    S.notes.push(n);
    S.entries.push(...es);
    refreshAll();
  });
  setTimeout(() => cloudSoon(1000), 62000);
}

// Ändern bei einem geteilten Termin ohne Recht: Hinweis statt Bearbeiten. Gibt true zurück, wenn gesperrt.
function sharedLocked(n, field) {
  const sh = n?.shared;
  if (!sh) return false;
  if (!sh.edit) { toast(T('Diesen Termin kann nur {n} ändern.', { n: sh.owner || '' })); return true; }
  if (field === 'title' && sh.kind === 'entry') { toast(T('Den Namen kann nur {n} ändern.', { n: sh.owner || '' })); return true; }
  return false;
}

/* ---------- Glocke ---------- */

const bellKey = pid => `hk.bell.${pid}`;
function addNotices(pid, list) {
  const b = store.get(bellKey(pid), { seen: 0, items: [], keys: [] });
  // Beim ersten Abgleich nach dem Einrichten (z. B. neues Gerät) sind alte Antworten schon bekannt
  if (!b.started) { b.started = true; b.seen = Date.now(); b.items = list.slice().sort((x, y) => y.at - x.at).slice(0, 30); b.keys = list.map(n => n.key); store.set(bellKey(pid), b); return; }
  if (!list.length) return;
  const known = new Set(b.keys || []);
  for (const n of list) if (!known.has(n.key)) { b.items.unshift(n); known.add(n.key); }
  b.items = b.items.sort((x, y) => y.at - x.at).slice(0, 30);
  b.keys = [...known].slice(-300);
  store.set(bellKey(pid), b);
}

function pendingInvites(pid = S.profile?.id) {
  if (SH.pid === pid) return SH.member.filter(s => s.status === 'pending' && !s.deleted);
  return store.get(`hk.bell.cache.${pid}`, { member: [] }).member;
}

function bellCount(pid = S.profile?.id) {
  if (!acct(pid)) return 0;
  const b = store.get(bellKey(pid), { seen: 0, items: [] });
  return pendingInvites(pid).length + b.items.filter(n => n.at > b.seen).length;
}

function bellHTML() {
  if (!S.profile || !acct(S.profile.id)) return '';
  const n = bellCount();
  return `<button class="bell-btn" data-action="bell" aria-label="${n ? T('Benachrichtigungen, {n} neu', { n }) : T('Benachrichtigungen')}">${ICON.bell}${n ? `<b class="bell-n" aria-hidden="true">${n > 9 ? '9+' : n}</b>` : ''}</button>`;
}

function updateBell() {
  const el = $('.bell-btn');
  if (!el || S.screen !== 'app') return;
  el.outerHTML = bellHTML();
}

const NOTICE_TXT = {
  accepted: '{w} hat „{t}“ angenommen.',
  declined: '{w} hat „{t}“ abgelehnt.',
  left: '{w} ist aus „{t}“ ausgetreten.',
  deleted: '{w} hat „{t}“ abgesagt.',
  removed: '{w} hat dich aus „{t}“ ausgeladen.',
};

function inviteWhen(s) {
  const d = s.data || {};
  if (s.kind === 'series') return d.recur ? recurText(d.recur) : '';
  if (!d.date) return '';
  if (d.end && d.end > d.date) return fmtSpan(d);
  const t = validTime(d.time);
  return `${fmt(d.date, { weekday: 'short' })} ${fmtShort(d.date)}${t ? `, ${fmtTime(t)}` : ''}`;
}

async function bellDialog() {
  const pid = S.profile.id;
  const b = store.get(bellKey(pid), { seen: 0, items: [] });
  const seenBefore = b.seen;
  store.set(bellKey(pid), { ...b, seen: Date.now() });
  const render = () => {
    const inv = pendingInvites(pid);
    const items = store.get(bellKey(pid), { items: [] }).items;
    return `
      <div class="menu bell-menu">
        <h2 class="m-title">${T('Benachrichtigungen')}</h2>
        <h3 class="bell-h">${T('Einladungen')}</h3>
        ${inv.length ? `<ul class="bell-list">${inv.map(s => `
          <li class="bell-inv">
            <p><b>${esc(s.owner_name || s.owner_handle)}</b> ${T('lädt dich ein:')} „${esc(s.data?.title || '')}“</p>
            <small>${esc(inviteWhen(s))}${s.can_edit ? ` · ${T('du darfst mitändern')}` : ''}</small>
            <div class="bell-act">
              <button class="btn soft sm" data-answer="0" data-id="${s.id}">${T('Ablehnen')}</button>
              <button class="btn primary sm" data-answer="1" data-id="${s.id}">${T('Annehmen')}</button>
            </div>
          </li>`).join('')}</ul>` : `<p class="help">${T('Keine offenen Einladungen.')}</p>`}
        ${items.length ? `<h3 class="bell-h">${T('Neuigkeiten')}</h3><ul class="bell-list">${items.map(n => `
          <li class="bell-news ${n.at > seenBefore ? 'new' : ''}"><p>${esc(T(NOTICE_TXT[n.kind] || '', { w: n.who || '', t: n.title || '' }))}</p><small>${new Date(n.at).toLocaleString(LOC(), { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</small></li>`).join('')}</ul>` : ''}
        <button class="btn soft wide" data-action="close-modal">${T('Schließen')}</button>
      </div>`;
  };
  const wire = () => modalLayer.querySelectorAll('[data-answer]').forEach(btn => btn.addEventListener('click', () => answerInvite(btn.dataset.id, btn.dataset.answer === '1')));
  openModal(render());
  wire();
  updateBell();
  if (navigator.onLine) sharesSync(pid).then(() => { if ($('.bell-menu')) { openModal(render()); wire(); } }).catch(() => {});
}

async function answerInvite(sid, accept) {
  const pid = S.profile.id;
  const s = pendingInvites(pid).find(x => x.id === sid);
  if (!s) return;
  if (!navigator.onLine) { toast('Zum Antworten brauchst du Internet.'); return; }
  try { await sbRpc(pid, 'respond', { p_share: sid, p_accept: accept }); } catch (e) { toast(e.message); return; }
  closeModal();
  await sharesSync(pid).catch(() => {});
  if (accept) toast(T('„{t}“ steht jetzt in deinem Kalender', { t: s.data?.title || '' }));
  else toast(T('Einladung zu „{t}“ abgelehnt', { t: s.data?.title || '' }), async () => {
    await sbRpc(pid, 'respond', { p_share: sid, p_accept: null });
    await sharesSync(pid).catch(() => {});
  });
}

/* ---------- Aktionen ---------- */

Object.assign(actions, {
  'acct-login': acctLoginDialog,
  'new-account': newAccountDialog,
  'acct-setup': () => { closeModal(); acctSetupDialog(); },
  'acct-copy': acctCopy,
  'acct-handle': () => { closeModal(); acctHandleDialog(); },
  'acct-now': async () => { const pid = S.profile.id; toast('Wird abgeglichen …'); try { await cloudSync(pid, { force: true }); toast(acct(pid)?.lastError ? T(acct(pid).lastError) : 'Alles abgeglichen'); } catch (e) { toast(e instanceof CloudError ? e.message : 'Der Abgleich ist fehlgeschlagen.'); } },
  'acct-relogin': () => { closeModal(); acctRelogin(); },
  'acct-signout': () => { closeModal(); acctSignOut(); },
  'acct-email': () => { closeModal(); acctEmailDialog(); },
  'acct-delete': () => { closeModal(); acctDeleteDialog(); },
  share: el => { closeModal(); shareDialog(el.dataset.id); },
  'share-leave': el => shareLeave(el.dataset.id),
  bell: bellDialog,
});
