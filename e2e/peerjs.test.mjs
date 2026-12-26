// The real thing: two separate browser contexts playing through PeerJS and
// the free public PeerJS broker (real WebRTC data channels, no loopback).
// Needs the internet. If the broker cannot be reached the test is SKIPPED
// with a clear message, never silently passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPlaywright, startServer, getBrowser, closeBrowsers, watchErrors, domTurn, waitFor, sleep } from './helpers.mjs';
import { assertViewShape } from '../tests/helpers.mjs';

const pw = loadPlaywright();
// Headless Chromium hides its local addresses behind mDNS names, and two headless contexts on one
// machine then cannot find each other (measured here: ICE stays in "checking"). This flag makes it
// offer its real local address instead. Everything else is real: the PeerJS library from the CDN,
// the public broker for signalling, and a WebRTC data channel between the two contexts.
const RTC_ARGS = ['--disable-features=WebRtcHideLocalIpsWithMdns'];
const browserFor = kind => getBrowser(pw, kind, kind === 'chromium' ? RTC_ARGS : []);
let srv;
test.before(async () => { srv = await startServer(); });
test.after(async () => { await closeBrowsers(); srv.stop(); });

async function brokerUp() {
  try { const r = await fetch('https://0.peerjs.com/peerjs/id', { signal: AbortSignal.timeout(8000) }); return r.ok; } catch (e) { return false; }
}
const overlayText = page => page.locator('#box').innerText();
const view = page => page.evaluate(() => window.__test.view());

for (const [hostKind, guestKind] of [['chromium', 'chromium'], ['webkit', 'chromium']]) {
  test(`real PeerJS game: ${hostKind} host + ${guestKind} guest over the public broker`, async t => {
    if (!(await brokerUp())) return t.skip('the public PeerJS broker (0.peerjs.com) is not reachable from here');
    const errors = [];
    const hctx = await (await browserFor(hostKind)).newContext({ ...pw.devices[hostKind === 'webkit' ? 'iPad Pro 11' : 'Pixel 7'] });
    const gctx = await (await browserFor(guestKind)).newContext({ ...pw.devices['Pixel 7'] });
    const host = await hctx.newPage(), guest = await gctx.newPage();
    watchErrors(host, errors, 'host'); watchErrors(guest, errors, 'guest');
    // record what really arrives at the guest, at the transport level
    await gctx.addInitScript(() => { window.__wire = []; });
    await host.goto(srv.base);
    await host.locator('#pname').fill('Hana');
    await host.locator('[data-seg="mode"] [data-v="host"]').click();
    await host.locator('[data-seg="n"] [data-v="3"]').click();
    await host.locator('[data-seg="level"] [data-v="sharp"]').click();
    await host.locator('#hostgo').click();
    try { await host.locator('#roomcode').waitFor({ timeout: 30000 }); } catch (e) {
      if (hostKind === 'webkit') return t.skip('Playwright WebKit could not register with the broker here: ' + (await overlayText(host)).slice(0, 80));
      throw e;
    }
    const code = (await host.locator('#roomcode').textContent()).trim();
    const link = await host.locator('#sharelink').inputValue();
    assert.ok(!link.includes('loopback'));
    await guest.goto(link);
    await guest.locator('#pname').fill('Gus');
    await guest.locator('#joingo').click();
    try { await waitFor(async () => /Gus/.test(await overlayText(host)), 'the guest to appear in the host lobby', 45000); } catch (e) {
      if (hostKind === 'webkit') return t.skip('no WebRTC data channel between Playwright WebKit and Chromium on this machine: ' + (await overlayText(guest)).slice(0, 80));
      throw e;
    }
    assert.equal(await guest.evaluate(() => typeof window.Peer), 'function', 'PeerJS is loaded');
    assert.equal(await guest.evaluate(() => typeof window.__sweepBridge), 'undefined', 'no test bridge: this is the real transport');
    await guest.evaluate(() => { const c = window.__test.session().client, t = c.transport; t.onMessage((from, msg) => window.__wire.push(JSON.parse(JSON.stringify(msg)))); });
    await host.locator('#startgame').click();
    await guest.locator('#hand .card').first().waitFor({ timeout: 20000 });
    await host.evaluate(() => window.__test.setDelay(80));
    assert.equal((await view(guest)).seat, 1);
    // a full round, both people tapping, the bot in seat 3
    let moves = 0;
    for (let i = 0; i < 1500 && (await host.evaluate(() => window.__test.S().phase)) === 'play'; i++) {
      let did = false;
      for (const p of [host, guest]) if (await domTurn(p)) { did = true; moves++; }
      if (!did) await sleep(40);
    }
    assert.equal(await host.evaluate(() => window.__test.S().phase), 'roundEnd', 'the round finished');
    await waitFor(async () => /went out/.test(await overlayText(guest)), 'the guest to see the round end');
    assert.deepEqual((await view(guest)).players.map(p => p.score), await host.evaluate(() => window.__test.S().players.map(p => p.score)));
    assert.ok(moves >= 10, `only ${moves} tapped moves`);
    const wire = await guest.evaluate(() => window.__wire);
    const states = wire.filter(m => m.t === 'state' && m.view);
    assert.ok(states.length > 20, `guest received ${states.length} state messages`);
    for (const m of states) assertViewShape(m.view, 1, 3);
    // reconnect over the real network: the guest reloads and gets its seat back
    await host.locator('#nextr').click();
    await waitFor(async () => (await view(guest)).round === 2, 'round 2 on the guest');
    await guest.reload();
    await guest.locator('#hand .card').first().waitFor({ timeout: 30000 });
    await waitFor(async () => { const v = await view(guest); return v && v.seat === 1 && v.round === 2; }, 'the guest back in its seat', 30000);
    await host.locator('#menu').click();
    await host.locator('#leave').click(); await host.locator('#leave').click();
    await waitFor(async () => /Game closed/.test(await overlayText(guest)), 'the guest to be told the game closed', 20000);
    console.log(`  real PeerJS (${hostKind} host, ${guestKind} guest): room ${code.replace(/./g, '*')}, ${moves} tapped moves, ${states.length} views received, guest reload rejoined`);
    assert.deepEqual(errors, []);
    await hctx.close(); await gctx.close();
  });
}

test('real PeerJS: a wrong code says "No game found"', async t => {
  if (!(await brokerUp())) return t.skip('the public PeerJS broker (0.peerjs.com) is not reachable from here');
  const ctx = await (await browserFor('chromium')).newContext({ ...pw.devices['Pixel 7'] });
  const page = await ctx.newPage();
  await page.goto(srv.base + '?room=ZZZZ');
  await page.locator('#pname').fill('Nobody');
  await page.locator('#joingo').click();
  await waitFor(async () => /No game found|Can't connect/.test(await overlayText(page)), 'an answer from the broker', 40000);
  assert.match(await overlayText(page), /No game found/);
  await ctx.close();
});

// The host really loses the PeerJS broker: its WebSocket to the broker is closed and every new
// one is refused (Playwright sits in front of the host's WebSockets; the WebRTC link to the guest
// is untouched, exactly as when a broker restarts or drops the host). Everything else is real.
test('real PeerJS: the host loses the broker mid-game: few retries, the warning shows, the guest keeps playing, and rejoins by code after recovery', async t => {
  if (!(await brokerUp())) return t.skip('the public PeerJS broker (0.peerjs.com) is not reachable from here');
  const errors = [];
  const browser = await browserFor('chromium');
  const hctx = await browser.newContext({ ...pw.devices['Pixel 7'] }), gctx = await browser.newContext({ ...pw.devices['Pixel 7'] });
  let down = false, refused = 0, opened = 0;
  const live = new Set();
  await hctx.routeWebSocket(/peerjs/, ws => {
    if (down) { refused++; ws.close(); return; }
    opened++; live.add(ws);
    ws.connectToServer(); // pass everything through to the real broker
  });
  const host = await hctx.newPage(), guest = await gctx.newPage();
  watchErrors(host, errors, 'host'); watchErrors(guest, errors, 'guest');
  await host.goto(srv.base);
  await host.locator('#pname').fill('Hana');
  await host.locator('[data-seg="mode"] [data-v="host"]').click();
  await host.locator('[data-seg="n"] [data-v="3"]').click();
  await host.locator('#hostgo').click();
  await host.locator('#roomcode').waitFor({ timeout: 30000 });
  assert.equal(opened, 1, 'the host\'s broker socket goes through the test\'s switch');
  const code = (await host.locator('#roomcode').textContent()).trim();
  await guest.goto(await host.locator('#sharelink').inputValue());
  await guest.locator('#pname').fill('Gus');
  await guest.locator('#joingo').click();
  await waitFor(async () => /Gus/.test(await overlayText(host)), 'the guest to appear in the host lobby', 45000);
  await host.locator('#startgame').click();
  await guest.locator('#hand .card').first().waitFor({ timeout: 20000 });
  await host.evaluate(() => window.__test.setDelay(80));
  const playFor = async (ms, need) => {
    const end = Date.now() + ms; let guestMoves = 0;
    while (Date.now() < end || guestMoves < need) {
      if (Date.now() > end + 30000) throw new Error('the guest could not play');
      if ((await host.evaluate(() => window.__test.S().phase)) === 'roundEnd') { await host.locator('#nextr').click(); await sleep(200); continue; }
      const g = await domTurn(guest); if (g) guestMoves++;
      if (!g && !(await domTurn(host))) await sleep(40);
    }
    return guestMoves;
  };
  await playFor(1000, 1);

  // ---- cut the broker ----
  down = true;
  const cutAt = Date.now();
  for (const ws of live) ws.close();
  live.clear();
  await waitFor(async () => /No connection/.test(await host.locator('#netbar').innerText()), 'the No connection notice on the host', 10000);
  assert.equal(await host.evaluate(() => window.__test.info().status), 'offline');
  const during = await playFor(9000, 2);
  const secs = (Date.now() - cutAt) / 1000;
  // pauses are 1, 2, 4, 8, 15, 15... seconds: at most 4 tries in the first 15 s, 5 in 30 s
  assert.ok(refused >= 2, `the host did retry (${refused} tries in ${secs.toFixed(1)} s)`);
  assert.ok(refused <= (secs < 15 ? 4 : secs < 30 ? 5 : 7), `${refused} broker retries in ${secs.toFixed(1)} s is too many`);
  assert.ok(during >= 2, 'the guest played while the host had no broker');
  assert.equal(await guest.evaluate(() => window.__test.info().status), 'online');
  assert.equal(await host.evaluate(() => window.__test.info().room.seats[1].connected), true);
  assert.match(await host.locator('#netbar').innerText(), /No connection/);
  // a newcomer cannot find the room meanwhile
  const nctx = await browser.newContext({ ...pw.devices['Pixel 7'] }), late = await nctx.newPage();
  await late.goto(srv.base + '?room=' + code);
  await late.locator('#pname').fill('Late');
  await late.locator('#joingo').click();
  await waitFor(async () => /No game found|Can't connect/.test(await overlayText(late)), 'the newcomer to get an answer', 40000);
  await nctx.close();

  // ---- the broker is back ----
  const retriesWhileDown = refused;
  down = false;
  await waitFor(async () => !/No connection/.test(await host.locator('#netbar').innerText()), 'the notice to clear after the next retry', 40000);
  assert.equal(await host.evaluate(() => window.__test.info().status), 'online');
  assert.equal(await host.evaluate(() => window.__test.info().code), code);
  assert.equal(await host.evaluate(() => window.__test.info().room.seats[1].connected), true, 'the guest was never dropped');
  // the room can be found again under the same code: the guest reloads and gets its seat back
  await guest.reload();
  // (not "wait for a hand card": the round may just have ended with the guest's hand empty)
  await waitFor(async () => { const v = await view(guest); return v && v.seat === 1 && (await guest.evaluate(() => window.__test.info().status)) === 'online'; }, 'the guest back in its seat', 60000);
  await waitFor(async () => (await view(guest)).seq === (await host.evaluate(() => window.__test.S().seq)), 'the guest to be up to date');
  await playFor(500, 1);
  console.log(`  real PeerJS broker cut: ${retriesWhileDown} retries in ${secs.toFixed(1)} s without a broker, guest made ${during} moves meanwhile, reconnected and guest rejoined by code afterwards`);
  assert.deepEqual(errors, []);
  await hctx.close(); await gctx.close();
});
