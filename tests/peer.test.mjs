// The real PeerJS transport (js/net/peer.js) against a fake PeerJS library whose
// broker can be cut: when the host loses the broker it must retry with growing
// pauses (never in a tight loop), tell the room, keep the guests who are in,
// and let people join with the same code once the broker is back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRng } from '../js/engine.js';
import { chooseAction } from '../js/bots.js';
import { makePeerTransport, BROKER_BACKOFF_MS, PEER_PREFIX } from '../js/net/peer.js';
import { HostRoom } from '../js/net/host.js';
import { GuestClient } from '../js/net/guest.js';
import { makeFakePeerNet } from './fake-peer.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what = 'condition', ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(2); }
}
const FAST = { pingMs: 30, deadMs: 250, checkMs: 30, retryMs: 20, helloMs: 300 };
function useNet() { const net = makeFakePeerNet(); globalThis.window = { Peer: net.Peer }; return net; }

test('the pauses between broker retries grow and are never short', () => {
  assert.deepEqual(BROKER_BACKOFF_MS, [1000, 2000, 4000, 8000, 15000]);
  for (let i = 1; i < BROKER_BACKOFF_MS.length; i++) assert.ok(BROKER_BACKOFF_MS[i] > BROKER_BACKOFF_MS[i - 1]);
});

test('host transport: broker lost -> one "offline", retries follow the backoff list with one try pending, "online" when it is back', async () => {
  const net = useNet();
  const t = makePeerTransport({ backoffMs: [40, 80, 160] });
  const status = [], down = [];
  t.onStatus(s => status.push(s)); t.onDown(() => down.push(1));
  await t.connect({ role: 'host', code: 'ABCD' });
  assert.ok(net.peers.has(PEER_PREFIX + 'ABCD'));
  assert.deepEqual(status, []);
  const t0 = Date.now();
  net.cut();
  assert.deepEqual(status, ['offline'], 'told at once, and only once');
  await sleep(20);
  assert.equal(net.reconnects, 0, 'no retry before the first pause is over');
  await sleep(600);
  // pauses 40, 80, 160, 160, 160...: in ~620 ms that is at most 5 tries (a tight loop would make hundreds)
  const tries = net.reconnects;
  assert.ok(tries >= 3 && tries <= 5, `${tries} retries in ${Date.now() - t0} ms`);
  assert.deepEqual(status, ['offline'], 'failed retries do not repeat the warning');
  assert.deepEqual(down, [], 'losing the broker is not the end of the transport');
  net.restore();
  await until(() => status.length === 2, 'the broker to be back');
  assert.deepEqual(status, ['offline', 'online']);
  assert.ok(net.peers.has(PEER_PREFIX + 'ABCD'), 'registered again under the same code');
  const after = net.reconnects;
  await sleep(250);
  assert.equal(net.reconnects, after, 'no more retries once it is back');
  // a second outage starts again from the short pause
  net.cut();
  await sleep(130);
  assert.ok(net.reconnects - after >= 1 && net.reconnects - after <= 2);
  // close() cancels the pending retry
  const atClose = net.reconnects;
  t.close();
  await sleep(400);
  assert.equal(net.reconnects, atClose, 'nothing is retried after close()');
  assert.deepEqual(status, ['offline', 'online', 'offline']);
});

test('guest transport: does not chase the broker (its link to the host is direct) and never dials the host twice', async () => {
  const net = useNet();
  const h = makePeerTransport({ backoffMs: [30] }), g = makePeerTransport({ backoffMs: [30] });
  const got = [], joins = [];
  h.onMessage((id, m) => got.push(m)); h.onPeerJoin(id => joins.push(id));
  await h.connect({ role: 'host', code: 'WXYZ' });
  await g.connect({ role: 'guest', code: 'WXYZ' });
  await until(() => joins.length === 1);
  const gs = []; g.onStatus(s => gs.push(s));
  net.cut();
  await sleep(150);
  const hostTries = net.reconnects;
  assert.ok(hostTries >= 2, 'only the host retries');
  assert.deepEqual(gs, []);
  g.send('host', { hi: 1 });
  await until(() => got.length === 1, 'a message over the direct link while the broker is down');
  net.restore();
  await sleep(120);
  assert.equal(joins.length, 1, 'no second connection from the guest');
  // wrong code and broker-down are told apart for a new guest
  const lost = makePeerTransport();
  await assert.rejects(lost.connect({ role: 'guest', code: 'QQQQ' }), e => e.code === 'no-room');
  net.cut();
  const cut = makePeerTransport();
  await assert.rejects(cut.connect({ role: 'guest', code: 'WXYZ' }), e => e.code === 'network');
  h.close(); g.close();
});

test('a whole room over the PeerJS transport: broker cut mid-game -> warning, connected guests keep playing, retries bounded; after recovery a new guest joins and a dropped one rejoins with the same code', async t => {
  const net = useNet();
  const mk = () => makePeerTransport({ backoffMs: [50, 100, 200] });
  let updates = 0;
  const host = new HostRoom({ makeTransport: mk, name: 'Hana', n: 4, level: 'sharp', timing: FAST, rng: makeRng(7), botDelayMs: 0, botBudgetMs: 0, onUpdate: () => { updates++; } });
  const sessions = {};
  const guest = name => new GuestClient({ makeTransport: mk, code: host.code, name, timing: FAST, saveSession: s => { sessions[name] = s; } }).start();
  const all = [host];
  t.after(() => { for (const x of all) x.halt(); });
  await host.open();
  assert.equal(host.net, 'online');
  const code = host.code;
  const ann = guest('Ann'); all.push(ann);
  await until(() => ann.status === 'online' && ann.room, 'Ann in the lobby');

  // ---- the broker goes away in the lobby ----
  net.cut();
  await until(() => host.net === 'offline', 'the host to know');
  assert.equal(host.error, 'network'); assert.equal(host.roomInfo().net, 'offline');
  assert.equal(host.seats[1].connected, true, 'Ann was not dropped');
  const bob = guest('Bob'); all.push(bob);
  await until(() => bob.status === 'ended', 'Bob to be told');
  assert.equal(bob.error, 'network');
  // start and play while it is down: host and Ann take turns over the direct link
  host.start();
  await until(() => ann.view(), 'Ann to get her cards');
  const dials0 = net.reconnects, t0 = Date.now();
  let annMoves = 0;
  for (let i = 0; i < 400 && annMoves < 3 && host.table.state.phase === 'play'; i++) {
    const s = host.table.state;
    if (s.turn === 0) host.act(chooseAction(host.view(), 'sharp', { budgetMs: 0 }));
    else if (s.turn === 1 && ann.view() && ann.view().seq === s.seq) { const seq = s.seq; ann.act(chooseAction(ann.view(), 'sharp', { budgetMs: 0 })); await until(() => host.table.state.seq !== seq, 'the host to apply Ann\'s move'); annMoves++; }
    else await sleep(2);
  }
  assert.ok(annMoves >= 1, 'Ann played while the broker was down');
  await sleep(FAST.deadMs * 2);
  assert.equal(ann.status, 'online'); assert.equal(host.seats[1].connected, true, 'still connected well past the heartbeat limit');
  assert.equal(host.net, 'offline');
  const tries = net.reconnects - dials0, ms = Date.now() - t0;
  assert.ok(tries <= Math.ceil(ms / 200) + 3, `${tries} broker retries in ${ms} ms is too many`);

  // ---- it comes back: same code, the warning clears, a rejoin works ----
  const before = updates;
  net.restore();
  await until(() => host.net === 'online', 'the host to be online again');
  assert.equal(host.error, null); assert.equal(host.code, code); assert.ok(updates > before);
  assert.equal(host.seats[1].connected, true);
  const token = sessions.Ann.token;
  ann.transport.close(); ann.lost(); // Ann's own link breaks (screen lock): she finds the room again by its code
  await until(() => ann.status === 'online' && host.seats[1].connected && ann.view() && ann.view().seq === host.table.state.seq, 'Ann to rejoin');
  assert.equal(ann.seat, 1); assert.equal(sessions.Ann.token, token);
});

test('a new guest can join with the same code after the broker recovers (lobby)', async t => {
  const net = useNet();
  const mk = () => makePeerTransport({ backoffMs: [40, 80] });
  const host = new HostRoom({ makeTransport: mk, name: 'Hana', n: 3, timing: FAST, rng: makeRng(3), botDelayMs: 0, botBudgetMs: 0 });
  const all = [host];
  t.after(() => { for (const x of all) x.halt(); });
  await host.open();
  net.cut();
  await until(() => host.net === 'offline');
  const early = new GuestClient({ makeTransport: mk, code: host.code, name: 'Cy', timing: FAST }).start(); all.push(early);
  await until(() => early.status === 'ended');
  net.restore();
  await until(() => host.net === 'online');
  const cy = new GuestClient({ makeTransport: mk, code: host.code, name: 'Cy', timing: FAST }).start(); all.push(cy);
  await until(() => cy.status === 'online' && host.seats[1].connected, 'Cy to join after the recovery');
  assert.equal(host.seats[1].name, 'Cy');
  host.start(); await until(() => cy.view());
  assert.equal(cy.room.net, 'online');
});
