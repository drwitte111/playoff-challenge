// Commissioner tasks run from a terminal with Google Cloud credentials
// (gcloud auth application-default login). Bypasses security rules.
//
//   node scripts/admin.mjs init-season [seasonId]      create season doc (entries open, no locks yet)
//   node scripts/admin.mjs create-user <name> <pin>     create a name+PIN login
//   node scripts/admin.mjs reset-pin <name> <pin>       set a new PIN for someone who forgot theirs
//   node scripts/admin.mjs make-admin <name>           grant commissioner access
//   node scripts/admin.mjs load-players <file.csv>     add players from "Name, POS, TEAM" lines
//   node scripts/admin.mjs reset-season               delete players, stats, team results, entries and lineups
//   node scripts/admin.mjs set-lock <round> <ISO time> e.g. set-lock wildcard 2027-01-09T21:30:00Z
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
  await db.doc(`seasons/${SEASON}`).update({ locks: {}, currentRound: 'wildcard', entryOpen: true });
  console.log('Season reset: no lock times, Wild Card round, signups open');
} else if (cmd === 'set-lock') {
  const [round, when] = args;
  if (!ROUNDS.includes(round) || isNaN(Date.parse(when))) throw new Error('usage: set-lock <round> <ISO time>');
  await db.doc(`seasons/${SEASON}`).update({ [`locks.${round}`]: Timestamp.fromDate(new Date(when)) });
  console.log(`${round} locks at ${new Date(when).toISOString()}`);
} else {
  console.log('commands: init-season | load-players <csv> | reset-season | create-user <name> <pin> | reset-pin <name> <pin> | make-admin <name> | set-lock <round> <ISO time>');
}
