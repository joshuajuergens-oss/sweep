// Website / app entry: the full game with online play, plus the service
// worker so single-player keeps working with no connection.
import { startApp } from './app.js';
import { createStorage } from './storage.js';
import { createOnline } from './online.js';

const storage = createStorage();
startApp({ storage, online: createOnline({ storage }) });

// Not inside a Capacitor app: there the files ship with the app, and on Android the page is
// served from a local https address, where a service worker would register and only get in the way.
const inNativeApp = !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !inNativeApp) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => {}); });
}
