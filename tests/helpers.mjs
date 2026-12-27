// Shared checks for hidden information (used by the view and the room tests).
import assert from 'node:assert/strict';

export const VIEW_KEYS = ['follow', 'gone', 'history', 'id', 'last', 'log', 'n', 'phase', 'pile', 'players', 'round', 'rounds', 'seat', 'seq', 'turn', 'v', 'winner'];
export const PLAYER_KEYS = ['bot', 'down', 'handCount', 'last', 'name', 'score', 'up'];
const isCard = x => x && typeof x === 'object' && 'r' in x && 's' in x;

// Throws if `view` (as a guest would receive it) has anything beyond the public shape for `seat`.
export function assertViewShape(view, seat, n) {
  assert.deepEqual(Object.keys(view).sort(), VIEW_KEYS);
  assert.equal(view.seat, seat);
  assert.equal(view.players.length, n);
  view.players.forEach((p, i) => {
    const own = view.phase === 'play' ? ['hand'] : ['hand', 'downShown']; // after a round you see your own face-down cards
    assert.deepEqual(Object.keys(p).sort(), i === seat ? [...PLAYER_KEYS, ...own].sort() : PLAYER_KEYS, `player ${i} fields`);
    for (const d of p.down) assert.equal(typeof d, 'boolean', 'face-down cards are only ever true/false');
    assert.equal(typeof p.handCount, 'number');
  });
  assert.deepEqual(Object.keys(view.follow || {}).sort(), view.follow ? ['r', 'seat'] : []);
  // every card object anywhere in the view sits in a place that is public (or is your own hand)
  const walk = (x, path) => {
    if (isCard(x)) {
      const okPlace = /^pile\.\d+$/.test(path) || /^last\.cards\.\d+$/.test(path) || /^players\.\d+\.up\.\d+$/.test(path) || new RegExp(`^players\\.${seat}\\.hand\\.\\d+$`).test(path) ||
        (view.phase !== 'play' && new RegExp(`^players\\.${seat}\\.downShown\\.\\d+$`).test(path));
      assert.ok(okPlace, 'card found at a non-public place: ' + path);
      return;
    }
    if (x && typeof x === 'object') for (const k of Object.keys(x)) walk(x[k], path ? path + '.' + k : k);
  };
  walk(view, '');
  const text = JSON.stringify(view);
  for (const word of ['rng', 'deck', 'seed', 'token']) assert.ok(!text.includes(`"${word}"`), `view must not have "${word}"`);
}

// The same game with every card `seat` cannot see swapped for a different one.
export function scrambleHidden(state, seat) {
  const s = JSON.parse(JSON.stringify(state));
  const other = c => ({ r: (c.r % 13) + 1, s: (c.s + 1) % 4 });
  s.players.forEach((p, i) => {
    if (i !== seat) p.hand = p.hand.map(other);
    // nobody may see face-down cards, not even their owner, until the round is over (then the owner sees theirs)
    if (i !== seat || s.phase === 'play') p.down = p.down.map(c => (c ? other(c) : null));
  });
  s.rng = (s.rng ^ 0x5bd1e995) | 0;
  if (s.follow) { s.follow.prev = 99; s.follow.run = 99; }
  return s;
}

