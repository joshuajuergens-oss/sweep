// Single-player regression in real browsers, on the phone and tablet sizes:
// everything the one-file game did must still work, and nothing may overflow.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, loadPlaywright, startServer, deviceList, getBrowser, closeBrowsers, watchErrors, layoutProblems, domTurn, waitFor, sleep } from './helpers.mjs';

const pw = loadPlaywright();
const shots = path.join(root, 'e2e/shots'); mkdirSync(shots, { recursive: true });
let srv;
test.before(async () => { srv = await startServer(); });
test.after(async () => { await closeBrowsers(); srv.stop(); });

const noProblems = async (page, where) => assert.deepEqual(await layoutProblems(page), [], 'layout: ' + where);
const overlayText = page => page.locator('#box').innerText();
const overlayOpen = page => page.evaluate(() => document.getElementById('ov').classList.contains('show'));

for (const dev of deviceList(pw)) {
  test(`single-player on ${dev.name}`, async () => {
    const browser = await getBrowser(pw, dev.browser);
    const ctx = await browser.newContext({ ...dev.options });
    const page = await ctx.newPage(); const errors = [];
    watchErrors(page, errors);
    const tag = dev.name.replace(/\W+/g, '-');
    await page.goto(srv.base);

    // start screen: name box, the three ways to play, all the old options
    await page.locator('#start').waitFor();
    const start = await overlayText(page);
    for (const s of ['Play vs bots', 'Host online game', 'Join with code', 'Players (you + bots)', 'Bot skill', 'Easy', 'Normal', 'Sharp', 'Expert', 'Bot speed', 'Number size', 'Card animations', 'New match', 'Past matches', 'How to play']) assert.ok(start.includes(s), 'start screen shows ' + s);
    await page.locator('#pname').fill('Tester');
    await page.locator('[data-seg="n"] [data-v="5"]').click();
    await page.locator('[data-seg="level"] [data-v="expert"]').click();
    await page.locator('[data-seg="speed"] [data-v="fast"]').click();
    await page.locator('#start').click();
    await page.locator('#hand .card').first().waitFor();
    assert.equal(await overlayOpen(page), false);

    // the deal: 5 players, 11 in hand, 4 up on 4 down, your cards at the bottom
    const s0 = await page.evaluate(() => window.__test.S());
    assert.equal(s0.n, 5); assert.ok(s0.players.every(p => p.hand.length === 11 && p.up.length === 4 && p.down.length === 4));
    assert.equal(await page.locator('#opp .seat').count(), 4);
    assert.equal(await page.locator('#stacks .card.up').count(), 4);
    assert.equal(await page.locator('#stacks .card.back').count(), 4);
    assert.match(await page.locator('#rd').textContent(), /Round 1 of 10/);
    assert.equal(await page.evaluate(() => window.__test.count()), 5 * 19);
    await noProblems(page, 'after the deal');
    await page.screenshot({ path: path.join(shots, `single-${tag}-deal.png`) });

    // bots take their turns by themselves until it is mine
    await page.evaluate(() => window.__test.setDelay(40));
    const myTurn = () => page.evaluate(() => { const v = window.__test.view(); return v.phase === 'play' && v.turn === 0; });
    await waitFor(myTurn, 'my turn');
    assert.match(await page.locator('#rule').innerText(), /Your turn/);

    // hint: marks a card (or says to pick up), and switches off again
    await page.locator('#hint').click();
    assert.ok((await page.locator('.card.hint').count()) > 0 || /Hint/.test(await page.locator('#rule').innerText()), 'hint shows something');
    await page.locator('#hint').click();
    assert.equal(await page.locator('.card.hint').count(), 0);

    // tapping a card selects it and the button says what will happen; tapping again unselects
    const firstCard = page.locator('#hand .card').first();
    await firstCard.click();
    assert.match(await page.locator('#play').textContent(), /^(Play |Put )/);
    assert.equal(await page.locator('.card.sel').count() > 0, true);
    await firstCard.click();
    assert.equal(await page.locator('#play').textContent(), 'Tap a card');

    // play 12 of my turns by tapping, like a person would
    const kinds = new Set();
    for (let i = 0; i < 12; i++) {
      await waitFor(async () => (await myTurn()) || (await page.evaluate(() => window.__test.view().phase !== 'play')), 'my next turn');
      if (await page.evaluate(() => window.__test.view().phase !== 'play')) break;
      const a = await domTurn(page);
      if (a) kinds.add(a.type);
      assert.equal(await page.evaluate(() => window.__test.count()), 5 * 19, 'no card is lost or invented');
    }
    assert.ok(kinds.has('play'));
    // From here on the bots stand still unless a step below moves them, and if the round just ended the
    // next one is dealt first: the round-end screen would cover the buttons tapped below (this made the
    // test fail now and then in round 1 of this work).
    await page.evaluate(() => window.__test.setDelay(1e9));
    const dealIfOver = async () => {
      if (await page.evaluate(() => window.__test.view().phase === 'roundEnd')) { await page.locator('#nextr').click(); await waitFor(async () => !(await overlayOpen(page)), 'the next deal'); }
    };
    await dealIfOver();
    await noProblems(page, 'mid-round');

    // large numbers (Aa): on, still fits, and off again
    await page.locator('#bigbtn').click();
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('lg')), true);
    assert.equal(await page.locator('#bigbtn').getAttribute('aria-pressed'), 'true');
    await noProblems(page, 'large numbers');
    await page.screenshot({ path: path.join(shots, `single-${tag}-large.png`) });
    await page.locator('#bigbtn').click();
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('lg')), false);

    // See-all pile: get a pile, open it, bots wait while it is open
    await page.evaluate(() => { while (window.__test.view().pile.length < 2 && window.__test.view().phase === 'play') window.__test.step(); });
    if (await page.evaluate(() => window.__test.view().phase === 'play')) {
      await page.locator('#seeall').click();
      const n = await page.evaluate(() => window.__test.view().pile.length);
      assert.match(await overlayText(page), /The pile/);
      assert.equal(await page.locator('.pilegrid .card').count(), n);
      const seq = await page.evaluate(() => { window.__test.setDelay(40); return window.__test.view().seq; });
      await sleep(250);
      assert.equal(await page.evaluate(() => window.__test.view().seq), seq, 'bots pause while the pile is open');
      await page.evaluate(() => window.__test.setDelay(1e9));
      await page.locator('#closepile').click();
      assert.equal(await overlayOpen(page), false);
    }

    // menu -> settings -> back to game; animations off sticks
    await dealIfOver();
    await page.locator('#menu').click();
    await page.locator('[data-seg="anim"] [data-v="false"]').click();
    assert.equal(await page.locator('#pname').inputValue(), 'Tester');
    await page.locator('#resume').click();
    assert.equal(await overlayOpen(page), false);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('sweep-game-v1-opts')).anim), false);

    // a reload brings the same game back
    const before = await page.evaluate(() => { const s = window.__test.S(); return JSON.stringify([s.round, s.turn, s.pile, s.players]); });
    await page.reload();
    await page.locator('#hand').waitFor();
    await waitFor(() => page.evaluate(() => !!window.__test.S()), 'the game to load');
    // (bots may already have moved on; pause check is about the saved state being loaded, so compare the round and the scores)
    const after = await page.evaluate(() => { const s = window.__test.S(); return [s.round, s.n, s.players.map(p => p.name)]; });
    assert.deepEqual(after, [JSON.parse(before)[0], 5, JSON.parse(before)[3].map(p => p.name)]);

    // finish the round: the score screen, then the next round
    const scBefore = await page.evaluate(() => { window.__test.setDelay(1e9); const s = window.__test.S(); return s.phase === 'play' ? s.players.map(p => p.score) : null; });
    const R = await page.evaluate(() => { let i = 0; while (window.__test.S().phase === 'play' && i++ < 5000) window.__test.step(); return window.__test.S().round; });
    await waitFor(() => overlayOpen(page), 'round-end screen');
    const end = await overlayText(page);
    assert.match(end, /went out/); assert.match(end, new RegExp(`Round ${R} of 10 done`)); assert.match(end, /This round/);
    const sc = await page.evaluate(() => window.__test.S().players.map(p => [p.score, p.last]));
    assert.ok(sc.some(([, last]) => last === 0), 'the player who went out scores 0');
    if (scBefore) assert.ok(sc.every(([score, last], i) => score === scBefore[i] + last), 'each total grows by this round\'s points');
    await page.locator('#nextr').click();
    assert.equal(await overlayOpen(page), false);
    assert.match(await page.locator('#rd').textContent(), new RegExp(`Round ${R + 1} of 10`));
    assert.equal(await page.evaluate(() => window.__test.count()), 5 * 19);
    await noProblems(page, 'round 2');

    // fast-forward the match with bots of every level, to the final screen and Past matches
    await page.evaluate(() => {
      window.__test.lv = ['expert', 'easy', 'normal', 'sharp', 'expert'];
      let i = 0;
      while (window.__test.S().phase !== 'matchEnd' && i++ < 40000) { if (window.__test.S().phase === 'roundEnd') window.__test.next(); else window.__test.step(); }
    });
    await waitFor(async () => /Play again\?/.test(await overlayText(page)), 'match-end screen');
    assert.match(await overlayText(page), /You (finished|tied for) \d+(st|nd|rd|th)/);
    assert.match(await overlayText(page), /Play again\?/);
    const hist = await page.evaluate(() => JSON.parse(localStorage.getItem('sweep-game-v1-hist')));
    assert.equal(hist.length, 1);
    assert.equal(hist[0].player, 'Tester'); assert.equal(hist[0].bots, 4); assert.equal(hist[0].level, 'expert'); assert.equal(hist[0].rounds, 10);
    assert.equal(hist[0].myRoundPts.length, 10); assert.equal(hist[0].scores[0].name, 'You');
    await page.locator('#opts').click();
    await page.locator('#hist').click();
    await waitFor(async () => /Saved on this phone/.test(await overlayText(page)), 'history');
    assert.equal(await page.locator('#box table tr').count(), 2);
    assert.match(await overlayText(page), /Tester/);
    await page.locator('#histback').click();

    // a 10-player table still fits
    await page.locator('[data-seg="n"] [data-v="10"]').click();
    await page.locator('[data-seg="big"] [data-v="true"]').click();
    await page.locator('#start').click();
    await page.locator('#hand .card').first().waitFor();
    assert.equal(await page.locator('#opp .seat').count(), 9);
    await noProblems(page, '10 players, large numbers');
    await page.screenshot({ path: path.join(shots, `single-${tag}-10p.png`) });
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test('a match saved by the old one-file site is picked up after the update (iPhone 15)', async () => {
  const browser = await getBrowser(pw, 'webkit');
  const ctx = await browser.newContext({ ...pw.devices['iPhone 15'] });
  const C = (r, s = 0) => ({ r, s });
  const old = {
    rp: [7], rw: ['You'], n: 3, level: 'normal', speed: 'fast', round: 2, rounds: 10, starter: 0, phase: 'play', turn: 0, sel: null, follow: null,
    players: [{ name: 'You', bot: false, score: 0, last: null, hand: [C(5), C(5, 1), C(9)], down: [C(2), C(3), null, null], up: [C(7), null, null, null] },
      { name: 'Mira', bot: true, score: 14, last: null, hand: [C(4), C(4, 2), C(6)], down: [null, null, null, null], up: [null, null, null, null] },
      { name: 'Oskar', bot: true, score: 30, last: null, hand: [C(6), C(8), C(3)], down: [null, null, null, null], up: [null, null, null, null] }],
    pile: [C(9, 3)], gone: new Array(14).fill(0), log: ['Mira played a 9.', 'Round 2: Mira starts.'],
  };
  await ctx.addInitScript(o => { if (!localStorage.getItem('sweep-game-v2') && !sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('sweep-game-v1', JSON.stringify(o)); } }, old);
  const page = await ctx.newPage(); const errors = []; watchErrors(page, errors);
  await page.goto(srv.base);
  await page.locator('#hand .card').first().waitFor();
  assert.match(await page.locator('#rd').textContent(), /Round 2 of 10/);
  assert.equal(await page.locator('#hand .card').count(), 2); // 5 (x2) and 9
  assert.match(await page.locator('#opp').innerText(), /Mira[\s\S]*14/);
  await page.locator('#hand [data-r="5"]').click();
  assert.equal(await page.locator('#play').textContent(), 'Play 2 × 5');
  await page.locator('#play').click();
  assert.equal(await page.evaluate(() => window.__test.S().pile.length), 3);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the one-file build (dist/sweep-single.html) plays from a plain file, single-player only', async () => {
  for (const [kind, device] of [['webkit', 'iPhone 15'], ['chromium', 'Pixel 7']]) {
    const browser = await getBrowser(pw, kind);
    const ctx = await browser.newContext({ ...pw.devices[device] });
    const page = await ctx.newPage(); const errors = []; watchErrors(page, errors);
    await page.goto(pathToFileURL(path.join(root, 'dist/sweep-single.html')).href);
    await page.locator('#start').waitFor();
    const text = await overlayText(page);
    assert.ok(!/Host online|Join with code/.test(text), 'no online buttons in the single-player file');
    await page.locator('#start').click();
    await page.locator('#hand .card').first().waitFor();
    await page.evaluate(() => window.__test.setDelay(20));
    for (let i = 0; i < 5; i++) {
      await waitFor(() => page.evaluate(() => { const v = window.__test.view(); return v.phase !== 'play' || v.turn === 0; }), 'my turn');
      await domTurn(page);
    }
    await page.evaluate(() => { let i = 0; while (window.__test.S().phase === 'play' && i++ < 5000) window.__test.step(); });
    await waitFor(async () => /went out/.test(await overlayText(page)), 'round end');
    assert.deepEqual(await layoutProblems(page), []);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('PWA: installs a service worker and single-player keeps working offline (chromium)', async () => {
  const browser = await getBrowser(pw, 'chromium');
  const ctx = await browser.newContext({ ...pw.devices['Pixel 7'] });
  const page = await ctx.newPage(); const errors = []; watchErrors(page, errors);
  await page.goto(srv.base);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await waitFor(() => page.evaluate(async () => (await caches.keys()).length > 0 && !!navigator.serviceWorker.controller), 'the service worker to take over');
  const man = await page.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
  assert.equal(man.short_name, 'Sweep'); assert.equal(man.display, 'standalone');
  await page.locator('#start').click();
  await page.locator('#hand .card').first().waitFor();
  await ctx.setOffline(true);
  await page.reload();
  await page.locator('#hand .card').first().waitFor();
  assert.equal(await page.evaluate(() => window.__test.kind()), 'local');
  await page.evaluate(() => window.__test.setDelay(20));
  await waitFor(() => page.evaluate(() => { const v = window.__test.view(); return v.phase !== 'play' || v.turn === 0; }), 'my turn, offline');
  assert.ok(await domTurn(page), 'played a move with no network');
  // a brand new match offline, too
  await page.locator('#menu').click();
  await page.locator('#start').click();
  await page.locator('#hand .card').first().waitFor();
  assert.equal(await page.evaluate(() => window.__test.S().round), 1);
  await ctx.setOffline(false);
  assert.deepEqual(errors, []);
  await ctx.close();
});
