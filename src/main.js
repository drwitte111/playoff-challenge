import './style.css';
import { auth, db, SEASON_ID } from './firebase.js';
import { nameToEmail, normalizeName, pinToPassword, validPin } from './names.js';
import {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, updateProfile, signOut,
  reauthenticateWithCredential, EmailAuthProvider, updatePassword,
} from 'firebase/auth';
import {
  collection, doc, onSnapshot, getDoc, getDocFromCache, getDocFromServer, getDocsFromServer, setDoc, deleteDoc, updateDoc, serverTimestamp, Timestamp, writeBatch,
  deleteField, disableNetwork, enableNetwork, FieldPath, arrayUnion, arrayRemove,
} from 'firebase/firestore';
import { ROUNDS, SLOTS, SLOT_POSITIONS, POSITIONS, basePoints, multiplierFor } from './scoring.js';
import { mergeBuckets, revealPlan } from './picks.js';
import { syncOnce, fetchPlayoffField, fetchRoster, planPool } from './espn.js';

const ROUND_NAMES = { wildcard: 'Wild Card', divisional: 'Divisional', conference: 'Conference', superbowl: 'Super Bowl' };
const STAT_FIELDS = [
  ['passYds', 'Pass Yds'], ['rushYds', 'Rush Yds'], ['rec', 'Rec'], ['recYds', 'Rec Yds'],
  ['td', 'TD'], ['turnovers', 'INT/Fum'],
];
const K_FIELDS = [['xp', 'XP made'], ['xpMiss', 'XP missed'], ['fg', 'FG made'], ['fgYds', 'FG yds (total)'], ['fgMiss19', 'FG miss <20']];
const DEF_FIELDS = [['sacks', 'Sacks'], ['defInt', 'INT'], ['fumRec', 'Fum rec'], ['ff', 'Forced fum'], ['safety', 'Safety'],
  ['blk', 'Blocked'], ['dstTd', 'TD'], ['ptsAllowed', 'Pts allowed'], ['ydsAllowed', 'Yds allowed']];
const LINEUP_SIZE = SLOTS.length;
const seasonPath = `seasons/${SEASON_ID}`;
const app = document.getElementById('app');

// ---------- state ----------
// Picks are stored per round per NFL team ("wildcard_KC"), so each bucket
// locks and is revealed to everyone at that team's kickoff.
const S = {
  compact: !!localStorage.getItem('compactBoard'),
  user: null, authReady: false, isAdmin: false,
  season: null, players: new Map(), nflTeams: new Map(), stats: new Map(),
  revealed: {}, // round -> { uid: { TEAM: slots } }, copied at kickoff by the sync
  revealedTeams: {}, // round -> Set(TEAM)
  entries: new Map(),
  picks: new Map(), // uid -> Map(pickId -> slots)
  draft: {}, // round -> slots being edited
  draftRound: null, boardRound: null, newTeamName: '', msg: null, signupMode: false,
  adminTab: 'season', adminRound: null, bulk: '', seasonDraft: {},
  liveSync: localStorage.getItem('liveSync') === '1', syncing: false, syncInfo: null, // ESPN stat sync (commissioner)
};
let dataUnsubs = [];
// First answers needed before a page is worth drawing (cached copies count).
const NEEDED = ['season', 'players', 'nflTeams', 'live', 'entries', 'admin', 'mypicks'];
const loaded = new Set();
let loadStart = 0;
const dataReady = () => NEEDED.every((k) => loaded.has(k));
const markLoaded = (k) => { if (!loaded.has(k)) { loaded.add(k); if (dataReady()) render(true); } };
const pickListeners = new Map(); // uid -> unsub (own picks, or everyone's for admins)
const fetched = new Set(); // `${uid}/${pickId}` already read after kickoff

// ---------- helpers ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });
const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const currentRound = () => S.season?.currentRound || 'wildcard';
const kickoff = (team, round) => S.nflTeams.get(team)?.kickoffs?.[round]?.toDate?.() || null;
// A finished round is fully public and locked, even for teams that never kicked off in it
// (bye teams in the Wild Card), so everyone computes the same multipliers.
const roundOver = (round) => ROUNDS.indexOf(round) < ROUNDS.indexOf(currentRound());
const started = (team, round) => { if (roundOver(round)) return true; const t = kickoff(team, round); return !!t && Date.now() >= t.getTime(); };
// Wild Card only: the schedule is in and this team isn't on it.
const isBye = (team, round) => round === 'wildcard' && !kickoff(team, round) && !S.nflTeams.get(team)?.opponents?.[round] && [...S.nflTeams.values()].some((t) => t.kickoffs?.[round]);
const teamAlive = (team, round) => {
  const elim = S.nflTeams.get(team)?.eliminatedRound;
  return !elim || ROUNDS.indexOf(elim) >= ROUNDS.indexOf(round);
};
const allTeams = () => [...new Set([...S.players.values()].map((p) => p.team))].sort();
const roundTeams = (round) => allTeams().filter((t) => teamAlive(t, round));
// Every team still alive in this round has kicked off: unknown slots are empty, not hidden.
const roundAllStarted = (round) => roundTeams(round).every((t) => started(t, round));
const toLocalInput = (d) => (d ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
const when = (d) => d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const whenShort = (d) => d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
function until(d) {
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return 'started';
  const h = Math.floor(ms / 3.6e6), m = Math.floor((ms % 3.6e6) / 6e4);
  return h >= 48 ? `${Math.floor(h / 24)} days` : h ? `${h}h ${m}m` : `${m}m`;
}
const shortName = (name) => { const p = name.split(' '); return p.length > 1 ? `${p[0][0]}. ${p.slice(1).join(' ')}` : name; };
// A team defense reads "BUF D/ST" (board) or "BUF D" (compact) rather than a shortened name.
const shortOf = (p) => (p.pos === 'DEF' ? `${p.team} D/ST` : shortName(p.name));
const tinyOf = (p) => (p.pos === 'DEF' ? `${p.team} D` : tinyName(p.name));
function flash(text, ok = true) { S.msg = { text, ok }; render(true); setTimeout(() => { if (S.msg?.text === text) { S.msg = null; render(); } }, 4000); }
const toast = document.createElement('div'); toast.id = 'toast'; document.body.appendChild(toast);
// A message that doesn't replace the page under an open field or picker.
function note(text, ok = true) { S.msg = { text, ok }; renderToast(); render(); setTimeout(() => { if (S.msg?.text === text) { S.msg = null; renderToast(); render(); } }, 4000); }
function renderToast() {
  toast.className = S.msg ? `msg ${S.msg.ok ? 'ok' : 'err'} show` : '';
  toast.textContent = S.msg?.text || '';
}
const multBadge = (m) => (m ? `<span class="mbadge m${m}">×${m}</span>` : '');
const multLegend = () => [1, 2, 3, 4].map(multBadge).join(' ');
const sortObj = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v).sort());

// uid -> { round: { slots } } built from whatever buckets this user can see.
// Everyone, the commissioner included, only sees another person's pick once
// that player's game has kicked off. (`all` is for the commissioner's
// "lineup submitted?" counts, which never show names.)
function lineupsOf(uid, all = false) {
  const byRound = {};
  const mine = uid === S.user?.uid;
  for (const [id, slots] of S.picks.get(uid) || []) {
    const [round, team] = id.split('_');
    if (!mine && !all && !started(team, round)) continue;
    (byRound[round] ??= []).push([team, slots]);
  }
  return Object.fromEntries(Object.entries(byRound).map(([round, buckets]) =>
    [round, { slots: mergeBuckets(buckets, (t) => kickoff(t, round)?.getTime() ?? null) }]));
}

// ---------- scoring ----------
// Drop floating-point dust, so equal scores are really equal and tied teams share a rank.
const cents = (n) => Math.round(n * 100) / 100;
function scoreEntry(uid) {
  const lu = lineupsOf(uid);
  const byRound = {}; let total = 0;
  ROUNDS.forEach((r, i) => {
    const slots = lu[r]?.slots;
    if (!slots) return;
    let pts = 0;
    for (const slot of SLOTS) {
      const pid = slots[slot]; if (!pid) continue;
      const st = S.stats.get(`${r}_${pid}`);
      if (st) pts += basePoints(st) * multiplierFor(lu, slot, i);
    }
    byRound[r] = cents(pts); total += pts;
  });
  return { byRound, total: cents(total), lu };
}

// ---------- data subscriptions ----------
const trackerUnsubs = [];
function subscribeData() {
  dataUnsubs.forEach((u) => u()); dataUnsubs = [];
  const onErr = (e) => console.error(e);
  loadStart = Date.now(); setTimeout(() => render(), 8000); // "still connecting" note
  dataUnsubs.push(onSnapshot(doc(db, seasonPath), (d) => { S.season = d.exists() ? d.data() : null; markLoaded('season'); render(); },
    (e) => { onErr(e); markLoaded('season'); }));
  // Bundled documents: a whole app open is a handful of reads, and a stat
  // update is one read per open app (see docs/DATA_MODEL.md).
  const one = (path, key, apply) => dataUnsubs.push(onSnapshot(doc(db, path), (d) => {
    apply(d.exists() ? d.data() : {}); markLoaded(key); render();
  }, (e) => { onErr(e); markLoaded(key); }));
  one(`${seasonPath}/public/players`, 'players', (d) => {
    S.players.clear();
    for (const [id, p] of Object.entries(d.players || {})) S.players.set(id, { id, ...p });
    syncPicks();
  });
  one(`${seasonPath}/public/teams`, 'nflTeams', (d) => {
    S.nflTeams.clear();
    for (const [id, t] of Object.entries(d.teams || {})) S.nflTeams.set(id, { id, ...t });
    scheduleKickoffTimers(); syncPicks();
  });
  dataUnsubs.push(onSnapshot(collection(db, `${seasonPath}/live`), (qs) => {
    S.stats.clear(); S.revealed = {}; S.revealedTeams = {};
    qs.forEach((d) => {
      const r = d.id, data = d.data();
      for (const [pid, st] of Object.entries(data.stats || {})) S.stats.set(`${r}_${pid}`, { pid, round: r, ...st });
      S.revealed[r] = data.revealed || {};
      S.revealedTeams[r] = new Set(data.revealedTeams || []);
    });
    syncPicks(); markLoaded('live'); render();
  }, (e) => { onErr(e); markLoaded('live'); }));
  dataUnsubs.push(onSnapshot(collection(db, `${seasonPath}/entries`), (qs) => {
    S.entries.clear(); qs.forEach((d) => S.entries.set(d.id, { id: d.id, ...d.data() }));
    syncPicks(); markLoaded('entries'); render();
  }, (e) => { onErr(e); markLoaded('entries'); }));
  dataUnsubs.push(onSnapshot(doc(db, `admins/${S.user.uid}`), (d) => {
    S.isAdmin = d.exists(); syncPicks(); markLoaded('admin'); render();
    if (S.isAdmin && !trackerUnsubs.length) {
      // Commissioner only: the tracker's heartbeat and the saved GitHub key.
      trackerUnsubs.push(onSnapshot(doc(db, `${seasonPath}/public/sync`), (x) => { S.tracker = x.data() || null; render(); }, () => {}));
      trackerUnsubs.push(onSnapshot(doc(db, 'secrets/github'), (x) => { S.ghToken = x.data()?.token || ''; render(); }, () => {}));
    }
    if (S.isAdmin && S.liveSync) setTimeout(() => syncEspn(), 3000);
  }, () => markLoaded('admin')));
}

function listenPicks(uid) {
  if (pickListeners.has(uid)) return;
  pickListeners.set(uid, onSnapshot(collection(db, `${seasonPath}/entries/${uid}/picks`), (qs) => {
    const m = new Map(); qs.forEach((d) => m.set(d.id, d.data().slots || {}));
    S.picks.set(uid, m); if (uid === S.user?.uid) markLoaded('mypicks'); render();
  }, () => { pickListeners.delete(uid); if (uid === S.user?.uid) markLoaded('mypicks'); }));
}

// Own picks (and everyone's, for admins) are live. Everyone else's picks come
// from the round's live document, where the sync copies each team's picks at
// kickoff. Only if that copy is late (sync not running) are the locked
// buckets read one by one, from the device copy when possible.
const FALLBACK_AFTER_MS = 3 * 60e3;
function syncPicks() {
  if (!S.user) return;
  listenPicks(S.user.uid);
  for (const uid of S.entries.keys()) {
    if (uid === S.user.uid) continue;
    if (S.isAdmin) { listenPicks(uid); continue; }
    for (const round of ROUNDS) {
      const copy = S.revealed[round]?.[uid] || {};
      for (const team of allTeams()) {
        if (!started(team, round)) continue;
        const id = `${round}_${team}`, key = `${uid}/${id}`;
        if (S.revealedTeams[round]?.has(team)) {
          const m = S.picks.get(uid) || new Map();
          if (copy[team]) m.set(id, copy[team]); else m.delete(id);
          S.picks.set(uid, m); continue;
        }
        const k = kickoff(team, round);
        if (k && Date.now() - k.getTime() < FALLBACK_AFTER_MS) continue;
        if (fetched.has(key)) continue;
        fetched.add(key);
        const ref = doc(db, `${seasonPath}/entries/${uid}/picks/${id}`);
        getDocFromCache(ref).catch(() => getDoc(ref)).then((d) => {
          const m = S.picks.get(uid) || new Map();
          if (d.exists()) m.set(id, d.data().slots || {}); else m.delete(id);
          S.picks.set(uid, m); render();
        }, () => { fetched.delete(key); reconnectSoon(); });
      }
    }
  }
}
// A read denied right at kickoff can be the open connection's pre-kickoff
// state; reconnect once and try again.
let reconnecting = null;
function reconnectSoon() {
  if (reconnecting) return;
  reconnecting = setTimeout(async () => {
    try { await disableNetwork(db); await enableNetwork(db); } finally { reconnecting = null; syncPicks(); }
  }, 3000);
}
setInterval(() => { syncPicks(); render(); }, 30000);

let kickoffTimers = [];
function scheduleKickoffTimers() {
  kickoffTimers.forEach(clearTimeout);
  const now = Date.now();
  kickoffTimers = [...S.nflTeams.values()].flatMap((t) => Object.values(t.kickoffs || {}))
    .map((ts) => ts.toDate().getTime()).filter((t) => t > now && t - now < 2 ** 31 - 1)
    .map((t) => setTimeout(() => { syncPicks(); render(); }, t - now + 1500));
}

function clearData() {
  dataUnsubs.forEach((u) => u()); dataUnsubs = [];
  pickListeners.forEach((u) => u()); pickListeners.clear(); fetched.clear(); loaded.clear();
  trackerUnsubs.splice(0).forEach((u) => u());
  Object.assign(S, { season: null, isAdmin: false, draft: {}, draftRound: null, tracker: null, ghToken: '' });
  [S.players, S.nflTeams, S.stats, S.entries, S.picks].forEach((m) => m.clear());
}

// ---------- ESPN live sync (commissioner's open app) ----------
// Every minute: fill this week's kickoff times and pull box-score stats for
// games that have started. Anyone's app shows the new stats instantly.
const espnFinals = new Map(); // finished games: a few more reads for late corrections, then skipped
async function syncEspn(manual = false) {
  if (!S.isAdmin || S.syncing || !S.players.size) return;
  S.syncing = true; render();
  try {
    const kicks = {}, lines = {};
    const r = await syncOnce({
      currentRound: currentRound(),
      players: [...S.players.values()],
      kickoffMs: (team, round) => kickoff(team, round)?.getTime() ?? null,
      stats: S.stats, finals: espnFinals,
      opponentOf: (team, round) => S.nflTeams.get(team)?.opponents?.[round] ?? null,
      writeKickoff: (team, round, date, opp) => {
        const e = (kicks[team] ??= {});
        if (date) (e.kickoffs ??= {})[round] = Timestamp.fromDate(date);
        if (opp) (e.opponents ??= {})[round] = opp;
      },
      writeStat: (id, { pid, round, ...st }) => { ((lines[round] ??= {}))[pid] = st; },
    });
    try {
      if (Object.keys(kicks).length) await setDoc(doc(db, `${seasonPath}/public/teams`), { teams: kicks }, { merge: true });
      for (const [round, stats] of Object.entries(lines)) await setDoc(doc(db, `${seasonPath}/live/${round}`), { stats }, { merge: true });
    } catch (e) { espnFinals.clear(); throw e; } // not saved: read finished games again
    await revealFromAdmin();
    S.syncInfo = { at: new Date(), ok: !r.errors.length, error: r.errors.join(' | '), ...r };
    if (manual && r.errors.length) flash(`Synced, but could not read ${r.errors.join(' | ')}`, false);
    else if (manual) flash(r.round ? `Synced: ${r.stats} stat line(s), ${r.kickoffs} kickoff(s) updated.` : 'No playoff games this week.');
  } catch (e) {
    console.error(e);
    S.syncInfo = { at: new Date(), ok: false, error: e.message };
    if (manual) flash(`Sync failed: ${e.message}`, false);
  } finally { S.syncing = false; render(); }
}
setInterval(() => { if (S.liveSync) syncEspn(); }, 60000);

// Backup for the GitHub sync: the commissioner may read every pick, so this app can copy
// kicked-off teams' picks into the live documents too. Everything is read from the server
// first: this device's copy can be out of date, and what is published here is what everyone sees.
async function revealFromAdmin() {
  if (!S.isAdmin) return;
  const due = (nflTeams, season) => ROUNDS.map((round) => {
    const shown = S.revealedTeams[round] || new Set(), teams = allTeams();
    const plan = revealPlan({ round, teams, shown, currentRound: season?.currentRound || 'wildcard', seasonOver: !!season?.seasonOver,
      kickoffMs: (t) => nflTeams(t)?.kickoffs?.[round]?.toMillis?.() ?? null });
    // A finished round is public even for teams that never kicked off in it.
    return { round, hide: plan.hide, show: plan.over ? teams.filter((t) => !shown.has(t)) : plan.show };
  }).filter((x) => x.show.length || x.hide.length);
  if (!due((t) => S.nflTeams.get(t), S.season).length) return;
  const [teamsDoc, seasonDoc, entries] = await Promise.all([getDocFromServer(doc(db, `${seasonPath}/public/teams`)),
    getDocFromServer(doc(db, seasonPath)), getDocsFromServer(collection(db, `${seasonPath}/entries`))]);
  const fresh = teamsDoc.data()?.teams || {};
  for (const { round, show, hide } of due((t) => fresh[t], seasonDoc.data())) {
    if (hide.length) await setDoc(doc(db, `${seasonPath}/live/${round}`), unreveal(round, hide), { merge: true });
    if (!show.length) continue;
    const revealed = {};
    await Promise.all(entries.docs.flatMap(({ id: uid }) => show.map(async (t) => {
      const d = await getDocFromServer(doc(db, `${seasonPath}/entries/${uid}/picks/${round}_${t}`));
      if (d.exists()) (revealed[uid] ??= {})[t] = d.data().slots || {};
    })));
    await setDoc(doc(db, `${seasonPath}/live/${round}`), { revealed, revealedTeams: arrayUnion(...show) }, { merge: true });
  }
}
// Take published picks back after a kickoff was moved later or cleared; they are copied again
// at the real kickoff.
function unreveal(round, teams) {
  const revealed = {};
  for (const [uid, by] of Object.entries(S.revealed[round] || {})) for (const t of teams) if (by[t]) (revealed[uid] ??= {})[t] = deleteField();
  return { revealedTeams: arrayRemove(...teams), ...(Object.keys(revealed).length ? { revealed } : {}) };
}

// ---------- routing ----------
function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  return { name: parts[0] || 'standings', arg: parts[1] };
}
window.addEventListener('hashchange', () => { S.msg = null; S.seasonDraft = {}; render(true); });

let raf = 0, pending = false;
// A press and its click must land on the same element: redrawing in between would swallow the
// click. Hold redraws from the press until just after the click.
let pressed = false, pressTimer = 0;
const release = (ms) => { clearTimeout(pressTimer); pressTimer = setTimeout(() => { pressed = false; if (pending) render(); }, ms); };
addEventListener('pointerdown', () => { pressed = true; release(5000); }, true);
addEventListener('pointerup', () => release(400), true);
addEventListener('pointercancel', () => release(0), true);
addEventListener('click', () => { if (pressed) release(0); }, true);
document.addEventListener('focusout', () => setTimeout(() => { if (pending) render(); }, 0));
// iPhone: after a dropdown picker or keyboard closes, Safari can keep the shrunken screen
// height, leaving the bottom tab bar floating mid-screen until the next scroll. A 1px scroll
// nudge makes it re-measure.
function nudgeViewport() { const x = scrollX, y = scrollY; scrollTo(x, y + 1); scrollTo(x, y); }
document.addEventListener('focusout', () => { setTimeout(nudgeViewport, 80); setTimeout(nudgeViewport, 500); });
window.visualViewport?.addEventListener('resize', () => setTimeout(nudgeViewport, 80));
addEventListener('pageshow', () => setTimeout(nudgeViewport, 80));
function render(force = false) {
  if (force) { cancelAnimationFrame(raf); raf = 0; draw(true); return; }
  if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(false); });
}

function draw(navigated) {
  renderToast();
  const bulk = document.getElementById('bulk'); if (bulk) S.bulk = bulk.value;
  const ln = document.getElementById('loginName'); if (ln) S.loginName = ln.value;
  renderHeader();
  if (!S.authReady) return;
  // Don't redraw under someone mid-edit (typing, or a dropdown open); catch up when they leave the field.
  const a = document.activeElement;
  const editing = app.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
  if (!navigated && (editing || pressed)) { pending = true; return; }
  pending = false;
  // iPhone: a field removed while the keyboard is up leaves the screen height wrong (the bottom
  // tab bar floats mid-screen). Leaving the field first lets the keyboard close normally.
  if (editing) a.blur();
  // Signed out, nothing on the page changes by itself: a background redraw would only wipe a typed PIN.
  if (!S.user) { if (navigated || !document.getElementById('authForm')) show(viewSignedOut(), true); return; }
  if (!dataReady()) { show(viewLoading(), navigated); return; }
  const r = route();
  app.classList.toggle('wide', r.name === 'board');
  const views = { standings: viewStandings, board: viewBoard, team: viewTeam, lineup: viewLineup, stats: viewStats, rules: viewRules, admin: viewAdmin };
  show((views[r.name] || viewStandings)(r.arg), navigated);
}
// Put a page on screen. Background updates that change nothing leave it alone, and a redraw of the
// same page keeps sideways scrolling (board, tabs) and opened sections as they were.
let shownHtml = '', shownAt = '';
function show(html, force) {
  if (!force && html === shownHtml) return;
  const at = location.hash, same = at === shownAt;
  const scrolls = same ? [...app.querySelectorAll('.scroll,.tabs,.games')].map((e) => [e.className, e.scrollLeft]) : [];
  const opened = same ? [...app.querySelectorAll('details')].map((e) => e.open) : [];
  app.innerHTML = html; shownHtml = html; shownAt = at;
  app.querySelectorAll('.scroll,.tabs,.games').forEach((e, i) => { if (scrolls[i]?.[1] && scrolls[i][0] === e.className) e.scrollLeft = scrolls[i][1]; });
  app.querySelectorAll('details').forEach((e, i) => { if (opened[i]) e.open = true; });
}
// Same for the header: replacing it would close an open user menu.
const headerHtml = {};
function setHeader(id, html) { if (headerHtml[id] !== html) { headerHtml[id] = html; document.getElementById(id).innerHTML = html; } }
const redrawAdmin = () => render(true);

// On phones the tab bar is fixed to the bottom. iOS misplaces a fixed element that sits inside
// the sticky header (it drifts up during scroll bounce), so park it directly under <body> there.
const phoneMQ = matchMedia('(max-width: 720px)');
function placeNav() {
  const nav = document.getElementById('nav'), top = document.querySelector('header.top');
  if (phoneMQ.matches) { if (nav.parentElement !== document.body) document.body.appendChild(nav); }
  else if (nav.parentElement !== top) top.insertBefore(nav, document.getElementById('user'));
}
placeNav();
phoneMQ.addEventListener('change', placeNav);

function renderHeader() {
  const r = route().name;
  const links = [['standings', 'Standings', '🏆'], ['board', 'Board', '📋'], ['lineup', 'My Lineup', '✏️'], ['stats', 'Stats', '📊'], ['rules', 'Rules', '📖']];
  if (S.isAdmin) links.push(['admin', 'Admin', '⚙️']);
  setHeader('nav', S.user
    ? links.map(([k, label, ico]) => `<a href="#/${k}" class="${r === k || (r === 'team' && k === 'standings') ? 'on' : ''}"><span class="ico">${ico}</span><span>${label}</span></a>`).join('')
    : '');
  setHeader('user', S.user
    ? `<details class="usermenu"><summary>${avatar(S.user.displayName || '?', '', !!S.entries.get(S.user.uid)?.paid)}<span class="uname">${esc(S.user.displayName || '')}</span></summary>
        <div class="menu"><button data-act="changepin">Change PIN</button><button data-act="signout">Sign out</button></div></details>`
    : '');
}

// Colored initials circle, stable per name.
// An entry's circle, with a small green $ badge once the commissioner has marked it paid.
const entryAvatar = (e, size = '') => avatar(e.ownerName || e.teamName, size, !!e.paid);
// The same $ for places where the circle is hidden (the Board on a phone).
const paidMark = (e) => (e.paid ? '<i class="paid-in" title="Paid">$</i>' : '');
function avatar(name, size = '', paid = false) {
  const words = String(name).trim().split(/\s+/);
  const ini = ((words[0]?.[0] || '') + (words[1]?.[0] || '')).toUpperCase() || '?';
  let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `<span class="avatar ${size}" style="--h:${h % 360}">${esc(ini)}${paid ? '<i class="paid" title="Paid">$</i>' : ''}</span>`;
}

// ---------- install to home screen ----------
// Android/Chrome offers a real install prompt; iPhone needs Share → Add to Home Screen.
let installEvt = null;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; render(); });
addEventListener('appinstalled', () => { installEvt = null; localStorage.setItem('installHidden', '1'); render(); });
function installCard() {
  if (standalone() || localStorage.getItem('installHidden')) return '';
  const close = '<button class="small ghost" data-act="install-hide" aria-label="Dismiss">✕</button>';
  if (installEvt) return `<div class="card install row"><img src="icons/lxi-192.png" alt="" /><div><b>Get the app</b><div class="muted small">One tap from your home screen, full screen.</div></div><div class="spacer"></div><button class="primary small" data-act="install">Install</button>${close}</div>`;
  if (isIOS()) return `<div class="card install row"><img src="icons/lxi-192.png" alt="" /><div><b>Add to your Home Screen</b><div class="muted small">Tap <b>Share</b> <span class="share-ico">⬆︎</span> then <b>Add to Home Screen</b>.</div></div><div class="spacer"></div>${close}</div>`;
  return '';
}
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
// An app left open, or brought back from the background, keeps running the version it loaded.
// When a newer one has been published, reload (once per version, never mid-edit).
async function checkForUpdate() {
  if (!import.meta.env.PROD || !navigator.onLine) return;
  try {
    const html = await (await fetch(import.meta.env.BASE_URL, { cache: 'no-store' })).text();
    const latest = html.match(/assets\/index-[\w-]+\.js/)?.[0];
    if (!latest || import.meta.url.includes(latest) || sessionStorage.getItem('updatedTo') === latest) return;
    if (Object.keys(S.draft).length || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
    sessionStorage.setItem('updatedTo', latest); location.reload();
  } catch { /* offline or mid-deploy: try again next time */ }
}
setInterval(checkForUpdate, 15 * 60e3);
// Coming back to the app after it sat in the background: refresh clocks and locks.
document.addEventListener('visibilitychange', () => { if (!document.hidden) { syncPicks(); render(); checkForUpdate(); } });

// ---------- views ----------
function viewLoading() {
  const slow = Date.now() - loadStart > 7500;
  return `<div class="splash"><img class="splash-ball" src="icons/lxi-192.png" alt="" /><div class="splash-text">Loading standings…</div>
    ${slow ? '<p class="muted small">Still connecting. Check your signal; it will load on its own.</p>' : ''}</div>`;
}
function viewSignedOut() {
  const up = S.signupMode;
  return `<div class="hero card">
    <img class="hero-badge" src="icons/lxi-192.png" alt="" />
    <div class="eyebrow">${esc(SEASON_ID)} Playoffs</div>
    <h1>NFL Playoff Challenge</h1>
    <p class="muted">Pick ${LINEUP_SIZE} each playoff round: 7 players, a kicker and a defense. Keep them through the playoffs to multiply their points. Standings update live.</p>
    <div class="tabs" style="justify-content:center">
      <button data-act="mode-in" class="${up ? '' : 'on'}">Sign in</button>
      <button data-act="mode-up" class="${up ? 'on' : ''}">First time here</button>
    </div>
    <form id="authForm" class="login">
      <input id="loginName" autocomplete="username" placeholder="Your name" maxlength="40" required value="${esc(S.loginName || '')}" />
      <input id="loginPin" type="password" inputmode="numeric" autocomplete="${up ? 'new-password' : 'current-password'}" placeholder="${up ? 'Make a PIN (4–8 digits)' : 'PIN'}" maxlength="8" required />
      ${up ? '<input id="loginPin2" type="password" inputmode="numeric" autocomplete="new-password" placeholder="Repeat PIN" maxlength="8" required />' : ''}
      <button class="primary" type="submit">${up ? 'Create account' : 'Sign in'}</button>
    </form>
    <p class="muted small">${up ? 'Use the name people know you by. Remember your PIN — you\'ll need it on every device.' : 'Forgot your PIN? Ask the commissioner to reset it.'}</p>
  </div>`;
}

function gamesStrip(round) {
  const teams = roundTeams(round);
  if (!teams.length) return '';
  const sorted = teams.map((t) => ({ t, k: kickoff(t, round) }))
    .sort((a, b) => (a.k?.getTime() ?? Infinity) - (b.k?.getTime() ?? Infinity) || a.t.localeCompare(b.t));
  return `<div class="games">${sorted.map(({ t, k }) => (k && Date.now() >= k.getTime()
    ? `<span class="pill">🔓 ${esc(t)} kicked off</span>`
    : isBye(t, round) ? `<span class="pill">${esc(t)} · bye</span>`
    : `<span class="pill locked">🔒 ${esc(t)} · ${k ? esc(whenShort(k)) : 'time TBD'}</span>`)).join('')}</div>`;
}

function seasonBanner() {
  if (!S.season) return `<div class="card muted">The ${esc(SEASON_ID)} season hasn't been set up yet.</div>`;
  const cr = currentRound();
  const next = roundTeams(cr).map((t) => kickoff(t, cr)).filter((k) => k && k > Date.now()).sort((a, b) => a - b)[0];
  const step = ROUNDS.indexOf(cr);
  return `<section class="scoreboard">
    <div class="sb-main">
      <div class="eyebrow">${esc(SEASON_ID)} Playoffs</div>
      <div class="sb-round">${ROUND_NAMES[cr]}</div>
      <div class="steps">${ROUNDS.map((r, i) => `<span class="${i < step ? 'done' : i === step ? 'now' : ''}">${ROUND_NAMES[r]}</span>`).join('')}</div>
    </div>
    ${next ? `<div class="sb-clock"><div class="eyebrow">Next kickoff</div><div class="clock">${until(next)}</div><div class="small">${esc(when(next))}</div></div>` : ''}
    ${gamesStrip(cr)}
  </section>`;
}

function rankedEntries() {
  const rows = [...S.entries.values()].map((e) => ({ e, s: scoreEntry(e.id) }))
    .sort((a, b) => b.s.total - a.s.total || a.e.teamName.localeCompare(b.e.teamName));
  let rank = 0, prev = null;
  rows.forEach((row, i) => { if (row.s.total !== prev) { rank = i + 1; prev = row.s.total; } row.rank = rank; });
  return rows;
}

function viewStandings() {
  const me = S.user.uid;
  const rows = rankedEntries();
  const medal = (rank) => (rank <= 3 ? ['🥇', '🥈', '🥉'][rank - 1] : rank);
  const podium = rows.length >= 3 ? `<div class="podium">${[rows[1], rows[0], rows[2]].map(({ e, s, rank }) => `
      <a class="pod pod-${rank}" href="#/team/${esc(e.id)}">
        <div class="pod-medal">${medal(rank)}</div>
        ${entryAvatar(e, 'lg')}
        <div class="pod-team">${esc(e.teamName)}</div>
        <div class="pod-owner">${esc(e.ownerName || '')}</div>
        <div class="pod-pts">${fmt(s.total)}<span>pts</span></div>
      </a>`).join('')}</div>` : '';
  const leader = rows[0]?.s.total || 0;
  const body = rows.map(({ e, s, rank }) => `<tr class="${e.id === me ? 'me' : ''}">
      <td class="rank">${medal(rank)}</td>
      <td><a class="teamcell" href="#/team/${esc(e.id)}">${entryAvatar(e)}<span><b>${esc(e.teamName)}</b><small>${esc(e.ownerName || '')}</small></span></a></td>
      ${ROUNDS.map((r) => `<td class="num hide-sm">${s.byRound[r] != null ? fmt(s.byRound[r]) : '<span class="muted">–</span>'}</td>`).join('')}
      <td class="num total"><b>${fmt(s.total)}</b>${rank > 1 && leader ? `<small>−${fmt(leader - s.total)}</small>` : ''}</td>
    </tr>`).join('');
  const mine = S.entries.get(me);
  return `${installCard()}${seasonBanner()}
    ${!mine && S.season?.entryOpen ? `<div class="card cta row"><div><b>You're not in yet.</b><div class="muted small">${lineupsOpen() ? 'Pick a team name and your lineup.' : 'Pick a team name now. Lineups open when the playoff field is final.'}</div></div><div class="spacer"></div><a class="btn primary" href="#/lineup">Join the pool</a></div>` : ''}
    ${podium}
    <div class="card scroll">
      <div class="row"><h2 class="h">Standings</h2><div class="spacer"></div><a href="#/board" class="link">Everyone's picks →</a></div>
      ${rows.some(({ e }) => e.paid) ? '<p class="muted small paidnote"><i class="paid-in on">$</i> = paid in, playing for the money</p>' : ''}
      ${rows.length ? `<table class="standings">
        <thead><tr><th>#</th><th>Team</th>${ROUNDS.map((r) => `<th class="num hide-sm">${ROUND_NAMES[r]}</th>`).join('')}<th class="num">Total</th></tr></thead>
        <tbody>${body}</tbody></table>`
      : '<p class="muted">No teams yet.</p>'}
      <p class="muted small">Picks are revealed as each player's game kicks off. Scores update live.</p>
    </div>`;
}

// One pick: revealed player with points, 🔒 if still hidden, — if empty.
function pickInfo(uid, lu, round, slot) {
  const pid = lu[round]?.slots?.[slot];
  const p = pid && S.players.get(pid);
  if (!p) return { kind: uid !== S.user.uid && !roundAllStarted(round) ? 'hidden' : 'empty' };
  const st = S.stats.get(`${round}_${p.id}`);
  const m = multiplierFor(lu, slot, ROUNDS.indexOf(round));
  const live = started(p.team, round);
  return { kind: 'pick', p, m, live,
    sub: `${esc(p.team)} · ×${m}${st ? ` · <b>${fmt(basePoints(st) * m)}</b>` : live ? '' : ' · 🔒'}` };
}
// "Christian McCaffrey" → "C. McC" (suffixes like Jr./III skipped).
function tinyName(name) {
  const w = String(name).trim().split(/\s+/).filter((x, i) => i === 0 || !/^(jr|sr|ii|iii|iv|v)\.?$/i.test(x));
  return w.length > 1 ? `${w[0][0]}. ${w[w.length - 1].slice(0, 3)}` : w[0].slice(0, 5);
}
const teamLogo = (t) => `https://a.espncdn.com/i/teamlogos/nfl/500/${({ WAS: 'wsh' })[t] || String(t).toLowerCase()}.png`;
function pickCell(uid, lu, round, slot) {
  const i = pickInfo(uid, lu, round, slot);
  if (S.compact && i.kind === 'pick') {
    const st = S.stats.get(`${round}_${i.p.id}`);
    return `<td class="cell compact m${i.m} ${i.live ? '' : 'pending'}" style="--logo:url('${teamLogo(i.p.team)}')" title="${esc(i.p.name)} (${esc(i.p.pos)}, ${esc(i.p.team)}) · ×${i.m}">
      <span class="cname">${esc(tinyOf(i.p))}</span><span class="cpts">${st ? fmt1(basePoints(st) * i.m) : i.live ? '0' : '–'}</span></td>`;
  }
  if (i.kind === 'hidden') return '<td class="cell hidden" title="Hidden until his game kicks off">🔒</td>';
  if (i.kind === 'empty') return '<td class="cell muted">—</td>';
  return `<td class="cell m${i.m} ${i.live ? '' : 'pending'}" title="${esc(i.p.name)} (${esc(i.p.pos)}, ${esc(i.p.team)}) · ×${i.m}">
    <div class="pname">${esc(shortOf(i.p))}</div><div class="psub">${i.sub}</div></td>`;
}
function pickChip(uid, lu, round, slot) {
  const i = pickInfo(uid, lu, round, slot);
  const label = `<span class="chip-slot">${slot}</span>`;
  if (i.kind === 'hidden') return `<div class="chip hidden">${label}<span class="pname">🔒</span></div>`;
  if (i.kind === 'empty') return `<div class="chip empty">${label}<span class="pname">—</span></div>`;
  return `<div class="chip m${i.m} ${i.live ? '' : 'pending'}">${label}<span class="pname">${esc(shortOf(i.p))}</span><span class="psub">${i.sub}</span></div>`;
}

function viewBoard() {
  const round = S.boardRound || currentRound();
  const rows = rankedEntries();
  const me = S.user.uid;
  return `<div class="tabs">${ROUNDS.map((r) => `<button data-boardround="${r}" class="${r === round ? 'on' : ''}">${ROUND_NAMES[r]}</button>`).join('')}</div>
    <div class="card">
      <div class="row"><h1 style="margin:0 0 6px">${ROUND_NAMES[round]} board</h1><div class="spacer"></div>
        <button class="small board-tools ${S.compact ? 'primary' : 'off'}" data-act="compact">${S.compact ? '✓ Compact view' : '▦ Compact view'}</button></div>
      ${gamesStrip(round)}
    </div>
    <div class="card scroll board board-table ${S.compact ? 'is-compact' : ''}">
      ${rows.length ? `<table>
        <thead><tr><th class="sticky">Team</th>${SLOTS.map((s) => `<th>${s}</th>`).join('')}<th class="num rdcol">Rd</th><th class="num">Total</th></tr></thead>
        <tbody>${rows.map(({ e, s }) => `<tr class="${e.id === me ? 'me' : ''}">
          <td class="sticky"><a class="teamcell" href="#/team/${esc(e.id)}">${entryAvatar(e)}<span><b>${esc(e.teamName)}${paidMark(e)}</b><small>${esc(e.ownerName || '')}</small></span></a></td>
          ${SLOTS.map((slot) => pickCell(e.id, s.lu, round, slot)).join('')}
          <td class="num rdcol">${s.byRound[round] != null ? fmt(s.byRound[round]) : '–'}</td>
          <td class="num"><b>${fmt(s.total)}</b><small class="rdsub">Rd ${s.byRound[round] != null ? fmt1(s.byRound[round]) : '–'}</small></td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">No teams yet.</p>'}
      <p class="muted small row">${multLegend()} <span>🔒 = hidden until that player's game kicks off. Your own row always shows your picks.</span></p>
    </div>
    <div class="board-cards ${S.compact ? 'is-compact' : ''}">
      <div class="rotate-hint">📱↻ Turn your phone sideways for the full board table</div>
      ${rows.map(({ e, s, rank }) => `<div class="card bcard ${e.id === me ? 'me' : ''}">
        <a class="bhead" href="#/team/${esc(e.id)}"><span class="rank">${rank}</span>${entryAvatar(e)}
          <span class="bname"><b>${esc(e.teamName)}</b><small>${esc(e.ownerName || '')}</small></span>
          <span class="bpts"><b>${s.byRound[round] != null ? fmt(s.byRound[round]) : '–'}</b><small>${fmt(s.total)} total</small></span></a>
        <div class="chips">${SLOTS.map((slot) => pickChip(e.id, s.lu, round, slot)).join('')}</div>
      </div>`).join('') || '<div class="card muted">No teams yet.</div>'}
      <p class="muted small row">${multLegend()} <span>🔒 hidden until that player's game kicks off</span></p>
    </div>`;
}

function viewTeam(uid) {
  const e = S.entries.get(uid);
  if (!e) return `<div class="card">Team not found. <a href="#/">Back</a></div>`;
  const { lu, byRound, total } = scoreEntry(uid);
  const mine = uid === S.user.uid, cri = ROUNDS.indexOf(currentRound());
  const rounds = ROUNDS.map((r, i) => {
    if (!lu[r] && (mine || roundAllStarted(r) || i > cri)) return '';
    const head = `<h2>${ROUND_NAMES[r]} <span class="muted small">${fmt(byRound[r] || 0)} pts</span></h2>`;
    if (!lu[r]) return `<div class="card">${head}<p class="muted">🔒 Picks show up as each player's game kicks off.</p></div>`;
    const rows = SLOTS.map((slot) => {
      const p = S.players.get(lu[r]?.slots?.[slot]);
      if (!p) {
        const hidden = !mine && !roundAllStarted(r);
        return `<tr><td class="tslot">${slot}</td><td class="muted" colspan="3">${hidden ? '🔒 Hidden until kickoff' : '—'}</td></tr>`;
      }
      const st = S.stats.get(`${r}_${p.id}`);
      const m = multiplierFor(lu, slot, i), base = st ? basePoints(st) : null;
      return `<tr><td class="tslot">${slot}</td>
        <td><div class="tname">${esc(p.name)}${teamAlive(p.team, r) ? '' : ' <span class="pill out">out</span>'}</div>
          <div class="muted small">${esc(p.pos)} · ${esc(p.team)}${base == null ? '' : ` · ${fmt(base)} pts`}</div></td>
        <td class="num">${multBadge(m)}</td>
        <td class="num"><b>${base == null ? '<span class="muted">–</span>' : fmt(base * m)}</b></td></tr>`;
    }).join('');
    return `<div class="card">${head}
      <table class="teamtable"><thead><tr><th>Slot</th><th>Player</th><th class="num">Mult</th><th class="num">Pts</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }).join('');
  return `<p><a href="#/">← Standings</a></p>
    <div class="row teamhead">${entryAvatar(e, 'lg')}
      <h1 style="margin:0">${esc(e.teamName)} <span class="muted small">${esc(e.ownerName || '')} · ${fmt(total)} pts</span></h1></div>
    ${e.paid ? '<p class="small"><span class="pill paidpill">$ Paid</span> <span class="muted">Playing for the money.</span></p>' : ''}
    ${rounds || '<div class="card muted">No picks to show yet.</div>'}`;
}

function draftFor(round) {
  if (S.draft[round]) return S.draft[round];
  if (!S.picks.has(S.user.uid)) return {};
  const lu = lineupsOf(S.user.uid);
  let slots = lu[round]?.slots;
  if (!slots) {
    // Start from last round's lineup so kept players earn their multiplier.
    const prev = ROUNDS.slice(0, ROUNDS.indexOf(round)).reverse().map((r) => lu[r]?.slots).find(Boolean) || {};
    slots = Object.fromEntries(Object.entries(prev).filter(([, pid]) => {
      const p = S.players.get(pid); return p && teamAlive(p.team, round) && !started(p.team, round);
    }));
  }
  // Not cached: until the user edits, the draft follows saved picks as they load.
  return settle(round, slots, lu[round]?.slots || {});
}
// Keep a draft savable: a slot whose saved player has kicked off stays as saved, a change to a
// player who has since kicked off is dropped, and players no longer in the pool are left out.
function settle(round, draft, saved) {
  const out = {};
  const live = (pid) => { const p = S.players.get(pid); return !!p && started(p.team, round); };
  for (const slot of SLOTS) {
    let pid = draft[slot];
    if (saved[slot] && live(saved[slot])) pid = saved[slot];
    else if (pid && pid !== saved[slot] && live(pid)) pid = saved[slot];
    if (pid && (S.players.has(pid) || !S.players.size)) out[slot] = pid;
  }
  return out;
}

function viewLineup() {
  const me = S.user.uid, entry = S.entries.get(me);
  if (!S.season) return seasonBanner();
  if (!entry) {
    if (!S.season.entryOpen) return `${seasonBanner()}<div class="card">Signups are closed.</div>`;
    return `${seasonBanner()}<div class="card">
      <h1>Join the pool</h1>
      <p class="muted">Pick a team name. You can change it later.</p>
      <div class="row"><input id="teamName" maxlength="40" placeholder="Team name" value="${esc(S.newTeamName)}" />
      <button class="primary" data-act="join">Join</button></div></div>`;
  }
  if (!lineupsOpen()) {
    return `${seasonBanner()}
    <div class="card">
      <div class="row"><h1 style="margin:0">${esc(entry.teamName)}</h1>
        <button data-act="rename" class="small">Rename</button></div>
    </div>
    <div class="card">
      <h2 style="margin:0">You're in</h2>
      <p>🔒 Lineups aren't open yet.</p>
      <p class="muted small">The commissioner opens them once the playoff teams are final, after the last regular-season games. Check back then to pick your ${LINEUP_SIZE}: 7 players, a kicker and a defense.</p>
    </div>`;
  }
  const round = S.draftRound || currentRound();
  const lu = lineupsOf(me);
  const saved = lu[round]?.slots || {};
  const draft = S.draft[round] ? (S.draft[round] = settle(round, S.draft[round], saved)) : draftFor(round);
  const preview = { ...lu, [round]: { slots: draft } };
  const used = new Set(Object.values(draft).filter(Boolean));
  const ri = ROUNDS.indexOf(round), cri = ROUNDS.indexOf(currentRound());
  const available = [...S.players.values()].filter((p) => teamAlive(p.team, round) && !started(p.team, round))
    .sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name));
  const allLocked = (roundAllStarted(round) && roundTeams(round).length > 0) || ri < cri; // past rounds are read-only

  const slotRows = SLOTS.map((slot) => {
    const pid = draft[slot];
    const p = pid && S.players.get(pid);
    const m = pid ? multiplierFor(preview, slot, ri) : 0;
    const lockedSlot = p && saved[slot] === pid && started(p.team, round);
    if (lockedSlot || ri < cri || (allLocked && !pid)) {
      const note = ri < cri ? 'round over' : 'kicked off';
      return `<div class="slot"><b>${slot}</b><span>${p ? `🔒 ${esc(p.name)} <span class="muted small">${esc(p.team)} · ${note}</span>` : `<span class="muted">— ${ri < cri ? '(empty)' : '(all games started)'}</span>`}</span><span class="mult">${multBadge(m)}</span></div>`;
    }
    const opts = available.filter((x) => SLOT_POSITIONS[slot].includes(x.pos) && (x.id === pid || !used.has(x.id)))
      .map((x) => {
        const k = kickoff(x.team, round);
        const pos = SLOT_POSITIONS[slot].length > 1 ? `${x.pos} ` : '';
        return `<option value="${esc(x.id)}" ${x.id === pid ? 'selected' : ''}>${esc(x.name)} · ${pos}${esc(x.team)}${k ? ` · ${esc(whenShort(k))}` : isBye(x.team, round) ? ' · bye' : ''}</option>`;
      }).join('');
    return `<div class="slot"><b>${slot}</b>
      <select data-slot="${slot}"><option value="">— pick ${SLOT_POSITIONS[slot].join('/')} —</option>${opts}</select>
      <span class="mult" title="Multiplier">${multBadge(m)}</span></div>`;
  }).join('');
  const dirty = JSON.stringify(sortObj(draft)) !== JSON.stringify(sortObj(saved));
  const hasSaved = Object.keys(saved).length > 0;

  return `${seasonBanner()}
    <div class="card">
      <div class="row"><h1 style="margin:0">${esc(entry.teamName)}</h1>
        <button data-act="rename" class="small">Rename</button><div class="spacer"></div>
        <a class="small" href="#/team/${esc(me)}">View scores →</a></div>
    </div>
    <div class="tabs">${ROUNDS.map((r, i) => `<button data-round="${r}" class="${r === round ? 'on' : ''} ${i > cri ? 'future' : ''}">${i > cri ? '🔒 ' : ''}${ROUND_NAMES[r]}</button>`).join('')}</div>
    ${ri > cri ? `<div class="card">
      <h2 style="margin:0">${ROUND_NAMES[round]} lineup</h2>
      <p>🔒 Opens when the last ${ROUND_NAMES[ROUNDS[ri - 1]]} game ends.</p>
      <p class="muted small">When it opens, your players whose teams won are moved in automatically, so they keep their multiplier. You can still swap any of them.</p>
    </div>` : `<div class="card">
      <h2 style="margin:0">${ROUND_NAMES[round]} lineup</h2>
      ${round === currentRound() ? '' : gamesStrip(round)}
      ${!S.players.size ? '<p class="muted">The commissioner hasn\'t loaded players yet.</p>' : ''}
      <div style="margin-top:8px">${slotRows}</div>
      ${allLocked ? '' : `<div class="row savebar">
        <span class="muted small">${used.size}/${LINEUP_SIZE} picked${hasSaved ? '' : ' · not saved yet'}${dirty && hasSaved ? ' · unsaved changes' : ''}</span>
        <div class="spacer"></div>
        <button class="primary" data-act="save-lineup" ${dirty ? '' : 'disabled'}>Save lineup</button></div>
      <p class="muted small">Each player locks when his game kicks off — you can still change players whose games haven't started. Keep a player from last round to raise his multiplier (×1 → ×4).${ri > 0 ? ' Players whose teams won last round were moved in for you; swap any you like.' : ''}</p>`}
    </div>`}`;
}

// Every player with a recorded stat line in a round, ranked by base points within his position.
const STAT_POS = POSITIONS;
const slugName = (pid) => pid.split('-').map((w) => w[0]?.toUpperCase() + w.slice(1)).join(' ');
function statLine(st, pos) {
  const bits = [];
  if (pos === 'K') {
    return [`${st.fg || 0} FG${st.fgYds ? ` (${st.fgYds} yds)` : ''}`, `${st.xp || 0} XP`, st.xpMiss ? `${st.xpMiss} XP missed` : '',
      st.fgMiss19 ? `${st.fgMiss19} short miss` : ''].filter(Boolean).join(' · ');
  }
  if (pos === 'DEF') {
    const n = (v, one, many = `${one}s`) => (v ? `${v} ${v === 1 ? one : many}` : '');
    return [n(st.sacks, 'sack'), n(st.defInt, 'INT'), n(st.fumRec, 'fum rec', 'fum rec'), n(st.ff, 'forced fum', 'forced fum'), n(st.safety, 'safety', 'safeties'),
      n(st.blk, 'block'), n(st.dstTd, 'TD'), st.ptsAllowed != null ? `${st.ptsAllowed} pts allowed` : '', st.ydsAllowed != null ? `${st.ydsAllowed} yds allowed` : '']
      .filter(Boolean).join(' · ') || 'no stats yet';
  }
  if (st.passYds) bits.push(`${st.passYds} pass`);
  if (st.rushYds) bits.push(`${st.rushYds} rush`);
  if (st.rec || st.recYds) bits.push(`${st.rec || 0}-${st.recYds || 0} rec`);
  if (st.td) bits.push(`${st.td} TD`);
  if (st.turnovers) bits.push(`${st.turnovers} TO`);
  return bits.join(' · ') || 'no stats yet';
}
// This round's matchups, in kickoff order: from the opponents ESPN sync records, else teams sharing a kickoff time.
function roundGames(round) {
  const seen = new Set(), games = [];
  const teams = allTeams().filter((t) => kickoff(t, round));
  for (const t of teams) {
    if (seen.has(t)) continue;
    let opp = S.nflTeams.get(t)?.opponents?.[round];
    if (!opp) {
      const same = teams.filter((x) => x !== t && !seen.has(x) && kickoff(x, round).getTime() === kickoff(t, round).getTime());
      if (same.length === 1) opp = same[0];
    }
    const pair = opp ? [t, opp] : [t];
    pair.forEach((x) => seen.add(x));
    games.push({ key: pair.slice().sort().join('-'), teams: pair, label: pair.join(' vs '), k: kickoff(t, round).getTime() });
  }
  return games.sort((a, b) => a.k - b.k || a.label.localeCompare(b.label));
}
function viewStats() {
  const round = S.statsRound || currentRound();
  const pos = S.statsPos || 'ALL';
  const games = roundGames(round);
  const game = games.find((g) => g.key === S.statsGame) || null;
  const lines = [];
  for (const st of S.stats.values()) {
    if (st.round !== round) continue;
    const p = S.players.get(st.pid);
    if (game && !game.teams.includes(p?.team)) continue;
    lines.push({ st, name: p?.name || slugName(st.pid), team: p?.team || '', pos: p?.pos || '?', pts: basePoints(st) });
  }
  const groups = (pos === 'ALL' ? [...STAT_POS, '?'] : [pos]).map((g) => [g, lines.filter((l) => l.pos === g).sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name))]).filter(([, l]) => l.length);
  const row = (l, i) => `<tr><td class="num muted">${i + 1}</td>
    <td><b>${esc(l.name)}</b> <span class="muted small">${esc(l.team)}</span><div class="muted small">${esc(statLine(l.st, l.pos))}</div></td>
    <td class="num"><b>${fmt(l.pts)}</b></td></tr>`;
  return `<div class="tabs">${ROUNDS.map((r) => `<button data-statsround="${r}" class="${r === round ? 'on' : ''}">${ROUND_NAMES[r]}</button>`).join('')}</div>
    <div class="card">
      <h1 style="margin:0 0 6px">${ROUND_NAMES[round]} stats</h1>
      <p class="muted small" style="margin:0 0 10px">Base points before multipliers, best first within each position. Updates live during games.</p>
      <div class="tabs">${['ALL', ...STAT_POS].map((g) => `<button data-statspos="${g}" class="${g === pos ? 'on' : ''}">${g === 'ALL' ? 'All' : g}</button>`).join('')}</div>
      ${games.length > 1 ? `<div class="tabs">${[{ key: '', label: 'All games' }, ...games].map((g) => `<button data-statsgame="${g.key || 'ALL'}" class="${(game?.key || '') === g.key ? 'on' : ''}">${esc(g.label)}</button>`).join('')}</div>` : ''}
    </div>
    ${groups.length ? groups.map(([g, l]) => `<div class="card">
      <h2 style="margin:0 0 8px">${g === '?' ? 'Other' : g === 'DEF' ? 'Defense' : g === 'K' ? 'Kicker' : g} <span class="muted small">${l.length}</span></h2>
      <table class="stats-table"><thead><tr><th class="num">#</th><th>Player</th><th class="num">Pts</th></tr></thead>
      <tbody>${l.map(row).join('')}</tbody></table></div>`).join('')
    : '<div class="card muted">No stats recorded for this round yet.</div>'}`;
}

function viewRules() {
  return `<div class="card">
    <h1>Rules</h1>
    <h2>Roster</h2><p>Each round: 1 QB, 2 RB, 2 WR, 1 TE, 1 Flex (RB/WR/TE), 1 Kicker, 1 Defense.</p>
    <h2>Lineup lock</h2><p>Each player locks when his game kicks off. Until then you can swap him out. Other people's picks are revealed player by player as their games start.</p>
    <h2>Multiplier</h2><p>A player, kicker or defense kept in your lineup in consecutive rounds earns ×1 in the first round, then ×2, ×3, ×4. Replace him and the multiplier resets to ×1.</p>
    <p>Teams with a Wild Card bye can be picked that week: they score nothing then, and start the Divisional round at ×2.</p>
    <h2>Scoring: QB, RB, WR, TE</h2>
    <table><tbody>
      <tr><td>Passing yards</td><td>1 pt per 25 yds</td></tr>
      <tr><td>Rushing yards</td><td>1 pt per 10 yds</td></tr>
      <tr><td>Receiving yards</td><td>1 pt per 10 yds</td></tr>
      <tr><td>Receptions</td><td>1 pt each</td></tr>
      <tr><td>Touchdowns (all)</td><td>6 pts</td></tr>
      <tr><td>Interceptions / fumbles lost</td><td>−2 pts</td></tr>
      <tr><td>100+ rushing yds · 100+ receiving yds · 300+ passing yds</td><td>+5 pts each</td></tr>
    </tbody></table>
    <h2>Scoring: Kicker</h2>
    <table><tbody>
      <tr><td>Field goal made</td><td>0.1 pt per yard (a 45-yarder is 4.5)</td></tr>
      <tr><td>Extra point made</td><td>1 pt</td></tr>
      <tr><td>Extra point missed</td><td>−1 pt</td></tr>
      <tr><td>Field goal missed from under 20 yds</td><td>−1 pt</td></tr>
    </tbody></table>
    <h2>Scoring: Defense / special teams</h2>
    <table><tbody>
      <tr><td>Sack</td><td>1 pt</td></tr>
      <tr><td>Interception</td><td>2 pts</td></tr>
      <tr><td>Fumble recovery</td><td>1 pt</td></tr>
      <tr><td>Forced fumble</td><td>1 pt</td></tr>
      <tr><td>Safety</td><td>2 pts</td></tr>
      <tr><td>Blocked kick</td><td>1 pt</td></tr>
      <tr><td>Defense or special teams touchdown</td><td>6 pts</td></tr>
      <tr><td>Points allowed: 0 · 1–6 · 7–13 · 14–20 · 21–27 · 28–34 · 35+</td><td>10 · 7 · 4 · 1 · 0 · −1 · −4</td></tr>
      <tr><td>Total yards allowed: under 100 · 100–199 · 200–299 · 300–549 · 550+</td><td>15 · 5 · 2 · 0 · −1</td></tr>
    </tbody></table>
    <p class="muted small">Points allowed is the other team's final score. A defense starts each game with the shutout and under-100-yards points and gives them back as the game goes on.</p>
  </div>`;
}

// ---------- admin ----------
function viewAdmin() {
  if (!S.isAdmin) return `<div class="card">Admins only.</div>`;
  const tabs = [['season', 'Season'], ['players', 'Teams & players'], ['stats', 'Stats'], ['entries', 'Entries']];
  const body = { season: adminSeason, players: adminPlayers, stats: adminStats, entries: adminEntries }[S.adminTab]();
  return `<h1>Commissioner</h1>
    ${trackerCard()}
    <div class="tabs">${tabs.map(([k, l]) => `<button data-admintab="${k}" class="${S.adminTab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${body}`;
}
const adminRoundTabs = (round) => `<div class="tabs">${ROUNDS.map((r) => `<button data-adminround="${r}" class="${r === round ? 'on' : ''}">${ROUND_NAMES[r]}</button>`).join('')}</div>`;

// ---------- live tracker (GitHub Actions ESPN sync) ----------
const GH_REPO = 'drwitte111/playoff-challenge', GH_WORKFLOW = 'espn-sync.yml';
const GH_PAGE = `https://github.com/${GH_REPO}/actions/workflows/${GH_WORKFLOW}`;
function trackerState() {
  const t = S.tracker, now = Date.now();
  const beat = t?.heartbeatAt?.toMillis?.() || 0;
  if (t?.state === 'running' && now - beat < 100e3) return 'on';
  if (t?.state === 'starting' && now - (t.requestedAt?.toMillis?.() || 0) < 4 * 60e3) return 'starting';
  if (t?.state === 'running') return 'stale';
  return 'off';
}
const ago = (ms) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
function trackerCard() {
  const t = S.tracker || {}, st = trackerState(), key = !!S.ghToken;
  const time = (x) => x?.toDate ? esc(whenShort(x.toDate())) : '';
  const beat = t.heartbeatAt?.toMillis?.() || Date.now();
  const info = {
    on: ['on', 'Tracker running', `${t.mode === 'manual' ? 'Started manually' : 'Started by schedule'} ${time(t.startedAt)} · updated ${ago(beat)}<br>${esc(t.detail || '')}`],
    starting: ['starting', 'Tracker starting…', 'GitHub usually takes 20–60 seconds to start it.'],
    stale: ['stale', 'Tracker not responding', `Last heard ${ago(beat)}. Start it again.`],
    off: ['off', 'Tracker off', t.stoppedAt ? `Last ran ${time(t.stoppedAt)}${t.reason ? ` · ${esc(t.reason)}` : ''}` : 'No runs recorded yet.'],
  }[st];
  const running = st === 'on' || st === 'starting';
  const start = key
    ? `<button class="primary small" data-act="tracker-start">▶ Start tracker</button>`
    : `<a class="btn primary small" href="${GH_PAGE}" target="_blank" rel="noopener">▶ Start on GitHub</a>`;
  const stop = st === 'on' && t.runId ? (key
    ? `<button class="small danger" data-act="tracker-stop">■ Stop</button>`
    : `<a class="btn small" href="${esc(t.runUrl)}" target="_blank" rel="noopener">Stop on GitHub</a>`) : '';
  return `<div class="card tracker ${info[0]}">
    <div class="row"><span class="tdot"></span><b>${info[1]}</b><div class="spacer"></div>${running ? stop : start}</div>
    <div class="muted small" style="margin-top:6px">${info[2]}</div>
    <details class="small" style="margin-top:8px"><summary class="muted">${key ? 'GitHub key saved · one-tap start is on' : 'Set up one-tap start (optional)'}</summary>
      <p class="muted">Runs on its own every 15 min when GitHub keeps to its schedule; a manual start stays on until you stop it (up to about 5½ h).</p>
      <p class="muted">For one-tap Start/Stop here, create a key on GitHub: <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">new fine-grained token</a> → Repository access: <b>Only select repositories</b> → <b>playoff-challenge</b> → Permissions: <b>Actions: Read and write</b> → Generate, then paste it here. Only admins can read it.</p>
      <div class="row"><input id="ghToken" type="password" autocomplete="off" placeholder="${key ? '•••••••• saved' : 'github_pat_…'}" style="flex:1" />
        <button class="small" data-act="tracker-key">Save</button>${key ? '<button class="small ghost" data-act="tracker-key-clear">Remove</button>' : ''}</div>
    </details>
  </div>`;
}
async function gh(path, method = 'POST', body = null) {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/${path}`, { method,
    headers: { Authorization: `Bearer ${S.ghToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    body: body ? JSON.stringify(body) : null });
  if (!r.ok) throw new Error(r.status === 401 ? 'GitHub key rejected (expired or wrong). Save a new one.' : r.status === 403 || r.status === 404 ? 'GitHub key lacks Actions: Read and write on playoff-challenge.' : `GitHub error ${r.status}`);
}

// Unsaved changes on the Season tab live in S.seasonDraft, so live updates can't undo them.
function adminSeason() {
  const s = { entryOpen: S.season?.entryOpen, currentRound: currentRound(), ...S.seasonDraft };
  return `<div class="card">
    <h2>Season ${esc(SEASON_ID)}</h2>
    ${S.season ? '' : '<p class="msg err">Season document missing. Saving will create it.</p>'}
    <p><label><input type="checkbox" id="entryOpen" ${s.entryOpen ? 'checked' : ''}/> Signups open</label></p>
    <p><label>Current round <select id="currentRound">${ROUNDS.map((r) => `<option value="${r}" ${s.currentRound === r ? 'selected' : ''}>${ROUND_NAMES[r]}</option>`).join('')}</select></label></p>
    <button class="primary" data-act="save-season">Save season</button>
    <p class="muted small">The round moves on by itself when its last game ends: losing teams are marked out and everyone's surviving players are copied into the next round. Change it here only to fix a mistake; a change made here does not copy anyone's players.</p>
    <p class="muted small">Picks lock per player at his team's kickoff. Set kickoff times under <b>Teams &amp; players</b>.</p>
  </div>`;
}

// The playoffs are under way once any Wild Card game has kicked off: from then on the field is fixed.
// Lineups are closed until the commissioner starts the league, which also fixes the field.
const lineupsOpen = () => !!S.season?.lineupsOpen;
const playoffsStarted = () => currentRound() !== 'wildcard' || !!S.season?.seasonOver || allTeams().some((t) => started(t, 'wildcard'));
const fieldLine = (teams) => ['AFC', 'NFC'].map((c) => `${c}: ${teams.filter((f) => f.conf === c).map((f) => `${f.seed} ${f.team}`).join(', ')}`);
function fieldCard() {
  const f = S.season?.field, open = lineupsOpen(), kicked = playoffsStarted(), locked = open || kicked;
  const since = S.season?.startedAt?.toDate ? ` ${esc(when(S.season.startedAt.toDate()))}` : '';
  const status = open
    ? `<p class="small"><b>🟢 League started${since}.</b> Lineups are open.</p>`
    : '<p class="small"><b>🔒 League not started.</b> People can join and name their team, but nobody can set a lineup yet.</p>';
  const loaded = f?.loadedAt?.toDate ? `Loaded ${esc(when(f.loadedAt.toDate()))}` : '';
  const clinched = f?.teams ? f.teams.filter((t) => t.clinched).length : 0;
  return `<div class="card">
    <h2>Playoff field</h2>
    ${status}
    ${locked
    ? '<p class="muted small">The teams are fixed. <b>Update rosters</b> only adds players who have joined a playoff team\'s roster since the pool was loaded; nobody is removed.</p>'
    : '<p class="muted small"><b>1.</b> Load the playoff picture: the 14 teams in playoff position right now, from ESPN\'s standings, with their quarterbacks, running backs, receivers, tight ends, kickers and defenses. Press it as often as you like while the picture changes.<br><b>2.</b> When the regular season is over and the 14 teams are final, start the league. That opens lineups for everyone.</p>'}
    ${f?.teams ? `<p class="small">${fieldLine(f.teams).map(esc).join('<br>')}<br><span class="muted">${loaded}${locked ? '' : ` · ${clinched} of 14 had clinched`}</span></p>` : `<p class="small muted">${S.players.size ? `Pool now: ${esc(allTeams().join(', '))}` : 'No teams loaded yet.'}</p>`}
    <div class="row" style="flex-wrap:wrap;gap:8px">
      <button class="${locked ? 'primary' : ''}" data-act="load-field" ${S.fieldBusy ? 'disabled' : ''}>${S.fieldBusy && S.fieldBusy !== 'start' ? esc(S.fieldBusy) : locked ? 'Update rosters' : 'Load current playoff picture'}</button>
      ${open ? '' : `<button class="primary" data-act="start-league" ${S.fieldBusy ? 'disabled' : ''}>${S.fieldBusy === 'start' ? 'Checking ESPN…' : 'Start the league'}</button>`}
      ${open && !kicked ? `<button class="ghost small" data-act="stop-league" ${S.fieldBusy ? 'disabled' : ''}>Close lineups again</button>` : ''}
    </div>
  </div>`;
}
// "Start the league": the field is final, lineups open. Checks the pool against ESPN first.
async function startLeague() {
  if (S.fieldBusy) return;
  const mine = allTeams();
  if (!mine.length) return flash('Load the playoff picture first.', false);
  S.fieldBusy = 'start'; render(true);
  try {
    const warn = [];
    try {
      const field = await fetchPlayoffField();
      const now = field.map((f) => f.team);
      const extra = mine.filter((t) => !now.includes(t)), missing = now.filter((t) => !mine.includes(t));
      if (extra.length || missing.length) {
        warn.push(`⚠ The loaded teams don't match ESPN's standings right now${missing.length ? `\n   Not loaded: ${missing.join(', ')}` : ''}${extra.length ? `\n   Loaded but not in playoff position: ${extra.join(', ')}` : ''}\n   Cancel and press "Load current playoff picture" first.`);
      }
      const open = field.filter((f) => !f.clinched).map((f) => f.team);
      if (open.length) warn.push(`⚠ ESPN shows ${open.length} of the 14 have not clinched yet (${open.join(', ')}). The field may still change.`);
    } catch { warn.push('⚠ Could not reach ESPN to double-check the teams.'); }
    const ask = `Start the league with these ${mine.length} teams?\n\n${mine.join(', ')}\n\n`
      + (warn.length ? `${warn.join('\n\n')}\n\n` : '✓ Matches ESPN: all 14 teams have clinched.\n\n')
      + 'This opens lineups for everyone and fixes the teams.';
    if (!confirm(ask)) return;
    await setDoc(doc(db, seasonPath), { lineupsOpen: true, startedAt: serverTimestamp() }, { merge: true });
    S.fieldBusy = null;
    flash('League started. Lineups are open.');
  } finally { if (S.fieldBusy) { S.fieldBusy = null; render(true); } }
}

// "Load current playoff picture" / "Update rosters".
async function loadField() {
  if (S.fieldBusy) return;
  const busy = (t) => { S.fieldBusy = t; render(true); };
  try {
    const locked = lineupsOpen() || playoffsStarted();
    const current = [...S.players.values()];
    // Everyone's picks are loaded for the commissioner (the lineup counts on the Entries tab).
    const everyPick = [...S.picks].flatMap(([uid, m]) => [...m].map(([id, slots]) => ({ uid, id, team: id.split('_')[1], slots })));
    const picked = new Set(everyPick.flatMap((p) => Object.values(p.slots)));
    let field = null, ask;
    if (locked) {
      const alive = allTeams().filter((t) => teamAlive(t, currentRound()));
      if (!alive.length) return flash('No teams in the pool to update.', false);
      ask = `Check ESPN for new players on ${alive.join(', ')}?\n\nNobody is removed.`;
      field = alive.map((t) => ({ team: t, id: t }));
    } else {
      busy('Checking ESPN standings…');
      field = await fetchPlayoffField();
      const inNow = new Set(field.map((f) => f.team)), had = allTeams();
      const out = had.filter((t) => !inNow.has(t)), fresh = field.map((f) => f.team).filter((t) => !had.includes(t));
      const dead = everyPick.filter((p) => out.includes(p.team));
      ask = `Load the playoff picture as it stands now?\n\n${fieldLine(field).join('\n')}\n\n`
        + `${field.filter((f) => f.clinched).length} of 14 have clinched. The rest can still change; press this again if they do.\n\n`
        + `Adds: ${fresh.join(', ') || 'no new teams'}\nRemoves: ${out.join(', ') || 'no teams'}`
        + (dead.length ? `\n\nThis clears picks from those teams in ${new Set(dead.map((p) => p.uid)).size} lineup(s).` : '');
    }
    if (!confirm(ask)) return;
    busy(`Loading ${field.length} rosters…`);
    const rosters = await Promise.all(field.map((f) => fetchRoster(f.id)));
    const plan = planPool(current, rosters, picked, locked);
    busy('Saving…');
    const dead = everyPick.filter((p) => plan.removedTeams.includes(p.team));
    for (let i = 0; i < dead.length; i += 400) {
      const batch = writeBatch(db);
      for (const p of dead.slice(i, i + 400)) batch.delete(doc(db, `${seasonPath}/entries/${p.uid}/picks/${p.id}`));
      await batch.commit();
    }
    if (plan.removedTeams.length) await setDoc(doc(db, `${seasonPath}/public/teams`), { teams: Object.fromEntries(plan.removedTeams.map((t) => [t, deleteField()])) }, { merge: true });
    await setDoc(doc(db, `${seasonPath}/public/players`), { players: plan.players });
    if (!locked) {
      await setDoc(doc(db, seasonPath), { field: { teams: field.map(({ team, conf, seed, clinched }) => ({ team, conf, seed, clinched })), loadedAt: serverTimestamp() } }, { merge: true });
    }
    S.fieldBusy = null;
    flash(locked ? `Rosters updated: ${plan.added} new player${plan.added === 1 ? '' : 's'}.`
      : `Playoff field loaded: 14 teams, ${Object.keys(plan.players).length} players.${plan.removedTeams.length ? ` Removed ${plan.removedTeams.join(', ')}.` : ''}`);
  } finally { if (S.fieldBusy) { S.fieldBusy = null; render(true); } }
}

function adminPlayers() {
  const round = S.adminRound || currentRound();
  const teams = allTeams();
  const list = [...S.players.values()].sort((a, b) => a.team.localeCompare(b.team) || a.pos.localeCompare(b.pos) || a.name.localeCompare(b.name));
  return `${fieldCard()}${adminRoundTabs(round)}
  <div class="card scroll">
    <h2>${ROUND_NAMES[round]}: kickoff times &amp; results</h2>
    <p class="muted small">Picks of a team's players lock and are revealed at that kickoff (your local time). The tracker fills these in from ESPN once the playoff schedule is out, so you rarely need to type one. A time saves when you close the picker; <b>✕ Clear</b> removes it.</p>
    ${teams.length ? `<table><thead><tr><th>Team</th><th>Kickoff</th><th>Status</th></tr></thead><tbody>
      ${teams.map((t) => `<tr><td><b>${esc(t)}</b></td>
        <td><div class="row kickrow"><input type="datetime-local" data-kickoff="${esc(t)}" value="${toLocalInput(kickoff(t, round))}" />
          ${kickoff(t, round) ? `<button class="small" data-clearkick="${esc(t)}" aria-label="Clear ${esc(t)} kickoff">✕ Clear</button>` : ''}</div></td>
        <td><select data-elim="${esc(t)}">
        <option value="">Alive</option>
        ${ROUNDS.map((r) => `<option value="${r}" ${S.nflTeams.get(t)?.eliminatedRound === r ? 'selected' : ''}>Lost in ${ROUND_NAMES[r]}</option>`).join('')}
      </select></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Teams appear once players are added.</p>'}
  </div>
  <div class="card">
    <h2>Add players by hand</h2>
    <p class="muted small">One per line: <code>Name, POS, TEAM</code> — e.g. <code>Patrick Mahomes, QB, KC</code>. POS is QB, RB, WR, TE, K or DEF (one DEF per team, e.g. <code>Chiefs D/ST, DEF, KC</code>). You can paste straight from a spreadsheet (tabs work too).</p>
    <textarea id="bulk" placeholder="Patrick Mahomes, QB, KC&#10;Travis Kelce, TE, KC">${esc(S.bulk || '')}</textarea>
    <button class="primary" data-act="add-players">Add players</button>
  </div>
  <div class="card scroll">
    <h2>Player pool <span class="muted small">${list.length}</span></h2>
    ${list.length ? `<table><thead><tr><th>Name</th><th>Pos</th><th>Team</th><th></th></tr></thead><tbody>
      ${list.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.pos)}</td><td>${esc(p.team)}</td>
        <td class="num"><button class="small" data-delplayer="${esc(p.id)}">Remove</button></td></tr>`).join('')}
    </tbody></table>` : '<p class="muted">No players yet.</p>'}
  </div>`;
}

function adminStats() {
  const round = S.adminRound || currentRound();
  const list = [...S.players.values()].filter((p) => teamAlive(p.team, round))
    .sort((a, b) => a.team.localeCompare(b.team) || a.pos.localeCompare(b.pos) || a.name.localeCompare(b.name));
  const si = S.syncInfo;
  const games = si?.games?.length ? `<div class="small muted">${si.games.map((g) => `${esc(g.name)} · ${g.state === 'pre' ? esc(whenShort(g.date)) : esc(g.detail)}`).join(' &nbsp;|&nbsp; ')}</div>` : '';
  return `<div class="card">
    <h2>Live stats from ESPN</h2>
    <p><label><input type="checkbox" id="liveSync" ${S.liveSync ? 'checked' : ''}/> <b>Live sync</b> — every minute while this app is open on your device</label></p>
    <p class="small">${S.syncing ? 'Syncing…' : si ? (si.ok
      ? `Last sync ${esc(si.at.toLocaleTimeString())} · ${si.round ? `${ROUND_NAMES[si.round]}${si.postseason ? '' : ` (using NFL week ${si.week})`} · ${si.stats} stat line(s) and ${si.kickoffs} kickoff(s) updated` : 'no playoff games this week'}`
      : `<span class="msg err">Last sync failed: ${esc(si.error)}</span>`) : 'Not synced yet.'}
      <button class="small" data-act="sync-now" ${S.syncing ? 'disabled' : ''}>Sync now</button></p>
    ${games}
    <p class="muted small">Sync also sets each team's kickoff time (when picks lock) from ESPN's schedule. A row you type by hand (✎) is kept and never overwritten; clear every box in that row to hand it back to ESPN.</p>
  </div>
  ${adminRoundTabs(round)}
  ${[['Players', STAT_FIELDS, (p) => !['K', 'DEF'].includes(p.pos)], ['Kickers', K_FIELDS, (p) => p.pos === 'K'], ['Defenses', DEF_FIELDS, (p) => p.pos === 'DEF']]
    .map(([title, fields, test], gi) => (list.some(test) ? `<div class="card scroll stats">
    <h2 style="margin:0 0 6px">${title}</h2>
    ${gi ? '' : '<p class="muted small">Each row saves when you leave a box. Everyone\'s standings update right away. Leave a row blank if the player hasn\'t played yet.</p>'}
    <table><thead><tr><th>${title.slice(0, -1)}</th>${fields.map(([, l]) => `<th class="num">${l}</th>`).join('')}<th class="num">Pts</th></tr></thead><tbody>
    ${list.filter(test).map((p) => {
      const st = S.stats.get(`${round}_${p.id}`);
      return `<tr data-statrow="${esc(p.id)}"><td>${esc(p.name)} <span class="muted small">${esc(p.pos)} · ${esc(p.team)}${st?.manual ? ' · ✎' : ''}</span></td>
        ${fields.map(([f]) => `<td class="num"><input type="number" inputmode="numeric" data-stat="${f}" value="${st?.[f] ?? ''}" /></td>`).join('')}
        <td class="num" data-pts>${st ? fmt(basePoints(st)) : ''}</td></tr>`;
    }).join('')}
    </tbody></table>
  </div>` : '')).join('')}`;
}

function adminEntries() {
  const cr = currentRound();
  const list = [...S.entries.values()].sort((a, b) => a.teamName.localeCompare(b.teamName));
  return `<div class="card scroll">
    <h2>Entries <span class="muted small">${list.length} · ${list.filter((e) => e.paid).length} paid</span></h2>
    <p class="muted small">Tick <b>Paid</b> when someone's money is in. Everyone then sees a green $ on that person's circle.</p>
    <table><thead><tr><th>Paid</th><th>Team</th><th>Owner</th><th>${ROUND_NAMES[cr]} lineup</th></tr></thead><tbody>
    ${list.map((e) => {
      const n = Object.values(lineupsOf(e.id, true)[cr]?.slots || {}).filter(Boolean).length;
      return `<tr><td><label class="paidbox"><input type="checkbox" data-paid="${esc(e.id)}" ${e.paid ? 'checked' : ''} aria-label="${esc(e.ownerName || e.teamName)} paid"/><span>$</span></label></td>
        <td><a href="#/team/${esc(e.id)}">${esc(e.teamName)}</a>${e.test ? ' <span class="pill locked">test</span>' : ''}</td><td>${esc(e.ownerName || '')}</td>
        <td>${n === LINEUP_SIZE ? '✅ Complete' : n ? `⚠️ ${n}/${LINEUP_SIZE}` : '❌ Not submitted'}</td></tr>`;
    }).join('')}
    </tbody></table>
    <p class="muted small">Forgotten PINs and new commissioners are handled with <code>npm run admin -- reset-pin "Name" 1234</code> / <code>make-admin "Name"</code>.</p>
  </div>`;
}

// ---------- actions ----------
// Save the draft as per-team buckets: only buckets of teams that haven't
// kicked off are written or removed; started teams' picks stay as they are.
async function saveLineup(round) {
  const me = S.user.uid;
  if (!S.picks.has(me)) throw new Error('Still loading your picks — try again in a second.');
  const savedNow = lineupsOf(me)[round]?.slots || {};
  const draft = sortObj(S.draft[round] ? settle(round, S.draft[round], savedNow) : draftFor(round));
  const want = {};
  for (const [slot, pid] of Object.entries(draft)) {
    const team = S.players.get(pid)?.team; if (!team) continue;
    (want[team] ??= {})[slot] = pid;
  }
  const have = new Map([...(S.picks.get(me) || [])].filter(([id]) => id.startsWith(`${round}_`)));
  const batch = writeBatch(db); let ops = 0;
  const teams = new Set([...Object.keys(want), ...[...have.keys()].map((id) => id.split('_')[1])]);
  for (const team of teams) {
    const id = `${round}_${team}`, ref = doc(db, `${seasonPath}/entries/${me}/picks/${id}`);
    const next = want[team], prev = have.get(id);
    if (JSON.stringify(sortObj(next || {})) === JSON.stringify(sortObj(prev || {}))) continue;
    if (started(team, round)) continue; // locked: stays exactly as saved (e.g. a player since removed from the pool)
    if (next) batch.set(ref, { slots: next, updatedAt: serverTimestamp() }); else batch.delete(ref);
    ops++;
  }
  if (ops) await batch.commit();
  delete S.draft[round]; // follow the saved picks again
  return Object.keys(draft).length;
}

document.addEventListener('click', async (ev) => {
  if (!ev.target.closest('.usermenu')) document.querySelector('.usermenu')?.removeAttribute('open');
  const t = ev.target.closest('[data-act],[data-round],[data-boardround],[data-statsround],[data-statspos],[data-statsgame],[data-admintab],[data-adminround],[data-delplayer],[data-clearkick]');
  if (!t) return;
  const d = t.dataset;
  try {
    if (d.round) { S.draftRound = d.round; S.msg = null; render(); return; }
    if (d.boardround) { S.boardRound = d.boardround; render(); return; }
    if (d.statsround) { S.statsRound = d.statsround; S.statsGame = ''; render(); return; }
    if (d.statsgame) { S.statsGame = d.statsgame === 'ALL' ? '' : d.statsgame; render(); return; }
    if (d.statspos) { S.statsPos = d.statspos; render(); return; }
    if (d.admintab) { S.adminTab = d.admintab; S.msg = null; S.seasonDraft = {}; redrawAdmin(); return; }
    if (d.clearkick) { await saveKickoff(d.clearkick, ''); return; }
    if (d.adminround) { S.adminRound = d.adminround; redrawAdmin(); return; }
    if (d.delplayer) {
      const p = S.players.get(d.delplayer);
      const inUse = [...S.picks.values()].filter((m) => [...m.values()].some((slots) => Object.values(slots).includes(d.delplayer))).length;
      if (confirm(`Remove ${p?.name}?${inUse ? `\n\n⚠ He is in ${inUse} lineup(s) and will disappear from them on screen.` : ''}`)) { await updateDoc(doc(db, `${seasonPath}/public/players`), new FieldPath('players', d.delplayer), deleteField()); redrawAdmin(); }
      return;
    }
    switch (d.act) {
      case 'mode-in': S.signupMode = false; S.msg = null; render(true); break;
      case 'mode-up': S.signupMode = true; S.msg = null; render(true); break;
      case 'changepin': {
        const cur = prompt('Current PIN'); if (!cur) break;
        const next = prompt('New PIN (4–8 digits)'); if (!next) break;
        if (!validPin(next)) return flash('PIN must be 4–8 digits.', false);
        await reauthenticateWithCredential(S.user, EmailAuthProvider.credential(S.user.email, pinToPassword(cur)));
        await updatePassword(S.user, pinToPassword(next));
        flash('PIN changed.');
        break;
      }
      case 'signout': await signOut(auth); location.hash = '#/'; break;
      case 'join': {
        const name = document.getElementById('teamName').value.trim();
        if (!name) return flash('Enter a team name.', false);
        await setDoc(doc(db, `${seasonPath}/entries/${S.user.uid}`), {
          teamName: name.slice(0, 40), ownerName: S.user.displayName || '', createdAt: serverTimestamp(),
        });
        flash("You're in! Now pick your lineup.");
        break;
      }
      case 'rename': {
        const cur = S.entries.get(S.user.uid)?.teamName || '';
        const name = prompt('Team name', cur)?.trim();
        if (name && name !== cur) { await updateDoc(doc(db, `${seasonPath}/entries/${S.user.uid}`), { teamName: name.slice(0, 40) }); flash('Team renamed.'); }
        break;
      }
      case 'save-lineup': {
        const round = S.draftRound || currentRound();
        const n = await saveLineup(round);
        flash(n === LINEUP_SIZE ? 'Lineup saved.' : `Saved ${n}/${LINEUP_SIZE} — fill every slot before kickoff.`, n === LINEUP_SIZE);
        break;
      }
      case 'sync-now': await syncEspn(true); break;
      case 'load-field': await loadField(); break;
      case 'start-league': await startLeague(); break;
      case 'stop-league':
        if (confirm('Close lineups again?\n\nNobody can change a lineup until you start the league again. Lineups already saved are kept.')) {
          await setDoc(doc(db, seasonPath), { lineupsOpen: false }, { merge: true });
          flash('Lineups closed. Start the league again when the teams are final.');
        }
        break;
      case 'install': if (installEvt) { installEvt.prompt(); await installEvt.userChoice; installEvt = null; render(); } break;
      case 'compact': S.compact = !S.compact; localStorage.setItem('compactBoard', S.compact ? '1' : ''); render(); break;
      case 'tracker-start':
        await gh(`actions/workflows/${GH_WORKFLOW}/dispatches`, 'POST', { ref: 'main', inputs: { keep_on: true } });
        await setDoc(doc(db, `${seasonPath}/public/sync`), { state: 'starting', requestedAt: Timestamp.now() }, { merge: true });
        flash('Tracker starting. It turns green in about a minute.'); break;
      case 'tracker-stop':
        if (!confirm('Stop the live tracker? Stats stop updating until it starts again.')) break;
        await gh(`actions/runs/${S.tracker.runId}/cancel`);
        flash('Stopping the tracker…'); break;
      case 'tracker-key': {
        const v = document.getElementById('ghToken').value.trim();
        if (!v) { flash('Paste the GitHub key first.', false); break; }
        await setDoc(doc(db, 'secrets/github'), { token: v }); flash('GitHub key saved.'); break;
      }
      case 'tracker-key-clear': await deleteDoc(doc(db, 'secrets/github')); flash('GitHub key removed.'); break;
      case 'install-hide': localStorage.setItem('installHidden', '1'); render(); break;
      case 'save-season':
        await setDoc(doc(db, seasonPath), {
          name: `${SEASON_ID} NFL Playoff Challenge`,
          // Only what was changed here: the tracker may have moved the round on in the meantime.
          ...(S.season ? {} : { entryOpen: false, currentRound: 'wildcard' }), ...S.seasonDraft,
        }, { merge: true });
        S.seasonDraft = {};
        flash('Season saved.');
        break;
      case 'add-players': {
        const lines = document.getElementById('bulk').value.split('\n').map((l) => l.trim()).filter(Boolean);
        const add = {}; const bad = []; let n = 0;
        for (const line of lines) {
          const [name, pos, team] = line.split(/\t|,/).map((x) => x?.trim());
          const P = pos?.toUpperCase(), T = team?.toUpperCase();
          if (!name || !POSITIONS.includes(P) || !/^[A-Z0-9]{2,4}$/.test(T || '')) { bad.push(line); continue; }
          add[slug(`${name}-${T}`)] = { name, pos: P, team: T }; n++;
        }
        if (n) await setDoc(doc(db, `${seasonPath}/public/players`), { players: add }, { merge: true });
        S.bulk = bad.join('\n'); document.getElementById('bulk').value = S.bulk;
        flash(`Added ${n} player${n === 1 ? '' : 's'}.${bad.length ? ` Skipped ${bad.length} line(s): ${bad.slice(0, 3).join(' | ')}` : ''}`, !bad.length);
        break;
      }
    }
  } catch (e) {
    console.error(e);
    flash(e.code === 'permission-denied' ? 'Not allowed — a game may have kicked off. Reload and try again.'
      : `Error: ${e.message}`, false);
  }
});

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'teamName') S.newTeamName = ev.target.value;
});

// Kickoff times save when the field is left, not on every change. On an iPhone the date picker
// fills in the current time the moment it opens; saving (and redrawing) at that point both stored
// a time nobody chose and cut the picker off from the page, so its Reset button did nothing.
async function saveKickoff(team, value) {
  const round = S.adminRound || currentRound();
  if (value === toLocalInput(kickoff(team, round))) return;
  const at = value ? new Date(value) : null;
  if (at && isNaN(at)) return;
  if (at && at <= new Date() && !confirm(`${when(at)} has already passed.\n\nSaving it locks ${team}'s ${ROUND_NAMES[round]} picks and shows them to everyone right away. Save it anyway?`)) { render(true); return; }
  const batch = writeBatch(db);
  batch.set(doc(db, `${seasonPath}/public/teams`), { teams: { [team]: { kickoffs: { [round]: at ? Timestamp.fromDate(at) : deleteField() } } } }, { merge: true });
  // Already published under the old time, and now open again: hide the picks until the real kickoff.
  if ((!at || at > new Date()) && !roundOver(round) && !S.season?.seasonOver && S.revealedTeams[round]?.has(team)) {
    batch.set(doc(db, `${seasonPath}/live/${round}`), unreveal(round, [team]), { merge: true });
  }
  await batch.commit();
  note(at ? `${team} kicks off ${when(at)}.` : `${team} kickoff cleared.`);
}
document.addEventListener('focusout', (ev) => {
  const t = ev.target;
  if (t?.dataset?.kickoff) saveKickoff(t.dataset.kickoff, t.value).catch((e) => flash(e.message || 'Could not save the kickoff time.', false));
});

document.addEventListener('change', async (ev) => {
  const t = ev.target;
  try {
    if (t.dataset.slot) {
      const round = S.draftRound || currentRound();
      const draft = { ...draftFor(round) };
      if (t.value) draft[t.dataset.slot] = t.value; else delete draft[t.dataset.slot];
      S.draft[round] = draft;
      render(true);
    } else if (t.id === 'entryOpen') { S.seasonDraft = { ...S.seasonDraft, entryOpen: t.checked };
    } else if (t.id === 'currentRound') { S.seasonDraft = { ...S.seasonDraft, currentRound: t.value };
    } else if (t.id === 'liveSync') {
      S.liveSync = t.checked; localStorage.setItem('liveSync', t.checked ? '1' : '0');
      if (t.checked) syncEspn(true); else render();
    } else if (t.dataset.paid) {
      const e = S.entries.get(t.dataset.paid);
      await updateDoc(doc(db, `${seasonPath}/entries/${t.dataset.paid}`), { paid: t.checked });
      flash(`${e?.ownerName || e?.teamName || 'Entry'} marked ${t.checked ? 'paid' : 'not paid'}.`);
    } else if (t.dataset.elim) {
      await setDoc(doc(db, `${seasonPath}/public/teams`), { teams: { [t.dataset.elim]: { eliminatedRound: t.value || null } } }, { merge: true });
      flash(`${t.dataset.elim} updated.`);
    } else if (t.dataset.stat) {
      const row = t.closest('[data-statrow]'), pid = row.dataset.statrow;
      const round = S.adminRound || currentRound();
      const data = { manual: true };
      let any = false;
      row.querySelectorAll('[data-stat]').forEach((inp) => {
        const v = inp.value === '' ? 0 : Number(inp.value);
        if (inp.value !== '') any = true;
        else if (/Allowed$/.test(inp.dataset.stat)) return; // blank is "not known yet", not a shutout
        data[inp.dataset.stat] = Number.isFinite(v) ? v : 0;
      });
      const ref = doc(db, `${seasonPath}/live/${round}`);
      if (any) await updateDoc(ref, new FieldPath('stats', pid), data).catch(() => setDoc(ref, { stats: { [pid]: data } }, { merge: true }));
      else await updateDoc(ref, new FieldPath('stats', pid), deleteField()).catch(() => {});
      row.querySelector('[data-pts]').textContent = any ? fmt(basePoints(data)) : '';
    }
  } catch (e) {
    console.error(e); flash(`Error: ${e.message}`, false);
  }
});

// ---------- auth ----------
const AUTH_ERRORS = {
  'auth/invalid-credential': 'Name or PIN is wrong.',
  'auth/wrong-password': 'Name or PIN is wrong.',
  'auth/user-not-found': 'Name or PIN is wrong.',
  'auth/email-already-in-use': 'That name is taken. Sign in instead, or add a last initial.',
  'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
};
document.addEventListener('submit', async (ev) => {
  if (ev.target.id !== 'authForm') return;
  ev.preventDefault();
  const btn = ev.target.querySelector('button[type=submit]');
  const name = normalizeName(document.getElementById('loginName').value);
  const pin = document.getElementById('loginPin').value.trim();
  try {
    if (!name) throw new Error('Enter your name.');
    if (!validPin(pin)) throw new Error('PIN must be 4–8 digits.');
    btn.disabled = true;
    if (S.signupMode) {
      if (pin !== document.getElementById('loginPin2').value.trim()) throw new Error("PINs don't match.");
      const cred = await createUserWithEmailAndPassword(auth, nameToEmail(name), pinToPassword(pin));
      await updateProfile(cred.user, { displayName: name });
      S.user = cred.user; S.signupMode = false; render(true);
    } else {
      await signInWithEmailAndPassword(auth, nameToEmail(name), pinToPassword(pin));
    }
  } catch (e) {
    btn.disabled = false;
    flash(AUTH_ERRORS[e.code] || e.message, false);
  }
});

onAuthStateChanged(auth, (u) => {
  S.authReady = true;
  if (u?.uid !== S.user?.uid) { clearData(); S.user = u; if (u) subscribeData(); }
  render(true);
});
