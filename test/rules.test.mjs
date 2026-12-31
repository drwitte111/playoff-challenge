// Run: npm run test:rules  (starts the Firestore emulator)
import { readFileSync } from 'node:fs';
import { test, before, after, beforeEach } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, Timestamp } from 'firebase/firestore';

const S = 'seasons/test';
let env;
const past = Timestamp.fromMillis(Date.now() - 3600e3);
const future = Timestamp.fromMillis(Date.now() + 3600e3);
const kcPick = { slots: { QB: 'patrick-mahomes-kc' } };
const phiPick = { slots: { RB1: 'saquon-barkley-phi' } };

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
    await setDoc(doc(db, S), { entryOpen: true, lineupsOpen: true });
    // KC's wild card game has started; PHI's hasn't. BUF has no kickoff set.
    await setDoc(doc(db, `${S}/public/teams`), { teams: { KC: { kickoffs: { wildcard: past } }, PHI: { kickoffs: { wildcard: future } } } });
    await setDoc(doc(db, `${S}/public/players`), { players: {
      'patrick-mahomes-kc': { name: 'Patrick Mahomes', pos: 'QB', team: 'KC' },
      'carson-wentz-kc': { name: 'Carson Wentz', pos: 'QB', team: 'KC' },
      'jalen-hurts-phi': { name: 'Jalen Hurts', pos: 'QB', team: 'PHI' },
      'saquon-barkley-phi': { name: 'Saquon Barkley', pos: 'RB', team: 'PHI' },
      'aj-brown-phi': { name: 'A.J. Brown', pos: 'WR', team: 'PHI' },
      'josh-allen-buf': { name: 'Josh Allen', pos: 'QB', team: 'BUF' },
      'dallas-goedert-phi': { name: 'Dallas Goedert', pos: 'TE', team: 'PHI' },
      'jake-elliott-phi': { name: 'Jake Elliott', pos: 'K', team: 'PHI' },
      'eagles-d-st-phi': { name: 'Eagles D/ST', pos: 'DEF', team: 'PHI' },
    } });
    await setDoc(doc(db, `${S}/entries/alice`), { teamName: 'A' });
    // BUF has a Wild Card bye: bob's BUF pick never gets a kickoff in that round.
    await setDoc(doc(db, `${S}/entries/bob/picks/wildcard_BUF`), { slots: { QB: 'josh-allen-buf' } });
    await setDoc(doc(db, `${S}/entries/bob`), { teamName: 'B' });
    await setDoc(doc(db, `${S}/entries/bob/picks/wildcard_KC`), kcPick);
    await setDoc(doc(db, `${S}/entries/bob/picks/wildcard_PHI`), phiPick);
    await setDoc(doc(db, `${S}/entries/alice/picks/wildcard_KC`), kcPick);
  });
});

const as = (uid) => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).firestore();
const pick = (owner, id) => `${S}/entries/${owner}/picks/${id}`;

test('signed-out users read nothing', () => assertFails(getDoc(doc(as(null), S))));
test('user creates own entry', () =>
  assertSucceeds(setDoc(doc(as('carl'), `${S}/entries/carl`), { teamName: 'C', ownerName: 'Carl' })));
test('user cannot join already marked paid', () =>
  assertFails(setDoc(doc(as('carl'), `${S}/entries/carl`), { teamName: 'C', ownerName: 'Carl', paid: true })));
test('only the commissioner marks an entry paid', async () => {
  await assertFails(setDoc(doc(as('bob'), `${S}/entries/bob`), { paid: true }, { merge: true }));
  await assertSucceeds(setDoc(doc(as('admin'), `${S}/entries/bob`), { paid: true }, { merge: true }));
  await assertSucceeds(setDoc(doc(as('bob'), `${S}/entries/bob`), { teamName: 'Still Paid' }, { merge: true })); // renaming keeps it
});
test('user cannot create entry for someone else', () =>
  assertFails(setDoc(doc(as('carl'), `${S}/entries/dave`), { teamName: 'D' })));
test('user cannot write stats', () =>
  assertFails(setDoc(doc(as('alice'), `${S}/live/wildcard`), { stats: { p1: { td: 9 } } })));
test('admin writes stats', () =>
  assertSucceeds(setDoc(doc(as('admin'), `${S}/live/wildcard`), { stats: { p1: { td: 1 } } })));
test('signed-in users read live stats', () => assertSucceeds(getDoc(doc(as('alice'), `${S}/live/wildcard`))));
test('signed-in users list every round\u2019s live doc', () => assertSucceeds(getDocs(collection(as('alice'), `${S}/live`))));
test('signed-out users cannot list live docs', () => assertFails(getDocs(collection(as(null), `${S}/live`))));
test('user cannot set kickoff times', () =>
  assertFails(setDoc(doc(as('alice'), `${S}/public/teams`), { teams: {} })));
test('user cannot edit the player pool', () =>
  assertFails(setDoc(doc(as('alice'), `${S}/public/players`), { players: {} })));
test('admin saves and reads the GitHub key', async () => {
  await assertSucceeds(setDoc(doc(as('admin'), 'secrets/github'), { token: 'x' }));
  await assertSucceeds(getDoc(doc(as('admin'), 'secrets/github')));
});
test('players cannot read the GitHub key', () => assertFails(getDoc(doc(as('alice'), 'secrets/github'))));
test('players cannot write the GitHub key', () => assertFails(setDoc(doc(as('alice'), 'secrets/github'), { token: 'y' })));
test('signed-in users read the tracker status', () => assertSucceeds(getDoc(doc(as('alice'), `${S}/public/sync`))));
test('cannot set next round’s lineup before it opens', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'divisional_PHI')), phiPick)));
test('cannot clear next round’s picks before it opens', () =>
  assertFails(deleteDoc(doc(as('bob'), pick('bob', 'divisional_PHI')))));
test('signed-in users read the player pool', () => assertSucceeds(getDoc(doc(as('alice'), `${S}/public/players`))));

// Locking per player game
test('pick a player whose game has not started', () =>
  assertSucceeds(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), phiPick)));
test('pick from a team with no kickoff set yet', () =>
  assertSucceeds(setDoc(doc(as('alice'), pick('alice', 'wildcard_BUF')), { slots: { QB: 'josh-allen-buf' } })));
test('a slot only takes its own position', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_BUF')), { slots: { WR1: 'josh-allen-buf' } })));
test('flex takes a running back, receiver or tight end', async () => {
  await assertSucceeds(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { RB1: 'saquon-barkley-phi', FLEX: 'aj-brown-phi' } }));
  await assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { FLEX: 'jalen-hurts-phi' } }));
});
test('kicker and defense slots take a kicker and a team defense', async () => {
  await assertSucceeds(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { K: 'jake-elliott-phi', DEF: 'eagles-d-st-phi' } }));
  await assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { DEF: 'jake-elliott-phi' } }));
  await assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { FLEX: 'eagles-d-st-phi' } }));
});
test('cannot use the same player in two slots', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { RB1: 'saquon-barkley-phi', RB2: 'saquon-barkley-phi', FLEX: 'saquon-barkley-phi' } })));
test('cannot pick someone who is not in the player pool', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { RB1: 'made-up-phi' } })));
test('cannot add a player after his game started', async () => {
  await env.withSecurityRulesDisabled((ctx) => deleteDoc(doc(ctx.firestore(), pick('alice', 'wildcard_KC'))));
  await assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_KC')), kcPick));
});
test('cannot change a pick after his game started', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_KC')), { slots: { QB: 'carson-wentz-kc' } })));
test('cannot drop a pick after his game started', () =>
  assertFails(deleteDoc(doc(as('alice'), pick('alice', 'wildcard_KC')))));
test('cannot put another team\u2019s player in a bucket', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { QB: 'patrick-mahomes-kc' } })));
test('the second tight end slot is gone', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { TE2: 'dallas-goedert-phi' } })));
test('the tight end slot takes a tight end', () =>
  assertSucceeds(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { TE: 'dallas-goedert-phi' } })));
test('cannot use an unknown slot name', () =>
  assertFails(setDoc(doc(as('alice'), pick('alice', 'wildcard_PHI')), { slots: { QB2: 'jalen-hurts-phi' } })));
test('cannot edit another user\u2019s picks', () =>
  assertFails(setDoc(doc(as('alice'), pick('bob', 'wildcard_PHI')), phiPick)));
test('admin can fix a locked pick', () =>
  assertSucceeds(setDoc(doc(as('admin'), pick('alice', 'wildcard_KC')), kcPick)));

// Visibility per player game
test('others see a pick once his game started', () =>
  assertSucceeds(getDoc(doc(as('alice'), pick('bob', 'wildcard_KC')))));
test('nobody sets a lineup before the league is started', async () => {
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), S), { entryOpen: true }));
  await assertFails(setDoc(doc(as('bob'), pick('bob', 'wildcard_PHI')), { slots: { QB: 'jalen-hurts-phi' } }));
  await assertSucceeds(setDoc(doc(as('carl'), `${S}/entries/carl`), { teamName: 'C', ownerName: 'Carl' })); // joining is still open
  await assertSucceeds(setDoc(doc(as('admin'), pick('bob', 'wildcard_PHI')), { slots: { QB: 'jalen-hurts-phi' } }));
});
test('lineups open once the league is started', () =>
  assertSucceeds(setDoc(doc(as('bob'), pick('bob', 'wildcard_PHI')), { slots: { QB: 'jalen-hurts-phi' } })));
test('others cannot see a pick before his game', () =>
  assertFails(getDoc(doc(as('alice'), pick('bob', 'wildcard_PHI')))));
test('a bye team’s pick stays hidden while the round is on', () =>
  assertFails(getDoc(doc(as('alice'), pick('bob', 'wildcard_BUF')))));
test('once a round is over all of its picks are public', async () => {
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), S), { entryOpen: true, lineupsOpen: true, currentRound: 'divisional' }));
  await assertSucceeds(getDoc(doc(as('alice'), pick('bob', 'wildcard_BUF'))));
  await assertSucceeds(getDoc(doc(as('alice'), pick('bob', 'wildcard_PHI'))));
  await assertFails(setDoc(doc(as('bob'), pick('bob', 'wildcard_PHI')), { slots: { QB: 'jalen-hurts-phi' } }));
});
test('owner sees own unstarted picks', () =>
  assertSucceeds(getDoc(doc(as('bob'), pick('bob', 'wildcard_PHI')))));
test('owner can list own picks', () =>
  assertSucceeds(getDocs(collection(as('bob'), `${S}/entries/bob/picks`))));
test('others cannot list someone\u2019s picks', () =>
  assertFails(getDocs(collection(as('alice'), `${S}/entries/bob/picks`))));
test('admin can list anyone\u2019s picks', () =>
  assertSucceeds(getDocs(collection(as('admin'), `${S}/entries/bob/picks`))));
test('nobody can grant themselves admin', () =>
  assertFails(setDoc(doc(as('alice'), 'admins/alice'), {})));
