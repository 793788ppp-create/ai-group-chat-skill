// 成员人设/模型未保存草稿：只保留与本页上次加载基线不同的真改
// 字段。没编辑过的旧值不是草稿——另一标签页更新了模型/人设后，
// 本页重渲染跟随新值，保存 key 时也不会把旧值写回覆盖
// （豆龙 2026-12-24 复审 P1-2）。纯函数，不碰 DOM 与存储。

// card: { id, persona, model, basePersona, baseModel }
// 返回 null（无真改）或 { id, basePersona, baseModel, persona?, model? }
export function collectMemberDraft(card) {
  if (!card?.id) return null
  const draft = { id: card.id, basePersona: card.basePersona ?? '', baseModel: card.baseModel ?? '' }
  let dirty = false
  if (card.persona !== draft.basePersona) { draft.persona = card.persona; dirty = true }
  if (card.model !== draft.baseModel) { draft.model = card.model; dirty = true }
  return dirty ? draft : null
}

// 把草稿套到最新成员上：真改字段保留，未改字段用最新值；
// 同字段另一页也改过（最新值 != 基线）报 conflicts；
// 同名成员删后重建（id 不同）不套用，identityMismatch 明示。
export function applyMemberDraft(member, draft) {
  const persona = member.persona ?? ''
  const model = member.model ?? ''
  if (!draft) return { persona, model, conflicts: [], identityMismatch: false }
  if (draft.id !== member.id) {
    return { persona, model, conflicts: [], identityMismatch: true }
  }
  const conflicts = []
  const out = { persona, model, conflicts, identityMismatch: false }
  if (draft.persona !== undefined) {
    if (persona !== draft.basePersona && persona !== draft.persona) conflicts.push('persona')
    out.persona = draft.persona
  }
  if (draft.model !== undefined) {
    if (model !== draft.baseModel && model !== draft.model) conflicts.push('model')
    out.model = draft.model
  }
  return out
}

// 保存补丁：只含相对本页基线真改过的字段。member 是最新成员，
// input 是输入框当前值，base 是本页加载时的基线。
// 本页没改的字段哪怕输入框是旧值也不进补丁，不写回覆盖另一页。
export function memberSavePatch(member, input, base) {
  const patch = {}
  const persona = String(input?.persona ?? '').trim()
  const model = String(input?.model ?? '').trim()
  if (persona !== String(base?.persona ?? '').trim() && persona !== (member.persona ?? '')) {
    patch.persona = persona
  }
  if (model && model !== String(base?.model ?? '').trim() && model !== member.model) {
    patch.model = model
  }
  return patch
}
