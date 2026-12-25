// Website / app entry: the full game with online play, plus the service
// worker so single-player keeps working with no connection.
import { startApp } from './app.js';
import { createStorage } from './storage.js';
import { createOnline } from './online.js';

const storage = createStorage();
startApp({ storage, online: createOnline({ storage }) });

if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => {}); });
}
