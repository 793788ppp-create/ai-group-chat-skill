// AI群聊手机外壳（PWA）：界面层，业务全部调用 core 引擎。
// key 只存本机浏览器存储（见 storage-local.js），不经本项目应用服务器中转；
// 直连时浏览器将 key 发给成员配置的厂商接口。
import { createGroupChat } from '../../core/src/index.js'
import { createLocalStorageAdapter, keyStore, searchKeyStore, settingsStore, memoryStore, draftStore, DRAFT_STORAGE_KEY, TOPIC_DRAFT_MAX, transcriptStore, TRANSCRIPT_STORAGE_KEY, debugLog, validateImportPayload, applyImport } from './storage-local.js'
import { allSelection, toggleSelection, removeFromSelection, isEmptySelection, selectionOnly, selectionLabel } from './selection.js'
import { PRESETS } from './presets.js'
import { buildTranscriptMarkdown, transcriptFilename, formatRecordTarget } from './transcript-export.js'
import { collectMemberDraft, applyMemberDraft, memberSavePatch } from './member-drafts.js'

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
    sharedMemory: memoryStore.get(),
    monthlyBudgetTokens: s.monthlyBudgetTokens ?? 0,
    // 联网搜索（本地版）：默认关，设置页开关；key 只存本机
    search: {
      enabled: s.searchEnabled === true,
      provider: s.searchProvider ?? 'bocha',
      monthlyLimit: s.searchMonthlyLimit ?? 900,
    },
    getSearchApiKey: (provider) => searchKeyStore.get(provider),
  })
}

// 出场名单：all=未指定（默认全部启用成员）；subset=主动指定子集
// （顺序即发言顺序），子集为空是「空选」——绝不恢复全员，发送零调用拒绝
let selection = allSelection()
let lastDiscussion = null
// 本页 lastDiscussion 对应记录的时间（讨论完成/恢复时记下）：
// 多标签页同步时靠它判断另一页的记录是更新、同一轮还是更旧，
// 防旧记录盖掉本页刚完成（尤其没存下）的新结果。
let lastDiscussionAt = ''
// 讨论中收到另一页的记录变化先记下，讨论结束再同步，不中途换
let pendingTranscriptEvent = null
let discussing = false
// 「生成总结」与「导出本轮记录」同启停：有本轮记录才可用，
// 讨论中/无记录/记录被清后一并停用，防导出旧轮次。
function setRecordButtonsEnabled(enabled) {
  $('summaryBtn').disabled = !enabled
  const b = $('exportTranscriptBtn')
  if (b) b.disabled = !enabled
  // 按钮旁明示当前记录是哪一轮：跨页同步切换后屏幕正文可能还是
  // 旧话题，导出/总结前能确认目标（豆龙 P1-5）
  const line = $('recordTargetLine')
  if (line) line.textContent = enabled && lastDiscussion
    ? formatRecordTarget({ ...lastDiscussion, at: lastDiscussion.at ?? lastDiscussionAt })
    : ''
}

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
// 月度栏持续展示待核对额：每次刷新都读账本（monthlyUsage +
// listUnknown），刷新页面/重开应用后仍在，不是只在讨论结果里闪现。
// 待核对 = 请求状态未确认（已发出但未收到响应、费用未知），按预留
// 估值占用额度；有限月限时核销/释放前一直占用、跨场次不重复放行。
async function refreshUsage() {
  const u = await chat.monthlyUsage()
  const unknown = u.monthlyUnknownTokens ?? 0
  $('usageBadge').textContent = (u.monthlyUsedTokens === null
    ? '本月用量未知（账本异常）'
    : `本月 ${u.monthlyUsedTokens} token`) +
    (u.monthlyBudgetTokens ? ` / 上限 ${u.monthlyBudgetTokens}` : '') +
    (unknown > 0 ? ` · 待核对 ${unknown}` : '')
  $('monthlyLine').textContent = (u.monthlyUsedTokens === null
    ? `${u.usageMonth} 用量未知（账本异常，见下方提示）。`
    : `${u.usageMonth} 已用 ${u.monthlyUsedTokens} token` +
      (u.monthlyBudgetTokens
        ? `，月度上限 ${u.monthlyBudgetTokens}，超限将拒绝新调用。`
        : '，未设月度上限（熔断不触发）。')) +
    (unknown > 0
      ? `另有请求状态未确认的待核对 ${unknown} token（${u.monthlyUnknownCalls} 笔）` +
        (u.monthlyBudgetTokens
          ? '占用月度额度，核销/释放前一直占用。'
          : '（未设月限时不挡调用，但费用未知，请核对厂商账单后核销/释放）。')
      : '') +
    (u.ledgerError ? ` ${u.ledgerError}` : u.usageWarning ? ` ${u.usageWarning}` : '')
  await renderUnknownList(u)
}

// 待核对明细与核销入口：逐笔列出（全部月份，跨月遗留也看得见），
// charge 按实际 token 补记入账（可填厂商账单实际值，留空用记录
// 已知实际值/预留估值），release 确认未收费后释放占用。
// 重复核销同一笔提示已核销、不重复计（核心幂等）。
async function renderUnknownList(usage) {
  const line = $('unknownLine')
  const list = $('unknownList')
  if (!line || !list) return
  const r = await chat.listUnknown()
  if (!r.ok) {
    line.textContent = `待核对明细读取失败：${r.error ?? '账本异常'}`
    list.innerHTML = ''
    return
  }
  const records = r.records ?? []
  if (!records.length) {
    line.textContent = '暂无待核对。请求状态未确认（已发出但未收到响应、费用未知）的调用会出现在这里；' +
      '有限月限时它会占用额度，直到你核对厂商账单后核销/释放。'
    list.innerHTML = ''
    return
  }
  line.textContent = `共 ${records.length} 笔、占用估值合计 ${r.totalUnknownTokens} token` +
    '（请求状态未确认：费用未知，不是已扣费）。请先到厂商控制台核对实际账单：' +
    '厂商收了费就填实际 token 点「补记入账」，确认没收费点「释放占用」。' +
    (usage?.monthlyBudgetTokens ? '有限月限下，核销/释放前这些额度一直被占用。' : '')
  list.innerHTML = ''
  for (const rec of records) {
    const div = document.createElement('div')
    div.className = 'member unknown-item'
    const when = rec.at ? new Date(rec.at).toLocaleString() : '时间未知（旧版遗留）'
    const defaultActual = rec.actualTokens ?? rec.tokens
    div.innerHTML = `
      <div class="head"><span class="name">${esc(rec.member ?? '未知成员')}</span>
      <span class="badge">待核对 ${esc(rec.tokens)} token</span></div>
      <div class="sub">${esc(rec.month ?? '')} · ${esc(when)} · 编号 ${esc(rec.id)}</div>
      ${rec.reason ? `<div class="sub">${esc(rec.reason)}</div>` : ''}
      ${rec.actualTokens !== undefined
        ? `<div class="sub">已知实际用量 ${esc(rec.actualTokens)} token（结算写入失败转待处理）</div>` : ''}
      <label>厂商账单实际 token（补记入账时用，留空按 ${esc(defaultActual)}）
        <input class="actualInput" type="number" min="0" step="1" placeholder="${esc(defaultActual)}">
      </label>
      <div class="ops">
        <button data-op="charge">补记入账（charge）</button>
        <button data-op="release">释放占用（release）</button>
      </div>`
    const input = div.querySelector('.actualInput')
    const buttons = div.querySelectorAll('button')
    const reconcile = async (action) => {
      let actualTokens
      if (action === 'charge') {
        const raw = input.value.trim()
        if (raw !== '') {
          actualTokens = Number(raw)
          if (!Number.isFinite(actualTokens) || actualTokens < 0) {
            alert('实际 token 必须是非负数字，未核销、占用不变。')
            return
          }
        }
        if (!confirm(`按 ${actualTokens ?? defaultActual} token 补记入账（转入本月已结算）？` +
          '请先确认已核对厂商账单；入账额可以超过月度上限（真实费用如实记，不做假账）。')) return
      } else if (!confirm('确认厂商没有为这次请求收费，释放这笔待核对占用？释放后不入账。')) return
      buttons.forEach((b) => { b.disabled = true })
      try {
        const result = await chat.reconcileUnknown({
          id: rec.id, action,
          ...(actualTokens !== undefined ? { actualTokens } : {}),
        })
        if (!result.ok) {
          alert(`核销失败：${result.error ?? '未知错误'}（占用不变，可重试）`)
        } else if (result.alreadyResolved) {
          alert('该笔待核对已核销过，本次未重复计账。')
        } else {
          alert(result.note ?? '已核销。')
        }
      } finally {
        await refreshUsage()
      }
    }
    div.querySelector('[data-op=charge]').onclick = () => reconcile('charge')
    div.querySelector('[data-op=release]').onclick = () => reconcile('release')
    list.appendChild(div)
  }
}

// ---------- 成员 ----------
// 重渲染前先收未保存的人设/模型草稿，渲染后恢复：点 chip、启停
// 其他成员、其他标签页变化触发的重渲染都不冲掉正在填的内容。
// key 输入绝不收草稿（不落任何存储）；导入时传 preserveDrafts=false
// 以导入内容为准，旧草稿不盖导入结果。
async function renderMembers({ preserveDrafts = true } = {}) {
  const members = await chat.listMembers()
  // @ chips
  $('memberChips').innerHTML = ''
  for (const m of members) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'chip' + (selection.mode === 'subset' && selection.names.includes(m.name) ? ' selected' : '') +
      (m.enabled ? '' : ' disabled')
    chip.textContent = m.name + (m.keySet ? '' : '（无key）')
    chip.onclick = () => {
      if (!m.enabled) { alert(`成员 ${m.name} 已停用，先在成员页启用。`); return }
      selection = toggleSelection(selection, m.name)
      renderMembers()
      updateEstimate()
    }
    $('memberChips').appendChild(chip)
  }
  if (!members.length) {
    $('memberChips').innerHTML = '<span class="hint">还没有成员：去「成员」页按模板添加并填 key。</span>'
  }
  // 名单状态明示：未指定全员 / 主动指定子集 / 空选，三者界面可区分
  $('selectionLine').textContent = selectionLabel(
    selection, members.filter((m) => m.enabled).map((m) => m.name))
  // 成员列表：清列表前一刻收草稿，等待期间新打的字不被旧值盖掉。
  // 只收相对本页基线真改过的字段：没编辑过的旧值不是草稿，
  // 另一页更新后本页跟随新值，不把旧人设/模型带回来（豆龙 P1-2）
  const drafts = new Map()
  if (preserveDrafts) {
    document.querySelectorAll('#memberList .member').forEach((card) => {
      const name = card.dataset.memberName
      if (!name) return
      const draft = collectMemberDraft({
        id: card.dataset.memberId,
        persona: card.querySelector('.personaInput')?.value ?? '',
        model: card.querySelector('.modelInput')?.value ?? '',
        basePersona: card.dataset.basePersona ?? '',
        baseModel: card.dataset.baseModel ?? '',
      })
      if (draft) drafts.set(name, draft)
    })
  }
  $('memberList').innerHTML = ''
  for (const m of members) {
    const div = document.createElement('div')
    div.className = 'member'
    div.dataset.memberName = m.name
    div.dataset.memberId = m.id ?? ''
    // 本页加载基线：判断哪些字段是用户真改过的
    div.dataset.basePersona = m.persona ?? ''
    div.dataset.baseModel = m.model ?? ''
    div.innerHTML = `
      <div class="head"><span class="name">${esc(m.name)}</span>
      <span class="badge">${m.enabled ? '启用中' : '已停用'} · ${m.keySet ? 'key 已填' : '无 key'}</span></div>
      <div class="sub">${esc(m.model)} · ${esc(m.baseUrl)}</div>
      <label>key（保存在本机浏览器存储）
        <input type="password" autocomplete="off" placeholder="${m.keySet ? '已保存，输入新 key 可覆盖，留空不改' : '粘贴该厂商的 API key'}">
      </label>
      <label>模型名 <input class="modelInput" value="${esc(m.model)}"></label>
      <label>人设（自己填，留空=无人设；发言时作为系统提示）
        <textarea class="personaInput" rows="2" placeholder="例：你说话短句、爱挑刺、先说结论。">${esc(m.persona ?? '')}</textarea>
      </label>
      <div class="sub draftNote" hidden>人设/模型有未保存修改，点「保存 key/模型/人设」才生效。</div>
      <div class="ops">
        <button data-op="save">保存 key/模型/人设</button>
        <button data-op="toggle">${m.enabled ? '停用' : '启用'}</button>
        <button data-op="remove">删除</button>
      </div>`
    const keyInput = div.querySelector('input[type=password]')
    const modelInput = div.querySelector('.modelInput')
    const personaInput = div.querySelector('.personaInput')
    const draftNote = div.querySelector('.draftNote')
    const savedPersona = m.persona ?? ''
    const markDraft = () => {
      draftNote.hidden = personaInput.value === savedPersona && modelInput.value === m.model
    }
    const draft = drafts.get(m.name)
    let draftWarned = false
    if (draft) {
      const applied = applyMemberDraft(m, draft)
      personaInput.value = applied.persona
      modelInput.value = applied.model
      if (applied.identityMismatch) {
        draftWarned = true
        draftNote.hidden = false
        draftNote.textContent = '同名成员已被删除重建，旧的未保存修改未套用（防串到新成员）。'
      } else if (applied.conflicts.length) {
        draftWarned = true
        draftNote.hidden = false
        draftNote.textContent = '另一标签页也改了' +
          applied.conflicts.map((f) => (f === 'persona' ? '人设' : '模型')).join('、') +
          '，本页未保存修改已保留，点保存将覆盖另一页的值。'
      }
    }
    if (!draftWarned) markDraft()
    personaInput.oninput = markDraft
    modelInput.oninput = markDraft
    div.querySelector('[data-op=save]').onclick = async () => {
      if (keyInput.value.trim() && !keyStore.set(m, keyInput.value.trim())) {
        alert(`保存 ${m.name} 的 key 失败：本机存储写入异常（可能空间不足），key 未保存。`)
        return
      }
      const persona = personaInput.value.trim()
      // 只提交相对本页基线真改过的字段：本页没改的字段哪怕输入框
      // 是旧值也不写回，防覆盖另一标签页刚改的模型/人设（豆龙 P1-2）
      const patch = memberSavePatch(m,
        { persona: personaInput.value, model: modelInput.value },
        { persona: div.dataset.basePersona ?? '', model: div.dataset.baseModel ?? '' })
      if (Object.keys(patch).length) {
        const r = await chat.manageMembers({ action: 'update', name: m.name, ...patch })
        if (!r.ok) { alert(`保存失败：${r.error}`); return }
        debugLog.add('info', `成员 ${m.name} 人设/模型已更新`)
      }
      // 默认只启用填了 key 的成员：填了 key 且当前停用时询问启用
      if (keyInput.value.trim() && !m.enabled &&
          confirm(`已保存 ${m.name} 的 key，现在启用这位成员吗？`)) {
        await chat.manageMembers({ action: 'enable', name: m.name })
      }
      // 输入框归一到已保存值并更新基线，重渲染收草稿时不会误报未保存
      personaInput.value = persona
      modelInput.value = modelInput.value.trim() || m.model
      div.dataset.basePersona = personaInput.value
      div.dataset.baseModel = modelInput.value
      renderMembers(); updateEstimate()
    }
    div.querySelector('[data-op=toggle]').onclick = async () => {
      await chat.manageMembers({ action: m.enabled ? 'disable' : 'enable', name: m.name })
      // 停用最后一个被选中者后保持空选，绝不恢复全员
      if (m.enabled) selection = removeFromSelection(selection, m.name)
      renderMembers(); updateEstimate()
    }
    div.querySelector('[data-op=remove]').onclick = async () => {
      if (!confirm(`删除成员 ${m.name}？其本机 key 也会一并清除。`)) return
      await chat.manageMembers({ action: 'remove', name: m.name })
      keyStore.set(m, null)
      selection = removeFromSelection(selection, m.name)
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
  return selectionOnly(selection)
}
const EMPTY_SELECTION_MSG = '未选成员：当前是空选状态（已指定 0 位），不会自动恢复全员。' +
  '请点成员名重新选择，或点「全部启用成员」恢复默认。本次零调用。'
async function updateEstimate() {
  const topic = $('topic').value.trim()
  if (isEmptySelection(selection)) { $('estimateLine').textContent = EMPTY_SELECTION_MSG; return }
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
  if (isEmptySelection(selection)) {
    addMessage('系统', EMPTY_SELECTION_MSG, '', 'system failed')
    return
  }
  const only = currentOnly()
  const preview = await chat.previewEstimate({ topic, only, mode, rounds: Number($('rounds').value) })
  if (!preview.ok) { addMessage('系统', preview.error, '', 'system failed'); return }
  // 确认规则与核心一致：debate 任何规模先确认；其余超过 3 位成员 /
  // 超过 9 次调用 / 预估超过 20000 token 先弹成本预估确认
  const needConfirm = mode === 'debate' || preview.members.length > 3 ||
    preview.estimate.calls > 9 || preview.estimate.estTotalTokensMax > 20000
  if (needConfirm && !confirm(
    `${mode === 'debate' ? '辩论模式（debate）任何规模都需先确认。\n' : ''}` +
    `出场成员（${preview.members.length} 位）：${preview.members.join('、')}\n` +
    `预估 ${preview.estimate.calls} 次调用，token 上限约 ${preview.estimate.estTotalTokensMax}。\n` +
    '话题会分别发给每位成员背后的厂商并真实扣费。确认开始？')) return

  // 记下本次提交对应的草稿版本：成功后只清这一版，另一标签页
  // 等待期间写的新草稿保留（豆龙 P1-1）
  await draftSaveChain
  const submittedDraftRev = lastSavedDraft.trim() === topic ? lastSavedDraftRev : null
  const submittedDraftText = lastSavedDraft
  discussing = true
  $('sendBtn').disabled = true
  $('stopBtn').disabled = false
  setRecordButtonsEnabled(false)
  $('clearTranscriptBtn').disabled = true
  addMessage('我', topic, `模式：${mode}${only ? '；已指定：' + only.join('、') : '；全部启用成员（未指定）'}`)
  const thinking = addMessage('系统', '成员发言中…（串行发言，可喊停）', '', 'system')
  try {
    const result = await chat.discuss({
      topic, only, mode,
      rounds: Number($('rounds').value),
      // 只有上面真的弹过确认且用户点了确认才传 true，不替用户预确认；
      // 核心仍会做确认门与月度熔断/预留检查
      confirmed: needConfirm,
      onResult: (r) => {
        if (!r.ok && !r.skipped) debugLog.add('error', `${r.member} 发言失败：${r.error}`)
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
      const finishedAt = new Date().toISOString()
      lastDiscussionAt = finishedAt
      // 讨论成功后清话题框+自己提交的那版草稿，防误触重发重复
      // 扣费；另一标签页等待期间写的新草稿（哪怕同字）保留并
      // 同步到本页话题框。失败/取消确认不走这里，话题保留可重发。
      if ($('topic').value.trim() === topic) {
        const clearResult = await withDraftLock(() =>
          draftStore.clearIf({ rev: submittedDraftRev, text: submittedDraftText }))
        if (clearResult === 'cleared') {
          $('topic').value = ''
          lastSavedDraft = ''
          lastSavedDraftRev = null
          draftSaveFailed = false
          setDraftLine('')
        } else if (clearResult === 'kept') {
          const cur = draftStore.getRecord()
          $('topic').value = cur.text
          lastSavedDraft = cur.text
          lastSavedDraftRev = cur.rev
          draftSaveFailed = false
          setDraftLine(cur.text
            ? '另一标签页在讨论期间写了新草稿，已保留并同步到话题框，没有被本轮讨论清掉。'
            : '')
        } else {
          $('topic').value = ''
          // 清不掉就明说：刷新后旧话题会回来，防误触重发重复扣费
          setDraftLine('讨论已结束，但本机草稿没清掉（存储写入失败）：刷新后旧话题可能回来，别误触重发。')
        }
      }
      setRecordButtonsEnabled(true)
      // 上一轮记录存本机：刷新/误关不丢已花 token 的结果；
      // 存下/截断/写失败都明示，不静默。失败的讨论不覆盖旧记录。
      const saved = transcriptStore.set({
        topic, mode, at: finishedAt,
        monthlyUsedTokens: result.monthlyUsedTokens,
        results: result.results,
      })
      $('clearTranscriptBtn').disabled = !saved.ok && !transcriptStore.get()
      const notes = [saved.ok
        ? (saved.truncated
          ? '本轮记录已存本机（内容过长，回复已截断保存，刷新后恢复的是截断版）。'
          : '本轮记录已存本机，刷新/重开可恢复。')
        : '警告：本轮记录没存下（本机存储写入失败），刷新/关页面后本轮发言会丢，先别关页面。']
      if (result.stopped) notes.push(result.stopNote)
      if (result.budgetHit) notes.push('单次预算熔断已触发，后续成员未再调用。')
      if (result.monthlyBudgetHit) notes.push(result.stopNote ?? '月度预算熔断已触发。')
      if (result.failureCount) notes.push(`本轮成功 ${result.successCount}、失败 ${result.failureCount}，失败原因见上方各成员消息。`)
      if (result.monthlyUnknownTokens > 0) {
        notes.push(`请求状态未确认的待核对共 ${result.monthlyUnknownTokens} token 占用额度，` +
          '请到「设置」页待核对区核对厂商账单后核销/释放。')
      }
      if (result.search?.enabled) {
        notes.push(result.search.error
          ? `联网搜索（${result.search.provider}）失败：${result.search.error}（成员按无联网资料发言）`
          : `联网搜索（${result.search.provider}）：命中 ${result.search.results.length} 条资料全员共享，本月已搜 ${result.search.monthlySearchUsed}/${result.search.monthlySearchLimit || '不限'} 次。`)
      }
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
    $('clearTranscriptBtn').disabled = !transcriptStore.get()
    setRecordButtonsEnabled(!!lastDiscussion)
    // 讨论期间另一页清/换了记录：现在再同步（本页新结果更新时
    // sync 内部按时间挡住旧记录，不会盖掉刚完成的这一轮）
    if (pendingTranscriptEvent) {
      const pending = pendingTranscriptEvent
      pendingTranscriptEvent = null
      syncTranscriptFromOtherTab(pending)
    }
    chat = buildChat() // 采用讨论期间其他页面保存/导入的最新设置
    refreshSettingsInputs()
    refreshUsage(); updateEstimate()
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
    if (btn.dataset.view === 'settings') { refreshUsage(); refreshMemory(); renderDebug() }
  }
})
$('mode').onchange = () => {
  $('roundsWrap').hidden = $('mode').value !== 'debate'
  updateEstimate()
}
$('rounds').onchange = updateEstimate
// 话题草稿自动存本机：刷新/误关重开能恢复；只存本机不导出。
// 保存状态明示在话题框下：存下显示字数，写失败（存储满等）明说
// 刷新会丢，绝不静默假装已保存。lastSavedDraft 是本页已知已落盘
// 的草稿值，多标签页同步时靠它判断本页有没有未同步的新内容。
let lastSavedDraft = ''
let lastSavedDraftRev = null
let draftSaveFailed = false
// 本标签页唯一 ID + 递增计数 = 草稿 revision：讨论成功只清自己
// 提交的那一版，另一页等待期间写的新草稿不被清掉（豆龙 P1-1）
const draftTabId = Math.random().toString(36).slice(2, 10)
let draftRevCounter = 0
const nextDraftRev = () => `${draftTabId}:${++draftRevCounter}`
// 草稿写入/清除走同一跨页锁（Web Locks 可用时），比较与清除
// 同一临界区；不可用时退回同步比较清除（revision 仍挡住新草稿）
function withDraftLock(fn) {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request('ai-group-chat:topic-draft', fn)
  }
  return Promise.resolve().then(fn)
}
let draftSaveChain = Promise.resolve()
function setDraftLine(text) {
  const el = $('draftLine')
  if (el) el.textContent = text
}
function saveDraft() {
  // 串行化本页写入并在锁内落盘：快速打字只写最新值，revision
  // 与落盘内容一一对应
  draftSaveChain = draftSaveChain.then(() => withDraftLock(() => {
    const value = $('topic').value
    const rev = nextDraftRev()
    if (draftStore.set(value, rev)) {
      const recovered = draftSaveFailed
      draftSaveFailed = false
      lastSavedDraft = value.slice(0, TOPIC_DRAFT_MAX)
      lastSavedDraftRev = rev
      if (!value) setDraftLine('')
      else if (value.length > TOPIC_DRAFT_MAX) {
        setDraftLine(`草稿已自动存本机（只存前 ${TOPIC_DRAFT_MAX} 字，超出部分刷新会丢）。`)
      } else {
        setDraftLine(`${recovered ? '草稿已恢复自动保存' : '草稿已自动存本机'}（${value.length} 字），刷新/重开不丢。`)
      }
    } else {
      draftSaveFailed = true
      setDraftLine('警告：草稿没存下（本机存储写入失败，可能空间不足），刷新/关页面会丢这段话题。先别关页面，可先复制备份。')
    }
  })).catch(() => {})
  return draftSaveChain
}
// 另一标签页改/清了草稿：本页没在写新内容时跟随同步（含对方讨论
// 成功清草稿，本页旧话题一并清掉防误触重发）；本页正在打字或有
// 未落盘内容时绝不覆盖，明示继续打字以本页为准。
function syncDraftFromOtherTab(e) {
  let stored = ''
  let storedRev = null
  try {
    const v = e.newValue === null ? '' : JSON.parse(e.newValue)
    if (typeof v === 'string') stored = v.slice(0, TOPIC_DRAFT_MAX)
    else if (v && typeof v === 'object' && typeof v.text === 'string') {
      stored = v.text.slice(0, TOPIC_DRAFT_MAX)
      storedRev = typeof v.rev === 'string' && v.rev ? v.rev : null
    }
  } catch { return }
  if (stored === lastSavedDraft && storedRev === lastSavedDraftRev) return
  const current = $('topic').value
  if (stored === current) { lastSavedDraft = stored; lastSavedDraftRev = storedRev; return }
  if (current === lastSavedDraft && document.activeElement !== $('topic')) {
    $('topic').value = stored
    lastSavedDraft = stored
    lastSavedDraftRev = storedRev
    draftSaveFailed = false
    setDraftLine(stored ? `草稿已从另一标签页同步（${stored.length} 字），刷新不丢。` : '')
    updateEstimate()
  } else {
    setDraftLine('另一标签页改了草稿，本页正在写的内容没被覆盖；继续在本页打字将以本页为准。')
  }
}
$('topic').oninput = () => { saveDraft(); updateEstimate() }
$('selectAllBtn').onclick = () => {
  selection = allSelection()
  renderMembers(); updateEstimate()
}
$('sendBtn').onclick = startDiscussion
$('stopBtn').onclick = async () => {
  await chat.stop({ reason: '用户喊停' })
  addMessage('系统', '已喊停：当前发言成员结束后停止，后续成员不再调用。', '', 'system')
}
// 另一标签页清掉记录或完成新一轮：本页跟随同步，防拿旧轮次
// 生成总结、或以为清了其实本页还能总结。已显示内容保留到刷新
// （与本页点「清除本机记录」语义一致），只停用/切换总结。
function syncTranscriptFromOtherTab(e) {
  if (discussing) { pendingTranscriptEvent = e; return }
  const stored = transcriptStore.get()
  if (stored) {
    // 同一轮重复事件不重复提示；更旧的记录不盖本页新结果
    // （本页结果没存下时存储里还是旧轮次，靠时间挡住）
    if (stored.at && stored.at === lastDiscussionAt) return
    if (stored.at && lastDiscussionAt && stored.at < lastDiscussionAt) return
    if (!stored.at && lastDiscussion && stored.topic === lastDiscussion.topic) return
    lastDiscussion = stored
    lastDiscussionAt = stored.at ?? ''
    setRecordButtonsEnabled(true)
    $('clearTranscriptBtn').disabled = false
    addMessage('系统',
      `另一标签页完成了新一轮讨论（话题：${stored.topic.slice(0, 60)}${stored.topic.length > 60 ? '…' : ''}），` +
      '本页「生成总结」与「导出本轮记录」已切到新一轮（按钮旁已标明当前记录）；' +
      '页面正文仍是旧话题，刷新页面可看新一轮全文。', '', 'system')
    return
  }
  // 记录没了：分清清掉的是不是本页这一轮。清的是更旧记录、
  // 本页有没存下的新结果时，只关清除按钮，不误杀本页总结。
  let clearedAt = ''
  try { clearedAt = JSON.parse(e?.oldValue ?? 'null')?.at ?? '' } catch { clearedAt = '' }
  $('clearTranscriptBtn').disabled = true
  if (!lastDiscussion) return
  if (clearedAt && lastDiscussionAt && clearedAt !== lastDiscussionAt) return
  lastDiscussion = null
  lastDiscussionAt = ''
  setRecordButtonsEnabled(false)
  addMessage('系统',
    '另一标签页已清除本机讨论记录，本页「生成总结」已停用；' +
    '页面上已显示的内容保留到刷新，刷新后不再恢复。', '', 'system')
}
$('summaryBtn').onclick = () => {
  if (lastDiscussion) addMessage('主持人', buildLocalSummary(lastDiscussion))
}
// 导出本轮记录为 Markdown 文件（话题/各成员发言/本地总结）：
// 不导出配置中保存的API key；讨论正文可能包含敏感内容。
// 恢复的上一轮、另一页同步过来的新一轮同样可导，启停与总结按钮一致。
if ($('exportTranscriptBtn')) $('exportTranscriptBtn').onclick = () => {
  if (!lastDiscussion) return
  const record = { ...lastDiscussion, at: lastDiscussion.at ?? lastDiscussionAt }
  const text = buildTranscriptMarkdown(record, buildLocalSummary(lastDiscussion))
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = transcriptFilename(record.at)
  a.click()
  URL.revokeObjectURL(a.href)
  addMessage('系统',
    '本轮记录已导出为 Markdown 文件（不导出配置中保存的API key；讨论正文可能包含敏感内容，分享前请先检查）。',
    '', 'system')
}
$('clearTranscriptBtn').onclick = () => {
  if (!confirm('清除本机保存的上一轮讨论记录？页面上已显示的内容保留到刷新，刷新后不再恢复。')) return
  if (transcriptStore.clear()) {
    lastDiscussion = null
    lastDiscussionAt = ''
    setRecordButtonsEnabled(false)
    $('clearTranscriptBtn').disabled = true
    addMessage('系统', '本机讨论记录已清除，刷新后不再恢复上一轮。', '', 'system')
  } else {
    addMessage('系统', '清除失败：本机存储写入失败，记录还在，刷新后仍会恢复。', '', 'system failed')
  }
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
  if (isEmptySelection(selection)) {
    $('checkResult').innerHTML = `<p class="hint">${esc(EMPTY_SELECTION_MSG)}</p>`
    return
  }
  $('checkResult').innerHTML = '<p class="hint">检测中…</p>'
  // 检测传递指定名单：已指定子集只检测子集，未指定才检测全部启用成员
  const r = await chat.check({ only: currentOnly() })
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
  if ($('searchEnabled')) $('searchEnabled').checked = s.searchEnabled === true
  if ($('searchProvider')) $('searchProvider').value = s.searchProvider ?? 'bocha'
  if ($('searchMonthlyLimit')) $('searchMonthlyLimit').value = s.searchMonthlyLimit ?? 900
}
refreshSettingsInputs()
// 订阅其他标签页的设置变化（保存/导入都会写 settings）：同步输入框、
// 显示与预览，并重建引擎采用最新限额；讨论进行中不换引擎（预留时
// 适配器锁内读最新限额兜底，下一笔即受限），讨论结束再重建。
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (e.key === DRAFT_STORAGE_KEY) { syncDraftFromOtherTab(e); return }
    if (e.key === TRANSCRIPT_STORAGE_KEY) { syncTranscriptFromOtherTab(e); return }
    // 另一标签页清了全部本机存储（key=null）：草稿与记录一并跟随，再走下方刷新
    if (e.key === null) { syncDraftFromOtherTab(e); syncTranscriptFromOtherTab(e) }
    if (e.key !== null && e.key !== 'ai-group-chat:settings'
      && e.key !== 'ai-group-chat:members' && e.key !== 'ai-group-chat:usage'
      && e.key !== 'ai-group-chat:sharedMemory') return
    refreshSettingsInputs()
    refreshMemory()
    if (!discussing) chat = buildChat()
    renderMembers(); refreshUsage(); updateEstimate()
  })
}
$('saveSettingsBtn').onclick = () => {
  // 月限输入先校验：空值/负数/非数字绝不把已有有效限额改成不限
  // （GPT v0.5.4 复审 P0-2）；非法时保留原值、恢复输入框并报错，
  // 只允许明确输入 0 解除限制。本回调保持自包含（测试会提取执行）。
  const prev = settingsStore.get()
  const rawLimit = String($('monthlyLimit').value ?? '').trim()
  const limit = rawLimit === '' ? NaN : Number(rawLimit)
  const rawMax = String($('maxTokens').value ?? '').trim()
  const maxTokens = rawMax === '' ? NaN : Number(rawMax)
  const problems = []
  if (!Number.isFinite(limit) || limit < 0) {
    problems.push('月度上限必须是非负数字（明确填 0 才是不限），空值/负数不会清除已有上限')
  }
  if (!Number.isFinite(maxTokens) || maxTokens < 50) {
    problems.push('单成员输出上限必须是至少 50 的数字')
  }
  if (problems.length) {
    $('monthlyLimit').value = prev.monthlyBudgetTokens ?? 0
    $('maxTokens').value = prev.maxTokensPerMember ?? 800
    alert(`设置未保存：${problems.join('；')}。已保留原设置（月度上限 ${prev.monthlyBudgetTokens ?? 0}）。`)
    return
  }
  const searchEnabledEl = $('searchEnabled')
  const searchProviderEl = $('searchProvider')
  const searchLimitEl = $('searchMonthlyLimit')
  const rawSearchLimit = searchLimitEl ? String(searchLimitEl.value ?? '').trim() : ''
  const searchMonthlyLimit = rawSearchLimit === '' ? (prev.searchMonthlyLimit ?? 900) : Number(rawSearchLimit)
  if (!Number.isInteger(searchMonthlyLimit) || searchMonthlyLimit < 0) {
    alert('设置未保存：搜索月度上限必须是非负整数（明确填 0 才是不限）。已保留原设置。')
    return
  }
  const ok = settingsStore.set({
    monthlyBudgetTokens: limit,
    maxTokensPerMember: maxTokens,
    searchEnabled: searchEnabledEl ? searchEnabledEl.checked === true : prev.searchEnabled === true,
    searchProvider: searchProviderEl?.value ?? prev.searchProvider ?? 'bocha',
    searchMonthlyLimit,
  })
  // 搜索 key：填了才写（留空不改已存 key），只存本机
  const searchKeyEl = $('searchKey')
  if (ok && searchKeyEl?.value?.trim()) {
    searchKeyStore.set(searchProviderEl?.value ?? 'bocha', searchKeyEl.value.trim())
    searchKeyEl.value = ''
  }
  if (!ok) { alert('设置保存失败：本机存储写入异常（可能空间不足），设置未生效。'); return }
  chat = buildChat()
  refreshUsage(); updateEstimate()
  alert(limit === 0
    ? '设置已保存。注意：月度上限为 0 = 不限，熔断不会触发。'
    : '设置已保存。')
}
$('clearKeysBtn').onclick = () => {
  if (!confirm('清除本机保存的全部 key？此操作不可恢复。')) return
  const cleared = keyStore.clearAll() && searchKeyStore.clearAll()
  renderMembers()
  alert(cleared
    ? '全部 key 已清除。'
    : '清除 key 失败：本机存储异常，key 可能仍在。请到浏览器设置里清除本站数据后重试。')
}
$('exportBtn').onclick = async () => {
  // 默认不导出密钥；明文备份是用户显式选择的风险操作：
  // 必须主动勾选 + 两次确认 + 警告，助手/界面不得替用户勾选
  const withKeys = $('exportWithKeys').checked
  if (withKeys) {
    if (!confirm('警告：你勾选了明文备份，导出文件将包含全部 key 明文，文件泄露等于 key 泄露。确认导出？')) return
    if (!confirm('再次确认：文件含全部 key 明文，请只存在自己掌控的位置，不要发给任何人或上传网盘。仍要导出？')) return
  }
  const members = (await chat.listMembers()).map(({ keySet, ...m }) => m)
  const payload = {
    app: 'ai-group-chat', version: '0.5.5', exportedAt: new Date().toISOString(),
    members, settings: settingsStore.get(), sharedMemory: memoryStore.get(),
    ...(withKeys ? { keys: keyStore.all() } : {}),
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `ai-group-chat-config${withKeys ? '-with-keys' : ''}.json`
  a.click()
  URL.revokeObjectURL(a.href)
  $('exportWithKeys').checked = false // 导出后自动取消勾选，防下次误带 key
  alert(withKeys
    ? '已导出明文备份（含全部 key 明文），请妥善保管该文件。'
    : '已导出配置（不含 key）。')
}
$('importFile').onchange = async (e) => {
  const file = e.target.files[0]
  if (!file) return
  try {
    let payload
    try {
      payload = JSON.parse(await file.text())
    } catch {
      alert('导入失败：文件不是有效的 JSON，未写入任何内容。')
      return
    }
    // 先逐项校验（成员字段/重复名与 ID/地址/设置数值），
    // 任一不合规整体拒绝并列明，零写入
    const validation = validateImportPayload(payload)
    if (!validation.ok) {
      alert(`导入已整体拒绝，未写入任何内容：\n${validation.errors.join('\n')}`)
      return
    }
    const oldMembers = await chat.listMembers()
    const settingsNote = payload.settings
      ? `；设置将更新（月度上限 ${payload.settings.monthlyBudgetTokens ?? '不变'}、单成员上限 ${payload.settings.maxTokensPerMember ?? '不变'}）`
      : ''
    if (!confirm(`导入将覆盖当前成员配置（导入 ${payload.members.length} 位）${payload.keys ? '并写入文件中的 key' : ''}${settingsNote}，确认？`)) return
    // 快照回滚写入：成员/设置/key 任一步失败回滚到导入前，
    // 设置写入失败绝不提示导入完成
    const result = applyImport(payload, { oldMembers })
    if (result.ok && typeof payload.sharedMemory === 'string') {
      memoryStore.set(payload.sharedMemory.slice(0, 4000))
    }
    chat = buildChat()
    refreshSettingsInputs()
    refreshMemory()
    await renderMembers(); refreshUsage(); updateEstimate()
    if (!result.ok) {
      alert(result.error)
      return
    }
    selection = allSelection()
    // 导入成功以导入内容为准：丢弃旧的人设/模型未保存草稿
    await renderMembers({ preserveDrafts: false }); updateEstimate()
    const lines = ['导入完成。变化摘要：']
    lines.push(...(result.changes.length ? result.changes.map((c) => `- ${c}`) : ['- 无变化']))
    if (result.invalidatedNames.length) {
      lines.push(`注意：${result.invalidatedNames.join('、')} 的接口地址已变化，旧 key 已作废，请到成员页重新填写。`)
    }
    if (result.acceptedKeys.length) lines.push(`文件中的 key 已导入：${result.acceptedKeys.join('、')}。`)
    if (result.rejectedKeys.length) {
      lines.push(`文件中有 ${result.rejectedKeys.length} 条 key 与成员地址不匹配已拒绝（${result.rejectedKeys.join('、')}），请手动重新填写。`)
    }
    alert(lines.join('\n'))
  } finally {
    e.target.value = ''
  }
}

// ---------- 共享记忆与调试 ----------
// 未保存保护：切到设置页触发的刷新不冲掉正在改的记忆；
// 只有保存/清空（force）或输入框与已保存一致时才同步存储值。
let memoryLoadedValue = null
function refreshMemory({ force = false } = {}) {
  const el = $('sharedMemory')
  if (!el) return
  const stored = memoryStore.get()
  if (!force && memoryLoadedValue !== null
      && el.value !== memoryLoadedValue && el.value !== stored) {
    $('memoryLine').textContent =
      `有未保存修改（已保存记忆 ${stored.trim().length} 字），点「保存记忆」才生效；切页不会冲掉。`
    return
  }
  el.value = stored
  memoryLoadedValue = stored
  $('memoryLine').textContent = el.value.trim()
    ? `当前记忆 ${el.value.trim().length} 字，讨论时发给每位出场成员。`
    : '当前无共享记忆。'
}
if ($('sharedMemory')) $('sharedMemory').oninput = () => {
  const stored = memoryStore.get()
  $('memoryLine').textContent = $('sharedMemory').value !== stored
    ? `有未保存修改（已保存记忆 ${stored.trim().length} 字），点「保存记忆」才生效；切页不会冲掉。`
    : (stored.trim()
      ? `当前记忆 ${stored.trim().length} 字，讨论时发给每位出场成员。`
      : '当前无共享记忆。')
}
if ($('saveMemoryBtn')) $('saveMemoryBtn').onclick = () => {
  const text = $('sharedMemory').value
  if (!memoryStore.set(text)) { alert('记忆保存失败：本机存储写入异常。'); return }
  chat = buildChat()
  debugLog.add('info', `共享记忆已更新（${text.trim().length} 字）`)
  refreshMemory({ force: true }); updateEstimate()
  alert('记忆已保存，下次讨论全员可见。')
}
if ($('clearMemoryBtn')) $('clearMemoryBtn').onclick = () => {
  if (!confirm('清空共享记忆？成员将不再收到这段长期记忆。')) return
  memoryStore.clear()
  chat = buildChat()
  debugLog.add('info', '共享记忆已清空')
  refreshMemory({ force: true }); updateEstimate()
}
async function renderDebug() {
  const line = $('debugLine')
  if (!line) return
  const members = await chat.listMembers()
  line.textContent = `版本 v0.5.5（迭代中）· 成员 ${members.length} 位` +
    `（启用 ${members.filter((m) => m.enabled).length}，已填 key ${members.filter((m) => m.keySet).length}）` +
    ` · 共享记忆 ${memoryStore.get().trim().length} 字 · 联网搜索 ${settingsStore.get().searchEnabled ? '开' : '关'}`
  $('debugMembers').innerHTML = members.map((m) =>
    `<p class="hint">${esc(m.name)}：${m.enabled ? '启用' : '停用'} · ${m.keySet ? 'key 已填' : '无 key'}` +
    ` · ${esc(m.model)} · 人设 ${m.persona ? `${m.persona.length} 字` : '无'}</p>`).join('')
    || '<p class="hint">还没有成员。</p>'
  const logs = debugLog.list().slice(-20).reverse()
  $('debugLogList').innerHTML = logs.length
    ? logs.map((e) => `<p class="hint">[${esc(e.level)}] ${esc(new Date(e.at).toLocaleString())} ${esc(e.text)}</p>`).join('')
    : '<p class="hint">暂无日志。成员发言失败、保存人设/记忆等事件会记在这里（不含 key）。</p>'
}
if ($('debugRefreshBtn')) $('debugRefreshBtn').onclick = renderDebug
if ($('debugClearBtn')) $('debugClearBtn').onclick = () => {
  if (!confirm('清空本机调试日志？')) return
  debugLog.clear(); renderDebug()
}
if ($('debugExportBtn')) $('debugExportBtn').onclick = async () => {
  const members = await chat.listMembers()
  const payload = {
    app: 'ai-group-chat', version: '0.5.5', exportedAt: new Date().toISOString(),
    members: members.map((m) => ({
      name: m.name, enabled: m.enabled, keySet: m.keySet, model: m.model,
      personaChars: m.persona ? m.persona.length : 0,
    })),
    sharedMemoryChars: memoryStore.get().trim().length,
    log: debugLog.list(),
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'ai-group-chat-debug-log.json'
  a.click()
  URL.revokeObjectURL(a.href)
}

// ---------- 启动 ----------
// 离线就绪状态明示：注册成功/失败都写到界面，不静默忽略
function setSwStatus(text) {
  const el = $('swStatus')
  if (el) el.textContent = text
}
if ('serviceWorker' in navigator) {
  setSwStatus('离线缓存：注册中…')
  navigator.serviceWorker.register('sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => setSwStatus('离线缓存：已就绪（断网可打开界面；讨论仍需联网调用厂商接口）。'))
    .catch((err) => setSwStatus(
      `离线缓存：注册失败，离线打开不可用（在线使用不受影响）。原因：${err?.message ?? err}`))
} else {
  setSwStatus('离线缓存：当前浏览器不支持 service worker，离线打开不可用（在线使用不受影响）。')
}
// 恢复未发出去的话题草稿（刷新/重开不丢）
if (draftStore.get()) $('topic').value = draftStore.get()
lastSavedDraft = draftStore.getRecord().text
lastSavedDraftRev = draftStore.getRecord().rev
if (lastSavedDraft) {
  setDraftLine(`已恢复上次未发草稿（${lastSavedDraft.length} 字），改完点「开始讨论」。`)
}
await seedPresetsIfEmpty()
await renderMembers()
await refreshUsage()
updateEstimate()
// 旧版按名 key 无授权地址记录，不自动迁移/不按当前地址绑定：
// 已停用不可用，提示重新填写（重新绑定）；用户确认后才删除旧记录
const legacyNames = keyStore.legacyKeyNames()
if (legacyNames.length) {
  addMessage('系统',
    `检测到旧版按成员名保存的 key（${legacyNames.join('、')}）：旧记录没有授权地址信息，` +
    '无法确认当初授权给哪个接口地址，为防发错地址已停用、不会被使用，也不会自动绑定当前地址。' +
    '请到「成员」页为对应成员重新填写 key（重新绑定）。', '', 'system')
  if (confirm(`旧版按名 key（${legacyNames.join('、')}）已停用、不可用，需到成员页重新填写。\n是否删除这些旧记录？取消则保留但仍不可用。`)) {
    alert(keyStore.discardLegacyKeys()
      ? '旧版 key 记录已删除，请到成员页重新填写 key。'
      : '删除旧版 key 记录失败：本机存储异常，旧记录仍在但不可用。')
  }
}
// 恢复上一轮讨论记录（只存本机）：发言与总结一起回来；
// 数据损坏时 transcriptStore.get() 返回 null，跳过不崩页。
const restoredTranscript = transcriptStore.get()
if (restoredTranscript) {
  lastDiscussion = restoredTranscript
  lastDiscussionAt = restoredTranscript.at ?? ''
  const when = restoredTranscript.at
    ? new Date(restoredTranscript.at).toLocaleString() : '时间未知'
  addMessage('系统',
    `已恢复上一轮讨论记录（${when}${restoredTranscript.truncated ? '，回复为截断保存版' : ''}），` +
    '只存本机；点「生成总结」可看总结，点「清除本机记录」可删。', '', 'system')
  addMessage('我', restoredTranscript.topic,
    restoredTranscript.mode ? `模式：${restoredTranscript.mode}（上一轮）` : '上一轮')
  for (const r of restoredTranscript.results) {
    addMessage(
      r.member + (r.round ? `（第 ${r.round} 轮）` : ''),
      r.ok ? (r.reply ?? '') : r.skipped ? `已跳过：${r.error ?? ''}` : `发言失败：${r.error ?? ''}`,
      r.usage ? `用量 ${r.usage.total_tokens} tokens${r.usage.estimated ? '（估算）' : ''}` : '',
      r.ok ? '' : 'failed',
    )
  }
  setRecordButtonsEnabled(true)
  $('clearTranscriptBtn').disabled = false
}
addMessage('系统',
  '欢迎使用 AI群聊。先到「成员」页给要用的成员填 key 并启用（默认只启用填了 key 的成员），' +
  '再回来输入话题。key 保存在本机浏览器存储，不经本项目应用服务器中转；直连时浏览器将 key 发给成员配置的厂商接口。', '', 'system')
