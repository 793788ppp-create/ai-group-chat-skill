// AI群聊独立核心（平台无关，零宿主依赖）。
// DSH 插件、独立 CLI、手机 PWA 都是套在这个核心上的外壳。
// 注意：storage-file.js 是 Node 专用适配器，不从这里导出，
// 避免浏览器外壳打包时拉入 node:fs；Node 外壳直接 import 它。

export { createGroupChat } from './engine.js'
export {
  MODES, isEnabled, resolveOnly, validateBaseUrl, normalizeBaseUrl,
  ensureMemberIds, newMemberId, isLocalOrPrivateHost, memberVersion,
} from './members.js'
export { buildPriorContext, toMarkdown, NO_FLUFF } from './context.js'
export { estimateTokens, estimateInputTokens, estimateDiscussion, normalizeMonthlyLimit, monthKey } from './estimate.js'
export { callMember, checkMember, normalizeUsage, buildMessages } from './provider.js'
export {
  createMemoryStorage, applyReserve, applySettle, applyReconcileUnknown,
  listUnknownRecords, validateUsageData, applySearchReserve,
} from './storage-memory.js'
export {
  SEARCH_PROVIDERS, SEARCH_UNIT_COST, SEARCH_KEY_ENV,
  normalizeSearchConfig, resolveSearchQueries, normalizeSearchResults,
  formatSearchContext, runSearchQuery, estimateSearchCost,
} from './search.js'

export const CORE_VERSION = '0.5.5'
