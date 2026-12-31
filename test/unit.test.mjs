// Run: npm test  (no emulator or network needed; also runs before every deploy)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { basePoints, multiplierFor, pointsAllowedPts, yardsAllowedPts } from '../src/scoring.js';
import { mergeBuckets, revealPlan } from '../src/picks.js';
import { FINAL_CHECKS, parseBox, syncOnce } from '../src/espn.js';

// ---- scoring ----
test('offense: yards, catches, touchdowns, turnovers and bonuses', () => {
  assert.equal(basePoints({ passYds: 250, td: 2, turnovers: 1 }), 20);
  assert.equal(basePoints({ passYds: 300 }), 17);
  assert.equal(basePoints({ rushYds: 99 }), 9.9);
  assert.equal(basePoints({ rushYds: 100 }), 15);
  assert.equal(basePoints({ rec: 5, recYds: 100 }), 20);
});
test('kicker: yards of made field goals, extra points and misses', () =>
  assert.equal(basePoints({ fg: 2, fgYds: 88, xp: 4, xpMiss: 1, fgMiss19: 1 }), 10.8));
test('defense: plays plus points- and yards-allowed tiers', () => {
  assert.equal(basePoints({ sacks: 4, defInt: 1, fumRec: 1, ff: 1, safety: 1, blk: 1, dstTd: 1, ptsAllowed: 6, ydsAllowed: 175 }), 29);
  assert.deepEqual([0, 6, 7, 14, 21, 28, 35].map(pointsAllowedPts), [10, 7, 4, 1, 0, -1, -4]);
  assert.deepEqual([99, 100, 200, 300, 549, 550].map(yardsAllowedPts), [15, 5, 2, 0, 0, -1]);
});
test('multiplier grows while a player is kept, in any slot, and resets after a gap', () => {
  const kept = { wildcard: { slots: { RB1: 'a' } }, divisional: { slots: { FLEX: 'a' } }, conference: { slots: { RB2: 'a' } }, superbowl: { slots: { RB1: 'a' } } };
  assert.deepEqual([multiplierFor(kept, 'RB1', 0), multiplierFor(kept, 'FLEX', 1), multiplierFor(kept, 'RB2', 2), multiplierFor(kept, 'RB1', 3)], [1, 2, 3, 4]);
  assert.equal(multiplierFor({ ...kept, divisional: { slots: { FLEX: 'b' } } }, 'RB2', 2), 1);
  assert.equal(multiplierFor(kept, 'QB', 0), 0);
});

// ---- lineup buckets ----
test('a slot filled twice counts the player whose game kicked off first', () => {
  const at = { KC: 100, PHI: 200 };
  const buckets = [['PHI', { QB: 'late', TE: 'te' }], ['BUF', { QB: 'bye' }], ['KC', { QB: 'early' }]];
  assert.deepEqual(mergeBuckets(buckets, (t) => at[t] ?? null), { QB: 'early', TE: 'te' });
  assert.deepEqual(mergeBuckets([...buckets].reverse(), (t) => at[t] ?? null), { QB: 'early', TE: 'te' });
});
test('picks are published at kickoff and taken back if it moves later or is cleared', () => {
  const at = { KC: 50, PHI: 500, SF: 60 };
  const plan = (o) => revealPlan({ round: 'wildcard', teams: ['KC', 'PHI', 'SF', 'BUF'], shown: new Set(), kickoffMs: (t) => at[t] ?? null, currentRound: 'wildcard', now: 100, ...o });
  assert.deepEqual(plan().show, ['KC', 'SF']);
  assert.deepEqual(plan({ shown: new Set(['KC', 'PHI', 'BUF']) }).hide, ['PHI', 'BUF']);
  assert.deepEqual(plan({ shown: new Set(['BUF']), currentRound: 'divisional' }).hide, []); // a finished round's byes stay public
  assert.deepEqual(plan({ round: 'superbowl', currentRound: 'superbowl', seasonOver: true, shown: new Set(['BUF']) }).hide, []);
});

// ---- ESPN box scores ----
const side = (id, abbreviation, homeAway, players) => ({ players: { team: { abbreviation }, statistics: [{ name: 'receiving', keys: [], athletes: players.map((displayName, i) => ({ athlete: { id: `${id}${i}`, displayName }, stats: [] })) }] },
  totals: { team: { id, abbreviation }, homeAway, statistics: [] } });
function forcedFumbles(...plays) {
  const home = side('1', 'CHI', 'home', ['Cole Kmet']), away = side('2', 'GB', 'away', ['Xavier McKinney']);
  const lines = parseBox({ boxscore: { players: [home.players, away.players], teams: [home.totals, away.totals] },
    drives: { previous: [{ team: { abbreviation: 'CHI' }, plays: plays.map((text, id) => ({ id, text, type: { text: 'Pass Reception' } })) }] } });
  return lines.find((l) => l.def && l.team === 'GB').stats.ff;
}
test('forced fumbles: only plays that stood count', () => {
  const fumble = 'C.Williams pass to C.Kmet for 8 yards. FUMBLES (X.McKinney), recovered by CHI.';
  assert.equal(forcedFumbles(fumble), 1);
  assert.equal(forcedFumbles(`${fumble}Green Bay challenged the ruling, and the play was REVERSED.C.Williams pass incomplete to C.Kmet.`), 0);
  assert.equal(forcedFumbles(`C.Kmet out of bounds.The ruling was reviewed, and the play was REVERSED.${fumble}`), 1);
  assert.equal(forcedFumbles(`${fumble}PENALTY on GB, Defensive Offside, 5 yards - No Play.`), 0);
});

// ---- sync ----
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
test('one unreadable box score does not hold up the other games or use up their final reads', async () => {
  const event = (id, state, a, b) => ({ id, shortName: `${a} @ ${b}`, date: '2027-01-09T18:00Z', status: { type: { state } }, competitions: [{ competitors: [a, b].map((abbreviation) => ({ team: { abbreviation } })) }] });
  let broken = new Set(['2']);
  globalThis.fetch = async (url) => {
    if (url.includes('scoreboard')) return { ok: true, json: async () => ({ season: { type: 3 }, week: { number: 1 }, events: [event('2', 'post', 'SF', 'SEA'), event('1', 'post', 'KC', 'BUF')] }) };
    const id = url.split('event=')[1];
    if (broken.has(id)) return { ok: false, status: 500 };
    return { ok: true, json: async () => ({ boxscore: { players: [{ team: { abbreviation: id === '1' ? 'KC' : 'SF' }, statistics: [{ name: 'rushing', keys: ['rushingYards'], athletes: [{ athlete: { id: 1, displayName: 'Some Back' }, stats: ['50'] }] }] }] } }) };
  };
  const finals = new Map(), stats = new Map();
  const players = ['KC', 'SF'].map((team) => ({ id: `some-back-${team.toLowerCase()}`, name: 'Some Back', pos: 'RB', team }));
  const pass = () => syncOnce({ currentRound: 'wildcard', players, stats, finals, kickoffMs: () => null, writeKickoff() {}, writeStat: (id, s) => stats.set(id, s) });
  const r = await pass();
  assert.equal(r.errors.length, 1);
  assert.equal(stats.get('wildcard_some-back-kc').rushYds, 50);
  for (let i = 0; i < FINAL_CHECKS; i++) assert.equal((await pass()).active, true); // keeps trying the broken one
  broken = new Set();
  await pass();
  assert.equal(stats.get('wildcard_some-back-sf').rushYds, 50);
});
test('a game without a set time gives an opponent but no lock time', async () => {
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ season: { type: 3 }, week: { number: 1 }, events: [['KC', 'BUF', false], ['SF', 'TBD', true]].map(([a, b, timeValid], i) => (
    { id: String(i), shortName: a, date: '2027-01-09T05:00Z', status: { type: { state: 'pre' } }, competitions: [{ timeValid, competitors: [a, b].map((abbreviation) => ({ team: { abbreviation } })) }] })) }) });
  const got = {};
  await syncOnce({ currentRound: 'wildcard', players: [{ id: 'a', team: 'KC' }, { id: 'b', team: 'SF' }], stats: new Map(), kickoffMs: () => null,
    writeKickoff: (t, r, date, opp) => { got[t] = [date?.toISOString() ?? null, opp]; }, writeStat() {} });
  assert.deepEqual(got, { KC: [null, 'BUF'], SF: ['2027-01-09T05:00:00.000Z', null] });
});
