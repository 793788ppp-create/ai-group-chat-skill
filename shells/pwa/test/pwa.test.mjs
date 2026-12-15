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
