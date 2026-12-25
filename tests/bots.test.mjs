// Bots: full bot-only matches at every level, with no errors and no stuck states.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMatch, applyAction, nextRound, viewFor, legalActions, cardsLeft, makeRng } from '../js/engine.js';
import { chooseAction, BOT_LEVELS, BOT_NAMES, pickBotNames } from '../js/bots.js';
import { Table } from '../js/table.js';

const inList = (moves, a) => moves.some(m => JSON.stringify(m) === JSON.stringify(a));

// Plays a whole 10-round match with bots only. Every bot action must be accepted by the engine as-is.
function botMatch(level, n, seed) {
  const rng = makeRng(seed);
  const s = createMatch({ players: Array.from({ length: n }, (_, i) => ({ name: 'B' + i, bot: true })), seed });
  let steps = 0;
  while (s.phase !== 'matchEnd') {
    assert.ok(++steps < 60000, `${level} bots got stuck (n=${n}, seed=${seed})`);
    if (s.phase === 'roundEnd') { assert.equal(nextRound(s).ok, true); continue; }
    const view = viewFor(s, s.turn);
    const a = chooseAction(view, level, { rng, budgetMs: 0 });
    assert.ok(inList(legalActions(view), a), `${level} bot chose an illegal move: ${JSON.stringify(a)}`);
    const res = applyAction(s, s.turn, a);
    assert.equal(res.ok, true, `${level}: ${JSON.stringify(a)} -> ${res.error}`);
    // every dealt card is somewhere: in the pile, with a player, or swept away
    const swept = s.gone.reduce((x, y) => x + y, 0);
    if (s.phase === 'play') assert.equal(s.pile.length + s.players.reduce((x, p) => x + cardsLeft(p), 0) + swept, n * 19);
  }
  assert.equal(s.round, 10); assert.equal(s.history.length, 10);
  for (const h of s.history) assert.equal(h.pts[h.winner], 0, 'whoever went out scores 0 that round');
  return { steps, scores: s.players.map(p => p.score) };
}

for (const level of BOT_LEVELS) {
  test(`bot-only full matches: ${level}`, () => {
    for (const [n, seed] of [[3, 1], [4, 2], [6, 3], [10, 4]]) {
      const r = botMatch(level, n, seed);
      assert.equal(r.scores.length, n);
    }
  });
}

test('mixed levels at one table play a full match', () => {
  const rng = makeRng(5);
  const s = createMatch({ players: BOT_LEVELS.map(l => ({ name: l, bot: true })), seed: 99 });
  let steps = 0;
  while (s.phase !== 'matchEnd') {
    assert.ok(++steps < 60000);
    if (s.phase === 'roundEnd') { nextRound(s); continue; }
    assert.equal(applyAction(s, s.turn, chooseAction(viewFor(s, s.turn), BOT_LEVELS[s.turn], { rng, budgetMs: 0 })).ok, true);
  }
});

test('stronger bots score lower than easy ones (the levels are really different)', () => {
  const total = { easy: 0, sharp: 0 };
  for (let seed = 0; seed < 6; seed++) {
    const rng = makeRng(seed);
    const levels = seed % 2 ? ['easy', 'sharp', 'easy', 'sharp'] : ['sharp', 'easy', 'sharp', 'easy'];
    const s = createMatch({ players: levels.map(l => ({ name: l, bot: true })), seed: 500 + seed });
    while (s.phase !== 'matchEnd') {
      if (s.phase === 'roundEnd') { nextRound(s); continue; }
      applyAction(s, s.turn, chooseAction(viewFor(s, s.turn), levels[s.turn], { rng }));
    }
    s.players.forEach((p, i) => { total[levels[i]] += p.score; });
  }
  assert.ok(total.sharp < total.easy, `sharp ${total.sharp} vs easy ${total.easy}`);
});

test('the Table runs bot seats on its own timers until the match ends (no stuck state)', async () => {
  const state = createMatch({ players: [0, 1, 2, 3].map(i => ({ name: 'B' + i, bot: true })), seed: 31 });
  let changes = 0;
  const table = new Table({ state, level: 'sharp', delayMs: 0, rng: makeRng(1), onChange: () => { changes++; if (state.phase === 'roundEnd') table.nextRound(); } });
  table.schedule();
  const t0 = Date.now();
  while (state.phase !== 'matchEnd') { assert.ok(Date.now() - t0 < 20000, 'table stalled'); await new Promise(r => setTimeout(r, 5)); }
  assert.ok(changes > 100);
  table.stop();
});

test('pause stops the bots, resume starts them again; a human seat is never played for', async () => {
  const state = createMatch({ players: [{ name: 'You', bot: false }, { name: 'B1', bot: true }, { name: 'B2', bot: true }], seed: 3 });
  const table = new Table({ state, level: 'normal', delayMs: 0 });
  table.pause(); table.schedule();
  const seq = state.seq;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(state.seq, seq, 'paused: nothing moves');
  table.resume();
  const t0 = Date.now();
  while (!(state.phase === 'play' && state.turn === 0) && state.phase === 'play') { assert.ok(Date.now() - t0 < 5000); await new Promise(r => setTimeout(r, 2)); }
  const mine = state.seq;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(state.seq, mine, 'bots wait for the human');
  table.stop();
});

test('hints: the expert suggestion is always a legal move for the person asking', () => {
  const rng = makeRng(8);
  const s = createMatch({ players: [{ name: 'You' }, { name: 'a', bot: true }, { name: 'b', bot: true }], seed: 12 });
  for (let i = 0; i < 300 && s.phase === 'play'; i++) {
    const view = viewFor(s, s.turn);
    const hint = chooseAction(view, 'expert', { rng, budgetMs: 0 });
    assert.ok(inList(legalActions(view), hint));
    const moves = legalActions(view);
    applyAction(s, s.turn, moves[Math.floor(rng() * moves.length)]);
  }
});

test('bots only get a view: bots.js never touches the engine state or the page', () => {
  const src = readFileSync(new URL('../js/bots.js', import.meta.url), 'utf8');
  assert.ok(!/viewFor|applyAction|createMatch|document\.|window\.|localStorage/.test(src));
  assert.deepEqual([...src.matchAll(/from '([^']+)'/g)].map(m => m[1]), ['./engine.js']);
  // and a view with other hands missing is all it needs
  const s = createMatch({ players: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], seed: 4 });
  const view = JSON.parse(JSON.stringify(viewFor(s, s.turn)));
  for (const level of BOT_LEVELS) assert.ok(inList(legalActions(view), chooseAction(view, level, { budgetMs: 0 })));
});

test('bot names: distinct, and never the same as a person at the table', () => {
  const names = pickBotNames(9, makeRng(1));
  assert.equal(new Set(names).size, 9);
  assert.ok(names.every(n => BOT_NAMES.includes(n)));
  assert.ok(!pickBotNames(8, makeRng(2), ['Mira']).includes('Mira'));
});
