'use strict';
// Bump APP_VERSION in version.js on every deploy, otherwise installed clients keep serving the old files.
importScripts('version.js');
const CACHE = `babytrack-v${APP_VERSION}`;
const SHELL = ['./', 'index.html', 'version.js', 'app.js', 'sync.js', 'vendor/qrcode.js', 'vendor/jsQR.js', 'style.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache (GitHub Pages sends max-age=600), otherwise a new
  // cache could be filled with the previous deploy's files.
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// Cache first, so the app opens offline.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
