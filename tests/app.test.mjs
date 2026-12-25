// The app-readiness promises: module boundaries, storage, the PWA file list
// and the single-file build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStorage, migrateV1 } from '../js/storage.js';
import { createMatch, viewFor, applyAction, legalActions } from '../js/engine.js';
import { buildSingle, bundle } from '../tools/build-single.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(root, f), 'utf8');
const imports = f => [...read(f).matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]);
const memory = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), m }; };

test('module boundaries: the engine is pure, bots see views, the network sits behind the transport', () => {
  const engine = read('js/engine.js');
  assert.deepEqual(imports('js/engine.js'), [], 'engine imports nothing');
  assert.ok(!/\b(document|window|localStorage|navigator|setTimeout|setInterval|fetch|Date\.now)\b/.test(engine), 'engine has no DOM, timers, clock or network');
  assert.deepEqual(imports('js/bots.js'), ['./engine.js']);
  assert.deepEqual(imports('js/table.js').sort(), ['./bots.js', './engine.js']);
  assert.deepEqual(imports('js/storage.js'), ['./engine.js']);
  for (const f of ['js/engine.js', 'js/bots.js', 'js/table.js', 'js/net/host.js', 'js/net/guest.js', 'js/net/transport.js']) assert.ok(!/document\.|querySelector|innerHTML/.test(read(f)), f + ' must not touch the page');
  // PeerJS is named in exactly one module; host/guest only know the transport interface
  for (const f of readdirSync(path.join(root, 'js')).filter(x => x.endsWith('.js')).map(x => 'js/' + x).concat(['js/net/host.js', 'js/net/guest.js', 'js/net/transport.js'])) {
    if (f !== 'js/online.js') assert.ok(!/peerjs|new Peer\(/i.test(read(f).replace(/\/\/.*$/gm, '')), f + ' must not know about PeerJS');
  }
  assert.ok(!imports('js/app.js').some(i => i.includes('net/') || i.includes('online')), 'the app gets online play injected, it does not import it');
  assert.ok(!imports('js/ui.js').some(i => i !== './engine.js'));
});

test('storage: options, saved game, match history (no duplicates), online room and seat', async () => {
  const b = memory(), st = createStorage(b);
  assert.deepEqual(st.loadOpts(), {});
  st.saveOpts({ n: 5, name: 'Pat' });
  assert.deepEqual(createStorage(b).loadOpts(), { n: 5, name: 'Pat' });
  assert.equal(st.loadGame(), null);
  const state = createMatch({ players: [{ name: 'You' }, { name: 'a', bot: true }, { name: 'b', bot: true }], seed: 1, id: 'm1' });
  st.saveGame({ state, level: 'sharp', speed: 'fast' });
  assert.deepEqual(createStorage(b).loadGame(), JSON.parse(JSON.stringify({ state, level: 'sharp', speed: 'fast' })));
  st.addMatch({ id: 'm1', won: true }); st.addMatch({ id: 'm1', won: true }); st.addMatch({ id: 'm2', won: false });
  assert.ok(st.hasMatch('m1')); assert.ok(!st.hasMatch('zz'));
  const { rows, source } = await st.listMatches();
  assert.deepEqual(rows.map(r => r.id), ['m2', 'm1']); assert.equal(source, 'device');
  for (let i = 0; i < 60; i++) st.addMatch({ id: 'x' + i });
  assert.equal((await st.listMatches()).rows.length, 50, 'history is capped');
  assert.equal(st.loadHostRoom(), null); assert.equal(st.loadGuestSession(), null);
  st.saveHostRoom({ code: 'ABCD', seats: [], at: Date.now() });
  assert.equal(st.loadHostRoom().code, 'ABCD');
  st.saveHostRoom({ code: 'ABCD', seats: [], at: Date.now() - 25 * 3600 * 1000 });
  assert.equal(st.loadHostRoom(), null, 'a day-old room is not brought back');
  st.saveGuestSession({ code: 'ABCD', name: 'x', token: 't' });
  assert.equal(st.loadGuestSession().token, 't');
  st.saveGuestSession(null);
  assert.equal(st.loadGuestSession(), null);
  b.setItem('sweep-game-v2', '{broken');
  assert.equal(createStorage(b).loadGame(), null, 'broken data is ignored, not fatal');
});

test('a match saved by the old one-file version is carried over and still plays', () => {
  const C = r => ({ r, s: 0 });
  const old = {
    rp: [12], rw: ['Mira'], n: 3, level: 'sharp', speed: 'slow', round: 2, rounds: 10, starter: 1, phase: 'play', turn: 0, sel: null, follow: null,
    players: [
      { name: 'You', bot: false, score: 12, last: null, hand: [C(5), C(9)], down: [C(2), null, null, null], up: [C(7), null, null, null] },
      { name: 'Mira', bot: true, score: 0, last: null, hand: [C(4)], down: [null, null, null, null], up: [null, null, null, null] },
      { name: 'Oskar', bot: true, score: 30, last: null, hand: [C(6)], down: [null, null, null, null], up: [null, null, null, null] },
    ],
    pile: [C(9)], gone: new Array(14).fill(0), log: ['Round 2: Mira starts.'],
  };
  const b = memory(); b.setItem('sweep-game-v1', JSON.stringify(old));
  const st = createStorage(b), g = st.loadGame();
  assert.equal(g.level, 'sharp'); assert.equal(g.speed, 'slow');
  assert.equal(g.state.round, 2); assert.deepEqual(g.state.players.map(p => p.score), [12, 0, 30]);
  assert.deepEqual(g.state.history, [{ winner: 1, pts: null, mine: 12 }]);
  const v = viewFor(g.state, 0);
  assert.ok(legalActions(v).length > 0);
  assert.equal(applyAction(g.state, 0, { type: 'play', rank: 9, count: 1 }).ok, true);
  st.saveGame(g);
  assert.equal(b.getItem('sweep-game-v1'), null, 'the old copy is cleared once the new one is saved');
  assert.equal(migrateV1(null), null); assert.equal(migrateV1({ players: [] }), null);
});

test('PWA: manifest and service worker list real files, and every module the site loads is cached for offline play', () => {
  const man = JSON.parse(read('manifest.webmanifest'));
  assert.equal(man.display, 'standalone'); assert.equal(man.start_url, './');
  for (const i of man.icons) assert.ok(existsSync(path.join(root, i.src)), i.src);
  assert.ok(man.icons.some(i => i.sizes === '192x192') && man.icons.some(i => i.sizes === '512x512') && man.icons.some(i => i.purpose === 'maskable'));
  const sw = read('sw.js');
  const shell = [...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  for (const f of shell) if (f !== './') assert.ok(existsSync(path.join(root, f)), 'sw.js lists a missing file: ' + f);
  // walk the import graph from main.js: everything must be in the offline list
  const seen = new Set();
  const visit = f => { if (seen.has(f)) return; seen.add(f); for (const i of imports(f)) visit(path.posix.join(path.posix.dirname(f), i)); };
  visit('js/main.js');
  for (const f of seen) assert.ok(shell.includes(f), f + ' is not in the service worker list');
  for (const f of ['index.html', 'css/sweep.css', 'manifest.webmanifest']) assert.ok(shell.includes(f));
  const html = read('index.html');
  assert.ok(html.includes('rel="manifest"') && html.includes('apple-touch-icon') && html.includes('type="module" src="js/main.js"'));
  assert.ok(read('js/main.js').includes("serviceWorker.register('./sw.js')"));
});

test('single-file build: one self-contained HTML with single-player only', () => {
  const r = buildSingle();
  const html = readFileSync(r.out, 'utf8');
  assert.ok(r.files.includes('js/engine.js') && r.files.includes('js/bots.js') && r.files.includes('js/app.js'));
  assert.ok(!r.files.some(f => f.includes('net/') || f.includes('online')), 'no online code');
  assert.ok(!/peerjs|class HostRoom|GuestClient|makeTransport|serviceWorker\.register|manifest\.webmanifest/i.test(html));
  assert.ok(!/<script[^>]+src=/.test(html) && !/<link[^>]+stylesheet[^>]+href="(?!https:\/\/fonts)/.test(html), 'no local files are referenced');
  assert.ok(!/^\s*(import|export)\s/m.test(html.match(/<script>([\s\S]*)<\/script>/)[1]), 'no module syntax left');
  assert.ok(html.includes('<style>') && html.includes('id="app"') && html.includes('claude:search'));
  new vm.Script(html.match(/<script>([\s\S]*)<\/script>/)[1]); // parses as a classic script
  assert.equal(readFileSync(r.out, 'utf8'), (buildSingle(), readFileSync(r.out, 'utf8')), 'the build is repeatable');
  assert.ok(bundle('js/main-single.js').code.length > 20000);
});

test('no accounts, trackers or personal details anywhere in the shipped files', () => {
  const files = ['index.html', 'sw.js', 'manifest.webmanifest', 'css/sweep.css', 'README.md', 'docs/APP.md', 'package.json',
    ...readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js')).map(f => 'js/' + f),
    ...readdirSync(path.join(root, 'js/net')).map(f => 'js/net/' + f)].filter(f => existsSync(path.join(root, f)));
  const hosts = new Set();
  for (const f of files) {
    const text = read(f);
    assert.ok(!/google-analytics|googletagmanager|gtag\(|facebook|segment\.com|mixpanel|sentry|hotjar|apiKey|api_key/i.test(text), f + ' has a tracker or key');
    assert.ok(!/@gmail\.com|\/Users\//.test(text), f + ' has a personal detail');
    if (!f.endsWith('.md')) for (const m of text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) hosts.add(m[1]);
  }
  // the only outside hosts the game ever talks to: the font, the PeerJS library (and, inside PeerJS, its free broker)
  assert.deepEqual([...hosts].filter(h => h !== '127.0.0.1' && h !== 'www.w3.org').sort(), ['fonts.googleapis.com', 'unpkg.com']);
});
