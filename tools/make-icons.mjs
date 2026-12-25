// Dev-time only: renders icons/icon.svg to the PNG sizes the PWA manifest and
// iOS need. Needs Playwright (any install): PLAYWRIGHT_DIR=/path/to/node_modules node tools/make-icons.mjs
// The PNGs are committed, so nobody needs to run this to use or deploy the game.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.env.PLAYWRIGHT_DIR || path.join(os.homedir(), 'projects/scribe/node_modules');
const { chromium } = createRequire(path.join(dir, 'x.js'))('playwright');
const svg = readFileSync(path.join(root, 'icons/icon.svg'), 'utf8');
const browser = await chromium.launch();
// [file, size, padding fraction (maskable icons need a safe zone), square background]
for (const [file, size, pad, square] of [['icon-192.png', 192, 0, false], ['icon-512.png', 512, 0, false], ['icon-maskable-512.png', 512, 0.1, true], ['apple-touch-icon.png', 180, 0, true]]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  const inner = Math.round(size * (1 - 2 * pad));
  await page.setContent(`<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:${square ? '#083a26' : 'transparent'}"><div style="width:${inner}px;height:${inner}px">${svg}</div></body>`);
  writeFileSync(path.join(root, 'icons', file), await page.screenshot({ omitBackground: !square }));
  await page.close();
}
await browser.close();
console.log('icons written');
