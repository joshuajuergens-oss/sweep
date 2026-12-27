// Online play end to end: a host and two guests, each in its OWN browser
// context (own storage, like three devices), wired by the loopback transport
// whose hub lives in this test process. Covers: code + link, lobby, a full
// round played by tapping, hidden info on the wire, guest reload mid-turn,
// drop -> bot hand-off -> return, host reload, errors, past matches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { root, loadPlaywright, startServer, getBrowser, closeBrowsers, watchErrors, layoutProblems, domTurn, waitFor, makeBridge, sleep } from './helpers.mjs';
import { assertViewShape } from '../tests/helpers.mjs';

const pw = loadPlaywright();
const shots = path.join(root, 'e2e/shots'); mkdirSync(shots, { recursive: true });
const TIMING = { pingMs: 300, deadMs: 1500, checkMs: 300, retryMs: 300, helloMs: 2000 };
let srv;
test.before(async () => { srv = await startServer(); });
test.after(async () => { await closeBrowsers(); srv.stop(); });

const overlayText = page => page.locator('#box').innerText();
const overlayOpen = page => page.evaluate(() => document.getElementById('ov').classList.contains('show'));
const view = page => page.evaluate(() => window.__test.view());
const info = page => page.evaluate(() => window.__test.info());
// The deal is random, so a round could end by chance before a step that needs the game to be in
// play. While this guard is on, nobody can go out: before every move (a tap, a guest's message or
// a bot) anyone holding fewer than 6 cards (or fewer than 2 in hand) is handed three more. One move puts down at most four
// cards, so the round cannot end. Runs inside the host page, in the same step as the move itself.
const holdRound = (host, on) => host.evaluate(on => {
  const t = window.__test.session().room.table;
  if (!t.__plain) t.__plain = { act: t.act.bind(t), stepBot: t.stepBot.bind(t) };
  const topUp = () => {
    for (const p of t.state.players) {
      const left = p.hand.length + p.up.filter(Boolean).length + p.down.filter(Boolean).length;
      if (left < 6 || p.hand.length < 2) p.hand.push({ r: 13, s: 0 }, { r: 12, s: 1 }, { r: 11, s: 2 });
    }
  };
  t.act = on ? (seat, a) => { topUp(); return t.__plain.act(seat, a); } : t.__plain.act;
  t.stepBot = on ? level => { topUp(); return t.__plain.stepBot(level); } : t.__plain.stepBot;
}, on);

async function device(bridge, errors, label, kind, deviceName) {
  const browser = await getBrowser(pw, kind);
  const ctx = await browser.newContext({ ...pw.devices[deviceName] });
  await bridge.attach(ctx, label);
  await ctx.addInitScript(t => { window.__sweepTiming = t; }, TIMING);
  const open = async url => { const page = await ctx.newPage(); watchErrors(page, errors, label); await page.goto(url); return page; };
  return { ctx, open, label };
}
// Every state message a guest context ever received must be a clean view for that guest's seat.
function checkInbox(bridge, label, seat, n) {
  const states = bridge.inbox[label].filter(m => m && m.t === 'state' && m.view);
  for (const m of states) { assert.equal(m.seat, seat); assertViewShape(JSON.parse(JSON.stringify(m.view)), seat, n); }
  for (const m of bridge.inbox[label]) assert.ok(['welcome', 'state', 'pong', 'error', 'bye'].includes(m.t), 'unexpected message type ' + m.t);
  return states.length;
}

const SETUPS = [
  { name: 'host iPad Pro 11 landscape, guests iPhone 15 + iPad Pro 11 (all webkit)', host: ['webkit', 'iPad Pro 11 landscape'], g1: ['webkit', 'iPhone 15'], g2: ['webkit', 'iPad Pro 11'] },
  { name: 'host iPhone 15 (webkit), guests Pixel 7 (chromium) + iPad Pro 11 landscape (webkit)', host: ['webkit', 'iPhone 15'], g1: ['chromium', 'Pixel 7'], g2: ['webkit', 'iPad Pro 11 landscape'] },
];

for (const setup of SETUPS) {
  test(`online over loopback: ${setup.name}`, async () => {
    const bridge = makeBridge(), errors = [];
    const tag = setup.host[1].replace(/\W+/g, '-');
    const H = await device(bridge, errors, 'host', ...setup.host);
    const A = await device(bridge, errors, 'ann', ...setup.g1);
    const B = await device(bridge, errors, 'bob', ...setup.g2);

    // ---- host creates a game: gets a code and a share link ----
    let host = await H.open(srv.base + '?transport=loopback');
    await host.locator('#pname').fill('Hana');
    await host.locator('[data-seg="mode"] [data-v="host"]').click();
    await host.locator('[data-seg="n"] [data-v="4"]').click();
    await host.locator('[data-seg="level"] [data-v="sharp"]').click();
    await host.locator('#hostgo').click();
    await host.locator('#roomcode').waitFor();
    const code = (await host.locator('#roomcode').textContent()).trim();
    assert.match(code, /^[A-HJKMNP-Z]{4}$/);
    const link = await host.locator('#sharelink').inputValue();
    assert.ok(link.includes('room=' + code), link);
    assert.match(await overlayText(host), /Hana \(you\)[\s\S]*Host/);

    // ---- guest 1 opens the link, guest 2 types the code ----
    let ann = await A.open(link);
    await ann.locator('#joincode').waitFor();
    assert.equal(await ann.locator('#joincode').inputValue(), code, 'the link fills in the code');
    await ann.locator('#pname').fill('Ann');
    await ann.locator('#joingo').click();
    let bob = await B.open(srv.base + '?transport=loopback');
    await bob.locator('#pname').fill('Bob');
    await bob.locator('[data-seg="mode"] [data-v="join"]').click();
    await bob.locator('#joincode').fill(code.toLowerCase());
    await bob.locator('#joingo').click();
    for (const p of [host, ann, bob]) await waitFor(async () => /Ann/.test(await overlayText(p)) && /Bob/.test(await overlayText(p)), 'everyone in the lobby');
    assert.match(await overlayText(ann), /Waiting for the host to start/);
    assert.match(await overlayText(host), /1 open seat/);
    assert.equal(await ann.locator('#startgame').count(), 0, 'only the host can start');
    await host.screenshot({ path: path.join(shots, `online-${tag}-lobby-host.png`) });
    await ann.screenshot({ path: path.join(shots, `online-${tag}-lobby-guest.png`) });

    // ---- host starts; the empty seat is a bot ----
    await host.locator('#startgame').click();
    for (const p of [host, ann, bob]) { await p.locator('#hand .card').first().waitFor(); assert.equal(await overlayOpen(p), false); }
    await holdRound(host, true);
    await host.evaluate(() => window.__test.setDelay(60));
    const hi = await info(host);
    assert.deepEqual(hi.room.seats.map(s => s.kind), ['host', 'guest', 'guest', 'bot']);
    assert.equal((await view(ann)).seat, 1); assert.equal((await view(bob)).seat, 2);
    for (const p of [host, ann, bob]) { assert.deepEqual(await layoutProblems(p), [], 'layout at the start'); assert.match(await p.locator('#rd').textContent(), new RegExp(code)); }
    // each device shows the OTHER three, starting with the player after you
    assert.deepEqual(await ann.locator('#opp .seat .nmt').evaluateAll(els => els.map(e => e.textContent)), ['Bob', hi.room.seats[3].name, 'Hana']);
    // guests hold no game state at all: no table object, nothing hidden in storage
    assert.equal(await ann.evaluate(() => window.__test.S()), null);
    const annStore = await ann.evaluate(() => JSON.stringify(Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]))));
    assert.ok(!/"hand"|"down"|"rng"/.test(annStore), 'a guest stores only its seat ticket');

    // ---- play by tapping, on all three devices, until it is Ann's turn after a while ----
    const pages = () => [host, ann, bob];
    const phase = () => host.evaluate(() => window.__test.S().phase);
    let moves = 0;
    const tapSome = async stop => {
      for (let i = 0; i < 600; i++) {
        if (await stop()) return;
        let did = false;
        for (const p of pages()) { const a = await domTurn(p); if (a) { did = true; moves++; } }
        if (!did) await sleep(40);
      }
      throw new Error('tapSome ran too long');
    };
    // "their turn" = a fresh turn: not in the middle of adding cards to a card they just flipped
    // (then the rule line reads "You flipped a 7..." and not "Your turn").
    const freshTurn = seat => host.evaluate(seat => { const s = window.__test.S(); return s.turn === seat && !s.follow; }, seat);
    const turnIs = seat => async () => (await phase()) !== 'play' || ((await freshTurn(seat)) && moves >= 6);
    await tapSome(turnIs(1));
    assert.equal(await phase(), 'play', 'still in the first round');

    // ---- guest reloads in the middle of its own turn and gets its seat back ----
    await waitFor(async () => (await view(ann)).turn === 1, 'Ann to see her turn');
    const handBefore = JSON.stringify((await view(ann)).players[1].hand);
    assert.match(await ann.locator('#rule').innerText(), /Your turn/);
    await ann.reload();
    await ann.locator('#hand .card').first().waitFor();
    await waitFor(async () => { const v = await view(ann); return v && v.seat === 1 && v.turn === 1; }, 'Ann back in her seat');
    assert.equal(JSON.stringify((await view(ann)).players[1].hand), handBefore, 'same cards after the reload');
    assert.equal(await overlayOpen(ann), false);
    assert.match(await ann.locator('#rule').innerText(), /Your turn/);
    assert.ok(await domTurn(ann), 'Ann plays her turn after the reload');
    moves++;

    // ---- Bob drops on his turn: "Waiting for Bob", the host hands the seat to a bot, Bob comes back ----
    await tapSome(async () => (await phase()) !== 'play' || freshTurn(2));
    assert.equal(await phase(), 'play');
    await bob.close();
    await waitFor(async () => /Waiting for\s+Bob/.test(await host.locator('#netbar').innerText()), 'host to show Waiting for Bob');
    await waitFor(async () => /Waiting for\s+Bob/.test(await ann.locator('#netbar').innerText()), 'Ann to show Waiting for Bob');
    assert.match(await host.locator('#opp').innerText(), /away/);
    assert.equal(await ann.locator('#netbar button').count(), 0, 'only the host gets the hand-over button');
    await host.screenshot({ path: path.join(shots, `online-${tag}-waiting.png`) });
    assert.deepEqual(await layoutProblems(host), []);
    const seqStuck = await host.evaluate(() => window.__test.S().seq);
    await host.locator('#netbar button').click(); // "Let a bot play for Bob"
    await waitFor(async () => (await host.evaluate(() => window.__test.S().seq)) > seqStuck, 'the bot to play for Bob');
    await waitFor(async () => (await info(ann)).room.seats[2].auto === true, 'Ann to see the bot in Bob\'s seat');
    assert.match(await ann.locator('#opp').innerText(), /Bob\s*bot/);
    // the room panel (Menu) shows who is connected
    await host.locator('#menu').click();
    assert.match(await overlayText(host), /Ann[\s\S]*Online[\s\S]*Bob[\s\S]*Away, bot is playing/);
    await host.locator('#resume').click();
    bob = await B.open(srv.base + '?transport=loopback'); // same device, storage intact: goes straight back in
    await bob.locator('#hand .card').first().waitFor();
    await waitFor(async () => { const i = await info(host); return i.room.seats[2].connected && !i.room.seats[2].auto; }, 'Bob to have his seat back');
    assert.equal((await view(bob)).seat, 2);
    // host can also hand over and give back by hand from the Menu
    await host.locator('#menu').click();
    await host.locator('.seats button[data-seat="1"][data-auto="1"]').click();
    await waitFor(async () => (await info(ann)).room.seats[1].auto === true, 'Ann handed to a bot');
    await waitFor(async () => /A bot is playing for you/.test(await ann.locator('#netbar').innerText()), 'Ann to be told');
    await host.locator('.seats button[data-seat="1"][data-auto="0"]').click();
    await waitFor(async () => (await info(ann)).room.seats[1].auto === false, 'Ann has her seat back');
    await host.locator('#resume').click();

    // ---- the host reloads: same code, same game, guests reconnect by themselves ----
    assert.equal(await phase(), 'play');
    {
      const stateBefore = await host.evaluate(() => { const s = window.__test.S(); return JSON.stringify([s.round, s.players.map(p => [p.name, p.score])]); });
      await host.reload();
      await host.locator('#hand .card').first().waitFor();
      await waitFor(async () => { const i = await info(host); return i && i.status === 'online' && i.room.seats[1].connected && i.room.seats[2].connected; }, 'guests to reconnect to the reloaded host', 20000);
      assert.equal((await info(host)).code, code);
      assert.equal(await host.evaluate(() => { const s = window.__test.S(); return JSON.stringify([s.round, s.players.map(p => [p.name, p.score])]); }), stateBefore);
      await holdRound(host, true); // the table is a new object after the reload
      await host.evaluate(() => window.__test.setDelay(60));
      for (const p of [ann, bob]) await waitFor(async () => !(await overlayOpen(p)), 'guest screens to clear');
      assert.equal(await phase(), 'play');
    }
    await holdRound(host, false); // from here on the round may end

    // ---- finish the round by tapping ----
    await tapSome(async () => (await phase()) !== 'play');
    assert.ok(moves >= 20, `only ${moves} tapped moves`);
    for (const p of pages()) await waitFor(async () => /went out/.test(await overlayText(p)), 'round-end screen everywhere');
    const scores = await host.evaluate(() => window.__test.S().players.map(p => p.score));
    for (const p of [ann, bob]) assert.deepEqual((await view(p)).players.map(x => x.score), scores, 'same scores on every device');
    assert.match(await overlayText(ann), /Waiting for the host to start the next round/);
    assert.equal(await ann.locator('#nextr').count(), 0);
    await ann.screenshot({ path: path.join(shots, `online-${tag}-roundend-guest.png`) });
    await host.evaluate(() => window.__test.setDelay(1e9)); // bots hold still while the screens are measured
    await host.locator('#nextr').click();
    for (const p of pages()) { await waitFor(async () => !(await overlayOpen(p)), 'next round to start'); assert.equal((await view(p)).round, 2); }
    for (const p of pages()) await waitFor(async () => (await view(p)).seq === (await host.evaluate(() => window.__test.S().seq)), 'everyone to have the same move');
    for (const p of pages()) assert.deepEqual(await layoutProblems(p), [], 'layout in round 2');
    await host.screenshot({ path: path.join(shots, `online-${tag}-round2-host.png`) });
    await ann.screenshot({ path: path.join(shots, `online-${tag}-round2-guest.png`) });

    // ---- hidden information: everything that ever reached the guests ----
    const nA = checkInbox(bridge, 'ann', 1, 4), nB = checkInbox(bridge, 'bob', 2, 4);
    assert.ok(nA > 40 && nB > 40, `guests received ${nA} and ${nB} state messages`);
    // and what a guest can dig out of its own page (devtools): only its own view
    const dump = await ann.evaluate(() => { const c = window.__test.session().client; return JSON.stringify({ view: c.viewData, room: c.room }); });
    assertViewShape(JSON.parse(dump).view, 1, 4);
    assert.ok(!dump.includes('token'));
    const truth = await host.evaluate(() => window.__test.S());
    assert.deepEqual(JSON.parse(dump).view.players[1].hand.length, truth.players[1].hand.length);

    // ---- a cheating guest: moves out of turn or with cards it does not have are refused by the host ----
    const cheat = await bob.evaluate(async () => {
      const s = window.__test.session(), v = s.view();
      const before = v.seq;
      s.client.transport.send('host', { t: 'act', action: { type: 'play', rank: 10, count: 4 } });
      s.client.transport.send('host', { t: 'act', seat: v.turn, action: { type: 'pickup', rank: 13 } });
      await new Promise(r => setTimeout(r, 400));
      return { before, after: s.view().seq, rejected: s.client.rejected, myTurn: v.turn === v.seat };
    });
    if (!cheat.myTurn) assert.ok(cheat.rejected, 'the host refused it');

    // ---- rest of the match fast (bots play every seat on the host), then Past matches on every device ----
    await host.evaluate(async () => {
      window.__test.lv = ['sharp', 'sharp', 'sharp', 'sharp'];
      let i = 0;
      while (window.__test.S().phase !== 'matchEnd' && i++ < 40000) {
        if (window.__test.S().phase === 'roundEnd') window.__test.next(); else window.__test.step();
        if (i % 25 === 0) await new Promise(r => setTimeout(r, 0));
      }
    });
    for (const p of pages()) await waitFor(async () => /Play again\?|Waiting for the host to start a new match/.test(await overlayText(p)), 'match end everywhere', 30000);
    for (const [p, who] of [[host, 'Hana'], [ann, 'Ann'], [bob, 'Bob']]) {
      const h = await p.evaluate(() => JSON.parse(localStorage.getItem('sweep-game-v1-hist') || '[]'));
      assert.equal(h.length, 1, who + ' has the match in Past matches');
      assert.equal(h[0].online, true); assert.equal(h[0].player, who); assert.equal(h[0].players, 4); assert.equal(h[0].room, code);
      assert.equal(h[0].myRoundPts.length, 10);
    }
    assert.match(await overlayText(ann), /Waiting for the host to start a new match/);
    // host plays again in the same room; then closes it and the guests are told
    await host.locator('#again').click();
    for (const p of pages()) await waitFor(async () => { const v = await view(p); return v.round === 1 && v.phase === 'play' && !(await overlayOpen(p)); }, 'new match');
    await host.locator('#menu').click();
    await host.locator('#leave').click(); // asks once more
    assert.match(await host.locator('#leave').textContent(), /Tap again/);
    await host.locator('#leave').click();
    for (const p of [ann, bob]) await waitFor(async () => /Game closed/.test(await overlayText(p)), 'guests told the game closed');
    await ann.locator('#endok').click();
    await ann.locator('#joincode').waitFor();
    assert.ok(!ann.url().includes('room='), 'the link is cleared after leaving');
    assert.equal(await host.evaluate(() => localStorage.getItem('sweep-online-host-v1')), null);
    assert.deepEqual(errors, []);
    for (const d of [H, A, B]) await d.ctx.close();
  });
}

test('online errors are clear: wrong code, room full, already started; leaving the lobby frees the seat (iPhone 15)', async () => {
  const bridge = makeBridge(), errors = [];
  const H = await device(bridge, errors, 'host', 'webkit', 'iPad Pro 11');
  const host = await H.open(srv.base + '?transport=loopback');
  await host.locator('[data-seg="mode"] [data-v="host"]').click();
  await host.locator('[data-seg="n"] [data-v="3"]').click();
  await host.locator('#hostgo').click();
  await host.locator('#roomcode').waitFor();
  const code = (await host.locator('#roomcode').textContent()).trim();
  const wrong = code === 'QQQQ' ? 'ZZZZ' : 'QQQQ';
  const guest = async (label, name, c) => {
    const d = await device(bridge, errors, label, 'webkit', 'iPhone 15');
    const p = await d.open(srv.base + '?transport=loopback&room=' + c);
    await p.locator('#pname').fill(name);
    await p.locator('#joingo').click();
    return { d, p };
  };
  const lost = await guest('lost', 'Lost', wrong);
  await waitFor(async () => /No game found/.test(await overlayText(lost.p)), 'wrong-code message');
  assert.match(await overlayText(lost.p), new RegExp(wrong));
  assert.deepEqual(await lost.p.evaluate(() => { const b = document.getElementById('box').getBoundingClientRect(); return b.right <= innerWidth && b.left >= 0; }), true);
  await lost.p.screenshot({ path: path.join(shots, 'online-error-wrong-code.png') });
  await lost.p.locator('#endok').click();
  await lost.p.locator('#joincode').waitFor(); // back on the join screen
  const a = await guest('a', 'Ann', code), b = await guest('b', 'Bob', code);
  await waitFor(async () => /Ann/.test(await overlayText(host)) && /Bob/.test(await overlayText(host)), 'two guests in');
  const c = await guest('c', 'Cy', code);
  await waitFor(async () => /That game is full/.test(await overlayText(c.p)), 'room-full message');
  await b.p.locator('#leave').click(); // Bob leaves the lobby
  await waitFor(async () => /1 open seat/.test(await overlayText(host)), 'the seat to open again');
  await c.p.locator('#endok').click();
  await c.p.locator('#joingo').click();
  await waitFor(async () => /Cy/.test(await overlayText(host)), 'Cy to get the free seat');
  await host.locator('#startgame').click();
  await a.p.locator('#hand .card').first().waitFor();
  const late = await guest('late', 'Late', code);
  await waitFor(async () => /Game already started/.test(await overlayText(late.p)), 'already-started message');
  // the host goes away for good: guests see they are reconnecting and can leave
  await host.close();
  await waitFor(async () => /Reconnecting/.test(await overlayText(a.p)), 'guest to show it lost the host');
  await waitFor(async () => /Still can't reach the host/.test(await overlayText(a.p)), 'the longer host-gone message', 20000);
  await a.p.locator('#leave').click();
  await a.p.locator('#joincode').waitFor();
  assert.equal(await a.p.evaluate(() => localStorage.getItem('sweep-online-guest-v1')), null);
  assert.deepEqual(errors, []);
  for (const x of [H, lost.d, a.d, b.d, c.d, late.d]) await x.ctx.close();
});

test('lobby Remove, Menu stays put while the game moves, and a guest dropped by the heartbeat comes back (host on iPhone 15)', async () => {
  const bridge = makeBridge(), errors = [];
  const H = await device(bridge, errors, 'host', 'webkit', 'iPhone 15');
  const host = await H.open(srv.base + '?transport=loopback');
  await host.locator('#pname').fill('Hana');
  await host.locator('[data-seg="mode"] [data-v="host"]').click();
  await host.locator('[data-seg="n"] [data-v="4"]').click();
  await host.locator('#hostgo').click();
  await host.locator('#roomcode').waitFor();
  const code = (await host.locator('#roomcode').textContent()).trim();
  const guest = async (label, name, kind = 'webkit', dev = 'iPhone 15') => {
    const d = await device(bridge, errors, label, kind, dev);
    const p = await d.open(srv.base + '?transport=loopback&room=' + code);
    await p.locator('#pname').fill(name);
    await p.locator('#joingo').click();
    return { d, p };
  };
  const mark = (page, sel) => page.evaluate(s => { document.querySelector(s).__mark = 1; }, sel);
  const marked = (page, sel) => page.evaluate(s => { const e = document.querySelector(s); return !!e && e.__mark === 1; }, sel);

  // ---- lobby: only the list of seats is redrawn when people come and go ----
  const ann = await guest('ann', 'Ann', 'chromium', 'Pixel 7');
  await waitFor(async () => /Ann/.test(await overlayText(host)), 'Ann in the lobby');
  await mark(host, '#startgame'); await mark(host, '#copylink');
  const bob = await guest('bob', 'Bob');
  await waitFor(async () => /Bob/.test(await overlayText(host)), 'Bob in the lobby');
  assert.ok(await marked(host, '#startgame') && await marked(host, '#copylink'), 'the lobby buttons were not rebuilt when Bob joined');
  assert.equal(await ann.p.locator('[data-kick]').count(), 0, 'guests get no Remove buttons');
  // Bob closes his tab without leaving: he shows as away and the host can free the seat
  await bob.d.ctx.close();
  await waitFor(async () => /Bob[\s\S]*Away/.test(await overlayText(host)), 'Bob to show as away in the lobby');
  await host.screenshot({ path: path.join(shots, 'online-lobby-remove.png') });
  await host.locator('[data-kick="2"]').click();
  await waitFor(async () => /2 open seats/.test(await overlayText(host)) && !/Bob/.test(await overlayText(host)), 'Bob\'s seat to be free');
  await waitFor(async () => /2 open seats/.test(await overlayText(ann.p)), 'Ann to see the free seat');
  // removing someone who is still there tells them
  const cy = await guest('cy', 'Cy');
  await waitFor(async () => /Cy/.test(await overlayText(host)), 'Cy in the lobby');
  await host.locator('[data-kick="2"]').click();
  await waitFor(async () => /Removed from the game/.test(await overlayText(cy.p)), 'Cy to be told');
  assert.equal(await cy.p.evaluate(() => localStorage.getItem('sweep-online-guest-v1')), null);
  await cy.d.ctx.close();

  // ---- the Menu during play: bots and players keep moving underneath, the Menu is not rebuilt ----
  await host.locator('#startgame').click();
  for (const p of [host, ann.p]) await p.locator('#hand .card').first().waitFor();
  await host.evaluate(() => window.__test.setDelay(1e9));
  const menuCheck = async (page, who) => {
    await page.locator('#menu').click();
    await page.locator('#box details summary').click();
    await page.locator('#leave').click(); // first tap only arms it
    assert.match(await page.locator('#leave').textContent(), /Tap again/);
    await mark(page, '#leave'); await mark(page, '#resume'); await mark(page, '#live table');
    const seq0 = (await view(page)).seq;
    await host.evaluate(() => { for (let i = 0; i < 12 && window.__test.S().phase === 'play'; i++) window.__test.step(); });
    await waitFor(async () => (await view(page)).seq > seq0, who + ' to get the moves');
    await sleep(300);
    assert.match(await page.locator('#leave').textContent(), /Tap again/, who + ': the leave button is still armed after the moves');
    assert.ok(await marked(page, '#leave') && await marked(page, '#resume'), who + ': Menu buttons were not rebuilt');
    assert.ok(await marked(page, '#live table'), who + ': even the seat list is left alone while nothing in it changed');
    assert.equal(await page.evaluate(() => document.querySelector('#box details').open), true, who + ': How to play stays open');
  };
  await menuCheck(host, 'host');
  // ...but it does update when something in it changes: the host hands Ann's seat to a bot and back
  await host.locator('.seats button[data-seat="1"][data-auto="1"]').click();
  await waitFor(async () => /Ann[\s\S]*Bot is playing/.test(await overlayText(host)), 'the Menu to show the bot in Ann\'s seat');
  assert.match(await host.locator('#leave').textContent(), /Tap again/, 'still armed after the seat list changed');
  await host.locator('.seats button[data-seat="1"][data-auto="0"]').click();
  await waitFor(async () => /Ann[\s\S]*Online/.test(await overlayText(host)) && !/Bot is playing/.test(await overlayText(host)), 'Ann to have her seat back');
  await host.locator('#resume').click();
  if ((await host.evaluate(() => window.__test.S().phase)) === 'roundEnd') await host.locator('#nextr').click();
  await waitFor(async () => !(await overlayOpen(ann.p)), 'Ann back at the table');
  await menuCheck(ann.p, 'guest');
  await ann.p.locator('#resume').click();
  if ((await host.evaluate(() => window.__test.S().phase)) === 'roundEnd') await host.locator('#nextr').click();
  await waitFor(async () => !(await overlayOpen(ann.p)) && !(await overlayOpen(host)), 'both at the table');

  // ---- the host's heartbeat check drops Ann although her page is alive: she must notice and come back ----
  const peerBefore = await host.evaluate(() => { const r = window.__test.session().room; const p = r.seats[1].peer; r.seats[1].seen = 0; r.checkAlive(); return p; });
  assert.equal(await host.evaluate(() => window.__test.info().room.seats[1].connected), false, 'the host counts Ann as away');
  await waitFor(async () => host.evaluate(p => { const s = window.__test.session().room.seats[1]; return s.connected && s.peer !== p; }, peerBefore), 'Ann to reconnect by herself', 15000);
  await host.evaluate(() => { const s = window.__test.S(); if (s.phase === 'play') window.__test.step(); });
  await waitFor(async () => (await view(ann.p)).seq === (await host.evaluate(() => window.__test.S().seq)) && (await info(ann.p)).status === 'online', 'Ann to be up to date again');
  assert.equal(await overlayOpen(ann.p), false);
  // and the game goes on: play until Ann has taken a turn by tapping
  await host.evaluate(() => window.__test.setDelay(40));
  let annMoves = 0;
  for (let i = 0; i < 400 && annMoves < 1; i++) {
    if ((await host.evaluate(() => window.__test.S().phase)) !== 'play') await host.locator('#nextr').click();
    if (await domTurn(ann.p)) annMoves++;
    else if (!(await domTurn(host))) await sleep(40);
  }
  assert.equal(annMoves, 1, 'Ann played a turn after being dropped and coming back');
  checkInbox(bridge, 'ann', 1, 4);
  assert.deepEqual(errors, []);
  for (const x of [H, ann.d]) await x.ctx.close();
});

test('game service outage, bot-played seat locks the buttons, leaving for good, 24-letter name (host on iPhone 15)', async () => {
  const bridge = makeBridge(), errors = [];
  const LONG = 'WWWWWWWWWWWWWWWWWWWWWWWW'; // 24 wide letters: the longest name the game allows
  const H = await device(bridge, errors, 'host', 'webkit', 'iPhone 15');
  let host = await H.open(srv.base + '?transport=loopback');
  await host.locator('#pname').fill('Hana');
  await host.locator('[data-seg="mode"] [data-v="host"]').click();
  await host.locator('[data-seg="n"] [data-v="4"]').click();
  await host.locator('#hostgo').click();
  await host.locator('#roomcode').waitFor();
  const code = (await host.locator('#roomcode').textContent()).trim();
  const guest = async (label, name, kind, dev) => {
    const d = await device(bridge, errors, label, kind, dev);
    const p = await d.open(srv.base + '?transport=loopback&room=' + code);
    await p.locator('#pname').fill(name);
    await p.locator('#joingo').click();
    return { d, p };
  };
  const S = fn => host.evaluate(fn);
  const ann = await guest('ann', LONG, 'webkit', 'iPhone 15');
  await waitFor(async () => new RegExp(LONG).test(await overlayText(host)), 'the first guest in the lobby');

  // ---- lobby: the game service goes away (what losing the PeerJS broker does) ----
  bridge.hub.setFrontDoor(code, false);
  await waitFor(async () => /Can't reach the online game service/.test(await overlayText(host)), 'the lobby warning on the host');
  assert.equal((await info(host)).status, 'offline');
  assert.match(await overlayText(host), new RegExp(LONG + '[\\s\\S]*Online'), 'the guest who is in still shows as online');
  assert.equal(await host.evaluate(() => { const b = document.getElementById('box').getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth; }), true);
  await host.screenshot({ path: path.join(shots, 'online-outage-lobby.png') });
  const bob = await guest('bob', 'Bob', 'chromium', 'Pixel 7');
  await waitFor(async () => /Can't connect/.test(await overlayText(bob.p)), 'the newcomer to be told');
  assert.match(await overlayText(bob.p), /Check your internet connection/);
  await sleep(TIMING.deadMs * 2); // well past the heartbeat limit: nobody is dropped
  assert.equal((await info(host)).room.seats[1].connected, true);
  assert.equal((await info(ann.p)).status, 'online');
  // ...and comes back: the warning goes, the same code works
  bridge.hub.setFrontDoor(code, true);
  await waitFor(async () => !/Can't reach/.test(await overlayText(host)), 'the warning to clear');
  assert.equal((await info(host)).status, 'online'); assert.equal((await info(host)).code, code);
  await bob.p.locator('#retryjoin').click();
  await waitFor(async () => /Bob/.test(await overlayText(host)), 'Bob to join after the recovery');

  // ---- the game: a 24-letter name never pushes the other seats off the screen ----
  await host.locator('#startgame').click();
  for (const p of [host, ann.p, bob.p]) await p.locator('#hand .card').first().waitFor();
  await holdRound(host, true);
  await S(() => window.__test.setDelay(1e9));
  // The seat with the 24-letter name is no wider than the seats next to it (on a phone the row of
  // seats is as wide as it is with short names, so nobody is pushed further out than before).
  const seatsOut = page => page.evaluate(() => {
    const w = [...document.querySelectorAll('#opp .seat')].map(e => e.getBoundingClientRect().width), least = Math.min(...w);
    return w.filter(x => x > least + 24 || x > innerWidth * 0.62 || x < 60).length ? JSON.stringify(w.map(Math.round)) : 0;
  });
  for (const big of [false, true]) {
    for (const p of [host, bob.p]) {
      if ((await p.evaluate(() => document.documentElement.classList.contains('lg'))) !== big) await p.locator('#bigbtn').click();
      assert.equal(await p.locator('#opp .seat').count(), 3);
      assert.equal(await seatsOut(p), 0, `the long name does not widen its seat (large numbers ${big})`);
      assert.deepEqual(await layoutProblems(p), []);
      assert.equal(await p.locator('#opp .seat .nmt').first().evaluate(e => e.scrollWidth > e.clientWidth), p === host, 'the long name is cut with an ellipsis');
    }
    await host.screenshot({ path: path.join(shots, `online-longname${big ? '-large' : ''}.png`) });
  }
  await host.locator('#bigbtn').click(); await bob.p.locator('#bigbtn').click();

  // ---- outage in the middle of the game: the host sees the notice, everyone keeps playing ----
  bridge.hub.setFrontDoor(code, false);
  await waitFor(async () => /No connection/.test(await host.locator('#netbar').innerText()), 'the No connection notice');
  assert.deepEqual(await layoutProblems(host), []);
  await host.screenshot({ path: path.join(shots, 'online-outage-game.png') });
  await S(() => window.__test.setDelay(40));
  const tapped = { host: 0, ann: 0, bob: 0 };
  for (let i = 0; i < 800 && !(tapped.host && tapped.ann && tapped.bob); i++) {
    let did = false;
    for (const [k, p] of [['host', host], ['ann', ann.p], ['bob', bob.p]]) if (await domTurn(p)) { tapped[k]++; did = true; }
    if (!did) await sleep(40);
  }
  assert.ok(tapped.host && tapped.ann && tapped.bob, 'host and both guests played while the service was down: ' + JSON.stringify(tapped));
  assert.match(await host.locator('#netbar').innerText(), /No connection/);
  assert.deepEqual((await info(host)).room.seats.map(s => s.connected), [true, true, true, false]);
  bridge.hub.setFrontDoor(code, true);
  await waitFor(async () => !/No connection/.test(await host.locator('#netbar').innerText()), 'the notice to clear');
  assert.equal((await info(host)).status, 'online');

  // ---- the host lets a bot play the first guest's seat: that guest's buttons are off, not "move not allowed" ----
  await S(() => window.__test.setDelay(1e9));
  await host.locator('#menu').click();
  await host.locator('.seats button[data-seat="1"][data-auto="1"]').click();
  await host.locator('#resume').click();
  await S(() => { const r = window.__test.session().room, s = r.table.state; s.turn = 1; s.follow = null; s.pile = []; s.seq++; r.update(); });
  await waitFor(async () => { const v = await view(ann.p); return v.turn === 1 && (await info(ann.p)).room.seats[1].auto; }, 'the guest to see its turn with the bot in its seat');
  assert.match(await ann.p.locator('#netbar').innerText(), /A bot is playing for you/);
  assert.equal(await ann.p.locator('#play').isDisabled(), true);
  assert.equal(await ann.p.locator('#play').textContent(), 'A bot is playing');
  assert.equal(await ann.p.locator('#hint').isDisabled(), true);
  await ann.p.locator('#hand .card').first().click();
  assert.equal(await ann.p.locator('#hand .card.sel').count(), 0, 'tapping a card selects nothing');
  assert.equal(await ann.p.locator('#play').isDisabled(), true);
  assert.equal(await seatsOut(host), 0, 'same with the bot tag next to the long name');
  assert.deepEqual(await layoutProblems(ann.p), []);
  await ann.p.screenshot({ path: path.join(shots, 'online-bot-plays-for-you.png') });
  await host.locator('#menu').click();
  await host.locator('.seats button[data-seat="1"][data-auto="0"]').click();
  await host.locator('#resume').click();
  await waitFor(async () => !(await info(ann.p)).room.seats[1].auto, 'the guest to have the seat back');
  assert.ok(await domTurn(ann.p), 'with the seat back the buttons work again');

  // ---- that guest leaves for good: "Left, bot is playing", no Give seat back button, also after a host reload ----
  await ann.p.locator('#menu').click();
  await ann.p.locator('#leave').click();
  await ann.p.locator('#leave').click();
  await ann.p.locator('#joincode').waitFor();
  await waitFor(async () => (await info(host)).room.seats[1].left === true, 'the host to know the guest left');
  const menuShowsLeft = async () => {
    await host.locator('#menu').click();
    assert.match(await overlayText(host), new RegExp(LONG + '[\\s\\S]*Left, bot is playing'));
    assert.equal(await host.locator('.seats button[data-seat="1"]').count(), 0, 'no button for a seat nobody can come back to');
    assert.equal(await host.locator('.seats button[data-seat="2"]').count(), 1, 'Bob still has one');
    assert.equal(await host.evaluate(() => { const t = document.querySelector('.seats').getBoundingClientRect(); return t.right <= innerWidth + 1; }), true);
    await host.locator('#resume').click();
  };
  await menuShowsLeft();
  await host.screenshot({ path: path.join(shots, 'online-left-seat.png') });
  assert.equal(await host.locator('#netbar button').count(), 0);
  await host.reload();
  await host.locator('#hand .card').first().waitFor();
  await waitFor(async () => { const i = await info(host); return i && i.status === 'online' && i.room.seats[2].connected; }, 'Bob to reconnect to the reloaded host', 20000);
  assert.equal((await info(host)).room.seats[1].left, true, 'still marked as left after the reload');
  await menuShowsLeft();
  await S(() => window.__test.session().setAuto(1, false)); // even a stray tap or console call cannot hand it back
  assert.equal((await info(host)).room.seats[1].auto, true);
  // the game is not stuck: the bot plays that seat when its turn comes
  await S(() => { const r = window.__test.session().room, s = r.table.state; s.turn = 1; s.follow = null; s.seq++; r.update(); window.__test.setDelay(40); });
  const seq0 = await S(() => window.__test.S().seq);
  await waitFor(async () => S(() => { const s = window.__test.S(); return s.turn !== 1 || s.phase !== 'play'; }), 'the bot to play the seat of the guest who left');
  assert.ok((await S(() => window.__test.S().seq)) > seq0);
  assert.doesNotMatch(await host.locator('#netbar').innerText(), /Waiting for/);
  checkInbox(bridge, 'bob', 2, 4);
  assert.deepEqual(errors, []);
  for (const x of [H, ann.d, bob.d]) await x.ctx.close();
});
