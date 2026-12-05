var CACHE_NAME = "tartous-wms-v13";
var ASSETS_TO_CACHE = ["./", "./index.html", "./app.js", "./manifest.json", "./icon-192.png", "./icon-512.png"];
var NETWORK_FIRST = ["/", "/index.html", "/app.js", "/manifest.json"];

self.addEventListener("install", function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE_NAME).then(function (c) { return c.addAll(ASSETS_TO_CACHE); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE_NAME; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (e) {
  var url = new URL(e.request.url);

  /* استثناء روابط Google Apps Script تماماً من الكاش (Network Only) */
  if (url.hostname.indexOf("script.google.com") !== -1 || url.hostname.indexOf("script.googleusercontent.com") !== -1) {
    e.respondWith(fetch(e.request));
    return;
  }

  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;

  var isAppShell = NETWORK_FIRST.some(function (p) { return url.pathname.endsWith(p); });
  if (isAppShell) {
    e.respondWith(
      fetch(e.request).then(function (r) {
        var copy = r.clone();
        caches.open(CACHE_NAME).then(function (c) { c.put(e.request, copy); });
        return r;
      }).catch(function () { return caches.match(e.request); })
    );
    return;
  }

  e.respondWith(caches.open(CACHE_NAME).then(function (c) {
    return c.match(e.request).then(function (hit) {
      return hit || fetch(e.request).then(function (r) { c.put(e.request, r.clone()); return r; });
    });
  }));
});
