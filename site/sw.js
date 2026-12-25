// Offline cache and Android Web Share Target handler.
// Only handles same-origin static files; never sends user text or pictures anywhere.
"use strict";

// Publishing puts the commit here (tools/stamp.mjs). A copy that still says "dev" always asks the network first.
const VERSION = "dev";
// And the fingerprints of the scripts and styles of that version. A proxy may hand out an old copy of this
// file, or of a script, for hours, and the server ignores ?v=. So nothing is stored unless it all matches.
const HASHES = {};
const CACHE_NAME = `web-thermal-print-${VERSION}`;
const SHARE_CACHE = "web-thermal-print-share";

const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./logo.svg",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-192.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./raster.js",
  "./codes.js",
  "./layout.js",
  "./editor.js",
  "./connect.js",
  "./feed.js",
  "./core.js",
  "./zlib.js",
  "./models.js",
  "./catalog.js",
  "./transports.js",
  "./app.js",
  "./drivers/yhk.js",
  "./drivers/escpos.js",
  "./drivers/cat.js",
  "./drivers/luck.js",
  "./drivers/labels.js",
  "./drivers/pocket.js",
];

function scopeUrl(path) {
  return new URL(path, self.registration.scope).href;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // All or nothing. A page that has moved on, or a script that doesn't match, ends it here, and the
    // browser tries again on a later visit.
    const download = async (asset) => {
      const options = { cache: "reload", ...(HASHES[asset] && { integrity: HASHES[asset] }) };
      const response = await fetch(new Request(`${scopeUrl(asset)}?v=${VERSION}`, options));
      if (!response.ok) throw new Error(`${asset}: ${response.status}`);
      const isPage = asset === "./" || asset.endsWith(".html");
      if (VERSION !== "dev" && isPage && !(await response.clone().text()).includes(`app.js?v=${VERSION}"`)) {
        throw new Error(`${asset}: not version ${VERSION}`);
      }
      return response;
    };
    await download("./"); // the quick way to find out it's the wrong version
    const responses = await Promise.all(ASSETS.map(download));
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(ASSETS.map((asset, i) => cache.put(scopeUrl(asset), responses[i])));
  })());
});

// A new version waits, so it never swaps files under an open page, until the page says the user agreed.
self.addEventListener("message", (event) => {
  if (event.data === "update") event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith("web-thermal-print-") && key !== CACHE_NAME && key !== SHARE_CACHE)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

async function handleShareTarget(request) {
  try {
    const form = await request.formData();
    const file = form.get("picture");
    const cache = await caches.open(SHARE_CACHE);
    if (file && typeof file.arrayBuffer === "function" && file.size > 0) {
      await cache.put(
        scopeUrl("./__shared__/image"),
        new Response(file, { headers: { "Content-Type": file.type || "application/octet-stream" } }),
      );
      return Response.redirect(scopeUrl("./?shared=image"), 303);
    }
    const parts = [form.get("title"), form.get("text"), form.get("url")]
      .filter((part) => typeof part === "string" && part.trim())
      .map((part) => part.trim());
    const unique = [];
    for (const part of parts) {
      if (!unique.some((existing) => existing === part || existing.includes(part))) unique.push(part);
    }
    if (unique.length) {
      await cache.put(
        scopeUrl("./__shared__/text"),
        new Response(unique.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } }),
      );
      return Response.redirect(scopeUrl("./?shared=text"), 303);
    }
  } catch {
    // Fall through to normal launch if the shared payload can't be parsed.
  }
  return Response.redirect(scopeUrl("./"), 303);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const sharePath = new URL("./share-target", self.registration.scope).pathname;
  if (request.method === "POST" && url.pathname === sharePath) {
    event.respondWith(handleShareTarget(request));
    return;
  }

  if (request.method !== "GET") return;
  if (!url.href.startsWith(self.registration.scope)) return;
  if (url.pathname === new URL("./sw.js", self.registration.scope).pathname) return;

  const isNavigate = request.mode === "navigate";
  const cacheKey = isNavigate ? scopeUrl("./index.html") : new URL(url.pathname, url.origin).href;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const wanted = url.searchParams.get("v");
    if (VERSION !== "dev" && (isNavigate || !wanted || wanted === VERSION)) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }
    try {
      const response = await fetch(request, VERSION === "dev" ? { cache: "no-cache" } : undefined);
      if (VERSION === "dev" && response.ok) await cache.put(cacheKey, response.clone());
      return response;
    } catch {
      return (await cache.match(cacheKey)) ?? new Response("Offline", { status: 503, statusText: "Offline" });
    }
  })());
});
