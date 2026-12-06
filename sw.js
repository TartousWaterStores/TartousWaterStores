var CACHE_NAME = "tartous-wms-v18";
var ASSETS_TO_CACHE = ["./", "./index.html", "./app.js", "./manifest.json", "./icon-192.png", "./icon-512.png"];
var NETWORK_FIRST = ["/", "/index.html", "/app.js", "/manifest.json"];

self.addEventListener("install", function (e) {
  self.skipWaiting();
  /* إضافة كل ملف على حدة: غياب ملف واحد (مثل الأيقونات) لا يُفشل تثبيت العامل بالكامل */
  e.waitUntil(caches.open(CACHE_NAME).then(function (c) {
    return Promise.all(ASSETS_TO_CACHE.map(function (a) { return c.add(a).catch(function () {}); }));
  }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE_NAME; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (e) {
  var url = new URL(e.request.url);

  /* طلبات الخادم (Apps Script) لا تُخزَّن أبداً */
  if (url.hostname.indexOf("script.google.com") !== -1 || url.hostname.indexOf("script.googleusercontent.com") !== -1) {
    e.respondWith(fetch(e.request));
    return;
  }

  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;

  var isAppShell = NETWORK_FIRST.some(function (p) { return url.pathname.endsWith(p); });
  if (isAppShell) {
    e.respondWith(
      fetch(e.request).then(function (r) {
        if (r && r.ok) { var copy = r.clone(); caches.open(CACHE_NAME).then(function (c) { c.put(e.request, copy); }); }
        return r;
      }).catch(function () { return caches.match(e.request); })
    );
    return;
  }

  e.respondWith(caches.open(CACHE_NAME).then(function (c) {
    return c.match(e.request).then(function (hit) {
      return hit || fetch(e.request).then(function (r) {
        if (r && r.ok) c.put(e.request, r.clone());   /* لا نخزّن ردود الخطأ (404...) */
        return r;
      });
    });
  }));
});
