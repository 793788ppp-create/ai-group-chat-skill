// Service Worker：离线打开界面。
// 只缓存同源静态文件（界面 + core 引擎）；API 调用（跨源 POST）走网络，
// 绝不缓存成员回复与 key。
const CACHE = 'ai-group-chat-v0.5.0'
const SHELL_FILES = [
  './',
  './index.html',
  './app.js',
  './styles.css',
  './manifest.json',
  './presets.js',
  './storage-local.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  '../../core/src/index.js',
  '../../core/src/engine.js',
  '../../core/src/members.js',
  '../../core/src/context.js',
  '../../core/src/estimate.js',
  '../../core/src/provider.js',
  '../../core/src/storage-memory.js',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  // 跨源请求与非 GET（厂商 API 调用）直接走网络，不缓存
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return
  event.respondWith(
    caches.match(event.request).then((cached) =>
      cached ?? fetch(event.request).then((res) => {
        const copy = res.clone()
        caches.open(CACHE).then((cache) => cache.put(event.request, copy))
        return res
      }),
    ),
  )
})
