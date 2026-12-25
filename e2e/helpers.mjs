// Shared bits for the browser tests: find Playwright, serve the site with
// python3 -m http.server, and bridge the loopback transport between separate
// browser contexts (the hub lives here, in the test process: no network).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { LoopbackHub } from '../js/net/transport.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Playwright is not a dependency of this repo. Point PLAYWRIGHT_DIR at any node_modules that has it.
export function loadPlaywright() {
  const dirs = [process.env.PLAYWRIGHT_DIR, path.join(root, 'node_modules'), path.join(os.homedir(), 'projects/scribe/node_modules')].filter(Boolean);
  for (const d of dirs) { try { return createRequire(path.join(d, 'x.js'))('playwright'); } catch (e) { /* next */ } }
  throw new Error('Playwright not found. Set PLAYWRIGHT_DIR to a node_modules folder that contains it.');
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
export async function startServer() {
  const port = Number(process.env.SWEEP_PORT) || await freePort();
  const proc = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error(`python3 -m http.server could not use port ${port} (already in use?)`);
    try { const r = await fetch(base + 'index.html'); if (r.ok && (await r.text()).includes('<title>Sweep card game</title>')) return { base, port, stop: () => proc.kill() }; } catch (e) { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('python3 -m http.server did not start on port ' + port);
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function waitFor(fn, what = 'condition', ms = 30000, every = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(every);
  }
}

// The loopback hub for browser tests. attach(context, label) gives every page
// in that context window.__sweepBridge; `inbox[label]` records every message
// that was delivered to that context (what a curious guest could see in devtools).
export function makeBridge() {
  const hub = new LoopbackHub();
  const inbox = {};
  const pages = new Map(); // page -> {instance, transports: Map}
  const closeAll = st => { for (const t of st.transports.values()) t.close(); st.transports.clear(); };
  async function attach(context, label) {
    inbox[label] = [];
    await context.exposeBinding('__sweepBridge', async ({ page }, call) => {
      let st = pages.get(page);
      if (!st) { st = { instance: call.instance, transports: new Map() }; pages.set(page, st); page.on('close', () => closeAll(st)); }
      if (st.instance !== call.instance) { closeAll(st); st.instance = call.instance; } // the page was reloaded
      const send = (type, args) => page.evaluate(ev => window.__sweepBridgeEvent && window.__sweepBridgeEvent(ev), { tid: call.tid, type, args }).catch(() => {});
      if (call.op === 'connect') {
        const t = hub.makeTransport();
        st.transports.set(call.tid, t);
        t.onMessage((from, msg) => { inbox[label].push(msg); send('message', [from, msg]); });
        t.onPeerJoin(id => send('join', [id]));
        t.onPeerLeave(id => send('leave', [id]));
        try { await t.connect({ role: call.role, code: call.code }); return { ok: true }; } catch (e) { st.transports.delete(call.tid); return { error: e.code || 'network' }; }
      }
      const t = st.transports.get(call.tid);
      if (call.op === 'send' && t) t.send(call.to, call.msg);
      if (call.op === 'close' && t) { t.close(); st.transports.delete(call.tid); }
      return { ok: true };
    });
  }
  return { hub, inbox, attach };
}

// Layout checks used on every device: nothing sticks out of the screen and your cards are at the bottom.
export async function layoutProblems(page) {
  return page.evaluate(() => {
    const out = [], W = innerWidth, H = innerHeight, de = document.documentElement;
    if (de.scrollWidth > W + 1) out.push(`page is wider than the screen (${de.scrollWidth} > ${W})`);
    if (de.scrollHeight > H + 1) out.push(`page is taller than the screen (${de.scrollHeight} > ${H})`);
    const box = id => document.getElementById(id).getBoundingClientRect();
    for (const id of ['opp', 'table', 'mine', 'hand', 'act', 'play', 'pile']) {
      const r = box(id);
      if (r.width === 0 || r.height === 0) out.push(`#${id} has no size`);
      if (r.left < -1 || r.right > W + 1) out.push(`#${id} sticks out sideways (${Math.round(r.left)}..${Math.round(r.right)} of ${W})`);
      if (r.top < -1 || r.bottom > H + 1) out.push(`#${id} sticks out top/bottom (${Math.round(r.top)}..${Math.round(r.bottom)} of ${H})`);
    }
    const mine = box('mine'), table = box('table'), opp = box('opp');
    if (!(opp.top <= table.top && table.top < mine.top)) out.push('order is not: other players, pile, your cards');
    if (H - mine.bottom > 40) out.push(`your cards are not at the bottom (gap ${Math.round(H - mine.bottom)})`);
    for (const c of document.querySelectorAll('#stacks .card, #pile .card.top')) {
      const r = c.getBoundingClientRect();
      if (r.left < -1 || r.right > W + 1 || r.top < -1 || r.bottom > H + 1) out.push('a table card is off screen');
    }
    return out;
  });
}
