// Service worker mínimo del Presentador DEC: solo permite instalarlo como app («Agregar a pantalla principal»).
// No guarda nada en caché: siempre se ve la versión publicada.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
