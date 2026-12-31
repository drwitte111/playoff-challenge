// Commissioner tasks run from a terminal with Google Cloud credentials
// (gcloud auth application-default login). Bypasses security rules.
//
//   node scripts/admin.mjs init-season [seasonId]      create season doc (entries open, no locks yet)
//   node scripts/admin.mjs create-user <name> <pin>     create a name+PIN login
//   node scripts/admin.mjs reset-pin <name> <pin>       set a new PIN for someone who forgot theirs
//   node scripts/admin.mjs make-admin <name>           grant commissioner access
//   node scripts/admin.mjs load-players <file.csv>     add players from "Name, POS, TEAM" lines
//   node scripts/admin.mjs reset-season               delete players, stats, team results, entries and lineups
//   node scripts/admin.mjs set-kickoff <round> <TEAM> <ISO time>  e.g. set-kickoff wildcard KC 2027-01-09T21:30:00Z
//   node scripts/admin.mjs seed-test                  fake teams, lineups, kickoffs and stats for trying the app
//   node scripts/admin.mjs clear-test                 delete the fake teams (and their picks)
//   node scripts/admin.mjs prep-sim <players.csv>     fresh start for a sim: drop players/stats/kickoffs/test teams and
//                                                    everyone's picks (keeps real entries), load players, Wild Card round,
//                                                    8 fake teams with Wild Card lineups (no kickoffs or stats yet)
//   node scripts/admin.mjs sync-espn [--watch [secs]] pull kickoff times and box-score stats from ESPN (once, or every N seconds)
//   node scripts/admin.mjs sync-espn --watch 10 [--until-idle]  what GitHub runs (manual starts leave out --until-idle): every 10 s while a game is on or
//                                                    starts within 1 h 45 min, then exits (max ~5.6 h per run)
//   node scripts/admin.mjs sync-espn --week 14 --round wildcard   replay a past regular-season week as a round (sims)
//   node scripts/admin.mjs sim-next-round [TEAM,TEAM] move the sim to the next round: fake teams keep ~half their
//                                                    players (x2) and get 2-3 from the listed teams
//   node scripts/admin.mjs advance-round [--year Y]   finish the round if all its games are final (automatic during sync)
//   node scripts/admin.mjs reveal                     copy picks of teams that kicked off into the live docs
//   node scripts/admin.mjs migrate-v2                 move players/nflTeams/stats collections into bundled docs
//   node scripts/admin.mjs add-team <TEAM>            add a team's QB/RB/WR/TE from its ESPN roster
//   node scripts/admin.mjs reseed-test [TEAM,TEAM]    replace the fake teams; each gets 2+ players from the listed teams
import { readFileSync } from 'node:fs';
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { nameToEmail, normalizeName, pinToPassword, validPin } from '../src/names.js';
import { mergeBuckets, revealPlan } from '../src/picks.js';
import { syncOnce, fetchWeek, fetchRoster, fetchPlayoffField, planPool, ROUND_WEEKS } from '../src/espn.js';

const PROJECT = process.env.FIREBASE_PROJECT || 'playoff-challenge-edb89';
const SEASON = process.env.SEASON_ID || '2026-27';
const ROUNDS = ['wildcard', 'divisional', 'conference', 'superbowl'];

initializeApp({ credential: applicationDefault(), projectId: PROJECT });
const db = getFirestore();
const [cmd, ...args] = process.argv.slice(2);

// Marks left by an earlier season or sim. `seasonOver` in particular stops rounds from advancing.
const CLEAR_SEASON = { locks: FieldValue.delete(), seasonOver: FieldValue.delete(), startedAt: FieldValue.delete(), field: FieldValue.delete() };

// ---- bundled documents (see docs/DATA_MODEL.md) ----
const PUB = (n) => db.doc(`seasons/${SEASON}/public/${n}`);
const LIVE = (r) => db.doc(`seasons/${SEASON}/live/${r}`);
const slugOf = (x) => x.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const playersFrom = (d) => Object.entries(d?.players || {}).map(([id, p]) => ({ id, ...p }));
const teamsFrom = (d) => new Map(Object.entries(d?.teams || {}));
const statsFrom = (docs) => {
  const m = new Map();
  for (const d of docs) for (const [pid, st] of Object.entries(d.data().stats || {})) m.set(`${d.id}_${pid}`, st);
  return m;
};
const getPlayers = async () => playersFrom((await PUB('players').get()).data());
const getTeams = async () => teamsFrom((await PUB('teams').get()).data());
const getStats = async () => statsFrom((await db.collection(`seasons/${SEASON}/live`).get()).docs);
const addPlayers = (map) => PUB('players').set({ players: map }, { merge: true });
const setKickoffs = (byTeam) => PUB('teams').set({ teams: byTeam }, { merge: true }); // { TEAM: {kickoffs:{round: ts}} }

// syncOnce reports each change; collect them and write one document per round.
function collector() {
  const kicks = {}, lines = {};
  return {
    writeKickoff: (t, round, date, opp) => {
      const e = (kicks[t] ??= {});
      if (date) (e.kickoffs ??= {})[round] = Timestamp.fromDate(date);
      if (opp) (e.opponents ??= {})[round] = opp;
    },
    writeStat: (id, { pid, round, ...st }) => { (lines[round] ??= {})[pid] = { ...st, updatedAt: Timestamp.now() }; },
    async flush() {
      if (Object.keys(kicks).length) await setKickoffs(kicks);
      for (const [r, stats] of Object.entries(lines)) await LIVE(r).set({ stats }, { merge: true });
    },
  };
}

// Copy the picks of every team that has kicked off into live/{round}, so apps
// read one document instead of one per person per team.
// If a kickoff is later moved into the future or cleared, take that team's picks back: people can
// change them again, and they are copied fresh at the real kickoff.
//   teams: Map(TEAM -> {kickoffs}); done: optional {round: Set(TEAM)}; uids: optional entry ids
async function revealStarted(teams, done = null, uids = null, season = null) {
  let n = 0;
  const seasonNow = async () => (await db.doc(`seasons/${SEASON}`).get()).data() || {};
  season ??= await seasonNow();
  uids ??= (await db.collection(`seasons/${SEASON}/entries`).listDocuments()).map((r) => r.id);
  for (const round of ROUNDS) {
    const have = done?.[round] ?? new Set((await LIVE(round).get()).data()?.revealedTeams || []);
    const plan = (s) => revealPlan({ round, teams: [...teams.keys()], shown: have, kickoffMs: (t) => teams.get(t)?.kickoffs?.[round]?.toMillis?.() ?? null,
      currentRound: s.currentRound || 'wildcard', seasonOver: !!s.seasonOver });
    // Rare, so check against a fresh season document: a round that just ended keeps its picks public.
    if (plan(season).hide.length) {
      const hide = plan(await seasonNow()).hide;
      if (hide.length) {
        const shown = (await LIVE(round).get()).data()?.revealed || {};
        const gone = {};
        for (const [u, by] of Object.entries(shown)) for (const t of hide) if (by[t]) (gone[u] ??= {})[t] = FieldValue.delete();
        await LIVE(round).set({ revealedTeams: FieldValue.arrayRemove(...hide), ...(Object.keys(gone).length ? { revealed: gone } : {}) }, { merge: true });
        hide.forEach((t) => have.delete(t));
        console.log(`${new Date().toISOString()} hid ${round} picks again for ${hide.join(', ')} (kickoff moved)`);
      }
    }
    const ts = plan(season).show;
    if (!ts.length) continue;
    const refs = uids.flatMap((u) => ts.map((t) => db.doc(`seasons/${SEASON}/entries/${u}/picks/${round}_${t}`)));
    const revealed = {};
    for (let i = 0; i < refs.length; i += 300) {
      for (const s of await db.getAll(...refs.slice(i, i + 300))) {
        if (s.exists) (revealed[s.ref.parent.parent.id] ??= {})[s.id.split('_')[1]] = s.data().slots || {};
      }
    }
    await LIVE(round).set({ revealed, revealedTeams: FieldValue.arrayUnion(...ts) }, { merge: true });
    ts.forEach((t) => have.add(t)); n += ts.length;
    console.log(`${new Date().toISOString()} revealed ${round} picks for ${ts.join(', ')}`);
  }
  return n;
}

if (cmd === 'init-season') {
  const id = args[0] || SEASON;
  const ref = db.doc(`seasons/${id}`);
  if ((await ref.get()).exists) { console.log(`seasons/${id} already exists; left unchanged`); process.exit(0); }
  await ref.set({ name: `${id} NFL Playoff Challenge`, entryOpen: true, lineupsOpen: false, currentRound: 'wildcard', locks: {}, createdAt: FieldValue.serverTimestamp() });
  console.log(`Created seasons/${id}`);
} else if (cmd === 'create-user') {
  const [name, pin] = args;
  if (!validPin(pin)) throw new Error('PIN must be 4-8 digits');
  const u = await getAuth().createUser({ email: nameToEmail(name), password: pinToPassword(pin), displayName: normalizeName(name) });
  console.log(`Created ${u.displayName} (${u.uid})`);
} else if (cmd === 'reset-pin') {
  const [name, pin] = args;
  if (!validPin(pin)) throw new Error('PIN must be 4-8 digits');
  const u = await getAuth().getUserByEmail(nameToEmail(name));
  await getAuth().updateUser(u.uid, { password: pinToPassword(pin) });
  console.log(`New PIN set for ${u.displayName}`);
} else if (cmd === 'make-admin') {
  const user = await getAuth().getUserByEmail(nameToEmail(args.join(' ')));
  await db.doc(`admins/${user.uid}`).set({ name: user.displayName || null });
  console.log(`Admin granted: ${user.displayName} (${user.uid})`);
} else if (cmd === 'load-players') {
  const add = {}; let n = 0;
  for (const line of readFileSync(args[0], 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [name, pos, team] = line.split(/\t|,/).map((x) => x.trim());
    const P = pos?.toUpperCase(), T = team?.toUpperCase();
    if (!name || !['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].includes(P) || !T) { console.log(`skipped: ${line}`); continue; }
    add[slugOf(`${name}-${T}`)] = { name, pos: P, team: T }; n++;
  }
  await addPlayers(add);
  console.log(`Loaded ${n} players into seasons/${SEASON}`);
} else if (cmd === 'reset-season') {
  for (const c of ['public', 'live', 'entries']) {
    const ref = db.collection(`seasons/${SEASON}/${c}`);
    const n = (await ref.count().get()).data().count;
    await db.recursiveDelete(ref);
    console.log(`Deleted ${c} (${n})`);
  }
  await db.doc(`seasons/${SEASON}`).update({ ...CLEAR_SEASON, currentRound: 'wildcard', entryOpen: true, lineupsOpen: false });
  console.log('Season reset: Wild Card round, signups open, lineups closed until the league is started, no kickoffs or stats');
} else if (cmd === 'set-kickoff') {
  const [round, team, when] = args;
  if (!ROUNDS.includes(round) || !team || isNaN(Date.parse(when))) throw new Error('usage: set-kickoff <round> <TEAM> <ISO time>');
  await setKickoffs({ [team.toUpperCase()]: { kickoffs: { [round]: Timestamp.fromDate(new Date(when)) } } });
  console.log(`${team.toUpperCase()} ${round} kickoff: ${new Date(when).toISOString()}`);
} else if (cmd === 'seed-test') {
  await seedTest();
} else if (cmd === 'prep-sim') {
  const entries = db.collection(`seasons/${SEASON}/entries`);
  const tests = await entries.where('test', '==', true).get();
  for (const d of tests.docs) await db.recursiveDelete(d.ref);
  const real = await entries.get();
  for (const d of real.docs) await db.recursiveDelete(d.ref.collection('picks'));
  for (const c of ['public', 'live']) await db.recursiveDelete(db.collection(`seasons/${SEASON}/${c}`));
  console.log(`Removed ${tests.size} test teams; cleared picks for ${real.size} real entries; cleared players, stats, kickoffs`);
  const rows = readFileSync(args[0], 'utf8').split('\n').map((l) => l.split(',').map((x) => x.trim())).filter((r) => r.length === 3);
  await addPlayers(Object.fromEntries(rows.map(([name, pos, team]) => [slugOf(`${name}-${team}`), { name, pos, team }])));
  await db.doc(`seasons/${SEASON}`).set({ ...CLEAR_SEASON, currentRound: 'wildcard', entryOpen: true, lineupsOpen: true }, { merge: true });
  console.log(`Loaded ${rows.length} players; round set to Wild Card`);
  await seedSimTeams(args[1] ? args[1].split(',') : []);
} else if (cmd === 'sync-espn') {
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  if (!args.includes('--watch')) {
    await syncEspn(opt('--week'), opt('--round'));
  } else {
    await watchEspn(Math.max(5, Number(opt('--watch')) || 60), args.includes('--until-idle'));
  }
  process.exit(0);
} else if (cmd === 'add-team') {
  const { team: T, players: add } = await fetchRoster((args[0] || '').toUpperCase());
  await addPlayers(add);
  console.log(`Added ${Object.keys(add).length} ${T} players`);
} else if (cmd === 'load-field') {
  // Same as the Admin tab's "Load current playoff picture": the 14 teams in playoff position
  // replace the pool, and picks from teams that dropped out are cleared. Dry run unless --apply.
  const season = (await db.doc(`seasons/${SEASON}`).get()).data() || {};
  if (season.lineupsOpen) throw new Error('The league has been started; the field is locked. Use add-team to add players.');
  const started = (season.currentRound || 'wildcard') !== 'wildcard' || [...(await getTeams()).values()].some((t) => t.kickoffs?.wildcard?.toMillis() <= Date.now());
  if (started) throw new Error('The playoffs have started; the field is locked. Use add-team to add players.');
  const field = await fetchPlayoffField();
  const rosters = await Promise.all(field.map((f) => fetchRoster(f.id)));
  const entries = (await db.collection(`seasons/${SEASON}/entries`).get()).docs;
  const picks = (await Promise.all(entries.map((e) => e.ref.collection('picks').get()))).flatMap((q) => q.docs);
  const picked = new Set(picks.flatMap((d) => Object.values(d.data().slots || {})));
  const plan = planPool(await getPlayers(), rosters, picked);
  const dead = picks.filter((d) => plan.removedTeams.includes(d.id.split('_')[1]));
  console.log(['AFC', 'NFC'].map((c) => `${c}: ${field.filter((f) => f.conf === c).map((f) => `${f.seed} ${f.team}`).join(', ')}`).join('\n'));
  console.log(`${field.filter((f) => f.clinched).length} of 14 clinched | adds ${plan.addedTeams.join(', ') || 'no teams'} | removes ${plan.removedTeams.join(', ') || 'no teams'} (${dead.length} pick buckets) | pool ${Object.keys(plan.players).length} players`);
  if (!args.includes('--apply')) { console.log('Dry run. Add --apply to do it.'); process.exit(0); }
  for (const d of dead) await d.ref.delete();
  if (plan.removedTeams.length) await PUB('teams').set({ teams: Object.fromEntries(plan.removedTeams.map((t) => [t, FieldValue.delete()])) }, { merge: true });
  await PUB('players').set({ players: plan.players });
  await db.doc(`seasons/${SEASON}`).set({ field: { teams: field.map(({ team, conf, seed, clinched }) => ({ team, conf, seed, clinched })), loadedAt: Timestamp.now() } }, { merge: true });
  console.log('Playoff field loaded.');
} else if (cmd === 'reseed-test') {
  const qs = await db.collection(`seasons/${SEASON}/entries`).where('test', '==', true).get();
  for (const d of qs.docs) await db.recursiveDelete(d.ref);
  await seedSimTeams([], args[0] ? args[0].toUpperCase().split(',') : []);
} else if (cmd === 'sim-next-round') {
  await simNextRound(args[0] ? args[0].toUpperCase().split(',') : []);
} else if (cmd === 'reveal') {
  console.log(`Revealed ${await revealStarted(await getTeams())} team-rounds`);
} else if (cmd === 'migrate-v2') {
  await migrateV2();
} else if (cmd === 'advance-round') {
  // Finish the current round now if all its games are final (normally automatic).
  // --year 2025 uses that season's real playoff results (testing).
  const i = args.indexOf('--year');
  if (i >= 0) await advanceRounds(null, args[i + 1]);
  else await advanceRounds((await syncOnce({ currentRound: 'wildcard', players: [], stats: new Map(), kickoffMs: () => null, writeKickoff: () => {}, writeStat: () => {} })));
} else if (cmd === 'clear-test') {
  const qs = await db.collection(`seasons/${SEASON}/entries`).where('test', '==', true).get();
  for (const d of qs.docs) await db.recursiveDelete(d.ref);
  console.log(`Deleted ${qs.size} test teams`);
} else {
  console.log('commands: sync-espn [--watch] | load-field [--apply] | add-team <TEAM> | reseed-test [TEAMS] | prep-sim <csv> | init-season | load-players <csv> | reset-season | seed-test | clear-test | set-kickoff <round> <TEAM> <ISO> | create-user <name> <pin> | reset-pin <name> <pin> | make-admin <name>');
}

// ---- test data ----
// Wild Card: both games over, full stats. Divisional (current round): KC kicked
// off 20 minutes ago with partial stats; PHI kicks off tomorrow, so PHI picks
// are still hidden and editable.
async function seedTest() {
  const players = await getPlayers();
  if (players.length < 12) throw new Error('Load players first (load-players).');
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pickOne = (arr) => arr[Math.floor(rnd() * arr.length)];
  const now = Date.now(), min = 60e3, ts = (ms) => Timestamp.fromMillis(ms);
  const teams = [...new Set(players.map((p) => p.team))];
  const kick = { wildcard: {}, divisional: {} };
  teams.forEach((t, i) => {
    kick.wildcard[t] = now - (26 * 60 + i * 180) * min;
    kick.divisional[t] = i === 0 ? now - 20 * min : now + 24 * 60 * min + i * 180 * min;
  });
  await setKickoffs(Object.fromEntries(teams.map((t) => [t, { eliminatedRound: null,
    kickoffs: { wildcard: ts(kick.wildcard[t]), divisional: ts(kick.divisional[t]) } }])));
  await db.doc(`seasons/${SEASON}`).set({ currentRound: 'divisional', entryOpen: true, lineupsOpen: true, seasonOver: FieldValue.delete() }, { merge: true });

  // Stat lines by position
  const line = (pos, scale = 1) => {
    const r = (a, b) => Math.round((a + rnd() * (b - a)) * scale);
    if (pos === 'QB') return { passYds: r(170, 360), rushYds: r(0, 45), rec: 0, recYds: 0, td: r(0, 4), turnovers: r(0, 2) };
    if (pos === 'RB') return { passYds: 0, rushYds: r(15, 125), rec: r(0, 5), recYds: r(0, 45), td: r(0, 2), turnovers: rnd() < 0.15 ? 1 : 0 };
    if (pos === 'K') { const fg = r(0, 3); return { xp: r(1, 4), xpMiss: 0, fg, fgYds: fg * r(28, 48), fgMiss19: 0 }; }
    if (pos === 'DEF') return { sacks: r(0, 5), defInt: r(0, 2), fumRec: r(0, 1), ff: r(0, 2), safety: 0, blk: 0, dstTd: rnd() < 0.15 ? 1 : 0, ptsAllowed: r(7, 31), ydsAllowed: r(220, 420) };
    return { passYds: 0, rushYds: 0, rec: r(1, 9), recYds: r(10, 115), td: rnd() < 0.35 ? 1 : 0, turnovers: 0 };
  };
  const wc = {}, dv = {};
  for (const p of players) {
    wc[p.id] = line(p.pos);
    if (p.team === teams[0]) dv[p.id] = line(p.pos, 0.5);
  }
  await LIVE('wildcard').set({ stats: wc }, { merge: true });
  await LIVE('divisional').set({ stats: dv }, { merge: true });
  let batch;

  const SLOTS = { QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'], TE: ['TE'], FLEX: ['RB', 'WR', 'TE'], K: ['K'], DEF: ['DEF'] };
  const lineup = (keep = {}) => {
    const used = new Set(Object.values(keep)); const out = { ...keep };
    for (const [slot, pos] of Object.entries(SLOTS)) {
      if (out[slot]) continue;
      const p = pickOne(players.filter((x) => pos.includes(x.pos) && !used.has(x.id)));
      if (!p) continue; // pool without kickers or defenses
      out[slot] = p.id; used.add(p.id);
    }
    return out;
  };
  const buckets = (round, slots) => {
    const by = {};
    for (const [slot, pid] of Object.entries(slots)) {
      const t = players.find((p) => p.id === pid).team;
      (by[`${round}_${t}`] ??= {})[slot] = pid;
    }
    return by;
  };
  const fake = [['Red Zone Rebels', 'Test Alex'], ['Hail Mary Hustlers', 'Test Blake'], ['Fourth & Long', 'Test Casey'],
    ['Pick Six Pack', 'Test Drew'], ['Blitz Brigade', 'Test Emery'], ['Two-Point Tuesdays', 'Test Finley'],
    ['Audible Antics', 'Test Gray'], ['Sack Lunch', 'Test Harper']];
  batch = db.batch();
  for (const [teamName, ownerName] of fake) {
    const uid = `test-${teamName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const ref = db.doc(`seasons/${SEASON}/entries/${uid}`);
    batch.set(ref, { teamName, ownerName, test: true, createdAt: FieldValue.serverTimestamp() });
    const wc = lineup();
    const keep = Object.fromEntries(Object.entries(wc).filter(() => rnd() < 0.55)); // kept players earn x2
    const div = lineup(keep);
    for (const [id, slots] of Object.entries({ ...buckets('wildcard', wc), ...buckets('divisional', div) })) {
      batch.set(ref.collection('picks').doc(id), { slots, updatedAt: FieldValue.serverTimestamp() });
    }
  }
  await batch.commit();
  await revealStarted(await getTeams());
  console.log(`Seeded ${fake.length} test teams. Current round: Divisional. ${teams[0]} kicked off 20 min ago; others kick off tomorrow.`);
}

// 8 fake teams with Wild Card lineups. Players come from starters-ish picks:
// random, but QBs weighted to the first two listed per team is not knowable,
// so any rostered player can be chosen. Bye teams (passed in) are skipped.
async function seedSimTeams(byeTeams, focusTeams = []) {
  const players = (await getPlayers()).filter((p) => !byeTeams.includes(p.team));
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const SLOTS = { QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'], TE: ['TE'], FLEX: ['RB', 'WR', 'TE'], K: ['K'], DEF: ['DEF'] };
  const fake = [['Red Zone Rebels', 'Test Alex'], ['Hail Mary Hustlers', 'Test Blake'], ['Fourth & Long', 'Test Casey'],
    ['Pick Six Pack', 'Test Drew'], ['Blitz Brigade', 'Test Emery'], ['Two-Point Tuesdays', 'Test Finley'],
    ['Audible Antics', 'Test Gray'], ['Sack Lunch', 'Test Harper']];
  const batch = db.batch();
  for (const [teamName, ownerName] of fake) {
    const uid = `test-${teamName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const ref = db.doc(`seasons/${SEASON}/entries/${uid}`);
    batch.set(ref, { teamName, ownerName, test: true, createdAt: FieldValue.serverTimestamp() });
    const used = new Set(); const by = {};
    // The first slots in a random order come from the focus teams (e.g. tonight's game).
    const order = Object.keys(SLOTS).sort(() => rnd() - 0.5);
    const focusSlots = new Set(focusTeams.length ? order.slice(0, 2 + Math.floor(rnd() * 2)) : []);
    for (const [slot, pos] of Object.entries(SLOTS)) {
      const ok = (x) => pos.includes(x.pos) && !used.has(x.id) && (!focusSlots.has(slot) || focusTeams.includes(x.team));
      const pool = players.filter(ok);
      const p = pool[Math.floor(rnd() * pool.length)];
      if (!p) continue; // pool without kickers or defenses
      used.add(p.id); (by[`wildcard_${p.team}`] ??= {})[slot] = p.id;
    }
    for (const [id, slots] of Object.entries(by)) batch.set(ref.collection('picks').doc(id), { slots, updatedAt: FieldValue.serverTimestamp() });
  }
  await batch.commit();
  console.log(`Seeded ${fake.length} test teams with Wild Card lineups${byeTeams.length ? ` (no players from bye teams ${byeTeams.join(', ')})` : ''}`);
}

// Long-running sync: the season, players, kickoffs and stats are kept in
// memory by listeners (Firestore bills only changes), so polling ESPN every
// few seconds costs almost no database reads.
async function watchEspn(secs, untilIdle) {
  const live = { season: {}, players: [], teams: new Map(), stats: new Map(), revealed: {}, uids: [] };
  const ready = [];
  const listen = (ref, apply) => ready.push(new Promise((res, rej) => ref.onSnapshot((s) => { apply(s); res(); }, rej)));
  listen(db.doc(`seasons/${SEASON}`), (d) => { live.season = d.data() || {}; });
  listen(PUB('players'), (d) => { live.players = playersFrom(d.data()); });
  listen(PUB('teams'), (d) => { live.teams = teamsFrom(d.data()); });
  listen(db.collection(`seasons/${SEASON}/live`), (q) => {
    live.stats = statsFrom(q.docs);
    live.revealed = Object.fromEntries(ROUNDS.map((r) => [r, new Set(q.docs.find((d) => d.id === r)?.data().revealedTeams || [])]));
  });
  listen(db.collection(`seasons/${SEASON}/entries`), (q) => { live.uids = q.docs.map((d) => d.id); });
  await Promise.all(ready);
  const finals = new Map(), start = Date.now(), maxMs = 5.6 * 3600e3;
  let idleRuns = 0, n = 0, lastBeat = 0, detail = 'checking ESPN…';
  console.log(`Watching ESPN every ${secs}s${untilIdle ? ' until no game is on or about to start' : ' (manual: stays on until stopped)'}`);
  // Heartbeat in public/sync so the Admin tab can show whether the tracker is running.
  const env = process.env, statusRef = PUB('sync');
  const run = env.GITHUB_RUN_ID ? { runId: env.GITHUB_RUN_ID, runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` } : { runId: null, runUrl: null };
  const mode = untilIdle ? 'auto' : 'manual';
  await statusRef.set({ state: 'running', mode, startedAt: Timestamp.now(), heartbeatAt: Timestamp.now(), detail, ...run });
  const stop = async (reason) => {
    try { await statusRef.set({ state: 'stopped', stoppedAt: Timestamp.now(), heartbeatAt: Timestamp.now(), reason, mode, ...run }, { merge: true }); } catch {}
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { await stop('stopped'); process.exit(0); });
  for (;;) {
    let r = null;
    try {
      const out = collector();
      r = await syncOnce({
        currentRound: live.season.currentRound || 'wildcard', players: live.players, stats: live.stats, finals,
        kickoffMs: (t, round) => live.teams.get(t)?.kickoffs?.[round]?.toMillis?.() ?? null,
        opponentOf: (t, round) => live.teams.get(t)?.opponents?.[round] ?? null, ...out,
      });
      try { await out.flush(); } catch (e) { finals.clear(); throw e; } // not saved: read finished games again
      await revealStarted(live.teams, live.revealed, live.uids, live.season);
      await advanceRounds(r, null, live.season);
      if (r.stats || r.kickoffs || ++n % 30 === 1) {
        console.log(`${new Date().toISOString()} ${r.round || 'no round'} · ${r.games.filter((g) => g.state === 'in').map((g) => `${g.name} ${g.detail}`).join(', ') || 'no live games'} · stats ${r.stats} kickoffs ${r.kickoffs}`);
      }
      const liveGames = r.games.filter((g) => g.state === 'in').map((g) => `${g.name} ${g.detail}`);
      detail = liveGames.join(' · ') || (r.active ? 'game starting soon' : 'no game on');
      if (r.errors.length) { console.error(new Date().toISOString(), r.errors.join(' | ')); detail += ` · could not read ${r.errors.length} game(s), retrying`; }
    } catch (e) { console.error(new Date().toISOString(), e.message); detail = `error: ${e.message}`; }
    if (Date.now() - lastBeat >= 30e3) {
      lastBeat = Date.now();
      await statusRef.set({ state: 'running', heartbeatAt: Timestamp.now(), detail }, { merge: true }).catch(() => {});
    }
    if (untilIdle) {
      idleRuns = r && !r.active ? idleRuns + 1 : 0;
      if (idleRuns >= 3) { console.log('No game on or starting soon; stopping.'); await stop('no game on or starting soon'); return; }
    }
    if (Date.now() - start > maxMs) { console.log('Time limit for this run; the next scheduled run continues.'); await stop('time limit (about 5½ h)'); return; }
    await new Promise((res) => setTimeout(res, secs * 1000));
  }
}

// ---- round advance ----
// A round is over when every game in its playoff week is final. Then: the losers are out,
// the pool moves to the next round, and each lineup's players whose teams are still alive
// are copied into the next round (they keep their multiplier; people can still change them).
async function finishRound(round, games) {
  const next = ROUNDS[ROUNDS.indexOf(round) + 1];
  const losers = games.map((g) => g.teams.find((t) => t !== g.winner)).filter(Boolean);
  if (losers.length) await PUB('teams').set({ teams: Object.fromEntries(losers.map((t) => [t, { eliminatedRound: round }])) }, { merge: true });
  const teams = await getTeams();
  const out = new Set([...teams.entries()].filter(([, t]) => t.eliminatedRound).map(([k]) => k));
  let carried = 0, people = 0;
  // The finished round becomes fully public. Picks from teams that never kicked off in it
  // (Wild Card byes) were still hidden; without them other people's apps would not see that
  // a player was kept, and would show him at x1 instead of x2.
  const shown = new Set((await LIVE(round).get()).data()?.revealedTeams || []);
  const hidden = [...new Set((await getPlayers()).map((p) => p.team))].filter((t) => !shown.has(t));
  const rest = {};
  const entries = (await db.collection(`seasons/${SEASON}/entries`).get()).docs;
  const picksOf = new Map();
  for (const e of entries) {
    const picks = (await e.ref.collection('picks').get()).docs; picksOf.set(e.id, picks);
    for (const d of picks) {
      const [r, team] = d.id.split('_');
      if (r === round && hidden.includes(team)) (rest[e.id] ??= {})[team] = d.data().slots || {};
    }
  }
  if (hidden.length) await LIVE(round).set({ revealed: rest, revealedTeams: FieldValue.arrayUnion(...hidden) }, { merge: true });
  if (next) {
    for (const e of entries) {
      const picks = picksOf.get(e.id);
      if (picks.some((d) => d.id.startsWith(`${next}_`))) continue; // already has next-round picks
      const mine = picks.filter((x) => x.id.startsWith(`${round}_`)).map((d) => [d.id.split('_')[1], d.data().slots || {}]);
      const lineup = mergeBuckets(mine, (t) => teams.get(t)?.kickoffs?.[round]?.toMillis?.() ?? null);
      const buckets = {};
      for (const [team, slots] of mine) {
        if (out.has(team)) continue;
        for (const [slot, pid] of Object.entries(slots)) if (lineup[slot] === pid) (buckets[team] ??= {})[slot] = pid;
      }
      // All of a person's players move together, so an interrupted run can't leave half a lineup behind.
      const batch = db.batch();
      for (const [team, slots] of Object.entries(buckets)) {
        batch.set(e.ref.collection('picks').doc(`${next}_${team}`), { slots, updatedAt: Timestamp.now() });
        carried += Object.keys(slots).length;
      }
      await batch.commit();
      if (Object.keys(buckets).length) people++;
    }
    await db.doc(`seasons/${SEASON}`).set({ currentRound: next }, { merge: true });
  } else {
    await db.doc(`seasons/${SEASON}`).set({ seasonOver: true }, { merge: true });
  }
  console.log(`${round} finished: out ${losers.join(', ') || '(none)'}; ${next ? `now ${next}; carried ${carried} players for ${people} people` : 'season over'}`);
}
// Called after each sync: finish the current round once all its games are final, and catch
// up if ESPN has already moved on to a later round.
// `known` is the season document when the caller already holds a live copy (the watcher),
// so the usual "nothing to do" answer costs no database read.
async function advanceRounds(week, year = null, known = null) {
  if (!week?.postseason && !year) return;
  for (let guard = 0; guard < 4; guard++) {
    const season = (guard === 0 && known) || (await db.doc(`seasons/${SEASON}`).get()).data() || {};
    const cur = season.currentRound || 'wildcard';
    if (season.seasonOver) return;
    // week.round is null in Pro Bowl week: the Conference round may still need finishing then.
    if (!year && week.round && ROUNDS.indexOf(cur) > ROUNDS.indexOf(week.round)) return;
    const games = !year && cur === week.round ? week.allGames : (await fetchWeek(null, ROUND_WEEKS[cur], 3, year)).games;
    const real = games.filter((g) => g.teams.length === 2 && !g.teams.includes('TBD'));
    if (!real.length || real.some((g) => g.state !== 'post' || !g.winner)) return;
    await finishRound(cur, real);
    if (year) return;
  }
}

async function syncEspn(weekNumber = null, roundOverride = null) {
  if (roundOverride && !ROUNDS.includes(roundOverride)) throw new Error(`unknown round ${roundOverride}`);
  const season = (await db.doc(`seasons/${SEASON}`).get()).data() || {};
  const [players, teams, stats] = await Promise.all([getPlayers(), getTeams(), getStats()]);
  const out = collector();
  const r = await syncOnce({
    currentRound: roundOverride || season.currentRound || 'wildcard', players, stats, weekNumber: weekNumber ? Number(weekNumber) : null,
    kickoffMs: (t, round) => teams.get(t)?.kickoffs?.[round]?.toMillis?.() ?? null,
    opponentOf: (t, round) => teams.get(t)?.opponents?.[round] ?? null, ...out,
  });
  await out.flush();
  await revealStarted(await getTeams());
  if (!weekNumber) await advanceRounds(r);
  console.log(`${new Date().toISOString()} round=${r.round} (week ${r.week}${r.postseason ? ', postseason' : ''}) games=${r.games.length} kickoffs=${r.kickoffs} stats=${r.stats}`
    + r.games.filter((g) => g.state !== 'pre').map((g) => `\n  ${g.name}: ${g.detail}`).join(''));
  if (r.errors.length) console.error(`Could not read: ${r.errors.join(' | ')}`);
}

// Next round for the fake teams: keep about half of last round's players
// (they earn the multiplier), fill the rest, 2-3 from the focus teams.
async function simNextRound(focusTeams) {
  const seasonRef = db.doc(`seasons/${SEASON}`);
  const from = (await seasonRef.get()).data()?.currentRound || 'wildcard';
  const to = ROUNDS[ROUNDS.indexOf(from) + 1];
  if (!to) throw new Error('Already at the Super Bowl');
  const players = await getPlayers();
  const byId = new Map(players.map((p) => [p.id, p]));
  const SLOTS = { QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'], TE: ['TE'], FLEX: ['RB', 'WR', 'TE'], K: ['K'], DEF: ['DEF'] };
  let seed = 23;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const tests = await db.collection(`seasons/${SEASON}/entries`).where('test', '==', true).get();
  for (const e of tests.docs) {
    const prev = {};
    for (const d of (await e.ref.collection('picks').get()).docs) if (d.id.startsWith(`${from}_`)) Object.assign(prev, d.data().slots);
    const out = {}, used = new Set();
    for (const [slot, pid] of Object.entries(prev)) if (rnd() < 0.5 && byId.has(pid)) { out[slot] = pid; used.add(pid); }
    let focusLeft = focusTeams.length ? 2 + Math.floor(rnd() * 2) - Object.values(out).filter((id) => focusTeams.includes(byId.get(id).team)).length : 0;
    for (const [slot, pos] of Object.entries(SLOTS)) {
      if (out[slot]) continue;
      let pool = players.filter((x) => pos.includes(x.pos) && !used.has(x.id));
      if (focusLeft > 0) { const f = pool.filter((x) => focusTeams.includes(x.team)); if (f.length) { pool = f; focusLeft--; } }
      const p = pool[Math.floor(rnd() * pool.length)]; if (!p) continue; out[slot] = p.id; used.add(p.id);
    }
    const by = {};
    for (const [slot, pid] of Object.entries(out)) (by[`${to}_${byId.get(pid).team}`] ??= {})[slot] = pid;
    const b = db.batch();
    for (const d of (await e.ref.collection('picks').get()).docs) if (d.id.startsWith(`${to}_`)) b.delete(d.ref);
    for (const [id, slots] of Object.entries(by)) b.set(e.ref.collection('picks').doc(id), { slots, updatedAt: FieldValue.serverTimestamp() });
    await b.commit();
  }
  await seasonRef.set({ currentRound: to }, { merge: true });
  console.log(`Sim moved from ${from} to ${to}: ${tests.size} fake teams got ${to} lineups`);
}

// One-time move from per-document collections to the bundled documents.
async function migrateV2() {
  const base = `seasons/${SEASON}`;
  const old = async (c) => (await db.collection(`${base}/${c}`).get()).docs;
  const [pl, tm, st] = await Promise.all([old('players'), old('nflTeams'), old('stats')]);
  if (pl.length) await addPlayers(Object.fromEntries(pl.map((d) => [d.id, (({ name, pos, team }) => ({ name, pos, team }))(d.data())])));
  if (tm.length) await setKickoffs(Object.fromEntries(tm.map((d) => [d.id, d.data()])));
  const byRound = {};
  for (const d of st) { const { pid, round, ...line } = d.data(); (byRound[round] ??= {})[pid] = line; }
  for (const [r, stats] of Object.entries(byRound)) await LIVE(r).set({ stats }, { merge: true });
  console.log(`Moved ${pl.length} players, ${tm.length} teams, ${st.length} stat lines into bundled docs`);
  await revealStarted(await getTeams());
  for (const c of ['players', 'nflTeams', 'stats']) await db.recursiveDelete(db.collection(`${base}/${c}`));
  console.log('Removed the old players, nflTeams and stats collections');
}
