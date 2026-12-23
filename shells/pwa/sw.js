// Service Worker：离线打开界面。
// 只缓存同源静态文件（界面 + core 引擎）；API 调用（跨源 POST）走网络，
// 绝不缓存成员回复与 key。
// 缓存名按应用作用域（部署路径）隔离：同源多个部署/其他应用互不干扰；
// 激活时只删自有作用域旧缓存与已知旧版缓存名，不删同源其他应用；
// 读取限定当前缓存，不用全局 caches.match 串到别的部署。
const SCOPE_PATH = (() => {
  try { return new URL(self.registration.scope).pathname } catch { return '/' }
})()
// 作用域标识：可读路径片段 + 短哈希（防 /a-b/ 与 /a/b/ 撞名）
const SCOPE_ID = (() => {
  const readable = SCOPE_PATH.replace(/^\/|\/$/g, '').replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'root'
  let hash = 5381
  for (const ch of SCOPE_PATH) hash = ((hash << 5) + hash + ch.charCodeAt(0)) >>> 0
  return `${readable}-${hash.toString(36)}`
})()
const CACHE_PREFIX = `ai-group-chat-${SCOPE_ID}-`
const CACHE = `${CACHE_PREFIX}v0.5.5-iter7`
// 作用域隔离前的旧版缓存名（已知名单，激活时一并清理）
const LEGACY_CACHES = ['ai-group-chat-v0.5.0', 'ai-group-chat-v0.5.1']
const SHELL_FILES = [
  './',
  './index.html',
  './app.js',
  './styles.css',
  './manifest.json',
  './presets.js',
  './storage-local.js',
  './selection.js',
  './transcript-export.js',
  './member-drafts.js',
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
          .filter((k) => k !== CACHE &&
            (k.startsWith(CACHE_PREFIX) || LEGACY_CACHES.includes(k)))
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
    // 限定当前缓存读取，不串到同源其他部署/应用的缓存
    caches.match(event.request, { cacheName: CACHE }).then((cached) =>
      cached ?? fetch(event.request).then((res) => {
        // 只缓存静态清单内 200 响应，错误页/重定向不进缓存
        if (res.ok && res.status === 200) {
          const copy = res.clone()
          caches.open(CACHE).then((cache) => cache.put(event.request, copy))
        }
        return res
      }),
    ),
  )
})
