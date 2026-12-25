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
    await host.evaluate(() => window.__test.setDelay(60));
    const hi = await info(host);
    assert.deepEqual(hi.room.seats.map(s => s.kind), ['host', 'guest', 'guest', 'bot']);
    assert.equal((await view(ann)).seat, 1); assert.equal((await view(bob)).seat, 2);
    for (const p of [host, ann, bob]) { assert.deepEqual(await layoutProblems(p), [], 'layout at the start'); assert.match(await p.locator('#rd').textContent(), new RegExp(code)); }
    // each device shows the OTHER three, starting with the player after you
    assert.deepEqual(await ann.locator('#opp .seat .nm span:first-child').evaluateAll(els => els.map(e => e.firstChild.textContent)), ['Bob', hi.room.seats[3].name, 'Hana']);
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
    const turnIs = seat => async () => (await phase()) !== 'play' || ((await host.evaluate(() => window.__test.S().turn)) === seat && moves >= 6);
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
    await tapSome(async () => (await phase()) !== 'play' || (await host.evaluate(() => window.__test.S().turn)) === 2);
    assert.equal(await phase(), 'play');
    await bob.close();
    await waitFor(async () => /Waiting for Bob/.test(await host.locator('#netbar').innerText()), 'host to show Waiting for Bob');
    await waitFor(async () => /Waiting for Bob/.test(await ann.locator('#netbar').innerText()), 'Ann to show Waiting for Bob');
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
    if ((await phase()) === 'play') {
      const stateBefore = await host.evaluate(() => { const s = window.__test.S(); return JSON.stringify([s.round, s.players.map(p => [p.name, p.score])]); });
      await host.reload();
      await host.locator('#hand .card').first().waitFor();
      await waitFor(async () => { const i = await info(host); return i && i.status === 'online' && i.room.seats[1].connected && i.room.seats[2].connected; }, 'guests to reconnect to the reloaded host', 20000);
      assert.equal((await info(host)).code, code);
      assert.equal(await host.evaluate(() => { const s = window.__test.S(); return JSON.stringify([s.round, s.players.map(p => [p.name, p.score])]); }), stateBefore);
      await host.evaluate(() => window.__test.setDelay(60));
      for (const p of [ann, bob]) await waitFor(async () => !(await overlayOpen(p)) || /went out/.test(await overlayText(p)), 'guest screens to clear');
    }

    // ---- finish the round by tapping ----
    await tapSome(async () => (await phase()) !== 'play');
    assert.ok(moves >= 20, `only ${moves} tapped moves`);
    for (const p of pages()) await waitFor(async () => /went out/.test(await overlayText(p)), 'round-end screen everywhere');
    const scores = await host.evaluate(() => window.__test.S().players.map(p => p.score));
    for (const p of [ann, bob]) assert.deepEqual((await view(p)).players.map(x => x.score), scores, 'same scores on every device');
    assert.match(await overlayText(ann), /Waiting for the host to start the next round/);
    assert.equal(await ann.locator('#nextr').count(), 0);
    await ann.screenshot({ path: path.join(shots, `online-${tag}-roundend-guest.png`) });
    await host.locator('#nextr').click();
    for (const p of pages()) { await waitFor(async () => !(await overlayOpen(p)), 'next round to start'); assert.equal((await view(p)).round, 2); }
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
    for (const p of pages()) await waitFor(async () => /Final scores/.test(await overlayText(p)), 'match end everywhere', 30000);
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
