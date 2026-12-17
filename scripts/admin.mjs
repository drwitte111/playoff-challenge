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
import { readFileSync } from 'node:fs';
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { nameToEmail, normalizeName, pinToPassword, validPin } from '../src/names.js';

const PROJECT = process.env.FIREBASE_PROJECT || 'playoff-challenge-edb89';
const SEASON = process.env.SEASON_ID || '2026-27';
const ROUNDS = ['wildcard', 'divisional', 'conference', 'superbowl'];

initializeApp({ credential: applicationDefault(), projectId: PROJECT });
const db = getFirestore();
const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'init-season') {
  const id = args[0] || SEASON;
  const ref = db.doc(`seasons/${id}`);
  if ((await ref.get()).exists) { console.log(`seasons/${id} already exists; left unchanged`); process.exit(0); }
  await ref.set({ name: `${id} NFL Playoff Challenge`, entryOpen: true, currentRound: 'wildcard', locks: {}, createdAt: FieldValue.serverTimestamp() });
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
  const slug = (x) => x.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const batch = db.batch(); let n = 0;
  for (const line of readFileSync(args[0], 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [name, pos, team] = line.split(/\t|,/).map((x) => x.trim());
    const P = pos?.toUpperCase(), T = team?.toUpperCase();
    if (!name || !['QB', 'RB', 'WR', 'TE'].includes(P) || !T) { console.log(`skipped: ${line}`); continue; }
    batch.set(db.doc(`seasons/${SEASON}/players/${slug(`${name}-${T}`)}`), { name, pos: P, team: T }); n++;
  }
  await batch.commit();
  console.log(`Loaded ${n} players into seasons/${SEASON}`);
} else if (cmd === 'reset-season') {
  for (const c of ['players', 'stats', 'nflTeams', 'entries']) {
    const ref = db.collection(`seasons/${SEASON}/${c}`);
    const n = (await ref.count().get()).data().count;
    await db.recursiveDelete(ref);
    console.log(`Deleted ${c} (${n})`);
  }
  await db.doc(`seasons/${SEASON}`).update({ locks: FieldValue.delete(), currentRound: 'wildcard', entryOpen: true });
  console.log('Season reset: Wild Card round, signups open, no kickoffs or stats');
} else if (cmd === 'set-kickoff') {
  const [round, team, when] = args;
  if (!ROUNDS.includes(round) || !team || isNaN(Date.parse(when))) throw new Error('usage: set-kickoff <round> <TEAM> <ISO time>');
  await db.doc(`seasons/${SEASON}/nflTeams/${team.toUpperCase()}`).set({ kickoffs: { [round]: Timestamp.fromDate(new Date(when)) } }, { merge: true });
  console.log(`${team.toUpperCase()} ${round} kickoff: ${new Date(when).toISOString()}`);
} else if (cmd === 'seed-test') {
  await seedTest();
} else if (cmd === 'prep-sim') {
  const entries = db.collection(`seasons/${SEASON}/entries`);
  const tests = await entries.where('test', '==', true).get();
  for (const d of tests.docs) await db.recursiveDelete(d.ref);
  const real = await entries.get();
  for (const d of real.docs) await db.recursiveDelete(d.ref.collection('picks'));
  for (const c of ['players', 'stats', 'nflTeams']) await db.recursiveDelete(db.collection(`seasons/${SEASON}/${c}`));
  console.log(`Removed ${tests.size} test teams; cleared picks for ${real.size} real entries; cleared players, stats, kickoffs`);
  const slug = (x) => x.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const rows = readFileSync(args[0], 'utf8').split('\n').map((l) => l.split(',').map((x) => x.trim())).filter((r) => r.length === 3);
  for (let i = 0; i < rows.length; i += 400) {
    const b = db.batch();
    for (const [name, pos, team] of rows.slice(i, i + 400)) b.set(db.doc(`seasons/${SEASON}/players/${slug(`${name}-${team}`)}`), { name, pos, team });
    await b.commit();
  }
  await db.doc(`seasons/${SEASON}`).set({ currentRound: 'wildcard', entryOpen: true, locks: FieldValue.delete() }, { merge: true });
  console.log(`Loaded ${rows.length} players; round set to Wild Card`);
  await seedSimTeams(args[1] ? args[1].split(',') : []);
} else if (cmd === 'clear-test') {
  const qs = await db.collection(`seasons/${SEASON}/entries`).where('test', '==', true).get();
  for (const d of qs.docs) await db.recursiveDelete(d.ref);
  console.log(`Deleted ${qs.size} test teams`);
} else {
  console.log('commands: init-season | load-players <csv> | reset-season | seed-test | clear-test | set-kickoff <round> <TEAM> <ISO> | create-user <name> <pin> | reset-pin <name> <pin> | make-admin <name>');
}

// ---- test data ----
// Wild Card: both games over, full stats. Divisional (current round): KC kicked
// off 20 minutes ago with partial stats; PHI kicks off tomorrow, so PHI picks
// are still hidden and editable.
async function seedTest() {
  const players = (await db.collection(`seasons/${SEASON}/players`).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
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
  for (const t of teams) {
    await db.doc(`seasons/${SEASON}/nflTeams/${t}`).set({ eliminatedRound: null,
      kickoffs: { wildcard: ts(kick.wildcard[t]), divisional: ts(kick.divisional[t]) } }, { merge: true });
  }
  await db.doc(`seasons/${SEASON}`).set({ currentRound: 'divisional', entryOpen: true }, { merge: true });

  // Stat lines by position
  const line = (pos, scale = 1) => {
    const r = (a, b) => Math.round((a + rnd() * (b - a)) * scale);
    if (pos === 'QB') return { passYds: r(170, 360), rushYds: r(0, 45), rec: 0, recYds: 0, td: r(0, 4), turnovers: r(0, 2) };
    if (pos === 'RB') return { passYds: 0, rushYds: r(15, 125), rec: r(0, 5), recYds: r(0, 45), td: r(0, 2), turnovers: rnd() < 0.15 ? 1 : 0 };
    return { passYds: 0, rushYds: 0, rec: r(1, 9), recYds: r(10, 115), td: rnd() < 0.35 ? 1 : 0, turnovers: 0 };
  };
  let batch = db.batch();
  for (const p of players) {
    batch.set(db.doc(`seasons/${SEASON}/stats/wildcard_${p.id}`), { pid: p.id, round: 'wildcard', ...line(p.pos) });
    if (p.team === teams[0]) batch.set(db.doc(`seasons/${SEASON}/stats/divisional_${p.id}`), { pid: p.id, round: 'divisional', ...line(p.pos, 0.5) });
  }
  await batch.commit();

  const SLOTS = { QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'], TE1: ['TE'], TE2: ['TE'], FLEX: ['RB', 'WR', 'TE'] };
  const lineup = (keep = {}) => {
    const used = new Set(Object.values(keep)); const out = { ...keep };
    for (const [slot, pos] of Object.entries(SLOTS)) {
      if (out[slot]) continue;
      const p = pickOne(players.filter((x) => pos.includes(x.pos) && !used.has(x.id)));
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
  console.log(`Seeded ${fake.length} test teams. Current round: Divisional. ${teams[0]} kicked off 20 min ago; others kick off tomorrow.`);
}

// 8 fake teams with Wild Card lineups. Players come from starters-ish picks:
// random, but QBs weighted to the first two listed per team is not knowable,
// so any rostered player can be chosen. Bye teams (passed in) are skipped.
async function seedSimTeams(byeTeams) {
  const players = (await db.collection(`seasons/${SEASON}/players`).get()).docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => !byeTeams.includes(p.team));
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const SLOTS = { QB: ['QB'], RB1: ['RB'], RB2: ['RB'], WR1: ['WR'], WR2: ['WR'], TE1: ['TE'], TE2: ['TE'], FLEX: ['RB', 'WR', 'TE'] };
  const fake = [['Red Zone Rebels', 'Test Alex'], ['Hail Mary Hustlers', 'Test Blake'], ['Fourth & Long', 'Test Casey'],
    ['Pick Six Pack', 'Test Drew'], ['Blitz Brigade', 'Test Emery'], ['Two-Point Tuesdays', 'Test Finley'],
    ['Audible Antics', 'Test Gray'], ['Sack Lunch', 'Test Harper']];
  const batch = db.batch();
  for (const [teamName, ownerName] of fake) {
    const uid = `test-${teamName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const ref = db.doc(`seasons/${SEASON}/entries/${uid}`);
    batch.set(ref, { teamName, ownerName, test: true, createdAt: FieldValue.serverTimestamp() });
    const used = new Set(); const by = {};
    for (const [slot, pos] of Object.entries(SLOTS)) {
      const pool = players.filter((x) => pos.includes(x.pos) && !used.has(x.id));
      const p = pool[Math.floor(rnd() * pool.length)];
      used.add(p.id); (by[`wildcard_${p.team}`] ??= {})[slot] = p.id;
    }
    for (const [id, slots] of Object.entries(by)) batch.set(ref.collection('picks').doc(id), { slots, updatedAt: FieldValue.serverTimestamp() });
  }
  await batch.commit();
  console.log(`Seeded ${fake.length} test teams with Wild Card lineups${byeTeams.length ? ` (no players from bye teams ${byeTeams.join(', ')})` : ''}`);
}
