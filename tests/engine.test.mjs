// Engine rules, one test per rule. Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMatch, applyAction, nextRound, reduce, viewFor, legalActions, followMax,
  points, topRank, runLength, isLegal, capFor, cardsLeft, makeRng, HAND, DOWN, UP,
} from '../js/engine.js';

const C = (r, s = 0) => ({ r, s });
const cards = ranks => ranks.map(r => C(r));
// A 3-player game with exactly the cards we want. hands/ups/downs: arrays of rank lists (0 = empty slot).
function game({ n = 3, hands = [], ups = [], downs = [], pile = [], turn = 0, round = 1, rounds = 10 } = {}) {
  const s = createMatch({ players: Array.from({ length: n }, (_, i) => ({ name: 'P' + i, bot: false })), seed: 1, rounds });
  s.players.forEach((p, i) => {
    p.hand = cards(hands[i] || [2, 3, 4]);
    p.up = (ups[i] || [0, 0, 0, 0]).map(r => (r ? C(r) : null));
    p.down = (downs[i] || [0, 0, 0, 0]).map(r => (r ? C(r) : null));
  });
  s.pile = cards(pile); s.turn = turn; s.round = round;
  return s;
}
const ok = (s, seat, a) => { const r = applyAction(s, seat, a); assert.equal(r.ok, true, `expected ok: ${JSON.stringify(a)} -> ${r.error}`); return r; };
const no = (s, seat, a, error) => { const before = JSON.stringify(s); const r = applyAction(s, seat, a); assert.equal(r.ok, false); if (error) assert.equal(r.error, error); assert.equal(JSON.stringify(s), before, 'a rejected action must not change the game'); };
const play = (rank, count = 1) => ({ type: 'play', rank, count });

test('deal: 5 decks, 11 in hand, 4 face-down, 4 face-up, for 3 to 10 players', () => {
  for (let n = 3; n <= 10; n++) {
    const s = createMatch({ players: Array.from({ length: n }, (_, i) => ({ name: 'P' + i })), seed: n });
    assert.equal(s.players.length, n);
    const count = {};
    for (const p of s.players) {
      assert.equal(p.hand.length, HAND); assert.equal(p.down.length, DOWN); assert.equal(p.up.length, UP);
      assert.equal(HAND, 11); assert.equal(DOWN, 4); assert.equal(UP, 4);
      for (const c of [...p.hand, ...p.down, ...p.up]) { const k = c.r + '/' + c.s; count[k] = (count[k] || 0) + 1; assert.ok(c.r >= 1 && c.r <= 13 && c.s >= 0 && c.s <= 3); }
    }
    for (const k of Object.keys(count)) assert.ok(count[k] <= 5, 'five decks: at most 5 copies of any card');
    assert.equal(s.pile.length, 0); assert.equal(s.round, 1); assert.equal(s.phase, 'play');
    assert.ok(!('deck' in s), 'the undealt deck is not kept');
  }
  assert.throws(() => createMatch({ players: [{ name: 'a' }, { name: 'b' }] }));
  assert.throws(() => createMatch({ players: Array.from({ length: 11 }, () => ({ name: 'x' })) }));
});

test('play the same rank or lower; higher is refused; aces are low', () => {
  const s = game({ hands: [[9, 7, 13, 1], [8, 1], [5]], pile: [8] });
  no(s, 0, play(9), 'too-high');
  no(s, 0, play(13), 'too-high');
  ok(s, 0, play(7));
  assert.equal(topRank(s.pile), 7); assert.equal(s.turn, 1);
  no(s, 1, play(8), 'too-high');
  ok(s, 1, play(1));
  assert.equal(topRank(s.pile), 1);
  no(s, 2, play(5), 'too-high'); // only an ace (or a 10) goes on an ace
  assert.equal(isLegal(cards([8]), 8), true); // same rank is fine
  assert.equal(isLegal(cards([1]), 1), true);
  assert.equal(isLegal(cards([13]), 12), true);
  assert.equal(isLegal(cards([12]), 13), false);
});

test('empty pile: anything goes', () => {
  const s = game({ hands: [[13, 12], [2], [2]] });
  ok(s, 0, play(13));
  assert.equal(topRank(s.pile), 13);
});

test('you must hold the card and it must be your turn', () => {
  const s = game({ hands: [[5], [6], [7]], pile: [9] });
  no(s, 1, play(6), 'not-your-turn');
  no(s, 0, play(6), 'no-such-card');
  no(s, 0, play(5, 2), 'bad-count');
  no(s, 0, play(5, 0), 'bad-count');
  no(s, 0, { type: 'dance' }, 'bad-action');
  no(s, 0, null, 'bad-action');
  no(s, 0, play('5', 1), 'bad-rank');
  no(s, 7, play(5), 'bad-seat');
});

test('a 10 goes on anything, sweeps the pile, and you go again', () => {
  const s = game({ hands: [[10, 4, 2], [2], [2]], pile: [3, 3, 1] });
  ok(s, 0, play(10));
  assert.equal(s.pile.length, 0); assert.equal(s.turn, 0, 'sweep = go again');
  assert.equal(s.gone[3], 2); assert.equal(s.gone[1], 1); assert.equal(s.gone[10], 1);
  assert.equal(s.last.t, 'sweep');
  ok(s, 0, play(4));
  assert.equal(s.turn, 1);
});

test('four in a row sweeps, counting what is already on the pile', () => {
  const s = game({ hands: [[7, 7, 7, 2], [2], [2]], pile: [9, 7] });
  ok(s, 0, play(7, 3));
  assert.equal(s.pile.length, 0); assert.equal(s.turn, 0);
  // across players: two 6s, then two more 6s by the next player
  const t = game({ hands: [[6, 6, 2], [6, 6, 3], [2]], pile: [] });
  ok(t, 0, play(6, 2)); assert.equal(t.turn, 1); assert.equal(runLength(t.pile), 2);
  ok(t, 1, play(6, 2)); assert.equal(t.pile.length, 0); assert.equal(t.turn, 1, 'the sweeper goes again');
  // three in a row is not a sweep
  const u = game({ hands: [[5, 5, 2], [2], [2]], pile: [5] });
  ok(u, 0, play(5, 2)); assert.equal(u.pile.length, 3); assert.equal(u.turn, 1);
});

test('the cap: only as many as complete four, and never more than four at once', () => {
  const s = game({ hands: [[7, 7, 7, 7, 2], [2], [2]], pile: [7] });
  no(s, 0, play(7, 4), 'bad-count'); // on one 7 you play three 7s, never more
  assert.equal(capFor(s.pile, 7, 4), 3);
  ok(s, 0, play(7, 3));
  assert.equal(s.pile.length, 0);
  assert.equal(s.players[0].hand.filter(c => c.r === 7).length, 1);
  const t = game({ hands: [[5, 5, 5, 5, 5, 2], [2], [2]], pile: [8] });
  no(t, 0, play(5, 5), 'bad-count'); // max 4 at once
  assert.equal(capFor(t.pile, 5, 5), 4);
  ok(t, 0, play(5, 4)); // four at once on another rank sweeps
  assert.equal(t.pile.length, 0); assert.equal(t.turn, 0);
  assert.equal(capFor(cards([4, 4, 4]), 4, 3), 1);
  assert.equal(capFor(cards([4, 4]), 4, 1), 1);
  assert.equal(capFor(cards([9]), 4, 2), 2);
});

test('a normal play passes the turn to the next player, around the table', () => {
  const s = game({ hands: [[5, 5], [4, 4], [3, 3]], pile: [9] });
  ok(s, 0, play(5)); assert.equal(s.turn, 1);
  ok(s, 1, play(4)); assert.equal(s.turn, 2);
  ok(s, 2, play(3)); assert.equal(s.turn, 0);
});

test('face-up cards can be played any time, and go before hand cards', () => {
  const s = game({ hands: [[6, 2], [2], [2]], ups: [[6, 9, 0, 0]], downs: [[3, 3, 0, 0]], pile: [8] });
  ok(s, 0, play(6, 2));
  assert.equal(s.players[0].up[0], null, 'the face-up 6 was used');
  assert.deepEqual(s.players[0].hand.map(c => c.r), [2]);
  assert.equal(s.pile.length, 3);
});

test('a face-down card can only be flipped once the card above it is gone', () => {
  const s = game({ hands: [[2], [2], [2]], ups: [[9, 0, 0, 0]], downs: [[3, 4, 0, 0]], pile: [8] });
  no(s, 0, { type: 'flip', index: 0 }, 'covered');
  no(s, 0, { type: 'flip', index: 2 }, 'no-such-card');
  no(s, 0, { type: 'flip', index: 9 }, 'no-such-card');
  ok(s, 0, { type: 'flip', index: 1 });
  assert.equal(topRank(s.pile), 4); assert.equal(s.players[0].down[1], null); assert.equal(s.turn, 1);
});

test('blind flip that is too high: you pick up the pile and the card, and it is still your turn', () => {
  const s = game({ hands: [[2], [2], [2]], downs: [[13, 0, 0, 0]], pile: [8, 5, 5] });
  ok(s, 0, { type: 'flip', index: 0 });
  assert.equal(s.pile.length, 0); assert.equal(s.turn, 0);
  assert.deepEqual(s.players[0].hand.map(c => c.r).sort((a, b) => a - b), [2, 5, 5, 8, 13]);
  assert.equal(s.log[0].t, 'flipHigh'); assert.equal(s.log[0].n, 4);
  assert.equal(s.last.t, 'pickup');
});

test('blind flip of a 10 sweeps; flip of the fourth in a row sweeps', () => {
  const s = game({ hands: [[2], [2], [2]], downs: [[10, 0, 0, 0]], pile: [3] });
  ok(s, 0, { type: 'flip', index: 0 });
  assert.equal(s.pile.length, 0); assert.equal(s.turn, 0); assert.equal(s.follow, null);
  const t = game({ hands: [[2], [2], [2]], downs: [[6, 0, 0, 0]], pile: [6, 6, 6] });
  ok(t, 0, { type: 'flip', index: 0 });
  assert.equal(t.pile.length, 0); assert.equal(t.turn, 0);
});

test('flip + add: after a flip that can go down you may add your matching cards', () => {
  const mk = () => game({ hands: [[5, 5, 2], [2], [2]], ups: [[5, 0, 0, 0]], downs: [[0, 5, 0, 0]], pile: [9] });
  let s = mk();
  ok(s, 0, { type: 'flip', index: 1 });
  assert.deepEqual(s.follow && { seat: s.follow.seat, r: s.follow.r }, { seat: 0, r: 5 });
  assert.equal(s.turn, 0, 'still deciding');
  assert.equal(followMax(viewFor(s, 0)), 3);
  no(s, 0, play(2), 'must-add-or-pass');
  no(s, 0, { type: 'pickup', rank: 5 }, 'must-add-or-pass');
  no(s, 0, { type: 'add', count: 4 }, 'bad-count');
  no(s, 0, { type: 'add', count: -1 }, 'bad-count');
  no(s, 1, { type: 'add', count: 0 }, 'not-your-turn');
  ok(s, 0, { type: 'add', count: 0 }); // "Done": add nothing
  assert.equal(s.pile.length, 2); assert.equal(s.turn, 1); assert.equal(s.follow, null);
  s = mk();
  ok(s, 0, { type: 'flip', index: 1 });
  ok(s, 0, { type: 'add', count: 2 });
  assert.equal(s.pile.length, 4); assert.equal(runLength(s.pile), 3); assert.equal(s.turn, 1);
  assert.equal(s.players[0].up[0], null, 'face-up matching card is used first');
  s = mk();
  ok(s, 0, { type: 'flip', index: 1 });
  ok(s, 0, { type: 'add', count: 3 }); // flipped 5 + three more = four in a row
  assert.equal(s.pile.length, 0); assert.equal(s.turn, 0, 'sweep = go again');
});

test('flip + add respects the four-in-a-row cap', () => {
  const s = game({ hands: [[5, 5, 5, 2], [2], [2]], downs: [[5, 0, 0, 0]], pile: [5, 5] });
  ok(s, 0, { type: 'flip', index: 0 }); // now three 5s on top
  assert.equal(followMax(viewFor(s, 0)), 1);
  no(s, 0, { type: 'add', count: 2 }, 'bad-count');
  ok(s, 0, { type: 'add', count: 1 });
  assert.equal(s.pile.length, 0); assert.equal(s.turn, 0);
  // no matching cards: no question is asked, the turn just moves on
  const t = game({ hands: [[2], [2], [2]], downs: [[4, 0, 0, 0]], pile: [9] });
  ok(t, 0, { type: 'flip', index: 0 });
  assert.equal(t.follow, null); assert.equal(t.turn, 1);
});

test('pick up: only by putting down a too-high card, and it is STILL your turn', () => {
  const s = game({ hands: [[12, 3], [2], [2]], pile: [8, 6] });
  no(s, 0, { type: 'pickup', rank: 3 }, 'not-too-high'); // a playable card cannot be used to pick up
  no(s, 0, { type: 'pickup', rank: 13 }, 'no-such-card');
  no(s, 0, { type: 'pickup' }, 'bad-rank');
  ok(s, 0, { type: 'pickup', rank: 12 });
  assert.equal(s.pile.length, 0);
  assert.equal(s.turn, 0, 'pickup keeps the turn');
  assert.deepEqual(s.players[0].hand.map(c => c.r).sort((a, b) => a - b), [3, 6, 8, 12]);
  assert.equal(s.log[0].t, 'pickup'); assert.equal(s.log[0].n, 3);
  ok(s, 0, play(12)); // leads again on the empty pile
  assert.equal(s.turn, 1);
  // on an empty pile nothing is too high, so there is no way to pick up
  const t = game({ hands: [[13], [2], [2]] });
  no(t, 0, { type: 'pickup', rank: 13 }, 'not-too-high');
  // a 10 is never too high
  const u = game({ hands: [[10, 2], [2], [2]], pile: [3] });
  no(u, 0, { type: 'pickup', rank: 10 }, 'not-too-high');
});

test('pick up with a face-up card: it is used first and opens the card below it', () => {
  const s = game({ hands: [[12], [2], [2]], ups: [[12, 0, 0, 0]], downs: [[4, 0, 0, 0]], pile: [5] });
  ok(s, 0, { type: 'pickup', rank: 12 });
  assert.equal(s.players[0].up[0], null);
  assert.equal(s.log[0].faceUp, true);
  assert.equal(s.players[0].hand.length, 3); // old Q + the 5 + the face-up Q
  assert.equal(s.turn, 0);
  ok(s, 0, { type: 'flip', index: 0 }); // the face-down card under it is now open
});

test('scoring: 10 = 20, J/Q/K = 10, everything else its number (ace 1)', () => {
  assert.equal(points(10), 20);
  assert.deepEqual([11, 12, 13].map(points), [10, 10, 10]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(points), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('the round ends when one player is out; the others score what they still hold', () => {
  const s = game({ hands: [[4], [10, 13, 1], [7]], ups: [[], [0, 0, 0, 0], [9, 0, 0, 0]], downs: [[], [0, 0, 0, 0], [12, 0, 0, 0]], pile: [9] });
  s.players[1].score = 5;
  ok(s, 0, play(4));
  assert.equal(s.phase, 'roundEnd'); assert.equal(s.winner, 0);
  assert.deepEqual(s.players.map(p => p.last), [0, 31, 26]); // 20+10+1 ; 7+9+10 (face-down cards count too)
  assert.deepEqual(s.players.map(p => p.score), [0, 36, 26]);
  assert.deepEqual(s.history, [{ winner: 0, pts: [0, 31, 26] }]);
  no(s, 1, play(1), 'not-playing');
  assert.equal(cardsLeft(s.players[0]), 0);
});

test('going out with a sweep ends the round (no extra turn needed)', () => {
  const s = game({ hands: [[10], [5], [5]], pile: [3] });
  ok(s, 0, play(10));
  assert.equal(s.phase, 'roundEnd'); assert.equal(s.winner, 0); assert.equal(s.pile.length, 0);
  const t = game({ hands: [[], [5], [5]], downs: [[2, 0, 0, 0]], pile: [3] });
  ok(t, 0, { type: 'flip', index: 0 }); // last card, flipped blind and legal
  assert.equal(t.phase, 'roundEnd'); assert.equal(t.winner, 0);
});

test('you are not out while face-down cards remain', () => {
  const s = game({ hands: [[4], [5], [5]], downs: [[2, 0, 0, 0]], pile: [9] });
  ok(s, 0, play(4));
  assert.equal(s.phase, 'play'); assert.equal(s.turn, 1);
});

test('next round: fresh deal, the start moves one seat on; 10 rounds, then the match is over', () => {
  const s = createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], seed: 5 });
  assert.equal(s.rounds, 10);
  assert.equal(nextRound(s).ok, false, 'not during play');
  const first = s.turn;
  for (let r = 1; r <= 10; r++) {
    assert.equal(s.round, r); assert.equal(s.turn, (first + r - 1) % 3);
    assert.equal(s.pile.length, 0); assert.ok(s.players.every(p => p.hand.length === 11));
    // end the round by hand: the player to move has one card left
    const p = s.players[s.turn];
    p.hand = [C(1)]; p.up = [null, null, null, null]; p.down = [null, null, null, null];
    ok(s, s.turn, play(1));
    if (r < 10) { assert.equal(s.phase, 'roundEnd'); assert.equal(nextRound(s).ok, true); }
  }
  assert.equal(s.phase, 'matchEnd');
  assert.equal(nextRound(s).ok, false);
  assert.equal(s.history.length, 10);
  for (const p of s.players) assert.equal(p.score, s.history.reduce((a, h) => a + h.pts[s.players.indexOf(p)], 0));
  // lowest total wins: the totals are all there is to it
  const best = Math.min(...s.players.map(p => p.score));
  assert.ok(s.players.some(p => p.score === best));
});

test('seeded: the same seed gives the same game, another seed another one', () => {
  const mk = seed => createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }], seed });
  assert.deepEqual(mk(42), mk(42));
  assert.deepEqual(mk('family night'), mk('family night'));
  assert.notDeepEqual(mk(42).players[0].hand, mk(43).players[0].hand);
  const r1 = makeRng(9), r2 = makeRng(9);
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()]);
});

test('serialization round-trip: the state is plain JSON and plays on identically', () => {
  const rng = makeRng(3);
  let a = createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }], seed: 77 });
  let b = JSON.parse(JSON.stringify(a));
  assert.deepEqual(b, a);
  for (let step = 0; step < 4000 && a.phase !== 'matchEnd'; step++) {
    if (a.phase === 'roundEnd') { nextRound(a); nextRound(b); }
    else {
      const moves = legalActions(viewFor(a, a.turn));
      const m = moves[Math.floor(rng() * moves.length)];
      ok(a, a.turn, m); ok(b, b.turn, m);
    }
    b = JSON.parse(JSON.stringify(b)); // b goes through JSON after every single action
    assert.deepEqual(b, a);
  }
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(a.round > 1, 'played past the first round (including the re-deal from the stored RNG)');
});

test('reduce() is the pure form: the input state is never changed', () => {
  const s = game({ hands: [[5], [6], [7]], pile: [9] });
  const before = JSON.stringify(s);
  const r = reduce(s, 0, play(5));
  assert.equal(r.ok, true); assert.equal(JSON.stringify(s), before);
  assert.equal(r.state.pile.length, 2); assert.notEqual(r.state, s);
  const bad = reduce(s, 0, play(13));
  assert.equal(bad.ok, false); assert.equal(bad.state, s);
});

test('legalActions lists exactly the actions the engine accepts', () => {
  const rng = makeRng(11);
  const s = createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], seed: 8 });
  for (let step = 0; step < 600 && s.phase === 'play'; step++) {
    const v = viewFor(s, s.turn), moves = legalActions(v);
    assert.ok(moves.length > 0, 'the player to move always has a move (never stuck)');
    const key = a => JSON.stringify(a);
    const set = new Set(moves.map(key));
    // every possible action shape is accepted exactly when it is in the list
    const all = [];
    for (let r = 1; r <= 13; r++) { for (let k = 0; k <= 6; k++) all.push(play(r, k)); all.push({ type: 'pickup', rank: r }); }
    for (let i = 0; i < 4; i++) all.push({ type: 'flip', index: i });
    for (let k = 0; k <= 4; k++) all.push({ type: 'add', count: k });
    for (const a of all) assert.equal(reduce(s, s.turn, a).ok, set.has(key(a)), key(a));
    assert.deepEqual(legalActions(viewFor(s, (s.turn + 1) % 3)), [], 'nobody else may act');
    ok(s, s.turn, moves[Math.floor(rng() * moves.length)]);
  }
});

test('deal entropy: given numbers decide the deal (not the seed), the deal is still a fair full deal, and the engine stays repeatable', () => {
  const players = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
  const ent = k => { const r = makeRng(k); return Array.from({ length: 261 }, () => Math.floor(r() * 4294967296)); };
  const deal = s => JSON.stringify(s.players.map(p => [p.hand, p.down, p.up]));
  const a = createMatch({ players, seed: 1, entropy: ent(1) }), b = createMatch({ players, seed: 2, entropy: ent(1) }), c = createMatch({ players, seed: 1, entropy: ent(2) });
  assert.equal(deal(a), deal(b), 'same numbers, same deal, whatever the seed');
  assert.notEqual(deal(a), deal(c));
  assert.notEqual(deal(a), deal(createMatch({ players, seed: 1 })));
  const e = ent(3); createMatch({ players, seed: 1, entropy: e });
  assert.equal(e.length, 261, 'the caller\'s list is not used up');
  for (const p of a.players) { assert.equal(p.hand.length, HAND); assert.equal(p.down.length, DOWN); assert.equal(p.up.length, UP); }
  const all = a.players.flatMap(p => [...p.hand, ...p.down, ...p.up]);
  const per = {}; for (const x of all) per[x.r + '/' + x.s] = (per[x.r + '/' + x.s] || 0) + 1;
  assert.ok(Object.values(per).every(k => k <= 5), 'never more than five copies of a card (5 decks)');
  assert.equal(JSON.stringify(a), JSON.stringify(JSON.parse(JSON.stringify(a))), 'still plain JSON, entropy is not stored');
  assert.ok(!JSON.stringify(a).includes('entropy'));
  // next round with entropy
  a.phase = 'roundEnd'; b.phase = 'roundEnd';
  assert.ok(nextRound(a, { entropy: ent(7) }).ok); assert.ok(nextRound(b, { entropy: ent(7) }).ok);
  assert.equal(deal(a), deal(b)); assert.equal(a.round, 2);
  // bad entropy is ignored, not trusted
  assert.doesNotThrow(() => createMatch({ players, seed: 5, entropy: ['x', NaN, null] }));
  assert.equal(deal(createMatch({ players, seed: 5, entropy: 'nope' })), deal(createMatch({ players, seed: 5 })));
});
