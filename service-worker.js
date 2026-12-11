const CACHE = "la-mia-scorta-v3";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./utils.js",
  "./supabase-config.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Dati autenticati: mai salvarli nella Cache API e mai servirne una copia vecchia.
  if (url.hostname.endsWith(".supabase.co") || request.headers.has("authorization") || request.headers.has("apikey")) {
    event.respondWith(fetch(request));
    return;
  }

  // Open Food Facts deve restare aggiornato; in assenza di rete restituisce una risposta neutra.
  if (url.hostname.endsWith("openfoodfacts.org")) {
    event.respondWith(
      fetch(request).catch(() => new Response(JSON.stringify({ status: 0 }), {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }))
    );
    return;
  }

  // Per la pagina principale proviamo prima la rete, così gli iPhone ricevono subito gli aggiornamenti.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) caches.open(CACHE).then((cache) => cache.put("./index.html", response.clone()));
          return response;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // File statici: risposta rapida dalla cache e aggiornamento in background.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request).then((response) => {
        if ((response.ok || response.type === "opaque") && ["http:", "https:"].includes(url.protocol)) {
          caches.open(CACHE).then((cache) => cache.put(request, response.clone()));
        }
        return response;
      });
      return cached || network;
    })
  );
});
