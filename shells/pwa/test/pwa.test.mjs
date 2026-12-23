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
    'exportBtn', 'importFile', 'selectionLine', 'selectAllBtn', 'swStatus']) {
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
    'reserveUsage', 'settleUsage', 'loadStop', 'saveStop', 'clearStop']) {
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
  // 旧版按名存的 key 无授权地址依据：不自动迁移、不按当前地址绑定、不可用
  store.set('ai-group-chat:keys', JSON.stringify({ DeepSeek: 'legacy-key', 幽灵: 'ghost-key' }))
  assert.equal(keyStore.get(member), undefined)
  assert.deepEqual(keyStore.legacyKeyNames().sort(), ['DeepSeek', '幽灵'].sort())
  assert.equal(keyStore.discardLegacyKeys(), true)
  assert.deepEqual(keyStore.legacyKeyNames(), [])
  assert.ok(!JSON.stringify(keyStore.all()).includes('legacy-key'))
  // clearAll 如实返回
  assert.equal(keyStore.clearAll(), true)
  assert.equal(keyStore.get(member), undefined)
  delete globalThis.localStorage
})

test('SW 作用域隔离缓存名、只清自有+已知旧版、限定当前缓存读取', () => {
  const sw = read('sw.js')
  assert.match(sw, /self\.registration\.scope/)
  assert.match(sw, /ai-group-chat-\$\{SCOPE_ID\}-/)
  assert.match(sw, /v0\.5\.5/)
  assert.match(sw, /LEGACY_CACHES = \['ai-group-chat-v0\.5\.0', 'ai-group-chat-v0\.5\.1'\]/)
  assert.match(sw, /k\.startsWith\(CACHE_PREFIX\) \|\| LEGACY_CACHES\.includes\(k\)/)
  assert.match(sw, /caches\.match\(event\.request, \{ cacheName: CACHE \}\)/)
  assert.match(sw, /SHELL_PATHS\.has\(url\.pathname\)/)
  assert.match(sw, /res\.ok && res\.status === 200/)
  // 注册失败/成功都给界面离线状态，不静默忽略
  const app = read('app.js')
  assert.match(app, /swStatus/)
  assert.match(app, /离线缓存：已就绪/)
  assert.match(app, /离线缓存：注册失败/)
  assert.doesNotMatch(app, /离线缓存失败不影响使用/)
})

test('v0.5.1 app 导入后刷新设置输入框并作废换地址旧 key，失败如实提示', () => {
  const app = read('app.js')
  assert.match(app, /function refreshSettingsInputs/)
  // 导入分支调用刷新（防导入预算被旧输入框覆盖）
  const importBlock = app.slice(app.indexOf("$('importFile').onchange"))
  assert.match(importBlock, /refreshSettingsInputs\(\)/)
  assert.match(importBlock, /validateImportPayload/)
  assert.match(importBlock, /applyImport/)
  assert.match(importBlock, /旧 key 已作废/)
  assert.match(app, /清除 key 失败/)
  assert.match(app, /key 未保存/)
  // 旧版按名 key 不自动迁移：只检测并提示重新填写
  assert.doesNotMatch(app, /migrateLegacy/)
  assert.match(app, /legacyKeyNames/)
  assert.match(app, /重新填写/)
  // debate 任何规模先确认；空选发送前拦截零调用（DOM 层无法在此跑，静态断言顺序）
  assert.match(app, /mode === 'debate' \|\| preview\.members\.length > 3/)
  const startBlock = app.slice(app.indexOf('async function startDiscussion'))
  assert.ok(startBlock.indexOf('isEmptySelection(selection)') <
    startBlock.indexOf('previewEstimate'), '空选拦截必须在预估/调用之前')
  assert.match(app, /未选成员/)
  assert.match(app, /零调用/)
  // 导出默认不含 key；明文备份须勾选+二次确认+警告
  assert.match(app, /再次确认：文件含全部 key 明文/)
  assert.match(app, /exportWithKeys'\]\)\.checked = false|exportWithKeys.*checked = false/)
})

// ---------- v0.5.2 外壳修复回归（GPT v0.5.1 复审） ----------
// 说明：DOM 层（真实浏览器点击/渲染）无法在此环境跑，相关行为测
// 可测层级（selection 状态机/storage 逻辑/SW 模拟/CLI 子进程），
// 界面接线用静态断言并在此注明，不冒充真机验证。

function mockLocalStorage(failKeys = new Set()) {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      if (failKeys.has(k)) throw new Error('QuotaExceededError')
      store.set(k, String(v))
    },
    removeItem: (k) => store.delete(k),
  }
  return store
}

test('适配器 reserve/settle：两份适配器共享同一 localStorage 不丢账、预留挡超支', async () => {
  const store = mockLocalStorage()
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  const a = createLocalStorageAdapter()
  const b = createLocalStorageAdapter() // 第二实例/第二标签页的适配器
  const month = '2026-12'
  // 限额 900：第一场预留 801 后，第二场预留 801 必须被挡（发送前预留）
  const r1 = await a.reserveUsage({ month, amount: 801, limit: 900, memberName: 'A' })
  assert.equal(r1.ok, true)
  const r2 = await b.reserveUsage({ month, amount: 801, limit: 900, memberName: 'A' })
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'insufficient')
  // 第一场实际 800 结算后，余量 100，第二场 801 仍挡、100 可预留
  assert.deepEqual((await a.settleUsage({ month, reservationId: r1.reservationId, actual: 800, memberName: 'A' })).used, 800)
  assert.equal((await b.reserveUsage({ month, amount: 801, limit: 900, memberName: 'A' })).ok, false)
  const r3 = await b.reserveUsage({ month, amount: 100, limit: 900, memberName: 'A' })
  assert.equal(r3.ok, true)
  assert.equal((await b.settleUsage({ month, reservationId: r3.reservationId, actual: 100, memberName: 'A' })).used, 900)
  const ledger = JSON.parse(store.get('ai-group-chat:usage'))
  assert.equal(ledger[month].total_tokens, 900)
  assert.equal(ledger[month].calls, 2)
  assert.deepEqual(ledger[month].reservations, {})
  // 限额充足时两实例各预留各结算，总量不丢
  const r4 = await a.reserveUsage({ month: '2027-01', amount: 800, limit: 0, memberName: 'A' })
  const r5 = await b.reserveUsage({ month: '2027-01', amount: 800, limit: 0, memberName: 'A' })
  await a.settleUsage({ month: '2027-01', reservationId: r4.reservationId, actual: 800, memberName: 'A' })
  const done = await b.settleUsage({ month: '2027-01', reservationId: r5.reservationId, actual: 800, memberName: 'A' })
  assert.equal(done.used, 1600)
  // 过期预留（>30 分钟）自动清理，不永久占额度
  const stale = JSON.parse(store.get('ai-group-chat:usage'))
  stale['2027-02'] = { total_tokens: 0, calls: 0, members: {},
    reservations: { old: { amount: 900, memberName: 'A', ts: Date.now() - 31 * 60 * 1000 } } }
  store.set('ai-group-chat:usage', JSON.stringify(stale))
  assert.equal((await a.reserveUsage({ month: '2027-02', amount: 900, limit: 900, memberName: 'A' })).ok, true)
  delete globalThis.localStorage
})

test('账本损坏：loadUsage 返回 error 且 data=null 不回退空账，reserve/settle 拒绝', async () => {
  const store = mockLocalStorage()
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  const adapter = createLocalStorageAdapter()
  store.set('ai-group-chat:usage', '{不可解析')
  const loaded = adapter.loadUsage()
  assert.equal(loaded.data, null)
  assert.ok(loaded.error)
  const r = await adapter.reserveUsage({ month: '2026-12', amount: 10, limit: 900, memberName: 'A' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'ledger_error')
  assert.equal((await adapter.settleUsage({ month: '2026-12', reservationId: 'x', actual: 10, memberName: 'A' })).ok, false)
  // 结构不对（数组）同样算损坏
  store.set('ai-group-chat:usage', '[1,2]')
  assert.equal(adapter.loadUsage().data, null)
  assert.ok(adapter.loadUsage().error)
  // 无账本才是空账
  store.delete('ai-group-chat:usage')
  assert.deepEqual(adapter.loadUsage(), { data: {} })
  // saveUsage 写入失败返回 { ok:false }
  mockLocalStorage(new Set(['ai-group-chat:usage']))
  assert.equal(adapter.saveUsage({}).ok, false)
  delete globalThis.localStorage
})

test('导入校验：字段/重复/地址/设置数值任一不合规整体拒绝零写入', async () => {
  const store = mockLocalStorage()
  const { validateImportPayload, applyImport } = await import('../storage-local.js')
  store.set('ai-group-chat:members', JSON.stringify([{ id: 'm-1', name: '旧成员' }]))
  const bad = {
    members: [
      { id: 'm-1', name: '甲', baseUrl: 'https://api.example.com/v1', model: 'x', enabled: true },
      { id: 'm-1', name: '甲', baseUrl: 'ftp://bad.example.com', model: 42, enabled: 'yes' },
      { name: '  ', baseUrl: '不是地址', model: '' },
    ],
    settings: { monthlyBudgetTokens: -5, maxTokensPerMember: '800' },
  }
  const v = validateImportPayload(bad)
  assert.equal(v.ok, false)
  for (const kw of ['重复', 'baseUrl', 'model', 'enabled', 'name', 'monthlyBudgetTokens', 'maxTokensPerMember']) {
    assert.ok(v.errors.some((e) => e.includes(kw)), `校验错误应列明 ${kw}：${v.errors.join('；')}`)
  }
  const r = applyImport(bad, { oldMembers: [] })
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'validate')
  // 零写入：旧成员原样保留
  assert.deepEqual(JSON.parse(store.get('ai-group-chat:members')), [{ id: 'm-1', name: '旧成员' }])
  delete globalThis.localStorage
})

test('导入回滚：设置写入失败不报完成且回滚成员/设置', async () => {
  const store = mockLocalStorage(new Set(['ai-group-chat:settings']))
  const { applyImport, settingsStore } = await import('../storage-local.js')
  const oldMembers = [{ id: 'm-1', name: '甲', baseUrl: 'https://api.example.com/v1', model: 'x', enabled: true }]
  store.set('ai-group-chat:members', JSON.stringify(oldMembers))
  store.set('ai-group-chat:settings', JSON.stringify({ monthlyBudgetTokens: 555, maxTokensPerMember: 800 }))
  const r = applyImport({
    members: [{ id: 'm-1', name: '甲', baseUrl: 'https://api.example.com/v1', model: 'y', enabled: true }],
    settings: { monthlyBudgetTokens: 777, maxTokensPerMember: 800 },
  }, { oldMembers })
  assert.equal(r.ok, false)
  assert.ok(!r.error.includes('导入完成。'), '设置写入失败绝不提示导入完成')
  assert.ok(r.notWritten.includes('设置（额度等）'))
  // 成员已回滚、设置保持旧值 555（未被写成 777）
  assert.deepEqual(JSON.parse(store.get('ai-group-chat:members')), oldMembers)
  assert.equal(settingsStore.get().monthlyBudgetTokens, 555)
  delete globalThis.localStorage
})

test('导入成功摘要：地址/启用/额度变化列明，换地址旧 key 作废、不匹配 key 拒绝', async () => {
  const store = mockLocalStorage()
  const { applyImport, keyStore } = await import('../storage-local.js')
  const oldMembers = [
    { id: 'm-1', name: '甲', baseUrl: 'https://old.example.com/v1', model: 'x', enabled: true },
    { id: 'm-2', name: '乙', baseUrl: 'https://api.example.com/v1', model: 'x', enabled: false },
  ]
  store.set('ai-group-chat:members', JSON.stringify(oldMembers))
  store.set('ai-group-chat:settings', JSON.stringify({ monthlyBudgetTokens: 555, maxTokensPerMember: 800 }))
  keyStore.set(oldMembers[0], 'old-key')
  const r = applyImport({
    members: [
      { id: 'm-1', name: '甲', baseUrl: 'https://new.example.com/v1', model: 'x', enabled: true },
      { id: 'm-2', name: '乙', baseUrl: 'https://api.example.com/v1', model: 'x', enabled: true },
    ],
    settings: { monthlyBudgetTokens: 777 },
    keys: { 'm-2': { key: 'k2', baseUrl: 'https://evil.example.com/v1', name: '乙' } },
  }, { oldMembers })
  assert.equal(r.ok, true)
  assert.ok(r.changes.some((c) => c.includes('接口地址') && c.includes('new.example.com')))
  assert.ok(r.changes.some((c) => c.includes('启用状态')))
  assert.ok(r.changes.some((c) => c.includes('月度 token 上限：555 → 777')))
  assert.deepEqual(r.invalidatedNames, ['甲'])
  assert.equal(keyStore.get({ id: 'm-1', name: '甲', baseUrl: 'https://new.example.com/v1' }), undefined)
  assert.deepEqual(r.rejectedKeys, ['乙'])
  delete globalThis.localStorage
})

test('名单状态机：空选不恢复全员，未指定/主动选全员/空选可区分', async () => {
  const { allSelection, toggleSelection, removeFromSelection, isEmptySelection,
    selectionOnly, selectionLabel } = await import('../selection.js')
  // 未指定 = 默认全员，only 不传
  assert.equal(selectionOnly(allSelection()), undefined)
  assert.match(selectionLabel(allSelection(), ['甲', '乙']), /全部启用成员（未指定/)
  // 主动选一位 -> 子集；再取消 -> 空选，不恢复全员
  let s = toggleSelection(allSelection(), '甲')
  assert.deepEqual(selectionOnly(s), ['甲'])
  s = toggleSelection(s, '甲')
  assert.equal(isEmptySelection(s), true)
  assert.deepEqual(selectionOnly(s), [])
  assert.match(selectionLabel(s, ['甲', '乙']), /空选/)
  // 停用最后一个选中者 -> 空选保持
  s = removeFromSelection(toggleSelection(allSelection(), '甲'), '甲')
  assert.equal(isEmptySelection(s), true)
  // 主动选全员与未指定文案可区分
  const both = toggleSelection(toggleSelection(allSelection(), '甲'), '乙')
  assert.match(selectionLabel(both, ['甲', '乙']), /主动选全员/)
  assert.notEqual(selectionLabel(both, ['甲', '乙']), selectionLabel(allSelection(), ['甲', '乙']))
})

test('SW 模拟：作用域隔离、激活只删自有+旧版、限定读取、动态/跨源绕过', async () => {
  const { runInNewContext } = await import('node:vm')
  const swCode = read('sw.js')
  function loadSw(scope) {
    const handlers = {}
    const cacheStore = new Map()
    const matchCalls = []
    const caches = {
      open: async (name) => {
        if (!cacheStore.has(name)) cacheStore.set(name, new Map())
        return { addAll: async () => {}, put: async (req, res) => cacheStore.get(name).set(req.url, res) }
      },
      keys: async () => [...cacheStore.keys()],
      delete: async (name) => cacheStore.delete(name),
      match: async (req, opts) => { matchCalls.push(opts); return undefined },
    }
    const self = {
      location: { href: `https://example.com${scope}sw.js`, origin: 'https://example.com' },
      registration: { scope: `https://example.com${scope}` },
      addEventListener: (type, fn) => { handlers[type] = fn },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    }
    runInNewContext(swCode, { self, caches, URL, console,
      fetch: async () => ({ ok: true, status: 200, clone() { return this } }) })
    return { handlers, cacheStore, matchCalls }
  }
  // 两个部署作用域缓存名不同
  const a = loadSw('/app-a/')
  const b = loadSw('/app-b/')
  let installedA
  a.handlers.install({ waitUntil: (p) => { installedA = p } })
  await installedA
  let installedB
  b.handlers.install({ waitUntil: (p) => { installedB = p } })
  await installedB
  const [nameA] = [...a.cacheStore.keys()]
  const [nameB] = [...b.cacheStore.keys()]
  assert.match(nameA, /^ai-group-chat-app-a-[a-z0-9]+-v0\.5\.5-iter7$/)
  assert.notEqual(nameA, nameB)
  // 激活：删自有作用域旧缓存与已知旧版名，保留其他应用/其他部署
  a.cacheStore.set(nameA.replace('v0.5.5', 'v0.5.4'), new Map())
  a.cacheStore.set('ai-group-chat-v0.5.0', new Map())
  a.cacheStore.set('ai-group-chat-v0.5.1', new Map())
  a.cacheStore.set('other-app-cache', new Map())
  a.cacheStore.set(nameB, new Map())
  let activated
  a.handlers.activate({ waitUntil: (p) => { activated = p } })
  await activated
  assert.deepEqual([...a.cacheStore.keys()].sort(), [nameA, nameB, 'other-app-cache'].sort())
  // 静态清单内请求：限定当前缓存读取
  let responded
  a.handlers.fetch({ request: { url: 'https://example.com/app-a/index.html', method: 'GET' },
    respondWith: (p) => { responded = p } })
  await responded
  assert.deepEqual(a.matchCalls, [{ cacheName: nameA }])
  // 动态/跨源/非 GET 绕过（不 respondWith）
  for (const request of [
    { url: 'https://example.com/api/models', method: 'GET' },
    { url: 'https://other.example.com/app-a/index.html', method: 'GET' },
    { url: 'https://example.com/app-a/index.html', method: 'POST' },
  ]) {
    let called = false
    a.handlers.fetch({ request, respondWith: () => { called = true } })
    assert.equal(called, false, `${request.method} ${request.url} 应绕过缓存`)
  }
})

test('CLI：--only 缺值报错退出不全员、--check 传名单、debate 先确认', async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const cli = join(here, '..', '..', 'standalone', 'cli.mjs')
  const attempt = async (args) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [cli, ...args])
      return { code: 0, stdout, stderr }
    } catch (e) {
      return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
    }
  }
  // --only 缺值（无参数/紧跟选项）：非零退出，甲乙都不出场
  for (const args of [['--mock', '--only'], ['--mock', '--only', '--check']]) {
    const r = await attempt(args)
    assert.notEqual(r.code, 0)
    assert.ok(!r.stdout.includes('mock 回复'))
    assert.match(r.stderr, /--only 缺少值/)
  }
  // --check 传递指定名单
  const check = await attempt(['--mock', '--check', '--only', '乙'])
  assert.equal(check.code, 0)
  assert.deepEqual(JSON.parse(check.stdout).members, ['乙'])
  // debate --mock 无 --yes（非交互）：明示确认、零发言、非零退出
  const debate = await attempt(['--mock', '--mode', 'debate', '话题'])
  assert.notEqual(debate.code, 0)
  assert.ok(!debate.stdout.includes('mock 回复'))
  assert.match(debate.stderr, /任何规模都需先确认/)
  // debate --yes 正常跑；roundtable 指定名单只出场指定者
  const debateYes = await attempt(['--mock', '--mode', 'debate', '--yes', '话题'])
  assert.equal(debateYes.code, 0)
  assert.ok(debateYes.stdout.includes('mock 回复'))
  const onlyOne = await attempt(['--mock', '--only', '乙', '话题'])
  assert.equal(onlyOne.code, 0)
  assert.ok(onlyOne.stdout.includes('—— 乙 ——'))
  assert.ok(!onlyOne.stdout.includes('—— 甲 ——'))
})

test('plugin/panel.html 仅检测：无直连发送入口，标注正式讨论去向', () => {
  const panel = readFileSync(join(here, '..', '..', '..', 'plugin', 'panel.html'), 'utf8')
  assert.ok(!panel.includes('/chat/completions'))
  assert.match(panel, /仅检测/)
  assert.match(panel, /讨论入口已移除/)
  assert.match(panel, /ai_group_chat/)
  assert.match(panel, /PWA/)
})

// ---------- v0.5.3 回归（GPT v0.5.2 复审 C/E） ----------

test('复审C PWA 契约：预算不足 reason=insufficient 带 used/reserved，结算 reserved 归零', async () => {
  const store = mockLocalStorage()
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  const a = createLocalStorageAdapter()
  const month = '2026-12'
  const denied = await a.reserveUsage({ month, amount: 801, limit: 1, memberName: '甲' })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'insufficient')
  assert.equal(denied.used, 0)
  assert.equal(denied.reserved, 0)
  const ok = await a.reserveUsage({ month, amount: 801, limit: 900, memberName: '甲' })
  assert.equal(ok.ok, true)
  const settled = await a.settleUsage({ month, reservationId: ok.reservationId, actual: 800, memberName: '甲' })
  assert.equal(settled.used, 800)
  assert.equal(settled.reserved, 0)
  // 未知费用待核对
  const ok2 = await a.reserveUsage({ month, amount: 50, limit: 900, memberName: '甲' })
  const unk = await a.settleUsage({ month, reservationId: ok2.reservationId, actual: 0, memberName: '甲', unknown: 50 })
  assert.equal(unk.reserved, 0)
  assert.equal(unk.unknownTokens, 50)
  assert.equal(unk.used, 800)
  delete globalThis.localStorage
})

test('复审C Web Locks 跨页互斥：两适配器并发预留只放行一笔', async () => {
  // Node 自带 navigator.locks；两份适配器模拟两标签页并发预留
  assert.equal(typeof navigator.locks?.request, 'function')
  const store = mockLocalStorage()
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  const a = createLocalStorageAdapter()
  const b = createLocalStorageAdapter()
  const args = { month: '2026-12', amount: 801, limit: 900, memberName: '甲' }
  const [r1, r2] = await Promise.all([a.reserveUsage(args), b.reserveUsage(args)])
  assert.deepEqual([r1.ok, r2.ok].sort(), [false, true])
  const ledger = JSON.parse(store.get('ai-group-chat:usage'))
  assert.equal(Object.keys(ledger['2026-12'].reservations).length, 1)
  delete globalThis.localStorage
})

test('复审E 导入地址校验与核心一致：公网明文 HTTP 拒绝、本机 HTTP 放行', async () => {
  mockLocalStorage()
  const { validateImportPayload } = await import('../storage-local.js')
  const member = { name: '甲', model: 'm', apiKeyEnv: 'K' }
  const pub = validateImportPayload({ members: [{ ...member, baseUrl: 'http://example.invalid/v1' }] })
  assert.equal(pub.ok, false)
  assert.match(pub.errors.join('\n'), /https/)
  const local = validateImportPayload({ members: [{ ...member, baseUrl: 'http://127.0.0.1:11434/v1' }] })
  assert.equal(local.ok, true)
  const lan = validateImportPayload({ members: [{ ...member, baseUrl: 'http://192.168.1.10:11434/v1' }] })
  assert.equal(lan.ok, true)
  const https = validateImportPayload({ members: [{ ...member, baseUrl: 'https://example.com/v1' }] })
  assert.equal(https.ok, true)
  // 绑定 key 的授权地址同样拒绝公网 HTTP
  const badKey = validateImportPayload({
    members: [{ ...member, id: 'm1', baseUrl: 'https://example.com/v1' }],
    keys: { m1: { key: 'k', baseUrl: 'http://example.invalid/v1' } },
  })
  assert.equal(badKey.ok, false)
  delete globalThis.localStorage
})

// ---------- v0.5.3 复审修复回归（A 待核对占用 / D 伪私网域名） ----------

test('复审A localStorage 待核对跨场占用 + 核销幂等（与 core 同口径）', async () => {
  mockLocalStorage()
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  const a = createLocalStorageAdapter()
  const b = createLocalStorageAdapter() // 第二标签页适配器
  const month = '2026-12'
  const ok = await a.reserveUsage({ month, amount: 812, limit: 900, memberName: '甲' })
  assert.equal(ok.ok, true)
  const unk = await a.settleUsage({ month, reservationId: ok.reservationId,
    actual: 0, memberName: '甲', unknown: 812 })
  assert.ok(unk.unknownId)
  assert.equal(unk.unknownRecord.tokens, 812)
  assert.equal(unk.unknownRecord.member, '甲')
  assert.equal(unk.reserved, 0)
  // 已结算 0 + 待核对 812 + 新预留 812 > 900：第二场拒绝
  const denied = await b.reserveUsage({ month, amount: 812, limit: 900, memberName: '甲' })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'insufficient')
  assert.equal(denied.unknownTokens, 812)
  assert.match(denied.error, /请求状态未确认/)
  const listed = await b.listUnknown(month)
  assert.deepEqual(listed.records.map((r) => r.id), [unk.unknownId])
  // charge 按实际 100 入账，重复核销不重复计
  const charged = await b.reconcileUnknown(
    { id: unk.unknownId, action: 'charge', actualTokens: 100 })
  assert.equal(charged.ok, true)
  assert.equal(charged.used, 100)
  assert.equal(charged.unknownTokens, 0)
  const again = await a.reconcileUnknown(
    { id: unk.unknownId, action: 'charge', actualTokens: 999 })
  assert.equal(again.alreadyResolved, true)
  assert.equal(again.used, 100)
  assert.deepEqual((await a.listUnknown(month)).records, [])
  delete globalThis.localStorage
})

test('复审D 导入/绑定伪私网域名拒绝明文 HTTP，真实内网放行', async () => {
  mockLocalStorage()
  const { validateImportPayload, keyStore } = await import('../storage-local.js')
  const member = { name: '甲', model: 'm', apiKeyEnv: 'K' }
  for (const baseUrl of [
    'http://127.0.0.1.evil.example/v1',
    'http://192.168.1.1.evil.example/v1',
    'http://10.evil.example/v1',
    'http://172.16.evil.example/v1',
  ]) {
    const v = validateImportPayload({ members: [{ ...member, baseUrl }] })
    assert.equal(v.ok, false, `${baseUrl} 导入应拒绝`)
    // 绑定 key 的授权地址同口径拒绝
    const badKey = validateImportPayload({
      members: [{ ...member, id: 'm1', baseUrl: 'https://example.com/v1' }],
      keys: { m1: { key: 'k', baseUrl } },
    })
    assert.equal(badKey.ok, false, `${baseUrl} 绑定应拒绝`)
    // keyStore.set 直接绑定同口径拒绝
    assert.equal(keyStore.set({ id: 'm1', name: '甲', baseUrl }, 'secret'), false,
      `${baseUrl} keyStore.set 应拒绝`)
    assert.equal(keyStore.get({ id: 'm1', name: '甲', baseUrl }), undefined)
  }
  for (const baseUrl of [
    'http://192.168.1.10:11434/v1',
    'http://[::1]:11434/v1',
    'http://[fd00::1]/v1',
    'http://localhost:11434/v1',
  ]) {
    assert.equal(validateImportPayload({ members: [{ ...member, baseUrl }] }).ok, true,
      `${baseUrl} 导入应放行`)
    assert.equal(keyStore.set({ id: 'm1', name: '甲', baseUrl }, 'secret'), true,
      `${baseUrl} 绑定应放行`)
    assert.equal(keyStore.get({ id: 'm1', name: '甲', baseUrl }), 'secret')
  }
  delete globalThis.localStorage
})

// ---------- v0.5.4 收尾：PWA 待核对展示/核销入口 + CLI 核销子命令 ----------
test('v0.5.4 PWA 待核对：月度栏持续展示、明细列表、charge/release 核销入口接线', () => {
  const html = read('index.html')
  for (const id of ['unknownLine', 'unknownList']) {
    assert.ok(html.includes(`id="${id}"`), `缺少待核对元素 #${id}`)
  }
  assert.match(html, /待核对（请求状态未确认）/)
  const app = read('app.js')
  // 月度栏读账本展示待核对额（刷新后仍在），不是只看讨论结果
  assert.match(app, /monthlyUnknownTokens/)
  assert.match(app, /待核对 \$\{unknown\}/)
  assert.match(app, /chat\.listUnknown\(\)/)
  assert.match(app, /chat\.reconcileUnknown\(/)
  // charge 可填实际 token、release 释放、重复核销提示已核销不重复计
  assert.match(app, /actualInput/)
  assert.match(app, /补记入账（charge）/)
  assert.match(app, /释放占用（release）/)
  assert.match(app, /alreadyResolved/)
  assert.match(app, /已核销过，本次未重复计账/)
  assert.match(app, /请求状态未确认/)
  assert.match(app, /占用月度额度/)
})

test('v0.5.4 CLI 待核对子命令：list/charge/release/重复核销/参数纪律', async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const run = promisify(execFile)
  const cli = join(here, '..', '..', 'standalone', 'cli.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'agc-cli-'))
  const month = new Date().toISOString().slice(0, 7)
  writeFileSync(join(dir, 'usage.json'), JSON.stringify({
    [month]: {
      total_tokens: 0, calls: 0, members: {}, reservations: {},
      unknown_tokens: 912, unknown_calls: 2,
      unknown_records: {
        'unk-1': { id: 'unk-1', tokens: 812, member: '甲', at: 1 },
        'unk-2': { id: 'unk-2', tokens: 100, member: '乙', at: 2 },
      },
      unknown_resolved: {},
    },
  }))
  const attempt = async (args) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [cli, ...args],
        { env: { ...process.env, AI_GROUP_CHAT_DATA_DIR: dir } })
      return { code: 0, stdout, stderr }
    } catch (e) {
      return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
    }
  }
  const listed = await attempt(['--list-unknown'])
  assert.equal(listed.code, 0)
  assert.equal(JSON.parse(listed.stdout).totalUnknownTokens, 912)
  // charge 按实际 950 入账
  const charged = await attempt(['--reconcile-unknown', 'unk-1',
    '--reconcile-action', 'charge', '--actual-tokens', '950'])
  assert.equal(charged.code, 0)
  assert.equal(JSON.parse(charged.stdout).monthlyUsedTokens, 950)
  // 重复核销幂等：alreadyResolved、不重复计
  const again = await attempt(['--reconcile-unknown', 'unk-1',
    '--reconcile-action', 'charge', '--actual-tokens', '950'])
  assert.equal(JSON.parse(again.stdout).alreadyResolved, true)
  assert.equal(JSON.parse(again.stdout).monthlyUsedTokens, 950)
  // release 释放
  const released = await attempt(['--reconcile-unknown', 'unk-2',
    '--reconcile-action', 'release'])
  assert.equal(JSON.parse(released.stdout).monthlyUnknownTokens, 0)
  const ledger = JSON.parse(readFileSync(join(dir, 'usage.json'), 'utf8'))
  assert.equal(ledger[month].total_tokens, 950)
  assert.equal(ledger[month].unknown_tokens, 0)
  // 参数纪律：缺 action / release 带 actual / 负数 actual 均非零退出不改账
  for (const args of [
    ['--reconcile-unknown', 'unk-9'],
    ['--reconcile-unknown', 'unk-9', '--reconcile-action', 'release', '--actual-tokens', '1'],
    ['--reconcile-unknown', 'unk-9', '--reconcile-action', 'charge', '--actual-tokens', '-5'],
    ['--list-unknown', '--reconcile-unknown', 'unk-9', '--reconcile-action', 'release'],
  ]) {
    const r = await attempt(args)
    assert.notEqual(r.code, 0, args.join(' '))
  }
})

// ---------- v0.5.5 GPT v0.5.4 复审修复回归 ----------
const setupLocalStorage = () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  return store
}
const pwaMembers = (n) => [...'AB'].slice(0, n).map((name) => ({
  id: name, name, model: name, baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'DUMMY',
}))
async function pwaEngine({ limit, handler, members = pwaMembers(1) }) {
  const { createGroupChat } = await import('../../../core/src/index.js')
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  const calls = []
  const engine = createGroupChat({
    members: [], storage: createLocalStorageAdapter(),
    monthlyBudgetTokens: limit, getApiKey: () => 'dummy',
    fetchImpl: async (_, opts) => {
      calls.push(JSON.parse(opts.body).model)
      return handler ? handler(calls.length)
        : Response.json({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 100 } })
    },
  })
  return { engine, calls, run: (o = {}) => engine.discuss({ topic: 'X', ...o }) }
}

test('v0.5.5 P0-1 旧页面采用新保存月限：旧页新页均零请求', async () => {
  const store = setupLocalStorage()
  const { createLocalStorageAdapter, settingsStore } = await import('../storage-local.js')
  createLocalStorageAdapter().saveMembers(pwaMembers(1))
  settingsStore.set({ monthlyBudgetTokens: 0 })
  const oldPage = await pwaEngine({ limit: 0 })
  // 共享账本已用 900（另一引擎不限额时结算）
  const spender = await pwaEngine({
    limit: 0,
    handler: () => Response.json({
      choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 900 },
    }),
  })
  await spender.run()
  assert.equal(spender.calls.length, 1)
  // 另一页保存月限 1000 后：新页与旧页都必须被预留门拦下
  settingsStore.set({ monthlyBudgetTokens: 1000 })
  const newPage = await pwaEngine({ limit: 1000 })
  const rNew = await newPage.run()
  const rOld = await oldPage.run()
  assert.equal(newPage.calls.length, 0)
  assert.equal(oldPage.calls.length, 0, '旧页面沿用旧不限额放行')
  assert.equal(rOld.monthlyBudgetHit, true)
  assert.equal(rOld.monthlyBudgetTokens, 1000)
  assert.equal(rNew.monthlyBudgetHit, true)
  assert.equal((await oldPage.engine.monthlyUsage()).monthlyUsedTokens, 900)
  delete globalThis.localStorage
})

test('v0.5.5 P0-1 讨论中途调低月限，下一笔受限；导入设置同规则', async () => {
  setupLocalStorage()
  const { createLocalStorageAdapter, settingsStore, applyImport } =
    await import('../storage-local.js')
  createLocalStorageAdapter().saveMembers(pwaMembers(2))
  settingsStore.set({ monthlyBudgetTokens: 0 })
  // 中途调低：第一位发言时把月限改成 150（已结算 100，下一笔预估>50 被拦）
  const mid = await pwaEngine({
    limit: 0, members: pwaMembers(2),
    handler: () => {
      settingsStore.set({ monthlyBudgetTokens: 150 })
      return Response.json({
        choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 100 },
      })
    },
  })
  const rMid = await mid.run()
  assert.deepEqual(mid.calls, ['A'], '中途调低后第二位仍被放行')
  assert.equal(rMid.monthlyBudgetHit, true)
  // 导入设置：旧引擎不限额，导入月限 100（已用 100）后旧页零请求
  const oldPage = await pwaEngine({ limit: 0 })
  const imported = applyImport(
    { members: pwaMembers(2), settings: { monthlyBudgetTokens: 100 } },
    { oldMembers: pwaMembers(2) })
  assert.equal(imported.ok, true)
  const rOld = await oldPage.run()
  assert.equal(oldPage.calls.length, 0, '导入新月限后旧页面仍放行')
  assert.equal(rOld.monthlyBudgetHit, true)
  delete globalThis.localStorage
})

test('v0.5.5 P0-1 设置失效/读不到暂停提示，不静默当不限', async () => {
  const store = setupLocalStorage()
  const { createLocalStorageAdapter } = await import('../storage-local.js')
  createLocalStorageAdapter().saveMembers(pwaMembers(1))
  for (const bad of ['{', JSON.stringify({ monthlyBudgetTokens: -5 }),
    JSON.stringify({ monthlyBudgetTokens: '' }),
    JSON.stringify({ monthlyBudgetTokens: true })]) {
    store.set('ai-group-chat:settings', bad)
    const page = await pwaEngine({ limit: 0 })
    const r = await page.run()
    assert.equal(page.calls.length, 0, `设置 ${bad} 时仍放行`)
    assert.match(r.error, /暂停|无效|损坏/)
  }
  // 设置读取抛错同样暂停
  const realGet = globalThis.localStorage.getItem
  globalThis.localStorage.getItem = (k) => {
    if (k.endsWith(':settings')) throw Error('mock read failure')
    return realGet(k)
  }
  const page = await pwaEngine({ limit: 0 })
  const r = await page.run()
  assert.equal(page.calls.length, 0)
  assert.match(r.error, /暂停/)
  delete globalThis.localStorage
})

test('v0.5.5 P0-2 保存回调：空值/负数/非数字保留原月限，显式 0 生效', async () => {
  setupLocalStorage()
  const { settingsStore } = await import('../storage-local.js')
  const { runInNewContext } = await import('node:vm')
  const app = read('app.js')
  const save = app.slice(app.indexOf("$('saveSettingsBtn').onclick"),
    app.indexOf("$('clearKeysBtn').onclick"))
  const alerts = []
  const saveLimit = (value) => {
    const controls = { monthlyLimit: { value }, maxTokens: { value: '800' }, saveSettingsBtn: {} }
    runInNewContext(save, {
      $: (id) => controls[id], settingsStore,
      buildChat: () => ({}), refreshUsage: () => {}, updateEstimate: () => {},
      alert: (m) => alerts.push(m), chat: null,
    })
    controls.saveSettingsBtn.onclick()
    return { saved: settingsStore.get().monthlyBudgetTokens, input: controls.monthlyLimit.value }
  }
  settingsStore.set({ monthlyBudgetTokens: 1000, maxTokensPerMember: 800 })
  for (const input of ['-1', '', 'abc', '  ']) {
    const { saved, input: restored } = saveLimit(input)
    assert.equal(saved, 1000, `输入 ${JSON.stringify(input)} 清除了月限`)
    assert.equal(restored, 1000, '输入框未恢复原值')
    assert.match(alerts.at(-1), /未保存|保留原设置/)
  }
  // 显式 0 正常解除限制并提示不限
  assert.equal(saveLimit('0').saved, 0)
  assert.match(alerts.at(-1), /不限/)
  // 正常正数保存
  assert.equal(saveLimit('500').saved, 500)
  delete globalThis.localStorage
})

test('v0.5.5 页面订阅设置变化同步显示与预览（storage 事件接线）', () => {
  const app = read('app.js')
  assert.match(app, /addEventListener\('storage'/)
  assert.match(app, /ai-group-chat:settings/)
  assert.match(app, /refreshSettingsInputs\(\)/)
})

test('迭代1 人设编辑/共享记忆/调试入口与触控区', async () => {
  const html = read('index.html')
  for (const id of ['sharedMemory', 'saveMemoryBtn', 'clearMemoryBtn',
    'debugLine', 'debugRefreshBtn', 'debugExportBtn', 'debugClearBtn', 'debugLogList']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 ${id}`)
  }
  const app = read('app.js')
  assert.match(app, /personaInput/)
  assert.match(app, /sharedMemory: memoryStore\.get\(\)/)
  assert.match(app, /debugLog\.add\('error'/)
  const css = read('styles.css')
  assert.match(css, /min-height: 44px/)
  // memoryStore/debugLog 本机存储：记忆可存取清空，日志抹 key 且封顶
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    const { memoryStore, debugLog } = await import('../storage-local.js')
    assert.equal(memoryStore.get(), '')
    memoryStore.set('老大喜欢短句')
    assert.equal(memoryStore.get(), '老大喜欢短句')
    memoryStore.clear()
    assert.equal(memoryStore.get(), '')
    debugLog.clear()
    debugLog.add('error', '失败 sk-abcdefgh12345678 Bearer abcdefgh12345678')
    const [entry] = debugLog.list()
    assert.ok(!entry.text.includes('abcdefgh12345678'), '日志不得含 key')
    for (let i = 0; i < 60; i++) debugLog.add('info', `e${i}`)
    assert.equal(debugLog.list().length, 50)
  } finally {
    delete globalThis.localStorage
  }
})

test('迭代2 输入防丢：话题草稿/记忆与人设未保存保护', async () => {
  const app = read('app.js')
  // 话题草稿：输入自动存、启动恢复、讨论成功清框防误触重发
  assert.match(app, /draftStore\.set\(value, rev\)/)
  assert.match(app, /if \(draftStore\.get\(\)\) \$\('topic'\)\.value = draftStore\.get\(\)/)
  assert.match(app, /draftStore\.clearIf\(\{ rev: submittedDraftRev/)
  // 草稿不进配置导出/调试导出
  assert.ok(!/topicDraft/.test(app), 'app 不得把草稿写进导出')
  // 记忆未保存保护：非 force 刷新不冲掉，保存/清空 force
  assert.match(app, /el\.value !== memoryLoadedValue && el\.value !== stored/)
  assert.match(app, /refreshMemory\(\{ force: true \}\)/)
  // 人设/模型草稿：重渲染收草稿恢复并标注，key 输入不收，导入丢弃旧草稿
  assert.match(app, /preserveDrafts = true/)
  assert.match(app, /draftNote/)
  assert.match(app, /renderMembers\(\{ preserveDrafts: false \}\)/)
  assert.ok(!/drafts\.set\([^)]*key/i.test(app), 'key 输入不得收草稿')
  // draftStore 本机存储：存取/清空/封顶
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    const { draftStore, TOPIC_DRAFT_MAX } = await import('../storage-local.js')
    draftStore.clear()
    assert.equal(draftStore.get(), '')
    draftStore.set('写一半的话题')
    assert.equal(draftStore.get(), '写一半的话题')
    draftStore.set('x'.repeat(TOPIC_DRAFT_MAX + 100))
    assert.equal(draftStore.get().length, TOPIC_DRAFT_MAX)
    draftStore.clear()
    assert.equal(draftStore.get(), '')
  } finally {
    delete globalThis.localStorage
  }
})

test('迭代3 草稿可靠性：保存状态明示/写失败不静默/多标签页同步不覆盖', async () => {
  const app = read('app.js')
  const html = read('index.html')
  // 话题框下有草稿状态行
  assert.match(html, /id="draftLine"/)
  // 保存成功明示字数、超封顶明示、写失败明说刷新会丢
  assert.match(app, /草稿已自动存本机/)
  assert.match(app, /只存前 \$\{TOPIC_DRAFT_MAX\} 字/)
  assert.match(app, /草稿没存下（本机存储写入失败/)
  assert.match(app, /草稿没清掉（存储写入失败）/)
  // 多标签页同步：订阅草稿键；本页正在打字（聚焦）或有未落盘内容不覆盖
  assert.match(app, /e\.key === DRAFT_STORAGE_KEY/)
  assert.match(app, /current === lastSavedDraft && document\.activeElement !== \$\('topic'\)/)
  assert.match(app, /本页正在写的内容没被覆盖/)
  // 启动恢复草稿时明示
  assert.match(app, /已恢复上次未发草稿/)
  // 草稿仍不进配置导出/调试导出
  assert.ok(!/topicDraft/.test(app), 'app 不得把草稿写进导出')
  // draftStore 写失败如实返回 false（界面据此报警，不假装已保存）
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError') },
    removeItem: () => {},
  }
  try {
    const { draftStore, DRAFT_STORAGE_KEY } = await import('../storage-local.js')
    assert.equal(DRAFT_STORAGE_KEY, 'ai-group-chat:topicDraft')
    assert.equal(draftStore.set('存不下的话题'), false)
    assert.equal(draftStore.clear(), false)
  } finally {
    delete globalThis.localStorage
  }
})

test('迭代4 上一轮记录防丢：白名单/封顶截断/恢复与清除/不进导出', async () => {
  const app = read('app.js')
  const html = read('index.html')
  assert.match(html, /id="clearTranscriptBtn"/)
  assert.match(html, /上一轮讨论记录只存本机浏览器（不进配置导出）/)
  // 成功保存明示三态、启动恢复明示、清除失败明示
  assert.match(app, /本轮记录已存本机，刷新\/重开可恢复/)
  assert.match(app, /回复已截断保存/)
  assert.match(app, /本轮记录没存下（本机存储写入失败）/)
  assert.match(app, /已恢复上一轮讨论记录/)
  assert.match(app, /清除失败：本机存储写入失败/)
  // 记录不进配置导出 payload
  const payloadLine = app.split('\n').find((l) => l.includes('members, settings:'))
  assert.ok(payloadLine && !/transcript/i.test(payloadLine), '导出不得带讨论记录')

  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    const { transcriptStore, TRANSCRIPT_MAX_CHARS } = await import('../storage-local.js')
    // 白名单：多余字段（含 key 样式）不落盘
    const r = transcriptStore.set({
      topic: '话题', mode: 'roundtable', at: '2026-12-21T20:30:00.000Z',
      monthlyUsedTokens: 123, apiKey: 'sk-should-not-persist',
      results: [{ member: '甲', ok: true, reply: '回复', apiKey: 'sk-nope', usage: { total_tokens: 10 } }],
    })
    assert.deepEqual(r, { ok: true, truncated: false })
    const raw = [...store.values()].join('')
    assert.ok(!raw.includes('sk-should-not-persist') && !raw.includes('sk-nope'))
    const got = transcriptStore.get()
    assert.equal(got.topic, '话题')
    assert.equal(got.results[0].reply, '回复')
    assert.equal(got.monthlyUsedTokens, 123)
    // 封顶截断并标记，落盘总量不超封顶太多（截断后 JSON 应 <= 封顶）
    const big = transcriptStore.set({
      topic: '大话题', mode: 'debate', monthlyUsedTokens: 1,
      results: Array.from({ length: 8 }, (_, i) => (
        { member: `成员${i}`, ok: true, reply: '字'.repeat(40000) })),
    })
    assert.deepEqual(big, { ok: true, truncated: true })
    assert.equal(transcriptStore.get().truncated, true)
    assert.ok(JSON.stringify(transcriptStore.get()).length <= TRANSCRIPT_MAX_CHARS)
    // 损坏数据 get 返回 null 不抛错；清除后为 null
    store.set('ai-group-chat:lastTranscript', '{"topic":123}')
    assert.equal(transcriptStore.get(), null)
    assert.equal(transcriptStore.clear(), true)
    assert.equal(transcriptStore.get(), null)
    // 写失败如实 ok=false
    globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError') }
    assert.equal(transcriptStore.set({ topic: 'x', results: [] }).ok, false)
    assert.equal(transcriptStore.clear(), false)
  } finally {
    delete globalThis.localStorage
  }
})

test('迭代5 上一轮记录多标签页同步：新一轮切换/清除停用/讨论中不中途换', async () => {
  const app = read('app.js')
  const html = read('index.html')
  assert.match(html, /另一标签页清掉记录或完成新一轮，本页会同步/)
  // 订阅记录键；清全部存储（key=null）一并跟随
  assert.match(app, /e\.key === TRANSCRIPT_STORAGE_KEY/)
  assert.match(app, /syncDraftFromOtherTab\(e\); syncTranscriptFromOtherTab\(e\)/)
  // 新一轮：总结切过去并明示，不自动刷全文
  assert.match(app, /另一标签页完成了新一轮讨论/)
  assert.match(app, /本页「生成总结」与「导出本轮记录」已切到新一轮/)
  // 清除：总结停用并明示已显示内容保留到刷新
  assert.match(app, /另一标签页已清除本机讨论记录，本页「生成总结」已停用/)
  // 同一轮不重复提示、更旧记录不盖本页新结果（按完成时间判断）
  assert.match(app, /stored\.at === lastDiscussionAt/)
  assert.match(app, /stored\.at < lastDiscussionAt/)
  // 清的是更旧记录时不误杀本页没存下的新结果
  assert.match(app, /clearedAt !== lastDiscussionAt/)
  // 讨论中不中途换记录，结束后再同步
  assert.match(app, /if \(discussing\) \{ pendingTranscriptEvent = e; return \}/)
  assert.match(app, /pendingTranscriptEvent = null/)
  // 键名与存储实际落盘键一致
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    const { transcriptStore, TRANSCRIPT_STORAGE_KEY } = await import('../storage-local.js')
    assert.equal(TRANSCRIPT_STORAGE_KEY, 'ai-group-chat:lastTranscript')
    transcriptStore.set({ topic: '同步话题', results: [{ member: '甲', ok: true, reply: '好' }] })
    assert.ok(store.has(TRANSCRIPT_STORAGE_KEY), '记录必须落在订阅的键上')
    assert.equal(transcriptStore.get().topic, '同步话题')
  } finally {
    delete globalThis.localStorage
  }
})

test('迭代6 导出本轮记录：Markdown 拼装/不含 key/按钮与总结同启停', async () => {
  const { buildTranscriptMarkdown, transcriptFilename } =
    await import('../transcript-export.js')
  const md = buildTranscriptMarkdown({
    topic: '要不要上新版', mode: 'debate', at: '2026-12-23T12:00:00.000Z',
    truncated: true, monthlyUsedTokens: 1234,
    results: [
      { member: '甲', round: 1, ok: true, reply: '先小步上。', usage: { total_tokens: 100 } },
      { member: '乙', ok: false, error: '限流' },
      { member: '丙', ok: false, skipped: true, error: '已停用' },
    ],
  }, '总结正文')
  assert.match(md, /# AI群聊讨论记录/)
  assert.match(md, /话题：要不要上新版/)
  assert.match(md, /模式：debate/)
  assert.match(md, /截断版/)
  assert.match(md, /### 甲（第 1 轮）\n\n先小步上。/)
  assert.match(md, /发言失败：限流/)
  assert.match(md, /已跳过：已停用/)
  assert.match(md, /本轮用量：100 token/)
  assert.match(md, /本月累计：1234 token/)
  assert.match(md, /## 主持人总结\n\n总结正文/)
  assert.doesNotMatch(md, /sk-[A-Za-z0-9]/)
  // 空记录不崩；文件名只用时间不塞话题
  assert.match(buildTranscriptMarkdown(null), /# AI群聊讨论记录/)
  assert.match(transcriptFilename('2026-12-23T12:05:00'), /^ai-group-chat-20261223-1205\.md$/)
  assert.match(transcriptFilename('不是时间'), /^ai-group-chat-\d{8}-\d{4}\.md$/)
  // 界面接线：按钮存在且默认停用，与总结同启停；SW 缓存含新文件
  const app = read('app.js')
  const html = read('index.html')
  const sw = read('sw.js')
  assert.match(html, /<button id="exportTranscriptBtn" disabled>导出本轮记录<\/button>/)
  assert.match(html, /下载为 Markdown 文件存档（不导出配置中保存的API key；讨论正文可能包含敏感内容/)
  assert.match(app, /function setRecordButtonsEnabled\(enabled\)/)
  assert.match(app, /buildTranscriptMarkdown\(record, buildLocalSummary\(lastDiscussion\)\)/)
  assert.match(sw, /'\.\/transcript-export\.js'/)
  assert.match(sw, /v0\.5\.5-iter7/)
})

test('P1-1 草稿revision：跨页新草稿不被旧讨论清掉，同字不同版也保留', async () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    const { draftStore } = await import('../storage-local.js')
    // A 提交 X（rev a1），等待期间 B 保存 Y（rev b1）：A 结束只能清自己那版
    assert.equal(draftStore.set('话题X', 'tabA:1'), 'tabA:1')
    assert.equal(draftStore.set('话题Y', 'tabB:1'), 'tabB:1')
    assert.equal(draftStore.clearIf({ rev: 'tabA:1', text: '话题X' }), 'kept')
    assert.deepEqual(draftStore.getRecord(), { text: '话题Y', rev: 'tabB:1' })
    // 同字不同版本（B 重打一遍 X）也不能被 A 清掉
    draftStore.set('话题X', 'tabB:2')
    assert.equal(draftStore.clearIf({ rev: 'tabA:1', text: '话题X' }), 'kept')
    assert.equal(draftStore.get(), '话题X')
    // 版本对上才清
    assert.equal(draftStore.clearIf({ rev: 'tabB:2', text: '话题X' }), 'cleared')
    assert.equal(draftStore.get(), '')
    // 旧版纯字符串草稿可读，rev 为 null，按文本核对清除
    store.set('ai-group-chat:topicDraft', JSON.stringify('旧草稿'))
    assert.deepEqual(draftStore.getRecord(), { text: '旧草稿', rev: null })
    assert.equal(draftStore.clearIf({ rev: null, text: '别的话题' }), 'kept')
    assert.equal(draftStore.clearIf({ rev: null, text: '旧草稿' }), 'cleared')
    // 写失败如实 failed，不假装清掉
    draftStore.set('话题Z', 'tabA:9')
    globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError') }
    assert.equal(draftStore.clearIf({ rev: 'tabA:9', text: '话题Z' }), 'failed')
  } finally {
    delete globalThis.localStorage
  }
  // 界面接线：提交时记下 revision，成功后锁内比较再清
  const app = read('app.js')
  assert.match(app, /submittedDraftRev/)
  assert.match(app, /draftStore\.clearIf\(/)
  assert.match(app, /navigator\.locks/)
})

test('P1-2 成员草稿只留真改字段：另一页改模型，本页只保存key不写回旧模型', async () => {
  const { collectMemberDraft, applyMemberDraft, memberSavePatch } =
    await import('../member-drafts.js')
  const base = { id: 'm1', name: '甲', model: 'old-model', persona: '旧人设' }
  // 没编辑过：不收草稿（旧值不是草稿）
  assert.equal(collectMemberDraft({
    id: 'm1', persona: '旧人设', model: 'old-model',
    basePersona: '旧人设', baseModel: 'old-model',
  }), null)
  // 只改人设：草稿只有人设，保存补丁也只有人设
  const draft = collectMemberDraft({
    id: 'm1', persona: '新人设', model: 'old-model',
    basePersona: '旧人设', baseModel: 'old-model',
  })
  assert.deepEqual(Object.keys(draft).sort(), ['baseModel', 'basePersona', 'id', 'persona'])
  // B 已把模型改成 new-model，A 保存（只填 key / 只改人设）不得写回旧模型
  const memberNow = { ...base, model: 'new-model' }
  assert.deepEqual(memberSavePatch(memberNow, { persona: '旧人设', model: 'old-model' }, base), {})
  assert.deepEqual(
    memberSavePatch(memberNow, { persona: '新人设', model: 'old-model' }, base),
    { persona: '新人设' })
  // 恢复草稿：未改字段跟随最新值，真改字段保留
  const applied = applyMemberDraft(memberNow, draft)
  assert.equal(applied.persona, '新人设')
  assert.equal(applied.model, 'new-model')
  assert.deepEqual(applied.conflicts, [])
  // 同字段两页都改：保留本页并报冲突
  const conflict = applyMemberDraft({ ...base, persona: 'B的人设' }, draft)
  assert.equal(conflict.persona, '新人设')
  assert.deepEqual(conflict.conflicts, ['persona'])
  // 同名删后重建（id 变了）：旧草稿不套用
  const rebuilt = applyMemberDraft({ ...base, id: 'm2' }, draft)
  assert.equal(rebuilt.identityMismatch, true)
  assert.equal(rebuilt.persona, '旧人设')
  // 界面接线
  const app = read('app.js')
  assert.match(app, /collectMemberDraft/)
  assert.match(app, /memberSavePatch/)
})

test('P1-3 导出提示改准：不导出配置key，正文可能含敏感内容', async () => {
  const { buildTranscriptMarkdown } = await import('../transcript-export.js')
  const marker = 'FAKE-MARKER-123456'
  const md = buildTranscriptMarkdown({
    topic: `话题含 ${marker}`, mode: 'roundtable', at: '2026-12-24T00:00:00.000Z',
    results: [
      { member: '甲', ok: true, reply: `回复含 ${marker}` },
      { member: '乙', ok: false, error: `错误含 ${marker}` },
    ],
  }, `总结含 ${marker}`)
  // 正文原样保留不无声改写，但提示必须说清正文可能含敏感内容
  assert.ok(md.includes(marker))
  assert.match(md, /不导出配置中保存的API key；讨论正文可能包含敏感内容/)
  assert.doesNotMatch(md, /不含任何 key/)
  const app = read('app.js')
  const html = read('index.html')
  assert.match(app, /不导出配置中保存的API key；讨论正文可能包含敏感内容/)
  assert.match(html, /不导出配置中保存的API key；讨论正文可能包含敏感内容/)
  assert.doesNotMatch(app, /本轮记录已导出为 Markdown 文件（不含 key）/)
})

test('P1-4 记录截断与封顶一致：边界样本落盘不超封顶且如实标记', async () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    const { transcriptStore, TRANSCRIPT_MAX_CHARS } = await import('../storage-local.js')
    // 豆龙边界样本：64 项各 2000 字符 error + 20001 字符话题
    const r = transcriptStore.set({
      topic: '题'.repeat(20001), mode: 'debate', monthlyUsedTokens: 1,
      results: Array.from({ length: 64 }, (_, i) => (
        { member: `成员${i}`, ok: false, error: '错'.repeat(2000) })),
    })
    assert.equal(r.ok, true)
    assert.equal(r.truncated, true)
    const raw = store.get('ai-group-chat:lastTranscript')
    assert.ok(raw.length <= TRANSCRIPT_MAX_CHARS, `落盘 ${raw.length} 超封顶`)
    const got = transcriptStore.get()
    assert.equal(got.truncated, true)
    assert.ok(got.topic.length <= 20000)
    // 读取不二次缩水：get 再序列化与落盘等长
    assert.equal(JSON.stringify(got).length, raw.length)
    // 话题单独超长也要标记截断
    const t = transcriptStore.set({
      topic: '题'.repeat(20001), results: [{ member: '甲', ok: true, reply: '好' }],
    })
    assert.equal(t.truncated, true)
    assert.equal(transcriptStore.get().topic.length, 20000)
    // results 超 64 项、error 超 2000 都标记
    const many = transcriptStore.set({
      topic: 'x',
      results: Array.from({ length: 100 }, () => ({ member: '甲', ok: true, reply: '好' })),
    })
    assert.equal(many.truncated, true)
    assert.equal(transcriptStore.get().results.length, 64)
    const err = transcriptStore.set({
      topic: 'x', results: [{ member: '甲', ok: false, error: '错'.repeat(5000) }],
    })
    assert.equal(err.truncated, true)
    // 正常记录不误报截断
    const normal = transcriptStore.set({
      topic: '正常', results: [{ member: '甲', ok: true, reply: '好' }],
    })
    assert.deepEqual(normal, { ok: true, truncated: false })
  } finally {
    delete globalThis.localStorage
  }
})

test('P1-5 导出目标明示：按钮旁显示话题/完成时间/截断状态', async () => {
  const { formatRecordTarget } = await import('../transcript-export.js')
  const line = formatRecordTarget({
    topic: '新一轮话题', at: '2026-12-24T00:30:00.000Z', truncated: true, results: [],
  })
  assert.match(line, /新一轮话题/)
  assert.match(line, /截断/)
  assert.match(line, /2026/)
  assert.equal(formatRecordTarget(null), '')
  const app = read('app.js')
  const html = read('index.html')
  assert.match(html, /id="recordTargetLine"/)
  assert.match(app, /formatRecordTarget\(\{ \.\.\.lastDiscussion/)
  // 跨页同步切换后提示同时提总结与导出
  assert.match(app, /「生成总结」与「导出本轮记录」已切到新一轮/)
})
