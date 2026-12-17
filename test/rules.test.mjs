// Run: npm run test:rules  (starts the Firestore emulator)
import { readFileSync } from 'node:fs';
import { test, before, after, beforeEach } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, Timestamp } from 'firebase/firestore';

const S = 'seasons/test';
let env;
const past = Timestamp.fromMillis(Date.now() - 3600e3);
const future = Timestamp.fromMillis(Date.now() + 3600e3);
const lineup = { slots: { QB: 'p1', RB1: 'p2' } };

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-playoff',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  });
});
after(() => env.cleanup());
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'admins/admin'), {});
    await setDoc(doc(db, S), { entryOpen: true, locks: { wildcard: past, divisional: future } });
    await setDoc(doc(db, `${S}/entries/alice`), { teamName: 'A' });
    await setDoc(doc(db, `${S}/entries/bob`), { teamName: 'B' });
    await setDoc(doc(db, `${S}/entries/bob/lineups/wildcard`), lineup);
    await setDoc(doc(db, `${S}/entries/bob/lineups/divisional`), lineup);
  });
});

const as = (uid) => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).firestore();

test('signed-out users read nothing', () => assertFails(getDoc(doc(as(null), S))));
test('user creates own entry', () =>
  assertSucceeds(setDoc(doc(as('carl'), `${S}/entries/carl`), { teamName: 'C', ownerName: 'Carl' })));
test('user cannot create entry for someone else', () =>
  assertFails(setDoc(doc(as('carl'), `${S}/entries/dave`), { teamName: 'D' })));
test('user cannot write stats', () =>
  assertFails(setDoc(doc(as('alice'), `${S}/stats/wildcard_p1`), { td: 9 })));
test('admin writes stats', () =>
  assertSucceeds(setDoc(doc(as('admin'), `${S}/stats/wildcard_p1`), { td: 1 })));
test('user sets lineup before lock', () =>
  assertSucceeds(setDoc(doc(as('alice'), `${S}/entries/alice/lineups/divisional`), lineup)));
test('user cannot set lineup after lock', () =>
  assertFails(setDoc(doc(as('alice'), `${S}/entries/alice/lineups/wildcard`), lineup)));
test('others\u2019 lineup hidden before lock', () =>
  assertFails(getDoc(doc(as('alice'), `${S}/entries/bob/lineups/divisional`))));
test('others\u2019 lineup visible after lock', () =>
  assertSucceeds(getDoc(doc(as('alice'), `${S}/entries/bob/lineups/wildcard`))));
test('user cannot edit another user\u2019s lineup', () =>
  assertFails(setDoc(doc(as('alice'), `${S}/entries/bob/lineups/divisional`), lineup)));
test('nobody can grant themselves admin', () =>
  assertFails(setDoc(doc(as('alice'), 'admins/alice'), {})));
