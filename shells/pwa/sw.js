// Service Worker：离线打开界面。
// 只缓存同源静态文件（界面 + core 引擎）；API 调用（跨源 POST）走网络，
// 绝不缓存成员回复与 key。清理时只删自己前缀的旧缓存，
// 不动同源其他应用的缓存；同源动态请求不进缓存。
const CACHE_PREFIX = 'ai-group-chat-'
const CACHE = 'ai-group-chat-v0.5.1'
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
// 静态清单的绝对路径集合：只有清单内文件才允许进缓存
const SHELL_PATHS = new Set(
  SHELL_FILES.map((f) => new URL(f, self.location.href).pathname),
)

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
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE)
          .map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  // 跨源请求与非 GET（厂商 API 调用）直接走网络，不缓存
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return
  // 同源但不在静态清单内（动态接口/其他应用路径）：走网络，绝不缓存
  if (!SHELL_PATHS.has(url.pathname)) return
  event.respondWith(
    caches.match(event.request).then((cached) =>
      cached ?? fetch(event.request).then((res) => {
        // 只缓存成功响应，错误页/重定向不进缓存
        if (res.ok && res.status === 200) {
          const copy = res.clone()
          caches.open(CACHE).then((cache) => cache.put(event.request, copy))
        }
        return res
      }),
    ),
  )
})
