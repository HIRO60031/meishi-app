const CACHE_NAME = 'meishihub-v1.11.0';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css?v=1.11.0',
  './icons/icon.svg',
  './js/kana.js?v=1.11.0',
  './js/db.js?v=1.11.0',
  './js/security.js?v=1.11.0',
  './js/cropper.js?v=1.11.0',
  './js/camera.js?v=1.11.0',
  './js/ocr.js?v=1.11.0',
  './js/drive.js?v=1.11.0',
  './js/sample.js?v=1.11.0',
  './js/app.js?v=1.11.0'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // API通信（Google Drive / Gemini / GIS）は常にネットワーク優先でキャッシュしない
  if (url.origin !== self.location.origin) {
    return;
  }
  // Network-First: オンライン時は常に最新のアプリファイルを取得して即時反映し、オフライン時のみキャッシュを使用
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
