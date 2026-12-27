// Hidden information: property tests over many random games.
// The claim: what a seat is given (engine.viewFor) depends ONLY on what that
// seat is allowed to know. We prove it two ways at every step of every game:
//   1. shape: the view has exactly the public fields, no hand but your own,
//      face-down cards only as true/false, no deck, no RNG;
//   2. non-interference: replace every hidden card in the game (all other
//      hands, every face-down card, the RNG) with different cards and the
//      view comes out byte-for-byte identical. So it cannot carry any of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatch, applyAction, nextRound, viewFor, legalActions, makeRng } from '../js/engine.js';
import { chooseAction } from '../js/bots.js';

import { assertViewShape, scrambleHidden } from './helpers.mjs';

function checkAllSeats(state) {
  for (let seat = 0; seat < state.n; seat++) {
    const view = viewFor(state, seat);
    assertViewShape(view, seat, state.n);
    assert.deepEqual(view.players[seat].hand, state.players[seat].hand, 'you do see your own hand');
    assert.equal(JSON.stringify(viewFor(scrambleHidden(state, seat), seat)), JSON.stringify(view), 'view changed when only hidden cards changed');
    // and the view shares no objects with the state (a guest can never reach into it)
    view.pile.push({ r: 1, s: 1 }); view.players[seat].hand.length = 0;
  }
}

test('property: over many random games no view ever contains a hidden card of anyone else', () => {
  const GAMES = 220;
  let steps = 0, checks = 0, flips = 0, pickups = 0, sweeps = 0, follows = 0;
  for (let g = 0; g < GAMES; g++) {
    const rng = makeRng(1000 + g), n = 3 + Math.floor(rng() * 8); // 3..10 players
    const state = createMatch({ players: Array.from({ length: n }, (_, i) => ({ name: 'P' + i, bot: i > 0 })), seed: g });
    const before = JSON.stringify(state);
    checkAllSeats(state);
    assert.equal(JSON.stringify(state), before, 'making views never changes the game');
    const style = g % 3; // 0: random legal moves, 1: sharp bots, 2: mixed
    let rounds = 0;
    for (let i = 0; i < 3000; i++) {
      if (state.phase === 'matchEnd') break;
      if (state.phase === 'roundEnd') { checkAllSeats(state); if (++rounds >= 2) break; nextRound(state); checkAllSeats(state); continue; }
      const view = viewFor(state, state.turn), moves = legalActions(view);
      const useBot = style === 1 || (style === 2 && rng() < 0.6);
      const move = useBot ? chooseAction(view, rng() < 0.5 ? 'sharp' : 'normal', { rng }) : moves[Math.floor(rng() * moves.length)];
      const res = applyAction(state, state.turn, move);
      assert.equal(res.ok, true);
      steps++;
      if (move.type === 'flip') flips++;
      if (move.type === 'pickup') pickups++;
      if (state.last && state.last.t === 'sweep' && state.last.seq === state.seq) sweeps++;
      if (state.follow) follows++;
      checkAllSeats(state); checks += n;
    }
  }
  // make sure the games really exercised the interesting situations
  assert.ok(steps > 20000, `only ${steps} steps`);
  assert.ok(flips > 500 && pickups > 500 && sweeps > 500 && follows > 50, `coverage too thin: flips ${flips}, pickups ${pickups}, sweeps ${sweeps}, follows ${follows}`);
  console.log(`  checked ${checks} views over ${steps} moves in ${GAMES} games (flips ${flips}, pickups ${pickups}, sweeps ${sweeps}, flip+add ${follows})`);
});

test('the checker itself catches leaks (so a green run means something)', () => {
  const state = createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], seed: 1 });
  const leak = fn => { const v = viewFor(state, 1); fn(v); assert.throws(() => assertViewShape(v, 1, 3)); };
  leak(v => { v.players[0].hand = state.players[0].hand; });
  leak(v => { v.players[2].down = state.players[2].down; });
  leak(v => { v.players[1].down = state.players[1].down; }); // your own face-down cards are hidden too
  leak(v => { v.rng = state.rng; });
  leak(v => { v.debug = { c: { r: 3, s: 1 } }; });
  leak(v => { v.log.push({ t: 'x', card: { r: 3, s: 1 } }); });
  // and non-interference notices a view that depends on a hidden card
  const leaky = (s, seat) => ({ ...viewFor(s, seat), hint: s.players[0].hand[0].r });
  assert.notEqual(JSON.stringify(leaky(scrambleHidden(state, 1), 1)), JSON.stringify(leaky(state, 1)));
});

test('a view is a copy: changing it cannot change the game', () => {
  const state = createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], seed: 2 });
  const before = JSON.stringify(state);
  const v = viewFor(state, 0);
  v.players[0].hand.pop(); v.players[1].up[0] = null; v.pile.push({ r: 5, s: 0 }); v.gone[3] = 9; v.log.length = 0;
  assert.equal(JSON.stringify(state), before);
});

test('after a round you see your own leftover face-down cards (and still nobody else\'s)', () => {
  const state = createMatch({ players: [{ name: 'A' }, { name: 'B', bot: true }, { name: 'C', bot: true }], seed: 7 });
  for (let i = 0; i < 5000 && state.phase === 'play'; i++) {
    const v = viewFor(state, state.turn);
    assert.equal(v.players[state.turn].downShown, undefined, 'hidden while the round is on');
    assert.equal(applyAction(state, state.turn, chooseAction(v, 'sharp', { rng: makeRng(i) })).ok, true);
  }
  assert.notEqual(state.phase, 'play');
  const loser = (state.winner + 1) % state.n, v = viewFor(state, loser);
  assert.deepEqual(v.players[loser].downShown, state.players[loser].down.map(c => (c ? { r: c.r, s: c.s } : null)));
  for (let i = 0; i < state.n; i++) if (i !== loser) assert.equal(v.players[i].downShown, undefined);
  checkAllSeats(state);
  nextRound(state);
  assert.equal(viewFor(state, loser).players[loser].downShown, undefined, 'hidden again in the next round');
});
