/* Service worker : application utilisable hors connexion (ou avec un réseau faible dans la rue).
 *
 * - coquille (HTML, JS, CSS, MapLibre, icônes) : pré-chargée, servie depuis le cache puis mise à jour ;
 * - pages HTML : réseau d'abord (versions à jour), cache si hors ligne ;
 * - panneaux (data/panneaux.geojson) et état terrain (api/etat) : réseau d'abord, cache si hors ligne ;
 * - fond de carte OpenFreeMap : cache d'abord (tuiles déjà vues dispo hors ligne), limité en taille ;
 * - le reste de l'API (comptes, checks, signalements) : jamais mis en cache.
 *
 * Changer VERSION à chaque modification de la coquille.
 */
const VERSION = "2026-12-23-3";
const SHELL = `collage-shell-${VERSION}`;
const DATA = "collage-data";
const TILES = "collage-tiles";
const MAX_TILES = 3000;

const SHELL_FILES = [
  "./", "index.html", "compte.html", "app.js", "compte.js", "app.css", "manifest.webmanifest",
  "pwa.js", "vendor/maplibre-gl.js", "vendor/maplibre-gl.css",
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/favicon-32.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: "reload" })))));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if (k.startsWith("collage-shell-") && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

// La page demande d'activer tout de suite la nouvelle version (bouton « Mettre à jour »).
self.addEventListener("message", (e) => { if (e.data === "skipWaiting") self.skipWaiting(); });

// `key` : clé de cache (par défaut la requête ; pour les pages, le chemin sans paramètres,
// sinon chaque lien « ?p=… » créerait une entrée).
async function networkFirst(req, cacheName, timeoutMs = 4000, key = req) {
  const cache = await caches.open(cacheName);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
    ]);
    if (res.ok) cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, cacheName, limit) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    if (limit) trim(cache, limit);
  }
  return res;
}

let trimming = false;
async function trim(cache, limit) {
  if (trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - limit; i++) await cache.delete(keys[i]);   // les plus anciennes
  } finally { trimming = false; }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(req, { ignoreSearch: true });
  const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
  return hit || (await net) || Response.error();
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    if (url.pathname === "/api/etat") return e.respondWith(networkFirst(req, DATA));
    if (url.pathname.startsWith("/api/")) return;                       // comptes : jamais en cache
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return;   // administration : jamais en cache
    if (url.pathname.startsWith("/data/")) return e.respondWith(networkFirst(req, DATA, 6000));
    if (req.mode === "navigate")
      return e.respondWith(networkFirst(req, SHELL, 4000, url.pathname === "/" ? "./" : url.pathname.slice(1))
        .catch(() => caches.match("./")));
    return e.respondWith(staleWhileRevalidate(req));
  }

  if (url.hostname === "tiles.openfreemap.org") {
    // Style (petit, peut changer) : réseau d'abord ; tuiles, polices, sprites : cache d'abord.
    if (url.pathname.startsWith("/styles/")) return e.respondWith(networkFirst(req, TILES));
    return e.respondWith(cacheFirst(req, TILES, MAX_TILES));
  }
});
