// Service worker do site: só mostra as notificações de venda para os donos (página /pedidos).
// Não guarda cache nem intercepta páginas.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "ALIANCE®", {
    body: d.body || "",
    icon: "/assets/icon-192.png",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || "/pedidos" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/pedidos", self.location.origin).href;
  e.waitUntil((async () => {
    const abertas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const aba = abertas.find((c) => c.url.startsWith(self.location.origin));
    if (aba) {
      try { await aba.navigate(url); } catch {}
      return aba.focus();
    }
    return self.clients.openWindow(url);
  })());
});
