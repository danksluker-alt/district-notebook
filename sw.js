const V = "dn-7";
const FILES = ["./", "index.html", "platform.js", "manifest.webmanifest", "vendor/pdf.min.js", "vendor/pdf.worker.min.js", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];
self.addEventListener("install", e => e.waitUntil(caches.open(V).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x.startsWith("dn-") && x !== V).map(x => caches.delete(x)))).then(() => self.clients.claim())));
/* newest version when online, saved copy when not */
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  if (u.pathname.includes("/vendor/") || u.pathname.includes("/icons/")){ e.respondWith(caches.match(e.request).then(r => r || fetch(e.request))); return; }
  const net = fetch(e.request, {cache:"no-cache"}).then(r => { if (r.ok){ const c = r.clone(); e.waitUntil(caches.open(V).then(k => k.put(e.request, c))); } return r; });
  const late = new Promise(res => setTimeout(async () => res(await caches.match(e.request, {ignoreSearch:true})), 3000));
  e.respondWith(Promise.race([net, late.then(r => r || net)]).catch(() => caches.match(e.request, {ignoreSearch:true}).then(r => r || caches.match("index.html"))));
});
