// Deterministic layout sweep for the online notices ("Waiting for NAME" with
// the host's "Let a bot play for NAME" button, and the host's "no connection"
// line). Round 1 of this work had the button cut off on iPhone whenever the
// host held 7+ ranks. Here every combination is set up by hand, not left to
// the deal: 1 to 13 ranks in hand x several pile sizes x Aa off/on x short and
// 24-character names, on every device. Nothing may be cut off or covered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { root, loadPlaywright, startServer, deviceList, getBrowser, closeBrowsers, watchErrors, layoutProblems, makeBridge } from './helpers.mjs';

const pw = loadPlaywright();
const shots = path.join(root, 'e2e/shots'); mkdirSync(shots, { recursive: true });
let srv;
test.before(async () => { srv = await startServer(); });
test.after(async () => { await closeBrowsers(); srv.stop(); });

const PILES = [0, 1, 3, 5, 12];
const NAMES = ['Bob', 'WWWWWWWWWWWWWWWWWWWWWWWW']; // 24 wide letters: the longest name the game allows
const devices = [...deviceList(pw), { name: 'iPhone SE (webkit)', browser: 'webkit', options: pw.devices['iPhone SE'] }];

for (const dev of devices) {
  test(`online notices always fit on ${dev.name}: 1-13 ranks x piles x Aa x long names`, async () => {
    const bridge = makeBridge(), errors = [];
    const ctx = await (await getBrowser(pw, dev.browser)).newContext({ ...dev.options });
    await bridge.attach(ctx, 'host');
    const page = await ctx.newPage(); watchErrors(page, errors);
    await page.goto(srv.base + '?transport=loopback');
    await page.locator('#pname').fill('Hana');
    await page.locator('[data-seg="mode"] [data-v="host"]').click();
    await page.locator('[data-seg="n"] [data-v="4"]').click();
    await page.locator('#hostgo').click();
    await page.locator('#roomcode').waitFor();
    // seat 1 is a guest who is not connected; bots never move during the sweep
    await page.evaluate(() => {
      const room = window.__test.session().room;
      Object.assign(room.seats[1], { kind: 'guest', name: 'Bob', token: 'ticket', connected: false });
      room.start();
      window.__test.setDelay(1e9);
    });
    await page.locator('#hand .card').first().waitFor();

    const setUp = c => page.evaluate(c => {
      const room = window.__test.session().room, s = room.table.state;
      room.seats[1].name = c.name; s.players[1].name = c.name;
      s.players[0].hand = [];
      for (let i = 0; i < c.ranks; i++) s.players[0].hand.push({ r: 13 - i, s: i % 4 }, { r: 13 - i, s: (i + 1) % 4 });
      s.pile = Array.from({ length: c.pile }, (_, i) => ({ r: 12 - (i % 3), s: i % 4 }));
      s.phase = 'play'; s.follow = null;
      s.turn = c.kind === 'waiting' ? 1 : 0;
      room.net = c.kind === 'offline' ? 'offline' : 'online';
      s.seq++;
      if (document.documentElement.classList.contains('lg') !== c.big) document.getElementById('bigbtn').click();
      room.onUpdate();
      const bar = document.getElementById('netbar'), btn = bar.querySelector('button'), hand = document.getElementById('hand').getBoundingClientRect();
      return { notice: bar.classList.contains('show') ? bar.innerText : '', button: btn ? btn.textContent : null, handH: Math.round(hand.height), cardH: Math.round(document.querySelector('#hand .card').getBoundingClientRect().height) };
    }, c);

    const bad = []; let n = 0, shot = 0;
    for (const kind of ['waiting', 'offline']) for (const big of [false, true]) for (const name of NAMES) for (const pile of PILES) for (let ranks = 1; ranks <= 13; ranks++) {
      const c = { kind, big, name, pile, ranks };
      const got = await setUp(c);
      const problems = await layoutProblems(page);
      if (kind === 'waiting') {
        if (!/Waiting for/.test(got.notice)) problems.push('no "Waiting for" notice');
        if (!got.button || !got.button.startsWith('Let a bot play for ')) problems.push('no "Let a bot play" button');
      } else if (!/No connection/.test(got.notice)) problems.push('no "No connection" notice');
      if (got.handH < got.cardH * 0.9) problems.push(`the hand is squeezed to ${got.handH}px (a card is ${got.cardH}px)`);
      n++;
      if (problems.length) {
        bad.push(`${JSON.stringify(c)}: ${problems.join('; ')}`);
        if (shot++ < 4) await page.screenshot({ path: path.join(shots, `layout-FAIL-${dev.name.replace(/\W+/g, '-')}-${shot}.png`) });
      }
      if (kind === 'waiting' && ranks === 9 && pile === 5 && name === NAMES[1]) await page.screenshot({ path: path.join(shots, `layout-${dev.name.replace(/\W+/g, '-')}-waiting${big ? '-large' : ''}.png`) });
    }
    assert.equal(n, 2 * 2 * NAMES.length * PILES.length * 13);
    assert.deepEqual(bad.slice(0, 12), [], `${bad.length} of ${n} states have a layout problem on ${dev.name}`);
    // the button works: the bot takes the seat
    await setUp({ kind: 'waiting', big: false, name: 'Bob', pile: 3, ranks: 9 });
    await page.locator('#netbar button').click();
    assert.equal(await page.evaluate(() => window.__test.info().room.seats[1].auto), true);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}
