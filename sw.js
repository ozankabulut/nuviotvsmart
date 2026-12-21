var CACHE_NAME = "nuvio-vidaa-v4";
var ASSETS = [
  "./",
  "./index.html",
  "./vidaa.html",
  "./manifest.json",
  "./boot-guard.js",
  "./core-js.bundle.js",
  "./nuvio.env.js",
  "./app.bundle.js",
  "./assets/runtime/legacy-features.js",
  "./assets/runtime/plugin-worker.js",
  "./assets/brand/ic_splash_logo.webp",
  "./assets/brand/splash.webp",
  "./assets/libs/qrcode-generator.js",
  "./assets/libs/quickjs-emscripten.global.js",
  "./assets/libs/ass.min.js",
  "./assets/libs/hls.min.js",
  "./assets/libs/dash.all.min.js",
  "./css/bundle.css"
];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(function (cache) {
        // Cache each file on its own: dev serving (npm run serve:vidaa) has no
        // css/bundle.css, and one missing file must not fail the whole install.
        return Promise.all(
          ASSETS.map(function (asset) {
            return cache.add(new Request(asset, { cache: "reload" })).catch(function () {});
          })
        );
      })
      .then(function () {
        return self.skipWaiting();
      })
      .catch(function (err) {
        console.warn("[SW] Cache install warning:", err);
      })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (n) {
              return n.indexOf("nuvio-vidaa-") === 0 && n !== CACHE_NAME;
            })
            .map(function (n) {
              return caches.delete(n);
            })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  if (req.url.indexOf(self.location.origin) !== 0) return;

  // Never touch media range requests or video stream files
  if (req.headers && req.headers.get("range")) return;
  if (/\.(mkv|mp4|m4v|webm|m3u8|ts|mpd|mov)(\?|$)/i.test(req.url)) return;

  var normalizedRequest = req;
  if (req.url.indexOf("?") !== -1) {
    var url = new URL(req.url);
    url.search = "";
    normalizedRequest = new Request(url.toString());
  }

  function updateCacheFromNetwork() {
    return fetch(req, { cache: "no-store" }).then(function (response) {
      if (!response || !response.ok) {
        throw new Error("App resource unavailable");
      }
      // Only cache full 200 responses; other 2xx codes (204, 206) pass through.
      if (response.status === 200) {
        var clone = response.clone();
        return caches
          .open(CACHE_NAME)
          .then(function (cache) {
            return cache.put(normalizedRequest, clone);
          })
          .then(function () {
            return response;
          })
          .catch(function () {
            return response;
          });
      }
      return response;
    });
  }

  var pathname = "";
  try {
    pathname = new URL(req.url).pathname || "";
  } catch (err) {
    pathname = req.url;
  }

  var isDocumentRequest = req.mode === "navigate" || req.destination === "document";
  var isImmutableAsset =
    !isDocumentRequest &&
    (/\.[0-9a-f]{16}\.(?:js|css)$/i.test(pathname) ||
      /\/assets\/(?:libs|brand|fonts)\//i.test(pathname) ||
      /\.(?:woff2?|ttf|otf|wasm)$/i.test(pathname));

  if (isImmutableAsset) {
    e.respondWith(
      caches.open(CACHE_NAME).then(function (cache) {
        return cache.match(normalizedRequest).then(function (cached) {
          return cached || updateCacheFromNetwork();
        });
      })
    );
    return;
  }

  var isAppShellRequest =
    isDocumentRequest ||
    req.destination === "script" ||
    req.destination === "worker" ||
    req.destination === "style" ||
    req.destination === "font" ||
    req.destination === "image" ||
    /\.(html|js|css|wasm)(\?|$)/i.test(req.url);

  if (isAppShellRequest) {
    e.respondWith(
      // Check the network at app launch; reuse this build's cache when offline.
      updateCacheFromNetwork().catch(function (error) {
        return caches.open(CACHE_NAME).then(function (cache) {
          return cache.match(normalizedRequest).then(function (cached) {
            if (cached) return cached;
            if (isDocumentRequest) {
              return cache.match("./index.html");
            }
            throw error;
          });
        });
      })
    );
    return;
  }

  e.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match(normalizedRequest).then(function (response) {
        return response || fetch(req);
      });
    })
  );
});
