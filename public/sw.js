// Service worker mínimo: permite instalar la app. Siempre va a la red (los chats deben estar al día).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
