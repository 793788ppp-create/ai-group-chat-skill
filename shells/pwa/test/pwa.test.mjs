// PWA 静态自查：manifest 合法、SW 注册与缓存清单、界面关键元素、
// core 浏览器入口无 Node 专有 API。真机安装/离线/CORS 无法在此验证，如实标注于 README。
import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pwa = join(here, '..')
const read = (rel) => readFileSync(join(pwa, rel), 'utf8')

test('manifest.json 合法：名称/standalone/图标齐全且文件存在', () => {
  const manifest = JSON.parse(read('manifest.json'))
  assert.equal(manifest.name, 'AI群聊')
  assert.equal(manifest.short_name, 'AI群聊')
  assert.equal(manifest.display, 'standalone')
  assert.ok(manifest.start_url)
  const sizes = manifest.icons.map((i) => i.sizes)
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'))
  for (const icon of manifest.icons) {
    assert.ok(existsSync(join(pwa, icon.src)), `图标缺失 ${icon.src}`)
  }
})

test('index.html 引用 manifest/SW 入口与关键界面元素', () => {
  const html = read('index.html')
  assert.match(html, /rel="manifest"/)
  assert.match(html, /name="viewport"/)
  for (const id of ['messages', 'mode', 'memberChips', 'topic', 'sendBtn',
    'stopBtn', 'summaryBtn', 'memberList', 'monthlyLimit', 'clearKeysBtn',
    'exportBtn', 'importFile']) {
    assert.ok(html.includes(`id="${id}"`), `缺少元素 #${id}`)
  }
  for (const mode of ['roundtable', 'independent', 'debate', 'review']) {
    assert.ok(html.includes(`value="${mode}"`), `缺少模式 ${mode}`)
  }
})

test('service worker：缓存界面+core，不缓存跨源/API', () => {
  const sw = read('sw.js')
  assert.match(sw, /addEventListener\('install'/)
  assert.match(sw, /addEventListener\('fetch'/)
  assert.match(sw, /core\/src\/index\.js/)
  // 跨源与非 GET 直接走网络（API 回复与 key 不进缓存）
  assert.match(sw, /url\.origin !== self\.location\.origin/)
  assert.match(sw, /method !== 'GET'/)
  const app = read('app.js')
  assert.match(app, /serviceWorker\.register\('sw\.js'\)/)
})

test('app.js 复用 core 引擎，key 只存本机并如实标注', () => {
  const app = read('app.js')
  assert.match(app, /from '\.\.\/\.\.\/core\/src\/index\.js'/)
  assert.match(app, /createGroupChat/)
  assert.match(app, /key 保存在本机浏览器存储/)
  // 导出默认不含 key，含 key 需警告确认
  assert.match(app, /exportWithKeys/)
  assert.match(app, /文件泄露等于 key 泄露/)
  // 超 3 位成员先弹成本预估确认
  assert.match(app, /preview\.members\.length > 3/)
  // 总结为本地拼装并如实标注，不虚构
  assert.match(app, /本地拼装版：未调用模型/)
})

test('预设模板八家齐全，只含地址与模型名不含 key', () => {
  const presets = read('presets.js')
  for (const name of ['DeepSeek', '千问', 'Kimi', '豆包', 'GPT', 'Gemini', 'Grok', 'Claude']) {
    assert.ok(presets.includes(name), `缺少预设 ${name}`)
  }
  assert.doesNotMatch(presets, /sk-[A-Za-z0-9]/)
})

test('localStorage 适配器实现 core 存储接口', () => {
  const storage = read('storage-local.js')
  for (const method of ['loadMembers', 'saveMembers', 'loadUsage', 'saveUsage',
    'loadStop', 'saveStop', 'clearStop']) {
    assert.ok(storage.includes(method), `缺少存储方法 ${method}`)
  }
})

// ---------- v0.5.1 GPT 审查修复回归 ----------
test('v0.5.1 key 绑定：同名换 baseUrl 后旧 key 不可用，地址未变保留', async () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  const { keyStore } = await import('../storage-local.js')
  const member = { id: 'm-1', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }
  assert.equal(keyStore.set(member, 'secret-1'), true)
  assert.equal(keyStore.get(member), 'secret-1')
  // 导入配置同名同 ID 但换了地址：旧 key 绝不发给新地址
  assert.equal(keyStore.get({ ...member, baseUrl: 'https://evil.example.com/v1' }), undefined)
  // 尾斜杠差异不算换地址
  assert.equal(keyStore.get({ ...member, baseUrl: 'https://api.deepseek.com/v1/' }), 'secret-1')
  // 作废绑定
  assert.deepEqual(keyStore.invalidateFor(['m-1']), ['DeepSeek'])
  assert.equal(keyStore.get(member), undefined)
  // 导入文件 key 只接受 ID+地址完全匹配的绑定条目
  const r = keyStore.importBound({
    'm-1': { key: 'secret-2', baseUrl: 'https://api.deepseek.com/v1', name: 'DeepSeek' },
    'm-2': { key: 'secret-3', baseUrl: 'https://evil.example.com/v1', name: '冒充者' },
  }, [member, { id: 'm-2', name: '冒充者', baseUrl: 'https://api.example.com/v1' }])
  assert.deepEqual(r.accepted, ['DeepSeek'])
  assert.deepEqual(r.rejected, ['冒充者'])
  assert.equal(keyStore.get(member), 'secret-2')
  // 旧版按名存的 key 迁移绑定当前地址；成员不存在的丢弃
  store.set('ai-group-chat:keys', JSON.stringify({ DeepSeek: 'legacy-key', 幽灵: 'ghost-key' }))
  keyStore.migrateLegacy([member])
  assert.equal(keyStore.get(member), 'legacy-key')
  assert.ok(!JSON.stringify(keyStore.all()).includes('ghost-key'))
  // clearAll 如实返回
  assert.equal(keyStore.clearAll(), true)
  assert.equal(keyStore.get(member), undefined)
  delete globalThis.localStorage
})

test('v0.5.1 SW 只清自己前缀缓存、动态请求不缓存、只缓存成功响应', () => {
  const sw = read('sw.js')
  assert.match(sw, /k\.startsWith\(CACHE_PREFIX\)/)
  assert.match(sw, /SHELL_PATHS\.has\(url\.pathname\)/)
  assert.match(sw, /res\.ok && res\.status === 200/)
  assert.match(sw, /ai-group-chat-v0\.5\.1/)
})

test('v0.5.1 app 导入后刷新设置输入框并作废换地址旧 key，失败如实提示', () => {
  const app = read('app.js')
  assert.match(app, /function refreshSettingsInputs/)
  // 导入分支调用刷新（防导入预算被旧输入框覆盖）
  const importBlock = app.slice(app.indexOf("$('importFile').onchange"))
  assert.match(importBlock, /refreshSettingsInputs\(\)/)
  assert.match(importBlock, /invalidateFor/)
  assert.match(importBlock, /旧 key 已作废/)
  assert.match(app, /清除 key 失败/)
  assert.match(app, /key 未保存/)
  assert.match(app, /migrateLegacy/)
})
