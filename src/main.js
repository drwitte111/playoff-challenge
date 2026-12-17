import './style.css';
import { auth, db, SEASON_ID } from './firebase.js';
import { nameToEmail, normalizeName, pinToPassword, validPin } from './names.js';
import {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, updateProfile, signOut,
  reauthenticateWithCredential, EmailAuthProvider, updatePassword,
} from 'firebase/auth';
import {
  collection, doc, onSnapshot, setDoc, deleteDoc, updateDoc, serverTimestamp, Timestamp, writeBatch, disableNetwork, enableNetwork,
} from 'firebase/firestore';
import { ROUNDS, SLOTS, SLOT_POSITIONS, basePoints, multiplierFor } from './scoring.js';

const ROUND_NAMES = { wildcard: 'Wild Card', divisional: 'Divisional', conference: 'Conference', superbowl: 'Super Bowl' };
const STAT_FIELDS = [
  ['passYds', 'Pass Yds'], ['rushYds', 'Rush Yds'], ['rec', 'Rec'], ['recYds', 'Rec Yds'],
  ['td', 'TD'], ['turnovers', 'INT/Fum'],
];
const seasonPath = `seasons/${SEASON_ID}`;
const app = document.getElementById('app');

// ---------- state ----------
const S = {
  user: null, authReady: false, isAdmin: false,
  season: null, players: new Map(), nflTeams: new Map(), stats: new Map(),
  entries: new Map(), lineups: new Map(), // uid -> { round: lineupDoc }
  draft: {}, // round -> slots being edited
  draftRound: null, newTeamName: '', msg: null, signupMode: false,
  adminTab: 'season', adminRound: null, bulk: '',
};
let dataUnsubs = [];
const lineupUnsubs = new Map(); // `${uid}/${round}` -> unsub

// ---------- helpers ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const lockOf = (round) => S.season?.locks?.[round]?.toDate?.() || null;
const isLocked = (round) => { const t = lockOf(round); return !!t && Date.now() >= t.getTime(); };
const currentRound = () => S.season?.currentRound || 'wildcard';
const teamAlive = (team, round) => {
  const elim = S.nflTeams.get(team)?.eliminatedRound;
  return !elim || ROUNDS.indexOf(elim) >= ROUNDS.indexOf(round);
};
const toLocalInput = (d) => (d ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
const when = (d) => d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function until(d) {
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return 'locked';
  const h = Math.floor(ms / 3.6e6), m = Math.floor((ms % 3.6e6) / 6e4);
  return h >= 48 ? `${Math.floor(h / 24)} days` : h ? `${h}h ${m}m` : `${m}m`;
}
function flash(text, ok = true) { S.msg = { text, ok }; render(true); setTimeout(() => { if (S.msg?.text === text) { S.msg = null; render(); } }, 4000); }
const msgHtml = () => '';
const toast = document.createElement('div'); toast.id = 'toast'; document.body.appendChild(toast);
function renderToast() {
  toast.className = S.msg ? `msg ${S.msg.ok ? 'ok' : 'err'} show` : '';
  toast.textContent = S.msg?.text || '';
}

// ---------- scoring ----------
function scoreEntry(uid) {
  const lu = S.lineups.get(uid) || {};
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
    byRound[r] = pts; total += pts;
  });
  const cr = currentRound();
  const cur = lu[cr]?.slots || {};
  let alive = 0, left = 0;
  for (const pid of Object.values(cur)) {
    const p = S.players.get(pid); if (!p) continue;
    if (teamAlive(p.team, cr)) { alive++; if (!S.stats.has(`${cr}_${pid}`)) left++; }
  }
  return { byRound, total, alive, left, picked: Object.values(cur).filter(Boolean).length };
}

// ---------- data subscriptions ----------
function subscribeData() {
  dataUnsubs.forEach((u) => u()); dataUnsubs = [];
  const onErr = (e) => console.error(e);
  dataUnsubs.push(onSnapshot(doc(db, seasonPath), (d) => { S.season = d.exists() ? d.data() : null; scheduleLockTimers(); syncLineupSubs(); render(); }, onErr));
  const coll = (name, map, after) => dataUnsubs.push(onSnapshot(collection(db, `${seasonPath}/${name}`), (qs) => {
    map.clear(); qs.forEach((d) => map.set(d.id, { id: d.id, ...d.data() })); after?.(); render();
  }, onErr));
  coll('players', S.players); coll('nflTeams', S.nflTeams); coll('stats', S.stats);
  coll('entries', S.entries, syncLineupSubs);
  dataUnsubs.push(onSnapshot(doc(db, `admins/${S.user.uid}`), (d) => { S.isAdmin = d.exists(); syncLineupSubs(); render(); }, () => {}));
}

// Others' lineups are readable only after the round locks (enforced by rules).
function syncLineupSubs() {
  if (!S.user) return;
  for (const uid of S.entries.keys()) {
    for (const r of ROUNDS) {
      const key = `${uid}/${r}`;
      if (lineupUnsubs.has(key)) continue;
      if (!(uid === S.user.uid || S.isAdmin || isLocked(r))) continue;
      lineupUnsubs.set(key, onSnapshot(doc(db, `${seasonPath}/entries/${uid}/lineups/${r}`), (d) => {
        const lu = S.lineups.get(uid) || {};
        if (d.exists()) lu[r] = d.data(); else delete lu[r];
        S.lineups.set(uid, lu); render();
      }, () => {
        // Denied right at lock time: the open connection can still carry
        // pre-lock state, so reconnect once and resubscribe.
        lineupUnsubs.delete(key);
        if (isLocked(r)) reconnectSoon();
      }));
    }
  }
}
let reconnecting = null;
function reconnectSoon() {
  if (reconnecting) return;
  reconnecting = setTimeout(async () => {
    try { await disableNetwork(db); await enableNetwork(db); } finally { reconnecting = null; syncLineupSubs(); }
  }, 2000);
}
setInterval(() => { syncLineupSubs(); render(); }, 30000);

// Fire right after each round's lock so picks appear without waiting.
let lockTimers = [];
function scheduleLockTimers() {
  lockTimers.forEach(clearTimeout);
  lockTimers = ROUNDS.map(lockOf).filter((t) => t && t > Date.now() && t - Date.now() < 2 ** 31 - 1)
    .map((t) => setTimeout(() => { syncLineupSubs(); render(); }, t - Date.now() + 1500));
}

function clearData() {
  dataUnsubs.forEach((u) => u()); dataUnsubs = [];
  lineupUnsubs.forEach((u) => u()); lineupUnsubs.clear();
  Object.assign(S, { season: null, isAdmin: false, draft: {}, draftRound: null });
  [S.players, S.nflTeams, S.stats, S.entries, S.lineups].forEach((m) => m.clear());
}

// ---------- routing ----------
function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  return { name: parts[0] || 'standings', arg: parts[1] };
}
window.addEventListener('hashchange', () => { S.msg = null; render(true); });

let raf = 0, pending = false;
document.addEventListener('focusout', () => setTimeout(() => { if (pending) render(); }, 0));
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
  if (!S.user) { app.innerHTML = viewSignedOut(); return; }
  const r = route();
  // Don't redraw under someone mid-edit; catch up when they leave the field.
  const a = document.activeElement;
  if (!navigated && app.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName)) { pending = true; return; }
  pending = false;
  const views = { standings: viewStandings, team: viewTeam, lineup: viewLineup, rules: viewRules, admin: viewAdmin };
  app.innerHTML = (views[r.name] || viewStandings)(r.arg);
}
const redrawAdmin = () => render(true);

function renderHeader() {
  const r = route().name;
  const links = [['standings', 'Standings'], ['lineup', 'My Lineup'], ['rules', 'Rules']];
  if (S.isAdmin) links.push(['admin', 'Admin']);
  document.getElementById('nav').innerHTML = S.user
    ? links.map(([k, label]) => `<a href="#/${k}" class="${r === k || (r === 'team' && k === 'standings') ? 'on' : ''}">${label}</a>`).join('')
    : '';
  document.getElementById('user').innerHTML = S.user
    ? `<span>${esc(S.user.displayName || '')}</span><button data-act="changepin" class="small">Change PIN</button><button data-act="signout">Sign out</button>`
    : '';
}

// ---------- views ----------
function viewSignedOut() {
  const up = S.signupMode;
  return `<div class="hero card">
    <h1>NFL Playoff Challenge</h1>
    <p class="muted">Pick 8 players each playoff round. Keep them through the playoffs to multiply their points. Standings update live.</p>
    <div class="tabs" style="justify-content:center">
      <button data-act="mode-in" class="${up ? '' : 'on'}">Sign in</button>
      <button data-act="mode-up" class="${up ? 'on' : ''}">First time here</button>
    </div>
    ${msgHtml()}
    <form id="authForm" class="login">
      <input id="loginName" autocomplete="username" placeholder="Your name" maxlength="40" required value="${esc(S.loginName || '')}" />
      <input id="loginPin" type="password" inputmode="numeric" autocomplete="${up ? 'new-password' : 'current-password'}" placeholder="${up ? 'Make a PIN (4–8 digits)' : 'PIN'}" maxlength="8" required />
      ${up ? '<input id="loginPin2" type="password" inputmode="numeric" autocomplete="new-password" placeholder="Repeat PIN" maxlength="8" required />' : ''}
      <button class="primary" type="submit">${up ? 'Create account' : 'Sign in'}</button>
    </form>
    <p class="muted small">${up ? 'Use the name people know you by. Remember your PIN — you\'ll need it on every device.' : 'Forgot your PIN? Ask the commissioner to reset it.'}</p>
  </div>`;
}

function seasonBanner() {
  if (!S.season) return `<div class="card muted">The ${esc(SEASON_ID)} season hasn't been set up yet.</div>`;
  const cr = currentRound(), lock = lockOf(cr);
  return `<div class="card row">
    <div><b>${ROUND_NAMES[cr]}</b> <span class="muted">round</span></div>
    <div class="spacer"></div>
    ${lock ? (isLocked(cr)
      ? `<span class="pill locked">Lineups locked</span>`
      : `<span class="pill">Locks ${esc(when(lock))} · ${until(lock)}</span>`)
      : `<span class="muted small">Lock time not set yet</span>`}
  </div>`;
}

function viewStandings() {
  const me = S.user.uid;
  const rows = [...S.entries.values()].map((e) => ({ e, s: scoreEntry(e.id) }))
    .sort((a, b) => b.s.total - a.s.total || a.e.teamName.localeCompare(b.e.teamName));
  let rank = 0, prev = null;
  const body = rows.map(({ e, s }, i) => {
    if (s.total !== prev) { rank = i + 1; prev = s.total; }
    return `<tr class="${e.id === me ? 'me' : ''}">
      <td class="num">${rank}</td>
      <td><a href="#/team/${esc(e.id)}">${esc(e.teamName)}</a><div class="muted small">${esc(e.ownerName || '')}</div></td>
      ${ROUNDS.map((r) => `<td class="num">${s.byRound[r] != null ? fmt(s.byRound[r]) : '<span class="muted">–</span>'}</td>`).join('')}
      <td class="num"><b>${fmt(s.total)}</b></td>
      <td class="num">${isLocked(currentRound()) || e.id === me || S.isAdmin ? `${s.alive}<span class="muted">/${s.picked}</span>` : '<span class="muted">–</span>'}</td>
    </tr>`;
  }).join('');
  const mine = S.entries.get(me);
  return `${seasonBanner()}
    ${!mine && S.season?.entryOpen ? `<div class="card row"><span>You're not in yet.</span><div class="spacer"></div><a class="btn" href="#/lineup">Join the pool</a></div>` : ''}
    <div class="card scroll">
      <h1>Standings</h1>
      ${rows.length ? `<table>
        <thead><tr><th class="num">#</th><th>Team</th>${ROUNDS.map((r) => `<th class="num">${ROUND_NAMES[r]}</th>`).join('')}<th class="num">Total</th><th class="num" title="Players still alive this round">Alive</th></tr></thead>
        <tbody>${body}</tbody></table>`
      : '<p class="muted">No teams yet.</p>'}
      <p class="muted small">Other teams' picks appear once each round locks. Scores update live as stats come in.</p>
    </div>`;
}

function viewTeam(uid) {
  const e = S.entries.get(uid);
  if (!e) return `<div class="card">Team not found. <a href="#/">Back</a></div>`;
  const lu = S.lineups.get(uid) || {};
  const s = scoreEntry(uid);
  const rounds = ROUNDS.map((r, i) => {
    const slots = lu[r]?.slots;
    const visible = uid === S.user.uid || S.isAdmin || isLocked(r);
    if (!visible) return `<div class="card"><h2>${ROUND_NAMES[r]}</h2><p class="muted">Hidden until lineups lock.</p></div>`;
    if (!slots) return '';
    const rows = SLOTS.map((slot) => {
      const p = S.players.get(slots[slot]);
      if (!p) return `<tr><td>${slot}</td><td class="muted">—</td><td></td><td></td><td></td></tr>`;
      const st = S.stats.get(`${r}_${p.id}`);
      const m = multiplierFor(lu, slot, i), base = st ? basePoints(st) : null;
      return `<tr><td>${slot}</td>
        <td>${esc(p.name)} <span class="muted small">${esc(p.pos)} · ${esc(p.team)}</span>${teamAlive(p.team, r) ? '' : ' <span class="pill out">out</span>'}</td>
        <td class="num">${base == null ? '<span class="muted">–</span>' : fmt(base)}</td>
        <td class="num">×${m}</td>
        <td class="num"><b>${base == null ? '' : fmt(base * m)}</b></td></tr>`;
    }).join('');
    return `<div class="card scroll"><h2>${ROUND_NAMES[r]} <span class="muted small">${fmt(s.byRound[r] || 0)} pts</span></h2>
      <table><thead><tr><th>Slot</th><th>Player</th><th class="num">Pts</th><th class="num">Mult</th><th class="num">Total</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }).join('');
  return `<p><a href="#/">← Standings</a></p>
    <h1>${esc(e.teamName)} <span class="muted small">${esc(e.ownerName || '')} · ${fmt(s.total)} pts</span></h1>
    ${rounds || '<div class="card muted">No lineups yet.</div>'}`;
}

function draftFor(round) {
  if (S.draft[round]) return S.draft[round];
  const lu = S.lineups.get(S.user.uid) || {};
  let slots = lu[round]?.slots;
  if (!slots) {
    // Start from last round's lineup so kept players earn their multiplier.
    const prev = ROUNDS.slice(0, ROUNDS.indexOf(round)).reverse().map((r) => lu[r]?.slots).find(Boolean) || {};
    slots = Object.fromEntries(Object.entries(prev).filter(([, pid]) => {
      const p = S.players.get(pid); return p && teamAlive(p.team, round);
    }));
  }
  return (S.draft[round] = { ...slots });
}

function viewLineup() {
  const me = S.user.uid, entry = S.entries.get(me);
  if (!S.season) return seasonBanner();
  if (!entry) {
    if (!S.season.entryOpen) return `${seasonBanner()}<div class="card">Signups are closed.</div>`;
    return `${seasonBanner()}<div class="card">
      <h1>Join the pool</h1>
      <p class="muted">Pick a team name. You can change it later.</p>
      ${msgHtml()}
      <div class="row"><input id="teamName" maxlength="40" placeholder="Team name" value="${esc(S.newTeamName)}" />
      <button class="primary" data-act="join">Join</button></div></div>`;
  }
  const round = S.draftRound || currentRound();
  const locked = isLocked(round), lock = lockOf(round);
  const lu = S.lineups.get(me) || {};
  const saved = lu[round]?.slots;
  const draft = locked ? (saved || {}) : draftFor(round);
  const preview = { ...lu, [round]: { slots: draft } };
  const used = new Set(Object.values(draft).filter(Boolean));
  const ri = ROUNDS.indexOf(round);
  const players = [...S.players.values()].filter((p) => teamAlive(p.team, round))
    .sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name));

  const slotRows = SLOTS.map((slot) => {
    const pid = draft[slot];
    const m = pid ? multiplierFor(preview, slot, ri) : 0;
    if (locked) {
      const p = S.players.get(pid);
      return `<div class="slot"><b>${slot}</b><span>${p ? `${esc(p.name)} <span class="muted small">${esc(p.team)}</span>` : '<span class="muted">—</span>'}</span><span class="mult">${m ? `×${m}` : ''}</span></div>`;
    }
    const opts = players.filter((p) => SLOT_POSITIONS[slot].includes(p.pos) && (p.id === pid || !used.has(p.id)))
      .map((p) => `<option value="${esc(p.id)}" ${p.id === pid ? 'selected' : ''}>${esc(p.name)} (${esc(p.pos)}, ${esc(p.team)})</option>`).join('');
    return `<div class="slot"><b>${slot}</b>
      <select data-slot="${slot}"><option value="">— pick ${SLOT_POSITIONS[slot].join('/')} —</option>${opts}</select>
      <span class="mult" title="Multiplier">${m ? `×${m}` : ''}</span></div>`;
  }).join('');
  const dirty = !locked && JSON.stringify(sortObj(draft)) !== JSON.stringify(sortObj(saved || {}));

  return `${seasonBanner()}
    <div class="card">
      <div class="row"><h1 style="margin:0">${esc(entry.teamName)}</h1>
        <button data-act="rename" class="small">Rename</button><div class="spacer"></div>
        <a class="small" href="#/team/${esc(me)}">View scores →</a></div>
    </div>
    <div class="tabs">${ROUNDS.map((r) => `<button data-round="${r}" class="${r === round ? 'on' : ''}">${ROUND_NAMES[r]}${isLocked(r) ? ' 🔒' : ''}</button>`).join('')}</div>
    <div class="card">
      <div class="row"><h2 style="margin:0">${ROUND_NAMES[round]} lineup</h2><div class="spacer"></div>
        ${locked ? '<span class="pill locked">Locked</span>' : lock ? `<span class="pill">Locks in ${until(lock)}</span>` : ''}</div>
      ${!players.length ? '<p class="muted">The commissioner hasn\'t loaded players yet.</p>' : ''}
      ${locked && !saved ? '<p class="muted">No lineup was submitted for this round.</p>' : ''}
      ${msgHtml()}
      <div style="margin-top:8px">${slotRows}</div>
      ${locked ? '' : `<div class="row" style="margin-top:12px">
        <span class="muted small">${used.size}/8 picked${saved ? '' : ' · not saved yet'}${dirty && saved ? ' · unsaved changes' : ''}</span>
        <div class="spacer"></div>
        <button class="primary" data-act="save-lineup" ${dirty || !saved ? '' : 'disabled'}>Save lineup</button></div>
      <p class="muted small">Keep a player from last round to raise his multiplier (×1 → ×4). Swapping him out resets it to ×1.</p>`}
    </div>`;
}
const sortObj = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v).sort());

function viewRules() {
  return `<div class="card">
    <h1>Rules</h1>
    <h2>Roster</h2><p>Each round: 1 QB, 2 RB, 2 WR, 2 TE, 1 Flex (RB/WR/TE).</p>
    <h2>Lineup lock</h2><p>Lineups lock at the first kickoff of each round. Other teams' picks become visible then.</p>
    <h2>Multiplier</h2><p>A player kept in your lineup in consecutive rounds earns ×1 in his first round, then ×2, ×3, ×4. Replace him and his multiplier resets to ×1.</p>
    <h2>Scoring</h2>
    <table><tbody>
      <tr><td>Passing yards</td><td>1 pt per 25 yds</td></tr>
      <tr><td>Rushing yards</td><td>1 pt per 10 yds</td></tr>
      <tr><td>Receiving yards</td><td>1 pt per 10 yds</td></tr>
      <tr><td>Receptions</td><td>1 pt each</td></tr>
      <tr><td>Touchdowns (all)</td><td>6 pts</td></tr>
      <tr><td>Interceptions / fumbles lost</td><td>−2 pts</td></tr>
      <tr><td>100+ rushing yds · 100+ receiving yds · 300+ passing yds</td><td>+5 pts each</td></tr>
    </tbody></table>
  </div>`;
}

// ---------- admin ----------
function viewAdmin() {
  if (!S.isAdmin) return `<div class="card">Admins only.</div>`;
  const tabs = [['season', 'Season'], ['players', 'Players & teams'], ['stats', 'Stats'], ['entries', 'Entries']];
  const body = { season: adminSeason, players: adminPlayers, stats: adminStats, entries: adminEntries }[S.adminTab]();
  return `<h1>Commissioner</h1>
    <div class="tabs">${tabs.map(([k, l]) => `<button data-admintab="${k}" class="${S.adminTab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${msgHtml()}${body}`;
}

function adminSeason() {
  const s = S.season || {};
  return `<div class="card">
    <h2>Season ${esc(SEASON_ID)}</h2>
    ${S.season ? '' : '<p class="msg err">Season document missing. Saving will create it.</p>'}
    <p><label><input type="checkbox" id="entryOpen" ${s.entryOpen ? 'checked' : ''}/> Signups open</label></p>
    <p><label>Current round <select id="currentRound">${ROUNDS.map((r) => `<option value="${r}" ${currentRound() === r ? 'selected' : ''}>${ROUND_NAMES[r]}</option>`).join('')}</select></label></p>
    <h2>Lock times <span class="muted small">(first kickoff of each round, your local time)</span></h2>
    ${ROUNDS.map((r) => `<p class="row"><span style="width:110px">${ROUND_NAMES[r]}</span><input type="datetime-local" id="lock-${r}" value="${toLocalInput(lockOf(r))}" /></p>`).join('')}
    <button class="primary" data-act="save-season">Save season</button>
  </div>`;
}

function adminPlayers() {
  const teams = [...new Set([...S.players.values()].map((p) => p.team))].sort();
  const list = [...S.players.values()].sort((a, b) => a.team.localeCompare(b.team) || a.pos.localeCompare(b.pos) || a.name.localeCompare(b.name));
  return `<div class="card">
    <h2>NFL teams</h2>
    ${teams.length ? `<table><thead><tr><th>Team</th><th>Status</th></tr></thead><tbody>
      ${teams.map((t) => `<tr><td>${esc(t)}</td><td><select data-elim="${esc(t)}">
        <option value="">Alive</option>
        ${ROUNDS.map((r) => `<option value="${r}" ${S.nflTeams.get(t)?.eliminatedRound === r ? 'selected' : ''}>Lost in ${ROUND_NAMES[r]}</option>`).join('')}
      </select></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Teams appear once players are added.</p>'}
  </div>
  <div class="card">
    <h2>Add players</h2>
    <p class="muted small">One per line: <code>Name, POS, TEAM</code> — e.g. <code>Patrick Mahomes, QB, KC</code>. You can paste straight from a spreadsheet (tabs work too).</p>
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
  return `<div class="tabs">${ROUNDS.map((r) => `<button data-adminround="${r}" class="${r === round ? 'on' : ''}">${ROUND_NAMES[r]}</button>`).join('')}</div>
  <div class="card scroll stats">
    <p class="muted small">Each row saves when you leave a box. Everyone's standings update right away. Leave a row blank if the player hasn't played yet.</p>
    <table><thead><tr><th>Player</th>${STAT_FIELDS.map(([, l]) => `<th class="num">${l}</th>`).join('')}<th class="num">Pts</th></tr></thead><tbody>
    ${list.map((p) => {
      const st = S.stats.get(`${round}_${p.id}`);
      return `<tr data-statrow="${esc(p.id)}"><td>${esc(p.name)} <span class="muted small">${esc(p.pos)} · ${esc(p.team)}</span></td>
        ${STAT_FIELDS.map(([f]) => `<td class="num"><input type="number" inputmode="numeric" data-stat="${f}" value="${st?.[f] ?? ''}" /></td>`).join('')}
        <td class="num" data-pts>${st ? fmt(basePoints(st)) : ''}</td></tr>`;
    }).join('')}
    </tbody></table>
  </div>`;
}

function adminEntries() {
  const cr = currentRound();
  const list = [...S.entries.values()].sort((a, b) => a.teamName.localeCompare(b.teamName));
  return `<div class="card scroll">
    <h2>Entries <span class="muted small">${list.length}</span></h2>
    <table><thead><tr><th>Team</th><th>Owner</th><th>${ROUND_NAMES[cr]} lineup</th></tr></thead><tbody>
    ${list.map((e) => {
      const n = Object.values(S.lineups.get(e.id)?.[cr]?.slots || {}).filter(Boolean).length;
      return `<tr><td><a href="#/team/${esc(e.id)}">${esc(e.teamName)}</a></td><td>${esc(e.ownerName || '')}</td>
        <td>${n === 8 ? '✅ Complete' : n ? `⚠️ ${n}/8` : '❌ Not submitted'}</td></tr>`;
    }).join('')}
    </tbody></table>
    <p class="muted small">Forgotten PINs and new commissioners are handled with <code>npm run admin -- reset-pin "Name" 1234</code> / <code>make-admin "Name"</code>.</p>
  </div>`;
}

// ---------- actions ----------
document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('[data-act],[data-round],[data-admintab],[data-adminround],[data-delplayer]');
  if (!t) return;
  const d = t.dataset;
  try {
    if (d.round) { S.draftRound = d.round; S.msg = null; render(); return; }
    if (d.admintab) { S.adminTab = d.admintab; S.msg = null; redrawAdmin(); return; }
    if (d.adminround) { S.adminRound = d.adminround; redrawAdmin(); return; }
    if (d.delplayer) {
      const p = S.players.get(d.delplayer);
      if (confirm(`Remove ${p?.name}?`)) { await deleteDoc(doc(db, `${seasonPath}/players/${d.delplayer}`)); redrawAdmin(); }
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
        if (isLocked(round)) return flash('This round is locked.', false);
        const slots = sortObj(S.draft[round] || {});
        await setDoc(doc(db, `${seasonPath}/entries/${S.user.uid}/lineups/${round}`), { slots, updatedAt: serverTimestamp() });
        flash(Object.keys(slots).length === 8 ? 'Lineup saved.' : `Saved ${Object.keys(slots).length}/8 — fill every slot before lock.`, Object.keys(slots).length === 8);
        break;
      }
      case 'save-season': {
        const locks = {};
        for (const r of ROUNDS) {
          const v = document.getElementById(`lock-${r}`).value;
          if (v) locks[r] = Timestamp.fromDate(new Date(v));
        }
        await setDoc(doc(db, seasonPath), {
          name: `${SEASON_ID} NFL Playoff Challenge`,
          entryOpen: document.getElementById('entryOpen').checked,
          currentRound: document.getElementById('currentRound').value,
          locks,
        }, { merge: false });
        S.msg = { text: 'Season saved.', ok: true }; redrawAdmin();
        break;
      }
      case 'add-players': {
        const lines = document.getElementById('bulk').value.split('\n').map((l) => l.trim()).filter(Boolean);
        const batch = writeBatch(db); const bad = []; let n = 0;
        for (const line of lines) {
          const [name, pos, team] = line.split(/\t|,/).map((x) => x?.trim());
          const P = pos?.toUpperCase(), T = team?.toUpperCase();
          if (!name || !['QB', 'RB', 'WR', 'TE'].includes(P) || !T) { bad.push(line); continue; }
          batch.set(doc(db, `${seasonPath}/players/${slug(`${name}-${T}`)}`), { name, pos: P, team: T }); n++;
        }
        if (n) await batch.commit();
        S.bulk = bad.join('\n'); document.getElementById('bulk').value = S.bulk;
        S.msg = { text: `Added ${n} player${n === 1 ? '' : 's'}.${bad.length ? ` Skipped ${bad.length} line(s): ${bad.slice(0, 3).join(' | ')}` : ''}`, ok: !bad.length };
        redrawAdmin();
        break;
      }
    }
  } catch (e) {
    console.error(e);
    flash(e.code === 'permission-denied' ? 'Not allowed — the round may have locked.' : `Error: ${e.message}`, false);
  }
});

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'teamName') S.newTeamName = ev.target.value;
});

document.addEventListener('change', async (ev) => {
  const t = ev.target;
  try {
    if (t.dataset.slot) {
      const round = S.draftRound || currentRound();
      const draft = draftFor(round);
      if (t.value) draft[t.dataset.slot] = t.value; else delete draft[t.dataset.slot];
      render();
    } else if (t.dataset.elim) {
      await setDoc(doc(db, `${seasonPath}/nflTeams/${t.dataset.elim}`), { eliminatedRound: t.value || null });
      flash(`${t.dataset.elim} updated.`);
    } else if (t.dataset.stat) {
      const row = t.closest('[data-statrow]'), pid = row.dataset.statrow;
      const round = S.adminRound || currentRound();
      const data = { pid, round };
      let any = false;
      row.querySelectorAll('[data-stat]').forEach((inp) => {
        const v = inp.value === '' ? 0 : Number(inp.value);
        if (inp.value !== '') any = true;
        data[inp.dataset.stat] = Number.isFinite(v) ? v : 0;
      });
      const ref = doc(db, `${seasonPath}/stats/${round}_${pid}`);
      if (any) await setDoc(ref, data); else await deleteDoc(ref);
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
