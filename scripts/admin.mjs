// Commissioner tasks run from a terminal with Google Cloud credentials
// (gcloud auth application-default login). Bypasses security rules.
//
//   node scripts/admin.mjs init-season [seasonId]      create season doc (entries open, no locks yet)
//   node scripts/admin.mjs make-admin <email>          grant admin to a user who has signed in once
//   node scripts/admin.mjs set-lock <round> <ISO time> e.g. set-lock wildcard 2027-01-09T21:30:00Z
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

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
} else if (cmd === 'make-admin') {
  const user = await getAuth().getUserByEmail(args[0]);
  await db.doc(`admins/${user.uid}`).set({ email: user.email, name: user.displayName || null });
  console.log(`Admin granted: ${user.email} (${user.uid})`);
} else if (cmd === 'set-lock') {
  const [round, when] = args;
  if (!ROUNDS.includes(round) || isNaN(Date.parse(when))) throw new Error('usage: set-lock <round> <ISO time>');
  await db.doc(`seasons/${SEASON}`).update({ [`locks.${round}`]: Timestamp.fromDate(new Date(when)) });
  console.log(`${round} locks at ${new Date(when).toISOString()}`);
} else {
  console.log('commands: init-season | make-admin <email> | set-lock <round> <ISO time>');
}
