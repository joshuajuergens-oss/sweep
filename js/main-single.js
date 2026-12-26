// Entry for the one-file, single-player build (dist/sweep-single.html):
// no online play, no service worker. Built by tools/build-single.mjs.
import { startApp } from './app.js';
import { createStorage } from './storage.js';

startApp({ storage: createStorage(), online: null });
