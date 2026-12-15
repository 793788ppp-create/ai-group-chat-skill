// AI群聊手机外壳（PWA）：界面层，业务全部调用 core 引擎。
// key 只存本机浏览器存储（见 storage-local.js），不经过任何服务器。
import { createGroupChat } from '../../core/src/index.js'
import { createLocalStorageAdapter, keyStore, settingsStore, normalizeBaseUrl } from './storage-local.js'
import { PRESETS } from './presets.js'

const $ = (id) => document.getElementById(id)

let chat = buildChat()
function buildChat() {
  const s = settingsStore.get()
  return createGroupChat({
    members: [],
    storage: createLocalStorageAdapter(),
    // key 与成员 ID + 授权 baseUrl 绑定：地址对不上视为无 key，旧 key 不发给新地址
    getApiKey: (member) => keyStore.get(member),
    maxTokensPerMember: s.maxTokensPerMember ?? 800,
    monthlyBudgetTokens: s.monthlyBudgetTokens ?? 0,
  })
}

let selectedNames = [] // @ 指定顺序；空 = 全部启用成员
let lastDiscussion = null
let discussing = false

// ---------- 通用 ----------
function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
function addMessage(who, body, meta = '', cls = '') {
  const div = document.createElement('div')
  div.className = `msg ${cls}`
  div.innerHTML = `<div class="who">${esc(who)}</div><div class="body">${esc(body)}</div>` +
    (meta ? `<div class="meta">${esc(meta)}</div>` : '')
  $('messages').appendChild(div)
  $('messages').scrollTop = $('messages').scrollHeight
  return div
}
async function refreshUsage() {
  const u = await chat.monthlyUsage()
  $('usageBadge').textContent = `本月 ${u.monthlyUsedTokens} token` +
    (u.monthlyBudgetTokens ? ` / 上限 ${u.monthlyBudgetTokens}` : '')
  $('monthlyLine').textContent = `${u.usageMonth} 已用 ${u.monthlyUsedTokens} token` +
    (u.monthlyBudgetTokens
      ? `，月度上限 ${u.monthlyBudgetTokens}，超限将拒绝新调用。`
      : '，未设月度上限（熔断不触发）。') +
    (u.usageWarning ? ` ${u.usageWarning}` : '')
}

// ---------- 成员 ----------
async function renderMembers() {
  const members = await chat.listMembers()
  // @ chips
  $('memberChips').innerHTML = ''
  for (const m of members) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'chip' + (selectedNames.includes(m.name) ? ' selected' : '') +
      (m.enabled ? '' : ' disabled')
    chip.textContent = m.name + (m.keySet ? '' : '（无key）')
    chip.onclick = () => {
      if (!m.enabled) { alert(`成员 ${m.name} 已停用，先在成员页启用。`); return }
      selectedNames = selectedNames.includes(m.name)
        ? selectedNames.filter((n) => n !== m.name)
        : [...selectedNames, m.name]
      renderMembers()
      updateEstimate()
    }
    $('memberChips').appendChild(chip)
  }
  if (!members.length) {
    $('memberChips').innerHTML = '<span class="hint">还没有成员：去「成员」页按模板添加并填 key。</span>'
  }
  // 成员列表
  $('memberList').innerHTML = ''
  for (const m of members) {
    const div = document.createElement('div')
    div.className = 'member'
    div.innerHTML = `
      <div class="head"><span class="name">${esc(m.name)}</span>
      <span class="badge">${m.enabled ? '启用中' : '已停用'} · ${m.keySet ? 'key 已填' : '无 key'}</span></div>
      <div class="sub">${esc(m.model)} · ${esc(m.baseUrl)}</div>
      <label>key（保存在本机浏览器存储）
        <input type="password" autocomplete="off" placeholder="${m.keySet ? '已保存，输入新 key 可覆盖，留空不改' : '粘贴该厂商的 API key'}">
      </label>
      <label>模型名 <input class="modelInput" value="${esc(m.model)}"></label>
      <div class="ops">
        <button data-op="save">保存 key/模型</button>
        <button data-op="toggle">${m.enabled ? '停用' : '启用'}</button>
        <button data-op="remove">删除</button>
      </div>`
    const keyInput = div.querySelector('input[type=password]')
    const modelInput = div.querySelector('.modelInput')
    div.querySelector('[data-op=save]').onclick = async () => {
      if (keyInput.value.trim() && !keyStore.set(m, keyInput.value.trim())) {
        alert(`保存 ${m.name} 的 key 失败：本机存储写入异常（可能空间不足），key 未保存。`)
        return
      }
      if (modelInput.value.trim() && modelInput.value.trim() !== m.model) {
        await chat.manageMembers({ action: 'update', name: m.name, model: modelInput.value.trim() })
      }
      // 默认只启用填了 key 的成员：填了 key 且当前停用时询问启用
      if (keyInput.value.trim() && !m.enabled &&
          confirm(`已保存 ${m.name} 的 key，现在启用这位成员吗？`)) {
        await chat.manageMembers({ action: 'enable', name: m.name })
      }
      renderMembers(); updateEstimate()
    }
    div.querySelector('[data-op=toggle]').onclick = async () => {
      await chat.manageMembers({ action: m.enabled ? 'disable' : 'enable', name: m.name })
      if (m.enabled) selectedNames = selectedNames.filter((n) => n !== m.name)
      renderMembers(); updateEstimate()
    }
    div.querySelector('[data-op=remove]').onclick = async () => {
      if (!confirm(`删除成员 ${m.name}？其本机 key 也会一并清除。`)) return
      await chat.manageMembers({ action: 'remove', name: m.name })
      keyStore.set(m, null)
      selectedNames = selectedNames.filter((n) => n !== m.name)
      renderMembers(); updateEstimate()
    }
    $('memberList').appendChild(div)
  }
}

// 首次打开：预置模板成员（全部停用，填 key 后启用）
async function seedPresetsIfEmpty() {
  const members = await chat.listMembers()
  if (members.length) return
  for (const p of PRESETS) {
    await chat.manageMembers({ action: 'add', ...p, enabled: false })
  }
}

// ---------- 讨论 ----------
function currentOnly() {
  return selectedNames.length ? [...selectedNames] : undefined
}
async function updateEstimate() {
  const topic = $('topic').value.trim()
  if (!topic) { $('estimateLine').textContent = ''; return }
  const preview = await chat.previewEstimate({
    topic, only: currentOnly(), mode: $('mode').value,
    rounds: Number($('rounds').value),
  })
  $('estimateLine').textContent = preview.ok
    ? `出场：${preview.members.join('、')}；预估 ${preview.estimate.calls} 次调用，token 上限约 ${preview.estimate.estTotalTokensMax}（实际按厂商用量计）`
    : preview.error
}

async function startDiscussion() {
  const topic = $('topic').value.trim()
  if (!topic || discussing) return
  const mode = $('mode').value
  const only = currentOnly()
  const preview = await chat.previewEstimate({ topic, only, mode, rounds: Number($('rounds').value) })
  if (!preview.ok) { addMessage('系统', preview.error, '', 'system failed'); return }
  // 核心规则：超过 3 位成员 / 超默认上限，先弹成本预估确认
  const needConfirm = preview.members.length > 3 ||
    preview.estimate.calls > 9 || preview.estimate.estTotalTokensMax > 20000
  if (needConfirm && !confirm(
    `出场成员（${preview.members.length} 位）：${preview.members.join('、')}\n` +
    `预估 ${preview.estimate.calls} 次调用，token 上限约 ${preview.estimate.estTotalTokensMax}。\n` +
    '话题会分别发给每位成员背后的厂商并真实扣费。确认开始？')) return

  discussing = true
  $('sendBtn').disabled = true
  $('stopBtn').disabled = false
  $('summaryBtn').disabled = true
  addMessage('我', topic, `模式：${mode}${only ? '；指定：' + only.join('、') : '；全部启用成员'}`)
  const thinking = addMessage('系统', '成员发言中…（串行发言，可喊停）', '', 'system')
  try {
    const result = await chat.discuss({
      topic, only, mode,
      rounds: Number($('rounds').value),
      confirmed: true, // 上面已按规则确认；核心仍会做月度熔断检查
      onResult: (r) => {
        addMessage(
          r.member + (r.round ? `（第 ${r.round} 轮）` : ''),
          r.ok ? r.reply : r.skipped ? `已跳过：${r.error}` : `发言失败：${r.error}`,
          r.usage ? `用量 ${r.usage.total_tokens} tokens${r.usage.estimated ? '（估算）' : ''}` : '',
          r.ok ? '' : 'failed',
        )
      },
    })
    thinking.remove()
    if (!result.ok) {
      addMessage('系统', result.error, '', 'system failed')
    } else {
      lastDiscussion = result
      $('summaryBtn').disabled = false
      const notes = []
      if (result.stopped) notes.push(result.stopNote)
      if (result.budgetHit) notes.push('单次预算熔断已触发，后续成员未再调用。')
      if (result.monthlyBudgetHit) notes.push(result.stopNote ?? '月度预算熔断已触发。')
      if (result.failureCount) notes.push(`本轮成功 ${result.successCount}、失败 ${result.failureCount}，失败原因见上方各成员消息。`)
      if (result.contextTruncated) notes.push('历史上下文已按上限截断（原始记录保留在本页）。')
      if (result.usageWarning) notes.push(result.usageWarning)
      addMessage('系统',
        `本轮结束。本月累计 ${result.monthlyUsedTokens} token` +
        (result.monthlyBudgetTokens ? ` / 上限 ${result.monthlyBudgetTokens}` : '') +
        (notes.length ? `\n${notes.join('\n')}` : ''),
        '', 'system')
    }
  } finally {
    discussing = false
    $('sendBtn').disabled = false
    $('stopBtn').disabled = true
    refreshUsage()
  }
}

// 主持人总结：本地拼装版（不调用模型），按 SKILL.md 七段结构，
// 本地无法判定的部分如实标注，绝不虚构共识/分歧/结论。
function buildLocalSummary(result) {
  const ok = result.results.filter((r) => r.ok)
  const failed = result.results.filter((r) => !r.ok)
  const used = result.results.reduce((s, r) => s + (r.usage?.total_tokens ?? 0), 0)
  const lines = [
    '主持人总结（本地拼装版：未调用模型，共识/分歧/结论需主持人或成员另行判断）',
    '',
    '1. 核心结论：本地拼装不下结论，请读各成员观点后自行判断，或让一位成员做总结。',
    '2. 各成员观点：',
    ...ok.map((r) => `   - ${r.member}${r.round ? `（第 ${r.round} 轮）` : ''}：${r.reply.slice(0, 200)}${r.reply.length > 200 ? '…' : ''}`),
    ...(failed.length ? [`   - 发言失败：${failed.map((r) => `${r.member}（${r.error}）`).join('、')}`] : []),
    '3. 共识：本地拼装无法判定（不以多数赞同定真伪）。',
    '4. 分歧：本地拼装无法判定，请对照各成员原文。',
    '5. 证据与可信度：成员引文/数据未联网核查，标记待核实。',
    '6. 建议行动：无（本地拼装不生成建议）。',
    `7. 实际用量：本轮 ${used} token（厂商 usage 优先，缺失为估算）；本月累计 ${result.monthlyUsedTokens} token。无价目表，费用无法估算，以厂商控制台为准。`,
  ]
  return lines.join('\n')
}

// ---------- 事件绑定 ----------
document.querySelectorAll('nav button').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b === btn))
    document.querySelectorAll('.view').forEach((v) =>
      v.classList.toggle('active', v.id === `view-${btn.dataset.view}`))
    if (btn.dataset.view === 'settings') refreshUsage()
  }
})
$('mode').onchange = () => {
  $('roundsWrap').hidden = $('mode').value !== 'debate'
  updateEstimate()
}
$('rounds').onchange = updateEstimate
$('topic').oninput = updateEstimate
$('sendBtn').onclick = startDiscussion
$('stopBtn').onclick = async () => {
  await chat.stop({ reason: '用户喊停' })
  addMessage('系统', '已喊停：当前发言成员结束后停止，后续成员不再调用。', '', 'system')
}
$('summaryBtn').onclick = () => {
  if (lastDiscussion) addMessage('主持人', buildLocalSummary(lastDiscussion))
}

$('presetSelect').innerHTML = PRESETS.map((p) =>
  `<option value="${esc(p.name)}">${esc(p.name)}（${esc(p.model)}）</option>`).join('')
$('addPresetBtn').onclick = async () => {
  const preset = PRESETS.find((p) => p.name === $('presetSelect').value)
  const r = await chat.manageMembers({ action: 'add', ...preset, enabled: false })
  alert(r.ok ? `已添加 ${preset.name}（默认停用，填 key 后启用）。` : r.error)
  renderMembers(); updateEstimate()
}
$('customForm').onsubmit = async (e) => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const name = String(fd.get('name')).trim()
  const r = await chat.manageMembers({
    action: 'add',
    name,
    baseUrl: String(fd.get('baseUrl')).trim(),
    model: String(fd.get('model')).trim(),
    apiKeyEnv: 'CUSTOM_KEY',
    persona: String(fd.get('persona') || '').trim() || undefined,
    enabled: false,
  })
  alert(r.ok ? `已添加 ${name}（默认停用，填 key 后启用）。` : r.error)
  if (r.ok) e.target.reset()
  renderMembers(); updateEstimate()
}
$('checkBtn').onclick = async () => {
  $('checkResult').innerHTML = '<p class="hint">检测中…</p>'
  const r = await chat.check({})
  if (!r.ok && r.error) {
    $('checkResult').innerHTML = `<p class="hint">${esc(r.error)}</p>`
    return
  }
  $('checkResult').innerHTML = r.results.map((x) =>
    `<p class="hint">${esc(x.member)}：${x.ok
      ? `接口连通、模型存在（${x.latencyMs}ms）`
      : `未通过：${esc(x.error ?? '未知错误')}`}` +
    `${x.balanceNote ? `；${esc(x.balanceNote)}` : ''}</p>`).join('') +
    '<p class="hint">检测通过只说明接口连通/模型存在，收到真实回复才算接通。</p>'
}

// ---------- 设置 ----------
// 设置输入框与存储同步：启动、导入后都要刷新，
// 防导入的预算被旧输入框的值在保存时写回覆盖（导入 555 保存变 0 的 bug）
function refreshSettingsInputs() {
  const s = settingsStore.get()
  $('monthlyLimit').value = s.monthlyBudgetTokens ?? 0
  $('maxTokens').value = s.maxTokensPerMember ?? 800
}
refreshSettingsInputs()
$('saveSettingsBtn').onclick = () => {
  const ok = settingsStore.set({
    monthlyBudgetTokens: Math.max(0, Number($('monthlyLimit').value) || 0),
    maxTokensPerMember: Math.max(50, Number($('maxTokens').value) || 800),
  })
  if (!ok) { alert('设置保存失败：本机存储写入异常（可能空间不足），设置未生效。'); return }
  chat = buildChat()
  refreshUsage(); updateEstimate()
  alert('设置已保存。')
}
$('clearKeysBtn').onclick = () => {
  if (!confirm('清除本机保存的全部 key？此操作不可恢复。')) return
  const cleared = keyStore.clearAll()
  renderMembers()
  alert(cleared
    ? '全部 key 已清除。'
    : '清除 key 失败：本机存储异常，key 可能仍在。请到浏览器设置里清除本站数据后重试。')
}
$('exportBtn').onclick = async () => {
  const withKeys = $('exportWithKeys').checked
  if (withKeys && !confirm('警告：导出文件将包含全部 key 明文，文件泄露等于 key 泄露。确认导出？')) return
  const members = (await chat.listMembers()).map(({ keySet, ...m }) => m)
  const payload = {
    app: 'ai-group-chat', version: '0.5.1', exportedAt: new Date().toISOString(),
    members, settings: settingsStore.get(),
    ...(withKeys ? { keys: keyStore.all() } : {}),
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `ai-group-chat-config${withKeys ? '-with-keys' : ''}.json`
  a.click()
  URL.revokeObjectURL(a.href)
}
$('importFile').onchange = async (e) => {
  const file = e.target.files[0]
  if (!file) return
  try {
    const payload = JSON.parse(await file.text())
    if (!Array.isArray(payload.members)) throw new Error('格式不对')
    if (!confirm(`导入将覆盖当前 ${payload.members.length} 位成员配置${payload.keys ? '并写入文件中的 key' : ''}，确认？`)) return
    // key 绑定核对：同名/同 ID 成员若 baseUrl 变了，旧 key 作废需重新填，
    // 绝不把旧地址授权的 key 发给新地址；地址未变的保留
    const oldMembers = await chat.listMembers()
    const imported = payload.members.map((m) => ({ ...m }))
    const invalidatedIds = []
    for (const m of imported) {
      const old = oldMembers.find((o) => (m.id && o.id === m.id) || o.name === m.name)
      if (old && normalizeBaseUrl(old.baseUrl) !== normalizeBaseUrl(m.baseUrl)) {
        if (old.id) invalidatedIds.push(old.id)
        if (m.id && m.id !== old.id) invalidatedIds.push(m.id)
        m.id = m.id ?? old.id
      } else if (old && !m.id) {
        m.id = old.id // 地址未变：沿用旧 ID，key 绑定继续有效
      }
    }
    const adapter = createLocalStorageAdapter()
    if (!adapter.saveMembers(imported)) throw new Error('保存成员失败')
    const invalidatedNames = keyStore.invalidateFor(invalidatedIds)
    if (payload.settings) settingsStore.set(payload.settings)
    let keyNote = ''
    if (payload.keys) {
      // 文件里的 key 只接受与导入成员 ID+baseUrl 完全匹配的绑定条目
      const r = keyStore.importBound(payload.keys, imported)
      if (!r.ok) keyNote += '文件中的 key 写入本机存储失败。'
      if (r.rejected.length) {
        keyNote += `文件中有 ${r.rejected.length} 条 key 与成员地址不匹配已拒绝（${r.rejected.join('、')}），请手动重新填写。`
      }
    }
    chat = buildChat()
    selectedNames = []
    refreshSettingsInputs()
    await renderMembers(); refreshUsage(); updateEstimate()
    alert('导入完成。'
      + (invalidatedNames.length
        ? `\n注意：${invalidatedNames.join('、')} 的接口地址已变化，旧 key 已作废，请到成员页重新填写。`
        : '')
      + (keyNote ? `\n${keyNote}` : ''))
  } catch {
    alert('导入失败：文件不是有效的 AI群聊配置。')
  } finally {
    e.target.value = ''
  }
}

// ---------- 启动 ----------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* 离线缓存失败不影响使用 */ })
}
await seedPresetsIfEmpty()
keyStore.migrateLegacy(await chat.listMembers()) // 旧版按名存的 key 按当前地址绑定迁移
await renderMembers()
await refreshUsage()
addMessage('系统',
  '欢迎使用 AI群聊。先到「成员」页给要用的成员填 key 并启用（默认只启用填了 key 的成员），' +
  '再回来输入话题。key 保存在本机浏览器存储，不经过任何服务器。', '', 'system')
