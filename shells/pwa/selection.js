// PWA 出场名单选择状态机：严格区分三种状态，界面与发送都据此判断。
//   { mode: 'all' }                 未指定（默认全部启用成员）
//   { mode: 'subset', names: [...] } 主动指定子集（顺序即发言顺序）
//   { mode: 'subset', names: [] }    主动指定但已空选——绝不恢复全员，
//                                    发送时明确拒绝、零调用
// 停用/删除最后一个被选中者只会让子集变空，不会悄悄变回全员；
// 只有用户主动点「全部启用成员」才回到 all。主动选全员（子集恰好
// 包含全部启用成员）与未指定在界面文案上可区分。

export const allSelection = () => ({ mode: 'all', names: [] })
export const subsetSelection = (names = []) => ({ mode: 'subset', names: [...names] })

export function toggleSelection(selection, name) {
  if (selection.mode === 'all') return subsetSelection([name])
  return subsetSelection(
    selection.names.includes(name)
      ? selection.names.filter((n) => n !== name)
      : [...selection.names, name],
  )
}

// 成员被停用/删除：从子集移除（可变空选）；all 状态不变
// （全部启用成员的集合自然缩小，不算恢复全员）。
export function removeFromSelection(selection, name) {
  if (selection.mode === 'all') return selection
  return subsetSelection(selection.names.filter((n) => n !== name))
}

export const isEmptySelection = (selection) =>
  selection.mode === 'subset' && selection.names.length === 0

// 传给 core 的 only：all -> undefined（默认全员）；subset -> 名单副本
// （空选传空数组，core 空数组报错零调用，与界面拦截双保险）。
export const selectionOnly = (selection) =>
  selection.mode === 'all' ? undefined : [...selection.names]

export function selectionLabel(selection, enabledNames = []) {
  if (selection.mode === 'all') {
    return `出场：全部启用成员（未指定${enabledNames.length ? `，共 ${enabledNames.length} 位` : ''}）`
  }
  if (!selection.names.length) {
    return '出场：已指定 0 位（空选）——发送将被拒绝、零调用，不会自动恢复全员；' +
      '点成员名重新选择，或点「全部启用成员」恢复默认。'
  }
  const allEnabled = enabledNames.length > 0 &&
    selection.names.length === enabledNames.length &&
    enabledNames.every((n) => selection.names.includes(n))
  return `出场：已指定 ${selection.names.length} 位${allEnabled ? '（主动选全员）' : ''}：${selection.names.join('、')}`
}
