// Makes dist/sweep-single.html: ONE self-contained file with the single-player
// game only (no online play, no service worker, no manifest). This is the copy
// for places that take a single HTML file, like a Claude artifact.
//
//   node tools/build-single.mjs
//
// No npm packages. It is a deliberately tiny bundler that relies on the house
// rules of js/: only `import { a, b } from './file.js'` (no default imports, no
// `as`, no `import *`), only `export` in front of declarations, and no two
// modules using the same top-level name. Breaking a rule fails the build.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = 'js/main-single.js';
const IMPORT = /^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?[ \t]*$/gm;

export function bundle(entry = ENTRY) {
  const order = [], seen = new Set();
  const visit = file => {
    if (seen.has(file)) return;
    seen.add(file);
    let src = readFileSync(path.join(root, file), 'utf8');
    for (const m of src.matchAll(IMPORT)) {
      if (/\bas\b/.test(m[1])) throw new Error(`${file}: "import { x as y }" is not supported by the single-file build`);
      visit(path.posix.join(path.posix.dirname(file), m[2]));
    }
    src = src.replace(IMPORT, '');
    if (/^\s*import[\s('"*{]/m.test(src)) throw new Error(`${file}: unsupported import form`);
    if (/^export\s+(default|\{|\*)/m.test(src)) throw new Error(`${file}: only "export const/function/class" is supported`);
    src = src.replace(/^export\s+(?=(async\s+)?(function|const|let|class)\b)/gm, '');
    if (/^export\b/m.test(src)) throw new Error(`${file}: unsupported export form`);
    order.push(`// ---- ${file} ----\n${src.trim()}\n`);
  };
  visit(entry);
  // One strict block: a name declared twice is a syntax error, which we check right here.
  const code = `(() => {\n"use strict";\n{\n${order.join('\n')}\n}\n})();`;
  new vm.Script(code, { filename: 'sweep-single.js' });
  return { code, files: [...seen] };
}

export function buildSingle() {
  const { code, files } = bundle();
  if (files.some(f => f.includes('net/') || f.endsWith('online.js'))) throw new Error('online code leaked into the single-player build');
  let html = readFileSync(path.join(root, 'index.html'), 'utf8');
  const css = readFileSync(path.join(root, 'css/sweep.css'), 'utf8');
  const must = (re, to) => { if (!re.test(html)) throw new Error('index.html no longer matches ' + re); html = html.replace(re, to); };
  must(/<link rel="stylesheet" href="css\/sweep\.css">/, () => `<style>\n${css}</style>`);
  must(/<script type="module" src="js\/main\.js"><\/script>/, () => `<script>\n${code.replace(/<\/script/gi, '<\\/script')}\n</script>`);
  // things that only make sense on the website
  html = html.replace(/^<link rel="(manifest|icon|apple-touch-icon)"[^>]*>\n/gm, '').replace(/^<meta name="(apple-mobile-web-app[^"]*|mobile-web-app-capable|theme-color)"[^>]*>\n/gm, '');
  html = html.replace('against computer bots or online with friends, built for phones.', 'for one person against computer bots, built for phones.')
    .replace('Play against bots or online with friends using a game code.', 'Play against computer bots.');
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  const out = path.join(root, 'dist/sweep-single.html');
  writeFileSync(out, html);
  return { out, bytes: Buffer.byteLength(html), files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = buildSingle();
  console.log(`wrote ${path.relative(root, r.out)} (${r.bytes} bytes) from ${r.files.length} modules: ${r.files.join(', ')}`);
}
