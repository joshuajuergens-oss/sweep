// Online rooms, host + guests wired together with the in-memory loopback
// transport: lobby, host-side validation, hidden information on the wire,
// reconnect of guests and of the host, drop -> bot hand-off, clear errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { viewFor, legalActions, makeRng } from '../js/engine.js';
import { chooseAction } from '../js/bots.js';
import { LoopbackHub, makeRoomCode, cleanRoomCode, isRoomCode, CODE_LETTERS } from '../js/net/transport.js';
import { HostRoom, cleanAction, cleanName } from '../js/net/host.js';
import { GuestClient } from '../js/net/guest.js';
import { assertViewShape, scrambleHidden } from './helpers.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what = 'condition', ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(2); }
}
const FAST = { pingMs: 30, deadMs: 200, checkMs: 30, retryMs: 20, helloMs: 300 };

// A little online world. Every message a guest receives is also kept in `wire`.
function world(t, { n = 4, level = 'sharp', seed = 1 } = {}) {
  const hub = new LoopbackHub();
  const w = { hub, wire: [], hostSaves: [], sessions: {}, all: [] };
  w.makeHost = saved => {
    const host = new HostRoom({
      makeTransport: () => hub.makeTransport(), name: 'Hana', n, level, saved, timing: FAST, rng: makeRng(seed), botDelayMs: 0, botBudgetMs: 0,
      save: snap => { w.saved = snap ? JSON.parse(JSON.stringify(snap)) : null; },
    });
    // Check at the moment of sending: a state message carries exactly viewFor(state, seat) and nothing that depends on hidden cards.
    const send = host.send.bind(host);
    host.send = (id, msg) => {
      const seat = host.peers.get(id);
      w.wire.push({ seat, msg: JSON.parse(JSON.stringify(msg)) });
      if (msg.t === 'state' && msg.view) {
        const state = host.table.state;
        assert.equal(msg.seat, seat, 'a state message only ever goes to the seat it was made for');
        assertViewShape(JSON.parse(JSON.stringify(msg.view)), seat, state.n);
        assert.equal(JSON.stringify(msg.view), JSON.stringify(viewFor(state, seat)));
        assert.equal(JSON.stringify(msg.view), JSON.stringify(viewFor(scrambleHidden(state, seat), seat)));
      }
      send(id, msg);
    };
    w.all.push(host);
    return host;
  };
  w.makeGuest = (name, code, token = null) => {
    const g = new GuestClient({ makeTransport: () => hub.makeTransport(), code, name, token, timing: FAST, saveSession: s => { w.sessions[name] = s; } });
    w.all.push(g);
    return g.start();
  };
  w.stop = () => { for (const x of w.all) x.halt(); };
  t.after(w.stop); // also when a test fails, so no timer keeps the run alive
  return w;
}
// Whoever's turn it is plays one sensible move through their own connection.
function playTurn(host, guests) {
  const actors = [{ v: host.view(), act: a => host.act(a) }, ...guests.map(g => ({ v: g.status === 'online' ? g.view() : null, act: a => g.act(a) }))];
  for (const x of actors) if (x.v && x.v.phase === 'play' && x.v.turn === x.v.seat) x.act(chooseAction(x.v, 'sharp', { budgetMs: 0 }));
}
async function playRound(host, guests) {
  const round = host.table.state.round;
  let last = -1;
  await until(() => {
    const s = host.table.state;
    if (s.phase !== 'play' || s.round !== round) return true;
    const synced = guests.every(g => g.status !== 'online' || (g.view() && g.view().seq === s.seq));
    if (synced && s.seq !== last) { last = s.seq; playTurn(host, guests); }
    return false;
  }, 'the round to finish', 20000);
}

test('room codes: 4 letters, none of the confusing ones', () => {
  const rng = makeRng(1);
  for (let i = 0; i < 500; i++) {
    const c = makeRoomCode(rng);
    assert.match(c, /^[A-Z]{4}$/); assert.ok(!/[ILO]/.test(c)); assert.ok(isRoomCode(c));
  }
  assert.ok(!CODE_LETTERS.includes('I') && !CODE_LETTERS.includes('O') && !CODE_LETTERS.includes('L'));
  assert.equal(cleanRoomCode(' ab-cd '), 'ABCD');
  assert.equal(cleanRoomCode('a1b2c3d4e5'), 'ABCD');
  assert.equal(cleanRoomCode(null), '');
});

test('lobby: guests join with name + code, everyone sees who is there, host starts, empty seats are bots', async t => {
  const w = world(t, { n: 5 });
  const host = w.makeHost(); await host.open();
  assert.equal(host.net, 'online'); assert.ok(isRoomCode(host.code));
  const ann = w.makeGuest('Ann', host.code), bob = w.makeGuest('  Bob   the  Builder with a very long name ', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online' && ann.room && ann.room.seats[2].kind === 'guest', 'both to join');
  assert.equal(ann.seat, 1); assert.equal(bob.seat, 2);
  assert.deepEqual(ann.room.seats.map(s => s.kind), ['host', 'guest', 'guest', 'open', 'open']);
  assert.deepEqual(ann.room.seats.map(s => s.connected), [true, true, true, false, false]);
  assert.equal(ann.room.seats[2].name, 'Bob the Builder with a v'); // tidied and cut to 24
  assert.equal(ann.room.started, false); assert.equal(ann.view(), null);
  assert.ok(w.sessions.Ann.token && w.sessions.Ann.code === host.code, 'the guest keeps its seat token');
  host.start();
  await until(() => ann.view() && bob.view(), 'the first views');
  assert.deepEqual(ann.room.seats.map(s => s.kind), ['host', 'guest', 'guest', 'bot', 'bot']);
  assert.equal(ann.view().seat, 1); assert.equal(bob.view().seat, 2); assert.equal(host.view().seat, 0);
  assert.equal(ann.view().players[0].name, 'Hana'); assert.equal(ann.view().players[1].name, 'Ann');
  assert.deepEqual(host.table.state.players.map(p => p.bot), [false, false, false, true, true]);
  assert.equal(new Set(host.table.state.players.map(p => p.name)).size, 5);
  w.stop();
});

test('a full online round and a whole match: host + 2 guests + a bot, every guest message checked for hidden cards', async t => {
  const w = world(t, { n: 4 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code), bob = w.makeGuest('Bob', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online');
  host.start();
  await until(() => ann.view() && bob.view());
  await playRound(host, [ann, bob]);
  const s = host.table.state;
  assert.equal(s.phase, 'roundEnd');
  await until(() => ann.view().phase === 'roundEnd' && bob.view().phase === 'roundEnd');
  assert.deepEqual(ann.view().players.map(p => p.score), s.players.map(p => p.score), 'guests see the same scores as the host');
  assert.equal(ann.view().winner, s.winner);
  // only the host can deal the next round
  ann.transport.send('host', { t: 'nextRound' }); await sleep(20);
  assert.equal(host.table.state.phase, 'roundEnd');
  for (let r = 2; r <= 10; r++) { host.nextRound(); await until(() => ann.view().round === r && ann.view().phase === 'play'); await playRound(host, [ann, bob]); }
  assert.equal(host.table.state.phase, 'matchEnd');
  await until(() => ann.view().phase === 'matchEnd' && bob.view().phase === 'matchEnd');
  assert.equal(ann.view().history.length, 10);
  // play again in the same room
  const id = host.table.state.id;
  host.again();
  await until(() => ann.view().round === 1 && ann.view().phase === 'play' && ann.view().id !== id);
  // what crossed the wire to guests
  const states = w.wire.filter(x => x.msg.t === 'state' && x.msg.view);
  assert.ok(states.length > 500, `only ${states.length} state messages`);
  assert.deepEqual([...new Set(w.wire.map(x => x.msg.t))].sort(), ['pong', 'state', 'welcome']);
  const tokens = host.seats.map(x => x.token).filter(Boolean);
  assert.equal(tokens.length, 2);
  for (const x of w.wire) {
    const text = JSON.stringify(x.msg);
    for (const t of tokens) if (t !== host.seats[x.seat].token) assert.ok(!text.includes(t), 'another player\'s seat token was sent');
    assert.ok(!text.includes('"rng"'));
  }
  w.stop();
});

test('host-side validation: guests cannot act out of turn, for someone else, or with made-up cards', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code), bob = w.makeGuest('Bob', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online');
  ann.transport.send('host', { t: 'act', action: { type: 'play', rank: 5, count: 1 } }); // before the start
  await until(() => ann.rejected === 'not-started');
  host.start();
  await until(() => ann.view() && bob.view());
  const s = host.table.state;
  s.turn = 1; s.pile = [{ r: 9, s: 0 }]; s.follow = null;
  s.players[1].hand = [{ r: 5, s: 0 }, { r: 12, s: 0 }, { r: 5, s: 1 }]; s.players[1].up = [null, null, null, null]; s.players[1].down = [null, null, null, null];
  host.update(); await until(() => bob.view() && bob.view().turn === 1 && bob.view().pile.length === 1 && bob.rejected === null);
  const snap = () => JSON.stringify(host.table.state);
  let before = snap();
  const refused = async (guest, action, reason) => {
    guest.rejected = null;
    guest.transport.send('host', { t: 'act', action });
    await until(() => guest.rejected !== null, 'a rejection for ' + JSON.stringify(action));
    if (reason) assert.equal(guest.rejected, reason);
    assert.equal(snap(), before, 'a refused action changes nothing');
  };
  await refused(bob, { type: 'play', rank: 2, count: 1 }, 'not-your-turn');       // Bob (seat 2) is not on turn
  await refused(bob, { type: 'play', rank: 5, count: 1, seat: 1 }, 'not-your-turn'); // claiming to be seat 1 does not help
  await refused(ann, { type: 'play', rank: 13, count: 1 }, 'no-such-card');       // a card Ann does not hold
  await refused(ann, { type: 'play', rank: 12, count: 1 }, 'too-high');
  await refused(ann, { type: 'play', rank: 5, count: 3 }, 'bad-count');
  await refused(ann, { type: 'pickup', rank: 5 }, 'not-too-high');
  await refused(ann, { type: 'flip', index: 0 }, 'no-such-card');
  await refused(ann, { type: 'add', count: 1 }, 'bad-action');
  await refused(ann, { type: 'play', rank: '5', count: '1' }, 'bad-rank');
  await refused(ann, 'gimme', 'bad-action');
  await refused(ann, { type: '__proto__' }, 'bad-action');
  // junk that is not even a message is ignored
  for (const junk of [null, 5, 'x', {}, { t: 'state', view: {} }, { t: 'act' }]) ann.transport.send('host', junk);
  await sleep(20);
  // a stranger who never said hello cannot act
  const stranger = w.hub.makeTransport(); const got = [];
  stranger.onMessage((_, m) => got.push(m));
  await stranger.connect({ role: 'guest', code: host.code });
  stranger.send('host', { t: 'act', action: { type: 'play', rank: 5, count: 1 } });
  await until(() => got.length > 0);
  assert.deepEqual(got[0], { t: 'error', code: 'not-joined' }); assert.equal(snap(), before);
  // and the legal move goes through
  ann.act({ type: 'play', rank: 5, count: 2 });
  await until(() => host.table.state.pile.length === 3);
  assert.equal(host.table.state.turn, 2);
  assert.deepEqual(cleanAction({ type: 'play', rank: 5, count: 1, seat: 0, extra: 'x' }), { type: 'play', rank: 5, count: 1 });
  assert.equal(cleanAction({ type: 'nextRound' }), null);
  assert.equal(cleanName('  <b>x</b>  ', 'P'), '<b>x</b>'); // names are shown escaped by the UI; here just trimmed
  assert.equal(cleanName('', 'Player 2'), 'Player 2');
  stranger.close(); w.stop();
});

test('clear errors: wrong code, room full, game already started, host closed', async t => {
  const w = world(t, { n: 3 });
  const lost = w.makeGuest('Zed', 'QQQQ');
  await until(() => lost.status === 'ended');
  assert.equal(lost.error, 'no-room');
  const host = w.makeHost(); await host.open();
  const a = w.makeGuest('A', host.code), b = w.makeGuest('B', host.code);
  await until(() => a.status === 'online' && b.status === 'online');
  const c = w.makeGuest('C', host.code);
  await until(() => c.status === 'ended');
  assert.equal(c.error, 'full');
  assert.equal(w.sessions.C, null, 'no seat is remembered for a game you never got into');
  // a guest leaves the lobby: the seat opens again
  b.leave();
  await until(() => host.seats[2].kind === 'open');
  const d = w.makeGuest('D', host.code);
  await until(() => d.status === 'online');
  assert.equal(d.seat, 2);
  host.start();
  await until(() => a.view());
  const late = w.makeGuest('Late', host.code);
  await until(() => late.status === 'ended');
  assert.equal(late.error, 'started');
  host.close();
  await until(() => a.status === 'ended' && d.status === 'ended');
  assert.equal(a.error, 'closed'); assert.equal(w.sessions.A, null); assert.equal(w.saved, null, 'a closed room is forgotten');
  // the code is free again, and now nobody is there
  await sleep(250);
  const after = w.makeGuest('After', host.code);
  await until(() => after.status === 'ended');
  assert.equal(after.error, 'no-room');
  w.stop();
});

test('two rooms cannot share a code: a new room picks another one', async t => {
  const hub = new LoopbackHub();
  const mk = () => new HostRoom({ makeTransport: () => hub.makeTransport(), rng: makeRng(7), timing: FAST });
  const h1 = mk(), h2 = mk();
  await h1.open(); await h2.open();
  assert.equal(h1.net, 'online'); assert.equal(h2.net, 'online');
  assert.notEqual(h1.code, h2.code);
  h1.halt(); h2.halt();
});

test('guest reconnect: after a reload the saved token gets the same seat back, mid-turn', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  let ann = w.makeGuest('Ann', host.code); const bob = w.makeGuest('Bob', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online');
  host.start();
  await until(() => ann.view() && bob.view());
  // play until it is Ann's turn
  await until(() => { const s = host.table.state; if (s.turn === 1) return true; playTurn(host, [bob]); return false; });
  await until(() => ann.view().turn === 1 && ann.view().seq === host.table.state.seq);
  const hand = JSON.stringify(host.table.state.players[1].hand), seq = host.table.state.seq;
  ann.halt(); // the page goes away without saying goodbye
  await until(() => host.seats[1].connected === false, 'the host to notice');
  await until(() => bob.room.seats[1].connected === false, 'the others to be told');
  assert.equal(host.table.state.seq, seq, 'the game waits for Ann');
  ann = w.makeGuest('Ann', w.sessions.Ann.code, w.sessions.Ann.token); // "reload": only what was in storage
  await until(() => ann.status === 'online' && ann.view());
  assert.equal(ann.seat, 1);
  assert.equal(JSON.stringify(ann.view().players[1].hand), hand, 'same seat, same cards');
  assert.equal(ann.view().turn, 1);
  await until(() => bob.room.seats[1].connected === true);
  ann.act(chooseAction(ann.view(), 'sharp', { budgetMs: 0 }));
  await until(() => host.table.state.seq > seq);
  // a wrong token is just a stranger: the game has started, so no seat
  const thief = w.makeGuest('Thief', host.code, 'not-a-real-token');
  await until(() => thief.status === 'ended');
  assert.equal(thief.error, 'started');
  w.stop();
});

test('a silent guest (locked phone) is noticed by the heartbeat and comes back by itself', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  host.start(); await until(() => ann.view());
  // the link dies without any close event: messages just stop arriving in both directions
  const link = ann.transport, realSend = link.send; link.send = () => {};
  const hostT = host.transport, hostSend = hostT.send.bind(hostT); let cut = true;
  hostT.send = (to, msg) => { if (!(cut && host.peers.get(to) === 1)) hostSend(to, msg); };
  await until(() => host.seats[1].connected === false, 'the host heartbeat to give up on Ann');
  await until(() => ann.status === 'reconnecting', 'Ann to notice the silence');
  cut = false; link.send = realSend;
  await until(() => ann.status === 'online' && host.seats[1].connected === true, 'Ann to be back');
  assert.equal(ann.seat, 1);
  w.stop();
});

test('drop on your turn -> everyone sees it; host gives the seat to a bot; it comes back when the player returns', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  let ann = w.makeGuest('Ann', host.code); const bob = w.makeGuest('Bob', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online');
  host.start(); await until(() => ann.view() && bob.view());
  await until(() => { const s = host.table.state; if (s.turn === 1) return true; playTurn(host, [bob]); return false; });
  ann.halt();
  await until(() => bob.room.seats[1].connected === false);
  const waitingFor = bob.view().players[bob.view().turn].name;
  assert.equal(waitingFor, 'Ann'); assert.equal(bob.room.seats[1].auto, false);
  const seq = host.table.state.seq;
  await sleep(60);
  assert.equal(host.table.state.seq, seq, 'nobody plays for Ann until the host says so');
  host.setAuto(1, true);
  await until(() => host.table.state.turn !== 1 || host.table.state.seq > seq, 'the bot to play Ann\'s turn');
  await until(() => bob.room.seats[1].auto === true);
  // Ann cannot be played by two at once: while the bot has the seat her actions are refused (host handed over while she is back)
  ann = w.makeGuest('Ann', w.sessions.Ann.code, w.sessions.Ann.token);
  await until(() => ann.status === 'online' && ann.view());
  assert.equal(host.seats[1].auto, false, 'the seat went back to Ann when she returned');
  await until(() => bob.room.seats[1].auto === false && bob.room.seats[1].connected === true);
  // host can also hand over a connected player's seat, and give it back by hand
  host.setAuto(1, true);
  await until(() => ann.room.seats[1].auto === true);
  await until(() => { const s = host.table.state; if (s.turn === 1 && s.phase === 'play') return false; if (s.phase !== 'play') return true; playTurn(host, [bob]); return host.table.state.turn !== 1; });
  ann.rejected = null;
  ann.transport.send('host', { t: 'act', action: { type: 'play', rank: 1, count: 1 } });
  await until(() => ann.rejected !== null);
  assert.ok(['bot-is-playing', 'not-your-turn'].includes(ann.rejected));
  host.setAuto(1, false);
  await until(() => ann.room.seats[1].auto === false);
  assert.equal(host.table.auto[1], false);
  // setAuto is only for guest seats
  host.setAuto(0, true); assert.equal(host.seats[0].auto, false);
  w.stop();
});

test('a guest who leaves a running game is replaced by a bot for good', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  host.start(); await until(() => ann.view());
  ann.leave();
  await until(() => host.seats[1].auto === true);
  assert.equal(w.sessions.Ann, null);
  host.setAuto(1, false);
  assert.equal(host.seats[1].auto, true, 'nobody is left to give the seat back to');
  await playRound(host, []);
  assert.equal(host.table.state.phase, 'roundEnd');
  w.stop();
});

test('host reload: the saved room comes back with the same code, same cards, and the guests rejoin by themselves', async t => {
  const w = world(t, { n: 4 });
  let host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code), bob = w.makeGuest('Bob', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online');
  host.start(); await until(() => ann.view() && bob.view());
  for (let i = 0; i < 12; i++) { playTurn(host, [ann, bob]); await sleep(5); }
  await until(() => ann.view().seq === host.table.state.seq);
  const code = host.code, stateBefore = JSON.stringify(host.table.state);
  const saved = JSON.parse(JSON.stringify(w.saved));
  assert.equal(JSON.stringify(saved.state), stateBefore, 'the host keeps the game saved locally after every move');
  host.halt(); // the host page is gone: no goodbye
  await until(() => ann.status === 'reconnecting' && bob.status === 'reconnecting', 'guests to notice the host is gone');
  host = w.makeHost(saved); // "reload"
  assert.equal(host.code, code);
  await host.open();
  assert.equal(host.net, 'online');
  assert.equal(JSON.stringify(host.table.state), stateBefore);
  assert.equal(host.started, true);
  await until(() => ann.status === 'online' && bob.status === 'online', 'guests to rejoin');
  assert.equal(ann.seat, 1); assert.equal(bob.seat, 2);
  await until(() => host.seats[1].connected && host.seats[2].connected);
  await playRound(host, [ann, bob]);
  assert.equal(host.table.state.phase, 'roundEnd');
  w.stop();
});

test('host reload in the lobby keeps the lobby and its code', async t => {
  const w = world(t, { n: 3 });
  let host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  const saved = JSON.parse(JSON.stringify(w.saved)), code = host.code;
  host.halt();
  await until(() => ann.status === 'reconnecting');
  host = w.makeHost(saved); await host.open();
  await until(() => ann.status === 'online' && host.seats[1].connected);
  assert.equal(host.code, code); assert.equal(host.started, false); assert.equal(host.seats[1].name, 'Ann');
  host.start(); await until(() => ann.view());
  w.stop();
});

test('a resumed host whose old code is still registered keeps trying until it is free', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const saved = JSON.parse(JSON.stringify(w.saved));
  const again = w.makeHost(saved);
  await again.open(); // the old one is still there
  assert.equal(again.net, 'offline'); assert.equal(again.error, 'code-taken'); assert.equal(again.code, host.code);
  host.halt();
  await until(() => again.net === 'online', 'the retry to succeed');
  w.stop();
});

test('the same seat opened twice: the newer connection wins, the older is told', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  const twin = w.makeGuest('Ann2', host.code, w.sessions.Ann.token);
  await until(() => ann.status === 'ended' && twin.status === 'online');
  assert.equal(ann.error, 'replaced'); assert.equal(twin.seat, 1);
  w.stop();
});

test('a guest dropped by the host heartbeat while still alive is told, reconnects by itself and gets the game again', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  host.start();
  await until(() => ann.view() && ann.view().seq === host.table.state.seq, 'Ann to have the deal');
  // The host decides Ann is gone (her pings were late), although her connection is still open.
  const oldPeer = host.seats[1].peer;
  host.seats[1].seen = 0; host.checkAlive();
  assert.equal(host.seats[1].connected, false); assert.equal(host.peers.has(oldPeer), false);
  // Her next ping is answered with "not-joined", never with a pong...
  await until(() => w.wire.some(x => x.msg.t === 'error' && x.msg.code === 'not-joined'), 'the host to answer the ping with not-joined');
  // ...so she reconnects with her token and is back in the same seat, with the current state.
  await until(() => host.seats[1].connected && host.seats[1].peer !== oldPeer && ann.status === 'online', 'Ann to be seated again');
  assert.equal(ann.seat, 1);
  await playRound(host, [ann]);
  assert.notEqual(host.table.state.phase, 'play', 'the round finished: nobody was left waiting');
  await until(() => ann.view().seq === host.table.state.seq, 'Ann to be up to date (the last state is still on its way when the round ends)');
  assert.equal(ann.status, 'online');
  w.stop();
});

test('a host that was asleep (late heartbeat check) does not drop anyone in that check', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  host.seats[1].seen = Date.now() - 100000; host.lastCheck = Date.now() - 100000; // the host's own timer did not run for a long time
  host.checkAlive();
  assert.equal(host.seats[1].connected, true, 'not dropped right after waking up');
  host.seats[1].seen = 0; host.checkAlive(); // a normal check with a truly silent guest still drops
  assert.equal(host.seats[1].connected, false);
  w.stop();
});

test('lobby: the host can remove a guest (also one who vanished); the seat opens and the guest is told', async t => {
  const w = world(t, { n: 3 });
  const host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code), bob = w.makeGuest('Bob', host.code);
  await until(() => ann.status === 'online' && bob.status === 'online');
  const bobSeat = bob.seat;
  bob.halt(); // Bob closes his tab without saying goodbye
  await until(() => !host.seats[bobSeat].connected, 'Bob to show as away');
  assert.equal(host.roomInfo().seats[bobSeat].kind, 'guest');
  host.kick(bobSeat);
  assert.deepEqual(host.roomInfo().seats[bobSeat], { name: '', kind: 'open', connected: false, auto: false, left: false });
  const cy = w.makeGuest('Cy', host.code);
  await until(() => cy.status === 'online');
  assert.equal(cy.seat, bobSeat, 'the freed seat can be taken');
  // Bob's old ticket no longer works for that seat
  const ghost = w.makeGuest('Bob', host.code, w.sessions.Bob.token);
  await until(() => ghost.status === 'ended'); assert.equal(ghost.error, 'full');
  // removing someone who is connected tells them
  host.kick(ann.seat);
  await until(() => ann.status === 'ended');
  assert.equal(ann.error, 'removed'); assert.equal(w.sessions.Ann, null);
  host.kick(0); assert.equal(host.seats[0].kind, 'host', 'the host seat cannot be removed');
  host.start(); host.kick(cy.seat);
  assert.equal(host.seats[cy.seat].kind, 'guest', 'no removing once the game runs (use the bot hand-over)');
  w.stop();
});

test('online deals use fresh crypto numbers, not the 32-bit seed', async t => {
  const hub = new LoopbackHub();
  const mk = () => new HostRoom({ makeTransport: () => hub.makeTransport(), n: 3, timing: FAST, botDelayMs: 1e9 });
  const a = mk(), b = mk();
  t.after(() => { a.halt(); b.halt(); });
  assert.equal(typeof a.entropy, 'function');
  const e = a.entropy();
  assert.equal(e.length, 261); assert.ok(e.every(x => Number.isInteger(x) && x >= 0 && x < 4294967296));
  // same seed, different deal: the deck does not follow from the seed
  a.rng = () => 0.5; b.rng = () => 0.5;
  a.start(); b.start();
  assert.equal(a.table.state.rng, b.table.state.rng);
  assert.notEqual(JSON.stringify(a.table.state.players.map(p => [p.hand, p.down, p.up])), JSON.stringify(b.table.state.players.map(p => [p.hand, p.down, p.up])));
  assert.equal(typeof a.table.entropy, 'function', 'later rounds too');
});

test('a guest leaves mid-match, the host reloads, the host taps give back: the bot keeps the seat and the game never waits', async t => {
  const w = world(t, { n: 3 });
  let host = w.makeHost(); await host.open();
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  host.start(); await until(() => ann.view());
  ann.leave();
  await until(() => host.seats[1].left === true);
  // everyone is told the seat is gone for good (the Menu shows "Left, bot is playing" and no button)
  assert.deepEqual(host.roomInfo().seats[1], { name: 'Ann', kind: 'guest', connected: false, auto: true, left: true });
  assert.equal(w.saved.seats[1].left, true, 'the left flag is saved');
  assert.equal(w.saved.seats[1].token, null);
  const saved = JSON.parse(JSON.stringify(w.saved));
  host.halt();
  host = w.makeHost(saved); await host.open();
  assert.equal(host.seats[1].left, true); assert.equal(host.seats[1].auto, true); assert.equal(host.table.auto[1], true);
  assert.equal(host.roomInfo().seats[1].left, true);
  host.setAuto(1, false); // the host taps "Give seat back" (or pokes at it from the console)
  assert.equal(host.seats[1].auto, true, 'still the bot: nobody holds a ticket for this seat');
  assert.equal(host.table.auto[1], true);
  await playRound(host, []);
  assert.equal(host.table.state.phase, 'roundEnd', 'the round finished: nobody waited for Ann');
  // a save made by the previous version (no left flag, but a started seat with no ticket) is read the same way
  const older = JSON.parse(JSON.stringify(saved));
  delete older.seats[1].left; older.seats[1].auto = false;
  host.halt();
  const h2 = w.makeHost(older);
  assert.equal(h2.seats[1].left, true); assert.equal(h2.seats[1].auto, true);
  // an ordinary away guest is NOT marked as left
  const w2 = world(t, { n: 3 });
  const hostB = w2.makeHost(); await hostB.open();
  const bob = w2.makeGuest('Bob', hostB.code);
  await until(() => bob.status === 'online');
  hostB.start(); await until(() => bob.view());
  bob.halt();
  await until(() => hostB.seats[1].connected === false);
  hostB.setAuto(1, true);
  const h3 = w2.makeHost(JSON.parse(JSON.stringify(w2.saved)));
  assert.equal(h3.seats[1].left, false); assert.ok(h3.seats[1].token);
  assert.equal(h3.roomInfo().seats[1].left, false);
  w.stop(); w2.stop();
});

test('the host loses the game service (front door shut): nobody is dropped, play goes on, newcomers wait, and it recovers with the same code', async t => {
  const w = world(t, { n: 4 });
  const host = w.makeHost(); await host.open();
  let updates = 0; host.onUpdate = () => { updates++; };
  const ann = w.makeGuest('Ann', host.code);
  await until(() => ann.status === 'online');
  w.hub.setFrontDoor(host.code, false);
  await until(() => host.net === 'offline', 'the host to notice');
  assert.equal(host.error, 'network'); assert.equal(host.roomInfo().net, 'offline');
  assert.ok(updates > 0, 'the screen is told, so the warning shows');
  assert.equal(host.seats[1].connected, true, 'Ann is still connected');
  // a newcomer cannot get in while it is down, and is told why
  const bob = w.makeGuest('Bob', host.code);
  await until(() => bob.status === 'ended');
  assert.equal(bob.error, 'network');
  // the guest who is in stays in, well past the heartbeat limit, and can play
  await sleep(FAST.deadMs * 2);
  assert.equal(ann.status, 'online'); assert.equal(host.seats[1].connected, true);
  host.start(); await until(() => ann.view());
  assert.equal(ann.room.net, 'offline');
  for (let i = 0; i < 8 && host.table.state.phase === 'play'; i++) {
    const seq = host.table.state.seq;
    await until(() => ann.view().seq === host.table.state.seq);
    playTurn(host, [ann]);
    await until(() => host.table.state.seq !== seq || host.table.state.phase !== 'play', 'a move while the service is down');
  }
  assert.equal(host.seats[1].connected, true);
  // Ann's link breaks while it is down: she cannot get back yet...
  const token = w.sessions.Ann.token;
  ann.transport.close(); ann.lost();
  await until(() => host.seats[1].connected === false);
  await sleep(FAST.retryMs * 5);
  assert.equal(ann.status, 'reconnecting');
  // ...and gets her own seat back by herself once the service returns, same code
  const code = host.code;
  w.hub.setFrontDoor(code, true);
  await until(() => host.net === 'online' && host.error === null, 'the host to be back');
  await until(() => ann.status === 'online' && host.seats[1].connected, 'Ann to rejoin');
  assert.equal(host.code, code); assert.equal(ann.seat, 1); assert.equal(w.sessions.Ann.token, token);
  w.stop();
});
