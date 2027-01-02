// @ts-check
/**
 * ST-SmartRetriever v1.6.1 扩展入口 (index.js)
 * 职责：
 * 1. 在模块求值期立即将拦截器挂载至 globalThis.stSmartRetrieverInterceptor
 * 2. 绑定宿主事件清理钩子与预热提示词枚举
 * 3. 挂载并驱动极简酒馆风格设置面板（含移动端文件选择防竞态与防误收凭证、Vertex 纯内存会话模式、
 *    旧版多 Profile 逐条恢复、待重绑文档显式重绑、摘要开关与严格脱敏调试面板）
 */

import { mountSituationPanel, describeLiveBlock, isSafeHolderName } from './modules/situationPanel.js';
import {
  CHANNEL_PRESETS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEFAULT_VERTEX_REGION,
  DOMAIN_CHANGED_KEY_CLEARED_MESSAGE,
  VERTEX_COMMON_MODELS,
  getChannelPreset,
  getFailoverCandidatePresets,
  getGroupedChannelPresets,
  isCustomChannel,
} from './modules/constants.js';
import {
  buildCharacterWorldbookBindingKey,
  buildChatWorldbookBindingKey,
  clearSavedApiKey,
  clearVertexSessionCredentials,
  createVertexConfig,
  discardMigratedLegacyProfile,
  extractNormalizedOrigin,
  getActiveProfile,
  getChannelReadiness,
  getChannelState,
  getConfig,
  getDefaultSystemPromptForSummaryMode,
  inferModelCapacityHint,
  isBookConstantPassthroughEnabled,
  isBuiltinSystemPrompt,
  maskClientEmail,
  mutateConfig,
  normalizeMarkdownDocMeta,
  parseAndValidateVertexServiceAccount,
  resolveEffectiveSystemPrompt,
  resolveEffectiveWorldbooks,
  restoreMigratedLegacyProfile,
  selectActiveProvider,
  setBookConstantPassthrough,
  setFailoverEnabled,
  setVertexSessionCredentials,
  setVertexSessionOnlyMode,
  updateWorldbookBinding,
} from './modules/config.js';
import {
  getActiveDocumentScopeContext,
  getHostAccountHandle,
  getHostAccountScope,
  getHostContext,
  inspectHostWorldbookBindings,
  listAvailableCharacters,
  listAvailableLorebooks,
  preloadHostPromptEnums,
  readHostLorebook,
} from './modules/hostAdapter.js';
import {
  MAX_MARKDOWN_IMPORT_BYTES,
  importAndPersistMarkdownDoc,
  inspectLorebookConstantEntries,
  loadMarkdownDocForEditing,
  removePersistedMarkdownDoc,
  setMarkdownDocEnabled,
  updatePersistedMarkdownDoc,
} from './modules/dataSources.js';
import {
  DEFAULT_SUMMARY_SYSTEM_PROMPT_TEMPLATE,
  SUMMARY_PROMPT_PLACEHOLDERS,
  commitMemorySummaryProposal,
  confirmCurrentMemorySpaceBinding,
  deleteManagedMemoryBook,
  deleteManagedMemoryBookEntry,
  captureMemoryImportSessionSnapshot,
  discardPendingMemoryBatch,
  exportAllMemoryBooksJson,
  exportCurrentSessionArchiveBundle,
  exportMemoryBookJson,
  extractManualSummaryProposal,
  formatConfirmedRangesLabel,
  getActiveMemorySpaceId,
  importCurrentSessionArchiveBundle,
  importMemoryBooksFromJson,
  inspectCurrentMemorySpaceForUI,
  isDedicatedMemoryBook,
  isImportSessionSnapshotMatching,
  listManagedMemoryBooks,
  listPreOverwriteBackupSnapshots,
  purgeInvalidatedMemoryBookEntries,
  restorePreOverwriteBackupSnapshot,
  retrySyncPendingMemoryBatch,
  setManagedMemoryBookEntryDisabled,
  setMemoryEntryUserDisabled,
  subscribeMemoryState,
  updateManagedMemoryBookEntry,
  validateSessionArchiveBundleJson,
} from './modules/memoryManager.js';
import {
  DEFAULT_LIVE_STATE_SYSTEM_PROMPT_TEMPLATE,
  LIVE_STATE_PROMPT_PLACEHOLDERS,
  loadLiveStateForSpace,
  resolveMultiHopFactValue,
  setLiveStateFactDisabled,
  subscribeLiveState,
  updateLiveStateOverrideManual,
} from './modules/liveStateManager.js';
import {
  clearInspectorSnapshots,
  getInspectorSnapshotForSession,
  subscribeInspector,
  switchInspectorSession,
} from './modules/debugInspector.js';
import {
  PROMPT_SUITE_META,
  exportPromptBlocksJson,
  getDefaultPromptBlocks,
  parseImportedPromptBlocksJson,
  resolveEffectivePromptBlocks,
} from './modules/promptAssembler.js';
import {
  clearVertexTokenCache,
  fetchModelsForProfile,
  testAuxiliaryConnection,
} from './modules/apiClient.js';
import {
  getChannelCooldownInfo,
  getCooldownSnapshot,
  resetAllChannelCooldowns,
  subscribeCooldownState,
} from './modules/failover.js';
import {
  appendSanitizedTimelineLogSync,
  bindFlowLifecycleHandlers,
  clearAllInlineCardSnapshots,
  clearMemoryDebugPreview,
  clearSanitizedTimelineLogs,
  dismissLiveStatusToast,
  emitLiveStatusToast,
  executeGenerateInterceptor,
  getDebugStateSnapshot,
  getLiveStatusToastState,
  recordTestConnectionDiagnostic,
  subscribeDebugState,
  subscribeFailureNotices,
  subscribeInlineCards,
  subscribeLiveStatusToast,
} from './modules/flowController.js';

/**
 * 宿主 generate_interceptor 全局入口函数
 * 严禁调用第三个入参 abort()（会中止主模型生成）
 *
 * @param {any[]} chat
 * @param {number} contextSize
 * @param {Function} abort
 * @param {string | undefined} type
 * @returns {Promise<void>}
 */
export async function stSmartRetrieverInterceptor(chat, contextSize, abort, type) {
  return executeGenerateInterceptor(chat, contextSize, abort, type);
}

// 必须挂载至 globalThis，不可仅做 ES 模块导出
/** @type {any} */ (globalThis).stSmartRetrieverInterceptor = stSmartRetrieverInterceptor;

/** @type {HTMLElement | null} */
let mountedPanelRoot = null;
/** @type {HTMLElement | null} */
let mountedWorkspaceRoot = null;
/** @type {HTMLElement | null} */
let mountedTopToastRoot = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let topToastAutoHideTimer = null;
let mountInProgress = false;
let runtimeUiSubscriptionsBound = false;

/** 世界书与文档三档分段绑定及角色卡多选状态 (v2.0.1 §2.1 & H03) */
/** @type {'character' | 'chat' | 'global'} */
let activeWbScopeMode = 'character';
/** @type {Set<string>} */
const selectedWbCharKeys = new Set();
let wbCharSelectionTouched = false;
/** @type {Set<string>} */
const pendingWbUnassignedBooks = new Set();

/** @type {Set<string>} */
const selectedMdImportCharKeys = new Set();
let mdImportCharSelectionTouched = false;

/** @type {Set<string>} */
const selectedMdEditCharKeys = new Set();

/** 全屏工作台运行时状态（隐藏保活，绝不销毁未落盘草稿） */
const WORKSPACE_PANEL_IDS = Object.freeze([
  'overview',
  'lorebook',
  'documents',
  'memory',
  'memory_books',
  'retrieval',
  'api_config',
  'prompts',
  'logs',
]);
const WORKSPACE_SIDEBAR_PREF_KEY = 'st_sr_ws_sidebar_collapsed';
let workspaceOpen = false;
/** @type {'overview' | 'lorebook' | 'documents' | 'memory' | 'memory_books' | 'retrieval' | 'api_config' | 'prompts' | 'logs'} */
let activeWorkspacePanel = 'overview';
/** @type {'extract' | 'cards' | 'livestate'} */
let activeMemorySubTab = 'extract';
/** @type {'inspector' | 'preview' | 'errors'} */
let activeLogsSubTab = 'inspector';
/** @type {'all' | 'errors'} */
let activeLogsFilter = 'all';
let desktopSidebarCollapsed = false;
let mobileSidebarOpen = false;
/** @type {{ htmlOverflow: string; bodyOverflow: string } | null} */
let savedUnderlyingScrollOverflow = null;
let workspaceGlobalListenersBound = false;
/** @type {Awaited<ReturnType<typeof inspectCurrentMemorySpaceForUI>> | null} */
let latestMemoryUiInfo = null;

/** 会话 UI 世代号：切聊/切角色递增，阻止过期异步回调回填已清空界面 (P1-05) */
let uiSessionGeneration = 1;

/** 异步导入防竞态操作序号（切聊/换号/重选/切模式/清除立即递增作废旧任务 v1.6.1 §2.5） */
let mdImportOpSeq = 0;
let mdImportStartSeq = 0;
let vertexImportOpSeq = 0;

/** 在线文档编辑态内存缓冲（关闭编辑器或切聊/切角色时立即清空 v1.6.1 §2.1） */
/** @type {{ docId: string; originalScope: 'chat' | 'character' | 'global' | 'invalid'; isOutOfScope: boolean; needsRebind: boolean } | null} */
let editingDocState = null;
let editorLoadToken = 0;

/** 按渠道缓存已拉取的模型列表，切换渠道时无损保留各自下拉选项 */
/** @type {Map<string, string[]>} */
const fetchedModelsByProvider = new Map();

const STATUS_LABEL_MAP = Object.freeze({
  idle: '待命',
  ok: '检索成功',
  cache_hit: '缓存复用',
  empty: '无命中',
  skipped: '已跳过',
  budget_skipped: '主预算跳过',
  aux_over_budget: '辅助超限',
  timeout: '等待超时',
  error: '降级跳过',
});

/**
 * 在已挂载的抽屉入口与顶层全屏工作台节点内按 ID 查找元素
 * @template {HTMLElement} T
 * @param {string} id
 * @returns {T | null}
 */
function queryPanelEl(id) {
  if (mountedPanelRoot) {
    const inDrawer = mountedPanelRoot.querySelector(`#${id}`);
    if (inDrawer) return /** @type {T} */ (inDrawer);
  }
  if (mountedWorkspaceRoot) {
    const inWs = mountedWorkspaceRoot.querySelector(`#${id}`);
    if (inWs) return /** @type {T} */ (inWs);
  }
  return null;
}

/**
 * 在抽屉入口与顶层全屏工作台节点内按选择器查找全部元素
 * @param {string} selector
 * @returns {Element[]}
 */
function queryPanelAll(selector) {
  /** @type {Element[]} */
  const out = [];
  if (mountedPanelRoot) {
    out.push(...Array.from(mountedPanelRoot.querySelectorAll(selector)));
  }
  if (mountedWorkspaceRoot) {
    out.push(...Array.from(mountedWorkspaceRoot.querySelectorAll(selector)));
  }
  return out;
}

/**
 * 弹出非阻塞 Toast 提示（优先调用酒馆原生 toastr，缺失时使用轻量浮动通知条回退）
 * @param {'warning' | 'info' | 'success' | 'error'} level
 * @param {string} message
 */
function notifyToast(level, message) {
  const g = /** @type {any} */ (globalThis);
  if (g.toastr && typeof g.toastr[level] === 'function') {
    try {
      g.toastr[level](message, 'ST-SmartRetriever');
      return;
    } catch {
      // fallback below
    }
  }
  if (typeof document === 'undefined' || !document.body) return;
  const toastEl = document.createElement('div');
  toastEl.className = 'st-sr-floating-toast';
  toastEl.textContent = message;
  document.body.appendChild(toastEl);
  setTimeout(() => {
    toastEl.remove();
  }, 4500);
}

const INLINE_CARD_STAGE_LABELS = Object.freeze({
  data_source: '数据源读取',
  aux_request: '辅助检索请求',
  response_parse: '模型响应解析',
  host_inject: '宿主提示写入',
  route_guard: '路由一致性检查',
  pipeline: '检索管线调度',
});

const INLINE_CARD_SUMMARY_BANNER_LABELS = Object.freeze({
  injected: '已注入主提示',
  preview_only_budget: '仅预览 · 原文优先预算紧张未注入',
  preview_only_empty_hit: '仅预览 · 本轮空命中未注入',
  disabled: '浓缩摘要未开启',
  empty_from_model: '辅助 AI 本轮未返回摘要',
  write_failed: '宿主写入失败 · 未注入主提示',
});

/**
 * 格式化内联折叠卡耗时显示
 * @param {number} elapsedMs
 * @returns {string}
 */
function formatInlineCardElapsed(elapsedMs) {
  const ms = Math.max(0, Math.round(Number(elapsedMs) || 0));
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  return `${ms}ms`;
}

/**
 * 构造内联折叠卡右侧紧凑状态胶囊（纯文本与样式变体）
 * @param {import('./modules/flowController.js').InlineCardSnapshot} snapshot
 * @returns {{ label: string; variant: 'ok' | 'cache' | 'preview' | 'warn' | 'muted' | 'error' }}
 */
function resolveInlineCardPill(snapshot) {
  if (snapshot.errorInfo) {
    if (snapshot.constantIncludedCount > 0) {
      return {
        label: '绿灯失败 · 蓝灯已保',
        variant: 'error',
      };
    }
    return {
      label: snapshot.errorInfo.shortLabel || '检索异常',
      variant: 'error',
    };
  }
  if (snapshot.reason === 'constant_passthrough_only') {
    return { label: '蓝灯直通', variant: 'ok' };
  }
  if (snapshot.reason === 'memory_continuity_only') {
    return { label: '前尘衔接', variant: 'ok' };
  }
  if (snapshot.nativeTriggerStatus === 'submitted_unconfirmed') {
    return {
      label: snapshot.fromCache ? '缓存 · 待宿主激活' : '待宿主激活',
      variant: snapshot.fromCache ? 'cache' : 'preview',
    };
  }
  if (snapshot.fromCache) {
    return { label: '缓存复用', variant: 'cache' };
  }
  if (snapshot.summaryStatus === 'injected') {
    return { label: '提要已注入', variant: 'ok' };
  }
  if (
    snapshot.summaryStatus === 'preview_only_budget' ||
    snapshot.summaryStatus === 'preview_only_empty_hit'
  ) {
    return { label: '提要仅预览', variant: 'preview' };
  }
  if (snapshot.status === 'budget_skipped') {
    return { label: '主预算跳过', variant: 'warn' };
  }
  if (snapshot.status === 'empty') {
    if (snapshot.reason === 'dual_bound_yielded_to_host') {
      return { label: '双绑已避让', variant: 'warn' };
    }
    if (snapshot.reason === 'no_candidate_entries') {
      return { label: '无可用候选', variant: 'muted' };
    }
    if (snapshot.reason === 'account_unconfirmed_docs_paused') {
      return { label: '账号未确认', variant: 'warn' };
    }
    if (snapshot.reason === 'docs_quarantined') {
      return { label: '文档已隔离', variant: 'warn' };
    }
    return { label: '无命中', variant: 'muted' };
  }
  return { label: '已注入', variant: 'ok' };
}

/**
 * 构造内联折叠卡顶部元信息栏左侧触发描述
 * @param {import('./modules/flowController.js').InlineCardSnapshot} snapshot
 * @returns {string}
 */
function resolveInlineCardMetaLeft(snapshot) {
  if (snapshot.reason === 'constant_passthrough_only') {
    return '蓝灯直通（0 辅助请求）';
  }
  if (snapshot.reason === 'memory_continuity_only') {
    return '前尘近期衔接（0 辅助请求）';
  }
  const triggerLabel =
    snapshot.normalizedType === 'swipe'
      ? 'Swipe 重生成'
      : snapshot.normalizedType === 'regenerate'
        ? '重生成'
        : '常规检索';
  const modeLabel = snapshot.fromCache ? '缓存复用' : snapshot.inputMode === 'full' ? 'full' : 'index';
  const constSuffix =
    snapshot.constantIncludedCount > 0 ? ` · 含蓝灯 ${snapshot.constantIncludedCount} 条` : '';
  const memSuffix =
    snapshot.memoryIncludedCount > 0 ? ` · 前尘 ${snapshot.memoryIncludedCount} 条` : '';
  return `${triggerLabel} · ${modeLabel}${constSuffix}${memSuffix}`;
}

/**
 * 移除全部已挂载的聊天消息内联折叠卡 DOM（切聊 / 关闭开关时调用）
 */
function removeAllInlineCardElements() {
  if (typeof document === 'undefined') return;
  const nodes = document.querySelectorAll('[data-sr-panel="true"]');
  for (const node of nodes) {
    node.remove();
  }
}

/**
 * 移除指定 mesid 对应的内联折叠卡 DOM（滑窗淘汰 / 删楼时调用）
 * @param {number} mesId
 */
function removeInlineCardElementByMesId(mesId) {
  if (typeof document === 'undefined') return;
  const nodes = document.querySelectorAll(`[data-sr-panel="true"][data-sr-mesid="${mesId}"]`);
  for (const node of nodes) {
    node.remove();
  }
}

/**
 * 构建纯 DOM 聊天消息底部内联折叠卡（零 innerHTML，绝不污染 chat 数据或宿主节点 v1.6.4 §2.1 & §2.2 / v1.7.0 §2.2–§2.3）
 * @param {import('./modules/flowController.js').InlineCardSnapshot} snapshot
 * @param {{ expanded?: boolean; activeTab?: 'summary' | 'archive' | 'memory' }} [prevState]
 * @returns {HTMLElement}
 */
function buildInlineCardElement(snapshot, prevState = {}) {
  const isError = Boolean(snapshot.errorInfo);
  const isNativeUnconfirmed =
    !isError && snapshot.nativeTriggerStatus === 'submitted_unconfirmed';
  const isZeroCandidateEmpty =
    !isError &&
    snapshot.status === 'empty' &&
    (snapshot.reason === 'no_candidate_entries' ||
      snapshot.reason === 'dual_bound_yielded_to_host' ||
      snapshot.reason === 'account_unconfirmed_docs_paused' ||
      snapshot.reason === 'docs_quarantined');
  const expanded = Boolean(prevState.expanded);
  const hasMemories = Array.isArray(snapshot.memories) && snapshot.memories.length > 0;
  const liveCfgForCard = getConfig(getHostContext);
  const isMemoryFeatureOn = Boolean(
    snapshot.memoryFeatureEnabled ??
      (liveCfgForCard?.memoryConfig?.enabled ||
        (liveCfgForCard?.memoryConfig?.liveStateTriggerMode &&
          liveCfgForCard.memoryConfig.liveStateTriggerMode !== 'off') ||
        (liveCfgForCard?.memoryConfig?.autoMemoryTriggerMode &&
          liveCfgForCard.memoryConfig.autoMemoryTriggerMode !== 'off')),
  );
  /** @type {'summary' | 'archive' | 'memory'} */
  let activeTab =
    prevState.activeTab === 'archive' || prevState.activeTab === 'memory'
      ? prevState.activeTab
      : 'summary';
  if (isError) {
    activeTab = 'summary';
  }

  const card = document.createElement('div');
  card.className = 'st-sr-inline-card';
  card.setAttribute('data-sr-panel', 'true');
  card.setAttribute('data-sr-mesid', String(snapshot.mesId));
  card.setAttribute('data-sr-state', isError ? 'error' : snapshot.status);
  card.setAttribute('data-sr-expanded', expanded ? 'true' : 'false');
  card.setAttribute('data-sr-tab', activeTab);

  // 1. 折叠态单行标题条
  const headerBtn = document.createElement('button');
  headerBtn.type = 'button';
  headerBtn.className = 'st-sr-ic-header';
  headerBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');

  const leftBox = document.createElement('span');
  leftBox.className = 'st-sr-ic-left';

  const iconEl = document.createElement('span');
  iconEl.className = 'st-sr-ic-icon';
  iconEl.setAttribute('aria-hidden', 'true');
  iconEl.textContent = isError ? '⚠' : '📜';

  const constTok = Math.max(0, Number(snapshot.constantTokens) || 0);
  const dynTok =
    snapshot.dynamicTokens !== undefined
      ? Math.max(0, Number(snapshot.dynamicTokens) || 0)
      : Math.max(0, Math.max(0, Number(snapshot.injectTokens) || 0) - constTok);

  const titleEl = document.createElement('span');
  titleEl.className = 'st-sr-ic-title';
  if (isError && snapshot.errorInfo) {
    titleEl.textContent =
      snapshot.constantIncludedCount > 0
        ? `SR 绿灯失败 · 已保留蓝灯 ~${constTok || snapshot.injectTokens}t`
        : `SR 检索失败 · ${snapshot.errorInfo.shortLabel}`;
  } else if (isZeroCandidateEmpty) {
    const emptySub =
      snapshot.reason === 'dual_bound_yielded_to_host'
        ? '双绑已让位宿主'
        : snapshot.reason === 'account_unconfirmed_docs_paused'
          ? '账号未确认已暂停'
          : snapshot.reason === 'docs_quarantined'
            ? '文档已隔离'
            : '无可用候选';
    titleEl.textContent = `SR 本轮未注入（${emptySub}）`;
  } else if (isNativeUnconfirmed) {
    const directTok = Math.max(0, Number(snapshot.directInjectTokens) || 0);
    const trigCount = Math.max(0, Number(snapshot.nativeTriggeredCount) || 0);
    titleEl.textContent =
      directTok > 0
        ? `SR 注入 ~${directTok}t（蓝灯 ~${constTok}t + 绿灯 ~${dynTok}t）· 已提交 ${trigCount} 条触发词（未确认）`
        : 'SR 已提交触发词 · 待宿主激活（未确认）';
  } else {
    const totalTok = Math.max(0, snapshot.userTokens) + Math.max(0, snapshot.injectTokens);
    titleEl.textContent = `SR 注入 ~${snapshot.injectTokens}t（蓝灯 ~${constTok}t + 绿灯 ~${dynTok}t）· 本条合计 ~${totalTok}t`;
  }
  titleEl.title = titleEl.textContent;

  leftBox.appendChild(iconEl);
  leftBox.appendChild(titleEl);

  const rightBox = document.createElement('span');
  rightBox.className = 'st-sr-ic-right';

  const pillInfo = resolveInlineCardPill(snapshot);
  const pillEl = document.createElement('span');
  pillEl.className = 'st-sr-ic-pill';
  pillEl.setAttribute('data-variant', pillInfo.variant);
  pillEl.textContent = pillInfo.label;

  const chevronEl = document.createElement('span');
  chevronEl.className = 'st-sr-ic-chevron';
  chevronEl.setAttribute('aria-hidden', 'true');
  chevronEl.textContent = '▾';

  rightBox.appendChild(pillEl);
  rightBox.appendChild(chevronEl);

  headerBtn.appendChild(leftBox);
  headerBtn.appendChild(rightBox);
  card.appendChild(headerBtn);

  // 2. 展开态限高独立滚动容器
  const bodyEl = document.createElement('div');
  bodyEl.className = 'st-sr-ic-body';
  bodyEl.hidden = !expanded;

  // 2A. 顶部紧凑元信息条（含拆显蓝灯/绿灯 Token，窄屏展开后完整可读 v1.7.1 §2.2）
  const metaRow = document.createElement('div');
  metaRow.className = 'st-sr-ic-meta';
  const metaLeft = document.createElement('span');
  metaLeft.textContent = resolveInlineCardMetaLeft(snapshot);
  const metaRight = document.createElement('span');
  metaRight.textContent =
    constTok > 0
      ? `蓝灯 ~${constTok}t + 绿灯 ~${dynTok}t · 辅助输入 ~${snapshot.auxInputTokens}t · ${formatInlineCardElapsed(snapshot.elapsedMs)}`
      : `辅助输入 ~${snapshot.auxInputTokens}t · ${formatInlineCardElapsed(snapshot.elapsedMs)}`;
  metaRow.appendChild(metaLeft);
  metaRow.appendChild(metaRight);
  bodyEl.appendChild(metaRow);

  // 2A-1. 超大蓝灯非阻断轻量提醒（绝不丢弃或截断蓝灯 v1.7.1 §2.2）
  if (snapshot.constantLargeWarning && constTok > 0) {
    const constWarnEl = document.createElement('div');
    constWarnEl.className = 'st-sr-ic-const-warn';
    constWarnEl.textContent = `提示：本轮常驻蓝灯合计约 ~${constTok}t，体积较大（已无条件全量透传，不占绿灯检索预算）；如需精简请前往世界书调整灯色。`;
    bodyEl.appendChild(constWarnEl);
  }

  // 2A-2. 辅助输入超限降级提示（v2.0 Batch 1A §2.4.3 & V39）
  if (snapshot.auxDegradation?.degraded && snapshot.auxDegradation.summaryText) {
    const degradeNote = document.createElement('div');
    degradeNote.className = 'st-sr-ic-degrade-note';
    degradeNote.textContent = snapshot.auxDegradation.summaryText;
    bodyEl.appendChild(degradeNote);
  }

  // 2A-3. 双绑避让或绑定状态待确认元信息提示 (v1.7.0 §2.2)
  const yieldedList = Array.isArray(snapshot.yieldedDualBoundBooks)
    ? snapshot.yieldedDualBoundBooks
    : [];
  if (yieldedList.length > 0) {
    const yieldNote = document.createElement('div');
    yieldNote.className = 'st-sr-ic-yield-note';
    const desc = yieldedList.map((y) => `${y.book}（${y.label || y.scopes.join('/')}）`).join('、');
    yieldNote.textContent = `双绑避让（交由宿主原生处理）：${desc}`;
    bodyEl.appendChild(yieldNote);
  }
  const pausedConstList = Array.isArray(snapshot.unverifiedPassthroughPausedBooks)
    ? snapshot.unverifiedPassthroughPausedBooks
    : [];
  if (snapshot.hostBindingVerified === false && pausedConstList.length > 0) {
    const unverifiedNote = document.createElement('div');
    unverifiedNote.className = 'st-sr-ic-yield-note';
    unverifiedNote.textContent = `绑定状态待确认：已暂停 ${pausedConstList.join('、')} 的自动蓝灯直通。`;
    bodyEl.appendChild(unverifiedNote);
  }

  // 2B. 短 Tab 栏（v2.0.1 §2.2 & H04：常驻渲染第 3 个「前尘」Tab：有条目显示 前尘 (K)，已开启无条目显示 前尘 (0)，全关显示 前尘 (未开)）
  const archiveEntries = snapshot.includedEntries.filter((e) => e.source !== 'memory');
  const tabBar = document.createElement('div');
  tabBar.className = 'st-sr-ic-tabs';
  tabBar.setAttribute('role', 'tablist');

  const memoryTabLabel = hasMemories
    ? `前尘 (${snapshot.memories.length})`
    : isMemoryFeatureOn
      ? '前尘 (0)'
      : '前尘 (未开)';

  /** @type {Array<{ id: 'summary' | 'archive' | 'memory'; label: string; muted?: boolean }>} */
  const tabDefs = [
    { id: 'summary', label: '提要' },
    { id: 'archive', label: `卷宗 (${archiveEntries.length})` },
    { id: 'memory', label: memoryTabLabel, muted: !hasMemories && !isMemoryFeatureOn },
  ];

  /** @type {Map<string, HTMLButtonElement>} */
  const tabButtons = new Map();
  /** @type {Map<string, HTMLElement>} */
  const tabPanels = new Map();

  const activateTab = (/** @type {'summary' | 'archive' | 'memory'} */ nextTab) => {
    card.setAttribute('data-sr-tab', nextTab);
    for (const [id, btn] of tabButtons.entries()) {
      btn.setAttribute('aria-selected', id === nextTab ? 'true' : 'false');
    }
    for (const [id, panel] of tabPanels.entries()) {
      panel.hidden = id !== nextTab;
    }
  };

  for (const def of tabDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = def.muted ? 'st-sr-ic-tab is-muted' : 'st-sr-ic-tab';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('data-sr-tab-btn', def.id);
    btn.setAttribute('aria-selected', def.id === activeTab ? 'true' : 'false');
    btn.textContent = def.label;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      activateTab(def.id);
    });
    tabButtons.set(def.id, btn);
    tabBar.appendChild(btn);
  }
  bodyEl.appendChild(tabBar);

  // 2C. 「提要」Tab 面板（正常摘要状态，或柔和红错诊横幅 + 仅解析失败/截断附默认收起二级折叠 <=500 字脱敏片段）
  const summaryPanel = document.createElement('div');
  summaryPanel.className = 'st-sr-ic-panel';
  summaryPanel.setAttribute('role', 'tabpanel');
  summaryPanel.setAttribute('data-sr-tab-panel', 'summary');
  summaryPanel.hidden = activeTab !== 'summary';

  if (isError && snapshot.errorInfo) {
    const err = snapshot.errorInfo;
    const errBox = document.createElement('div');
    errBox.className = 'st-sr-ic-error-box';

    const errTitle = document.createElement('div');
    errTitle.className = 'st-sr-ic-error-title';
    const metaBadges = [];
    if (err.httpStatus) metaBadges.push(`HTTP ${err.httpStatus}`);
    if (err.finishReason) metaBadges.push(`finish: ${err.finishReason}`);
    errTitle.textContent =
      metaBadges.length > 0
        ? `⚠ ${err.userMessage}（${metaBadges.join(' · ')}）`
        : `⚠ ${err.userMessage}`;
    errBox.appendChild(errTitle);

    const stageRow = document.createElement('div');
    stageRow.className = 'st-sr-ic-error-row';
    stageRow.textContent = `失败阶段：${INLINE_CARD_STAGE_LABELS[err.stage] || err.stage}`;
    errBox.appendChild(stageRow);

    if (err.attemptInfo) {
      const attemptRow = document.createElement('div');
      attemptRow.className = 'st-sr-ic-error-row';
      attemptRow.textContent = `调度链路：${err.attemptInfo}`;
      errBox.appendChild(attemptRow);
    }

    if (err.hint) {
      const hintRow = document.createElement('div');
      hintRow.className = 'st-sr-ic-error-row';
      hintRow.textContent = `排查建议：${err.hint}`;
      errBox.appendChild(hintRow);
    }

    if (snapshot.constantIncludedCount > 0) {
      const constPreservedRow = document.createElement('div');
      constPreservedRow.className = 'st-sr-ic-error-row';
      constPreservedRow.textContent = `蓝灯兜底：已安全保留并直注 ${snapshot.constantIncludedCount} 条常驻词条（可在「卷宗」查看）。`;
      errBox.appendChild(constPreservedRow);
    }

    summaryPanel.appendChild(errBox);

    if (err.rawSnippet) {
      const snippetDetails = document.createElement('details');
      snippetDetails.className = 'st-sr-ic-snippet-details';
      const snippetSummary = document.createElement('summary');
      snippetSummary.className = 'st-sr-ic-snippet-summary';
      snippetSummary.textContent = '查看脱敏异常片段（可能含对话上下文，最多 500 字）';
      const snippetPre = document.createElement('pre');
      snippetPre.className = 'st-sr-ic-snippet';
      snippetPre.textContent = err.rawSnippet;
      snippetDetails.appendChild(snippetSummary);
      snippetDetails.appendChild(snippetPre);
      summaryPanel.appendChild(snippetDetails);
    }
  } else {
    const banner = document.createElement('div');
    banner.className = 'st-sr-ic-summary-banner';
    banner.setAttribute('data-summary-status', snapshot.summaryStatus);
    banner.textContent =
      snapshot.reason === 'constant_passthrough_only'
        ? '蓝灯直通（0 辅助请求 · 无需生成摘要）'
        : INLINE_CARD_SUMMARY_BANNER_LABELS[snapshot.summaryStatus] || '浓缩摘要状态';
    summaryPanel.appendChild(banner);

    if (snapshot.summaryPreview) {
      const previewEl = document.createElement('div');
      previewEl.className = 'st-sr-ic-summary-text';
      previewEl.textContent = snapshot.summaryPreview;
      summaryPanel.appendChild(previewEl);
    } else {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'st-sr-ic-muted';
      emptyEl.textContent =
        snapshot.reason === 'constant_passthrough_only'
          ? '本轮仅命中外挂世界书蓝灯直通词条，已直接本地拼装注入，零辅助请求开销。'
          : snapshot.summaryStatus === 'disabled'
            ? '可在插件设置中开启「启用浓缩摘要」以生成本轮背景提要。'
            : '本轮无摘要正文。';
      summaryPanel.appendChild(emptyEl);
    }
  }
  tabPanels.set('summary', summaryPanel);
  bodyEl.appendChild(summaryPanel);

  // 2D. 「卷宗」Tab 面板（蓝灯直通 + 绿灯世界书 + 外挂文档统一轻量小卡 + 底部虚线未注入过滤小节）
  const archivePanel = document.createElement('div');
  archivePanel.className = 'st-sr-ic-panel';
  archivePanel.setAttribute('role', 'tabpanel');
  archivePanel.setAttribute('data-sr-tab-panel', 'archive');
  archivePanel.hidden = activeTab !== 'archive';

  if (archiveEntries.length === 0) {
    const emptyArchive = document.createElement('div');
    emptyArchive.className = 'st-sr-ic-muted';
    emptyArchive.textContent = isError
      ? '本轮检索未完成，未注入任何卷宗条目。'
      : snapshot.reason === 'dual_bound_yielded_to_host'
        ? '本轮所选世界书均已由宿主原生绑定，已让位交由宿主处理。'
        : snapshot.reason === 'memory_continuity_only'
          ? '本轮仅直发前尘近期衔接纪要，请切换至「前尘」Tab 查看。'
          : isZeroCandidateEmpty
            ? '本轮未注入（无可用候选条目）。'
            : '本轮未注入卷宗设定条目。';
    archivePanel.appendChild(emptyArchive);
  } else {
    for (const entry of archiveEntries) {
      const entryCard = document.createElement('div');
      entryCard.className = 'st-sr-ic-entry';

      const head = document.createElement('div');
      head.className = 'st-sr-ic-entry-head';

      const entryTitle = document.createElement('span');
      entryTitle.className = 'st-sr-ic-entry-title';
      entryTitle.textContent = entry.title;

      const tagsBox = document.createElement('span');
      tagsBox.className = 'st-sr-ic-entry-tags';

      const srcTag = document.createElement('span');
      srcTag.className = 'st-sr-ic-source-tag';
      if (entry.passthroughConstant) {
        srcTag.setAttribute('data-source', 'lorebook-constant');
        srcTag.textContent = '世书·蓝灯';
      } else {
        srcTag.setAttribute('data-source', entry.source);
        srcTag.textContent = entry.source === 'markdown' ? '文档' : '世书';
      }

      const tokTag = document.createElement('span');
      tokTag.className = 'st-sr-ic-entry-tok';
      tokTag.textContent = entry.nativeTriggered
        ? '已提交触发词·未确认'
        : `~${entry.estimatedTokens}t`;

      tagsBox.appendChild(srcTag);
      tagsBox.appendChild(tokTag);
      head.appendChild(entryTitle);
      head.appendChild(tagsBox);

      const entryBody = document.createElement('div');
      entryBody.className = 'st-sr-ic-entry-body';
      entryBody.textContent = entry.content;

      entryCard.appendChild(head);
      entryCard.appendChild(entryBody);
      archivePanel.appendChild(entryCard);
    }
  }

  if (snapshot.skippedEntries.length > 0) {
    const skippedBox = document.createElement('div');
    skippedBox.className = 'st-sr-ic-skipped';

    const skippedTitle = document.createElement('div');
    skippedTitle.className = 'st-sr-ic-skipped-title';
    skippedTitle.textContent = `本轮未注入（已过滤 ${snapshot.skippedEntries.length} 条）`;
    skippedBox.appendChild(skippedTitle);

    const skippedList = document.createElement('ul');
    skippedList.className = 'st-sr-ic-skipped-list';
    for (const item of snapshot.skippedEntries) {
      const li = document.createElement('li');
      const srcName =
        item.source === 'memory' ? '前尘' : item.source === 'markdown' ? '文档' : '世书';
      const reasonText =
        item.reason === 'duplicate_merged' ? '跨来源去重合并' : '单条超预算跳过';
      li.textContent = `${item.title}（${srcName}）— ${reasonText}`;
      skippedList.appendChild(li);
    }
    skippedBox.appendChild(skippedList);
    archivePanel.appendChild(skippedBox);
  }
  tabPanels.set('archive', archivePanel);
  bodyEl.appendChild(archivePanel);

  // 2E. 「前尘」Tab 面板（常驻挂载：有条目展示卡片，开启但 0 条目展示明确空态说明，全关展示未开启说明 v2.0.1 §2.2 & H04）
  const memoryPanel = document.createElement('div');
  memoryPanel.className = 'st-sr-ic-panel';
  memoryPanel.setAttribute('role', 'tabpanel');
  memoryPanel.setAttribute('data-sr-tab-panel', 'memory');
  memoryPanel.hidden = activeTab !== 'memory';

  if (hasMemories) {
    for (const mem of snapshot.memories) {
      const itemEl = document.createElement('div');
      itemEl.className = 'st-sr-ic-entry';

      const head = document.createElement('div');
      head.className = 'st-sr-ic-entry-head';

      const memTitle = document.createElement('span');
      memTitle.className = 'st-sr-ic-entry-title';
      memTitle.textContent = typeof mem === 'string' ? '前尘纪要' : String(mem?.title || '前尘纪要');

      const tagsBox = document.createElement('span');
      tagsBox.className = 'st-sr-ic-entry-tags';

      const memKind =
        typeof mem === 'object' &&
        (mem?.memoryKind === 'character' ||
          mem?.memoryKind === 'quest' ||
          mem?.memoryKind === 'faction' ||
          mem?.memoryKind === 'live_state')
          ? mem.memoryKind
          : 'summary';
      const isRecentCont = typeof mem === 'object' && mem?.memoryMode === 'recent_continuity';

      const srcTag = document.createElement('span');
      srcTag.className = 'st-sr-ic-source-tag';
      srcTag.setAttribute('data-source', 'memory');
      srcTag.setAttribute('data-memory-kind', memKind);
      if (memKind === 'live_state') {
        srcTag.textContent = '实时状态';
      } else if (memKind === 'faction') {
        srcTag.textContent = '势力';
      } else if (memKind === 'character') {
        srcTag.textContent = mem?.sourceOrigin === 'new_npc' ? '人物·新NPC' : '人物';
      } else if (memKind === 'quest') {
        srcTag.textContent = mem?.questStatus === 'active' ? '任务·进行中' : '任务·归档';
      } else {
        srcTag.textContent = isRecentCont ? '纪要·衔接' : '纪要';
      }

      const modeTag = document.createElement('span');
      modeTag.className = 'st-sr-ic-mode-tag';
      modeTag.textContent =
        memKind === 'live_state' ? '高频锚点' : isRecentCont ? '近期衔接' : '按需召回';

      tagsBox.appendChild(srcTag);
      tagsBox.appendChild(modeTag);

      if (typeof mem === 'object' && typeof mem?.estimatedTokens === 'number') {
        const tokTag = document.createElement('span');
        tokTag.className = 'st-sr-ic-entry-tok';
        tokTag.textContent = `~${mem.estimatedTokens}t`;
        tagsBox.appendChild(tokTag);
      }

      head.appendChild(memTitle);
      head.appendChild(tagsBox);

      const memBody = document.createElement('div');
      memBody.className = 'st-sr-ic-entry-body';
      memBody.textContent =
        typeof mem === 'string' ? mem : String(mem?.content || mem?.title || '');

      itemEl.appendChild(head);
      itemEl.appendChild(memBody);
      memoryPanel.appendChild(itemEl);
    }
  } else {
    const emptyMemEl = document.createElement('div');
    emptyMemEl.className = 'st-sr-ic-muted st-sr-ic-memory-empty';
    emptyMemEl.textContent = isMemoryFeatureOn
      ? '前尘记忆已开启 · 本轮暂无已落盘记忆或实时状态'
      : '前尘记忆与高频实时状态当前均未开启（可在工作台「前尘·记忆」中开启）。';
    memoryPanel.appendChild(emptyMemEl);
  }
  tabPanels.set('memory', memoryPanel);
  bodyEl.appendChild(memoryPanel);

  card.appendChild(bodyEl);

  headerBtn.addEventListener('click', () => {
    const nextExpanded = card.getAttribute('data-sr-expanded') !== 'true';
    card.setAttribute('data-sr-expanded', nextExpanded ? 'true' : 'false');
    headerBtn.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
    bodyEl.hidden = !nextExpanded;
  });

  return card;
}

/**
 * 在对应用户消息的 .mes_text 下方挂载或原地更新内联折叠卡（绝不挂到 AI 消息，绝不重复挂载）
 * @param {import('./modules/flowController.js').InlineCardSnapshot} snapshot
 */
function mountOrUpdateInlineCardElement(snapshot) {
  if (typeof document === 'undefined') return;
  const mesSelector = `#chat .mes[mesid="${snapshot.mesId}"], .mes[mesid="${snapshot.mesId}"]`;
  const mesEl = /** @type {HTMLElement | null} */ (document.querySelector(mesSelector));
  if (!mesEl) return;

  // 严禁挂载到 AI 回复消息
  if (mesEl.getAttribute('is_user') === 'false') {
    return;
  }

  const existingInMes = Array.from(mesEl.querySelectorAll('[data-sr-panel="true"]'));
  const firstExisting = existingInMes[0] || null;
  const prevState = firstExisting
    ? {
        expanded: firstExisting.getAttribute('data-sr-expanded') === 'true',
        activeTab: /** @type {'summary' | 'archive' | 'memory'} */ (
          firstExisting.getAttribute('data-sr-tab') || 'summary'
        ),
      }
    : {};

  const nextCard = buildInlineCardElement(snapshot, prevState);

  if (firstExisting) {
    firstExisting.replaceWith(nextCard);
    for (let i = 1; i < existingInMes.length; i += 1) {
      existingInMes[i].remove();
    }
    return;
  }

  const mesText = mesEl.querySelector('.mes_text');
  if (mesText) {
    mesText.insertAdjacentElement('afterend', nextCard);
    return;
  }

  const mesBlock = mesEl.querySelector('.mes_block');
  if (mesBlock) {
    mesBlock.appendChild(nextCard);
    return;
  }

  mesEl.appendChild(nextCard);
}

/**
 * 确保聊天顶部非阻断实时进度与结果浮条挂载在 document.body 顶层并同步状态 (v2.0.1 §2.3 & H05)
 * @param {HTMLElement | null} [templateEl]
 * @returns {HTMLElement | null}
 */
function ensureTopStatusToastMounted(templateEl = null) {
  if (typeof document === 'undefined' || !document.body) return null;
  const existing = document.getElementById('st_sr_top_status_toast');
  if (existing instanceof HTMLElement) {
    mountedTopToastRoot = existing;
  } else if (templateEl instanceof HTMLElement) {
    document.body.appendChild(templateEl);
    mountedTopToastRoot = templateEl;
  } else {
    const el = document.createElement('div');
    el.id = 'st_sr_top_status_toast';
    el.className = 'st-sr-top-toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.dataset.phase = 'clear';
    el.hidden = true;

    const spin = document.createElement('span');
    spin.id = 'st_sr_top_status_spinner';
    spin.className = 'st-sr-top-toast-spinner';
    spin.setAttribute('aria-hidden', 'true');

    const txt = document.createElement('span');
    txt.id = 'st_sr_top_status_text';
    txt.className = 'st-sr-top-toast-text';

    const close = document.createElement('span');
    close.id = 'st_sr_top_status_close';
    close.className = 'st-sr-top-toast-close';
    close.setAttribute('aria-hidden', 'true');
    close.textContent = '×';

    el.append(spin, txt, close);
    document.body.appendChild(el);
    mountedTopToastRoot = el;
  }

  if (mountedTopToastRoot && !mountedTopToastRoot.dataset.boundClick) {
    mountedTopToastRoot.dataset.boundClick = 'true';
    mountedTopToastRoot.addEventListener('click', () => {
      if (mountedTopToastRoot?.dataset.phase === 'error') {
        dismissLiveStatusToast();
      }
    });
  }
  return mountedTopToastRoot;
}

/**
 * 渲染聊天顶部非阻断实时进度与结果浮条
 * @param {import('./modules/flowController.js').LiveStatusToastState} state
 */
function renderTopStatusToastUI(state) {
  if (topToastAutoHideTimer !== null) {
    clearTimeout(topToastAutoHideTimer);
    topToastAutoHideTimer = null;
  }
  const cfg = getConfig(getHostContext);
  const toastEl = ensureTopStatusToastMounted();
  if (!toastEl) return;

  const spinnerEl =
    /** @type {HTMLElement | null} */ (toastEl.querySelector('#st_sr_top_status_spinner')) ||
    queryPanelEl('st_sr_top_status_spinner');
  const textEl =
    /** @type {HTMLElement | null} */ (toastEl.querySelector('#st_sr_top_status_text')) ||
    queryPanelEl('st_sr_top_status_text');
  const closeEl =
    /** @type {HTMLElement | null} */ (toastEl.querySelector('#st_sr_top_status_close')) ||
    queryPanelEl('st_sr_top_status_close');

  if (cfg?.ui?.showLiveStatusToast === false || !state?.visible || state.phase === 'clear' || !state.text) {
    toastEl.hidden = true;
    toastEl.dataset.phase = 'clear';
    if (textEl) textEl.textContent = '';
    if (spinnerEl) spinnerEl.hidden = true;
    if (closeEl) closeEl.hidden = true;
    return;
  }

  toastEl.hidden = false;
  toastEl.dataset.phase = state.phase;
  toastEl.dataset.kind = state.kind || 'retrieval';
  if (textEl) textEl.textContent = state.text;
  if (spinnerEl) spinnerEl.hidden = state.phase !== 'running';
  if (closeEl) closeEl.hidden = state.phase !== 'error';

  if (state.phase === 'success') {
    topToastAutoHideTimer = setTimeout(() => {
      topToastAutoHideTimer = null;
      dismissLiveStatusToast();
    }, 2300);
  } else if (state.phase === 'error') {
    topToastAutoHideTimer = setTimeout(() => {
      topToastAutoHideTimer = null;
      dismissLiveStatusToast();
    }, 3800);
  }
}

/**
 * 绑定内联折叠卡与失败 Toast 运行时订阅（独立于设置抽屉挂载，确保首次发送即生效）
 */
function bindRuntimeInlineAndToastSubscriptions() {
  if (runtimeUiSubscriptionsBound) return;
  runtimeUiSubscriptionsBound = true;

  subscribeLiveStatusToast((state) => {
    renderTopStatusToastUI(state);
  });
  renderTopStatusToastUI(getLiveStatusToastState());

  subscribeInlineCards((ev) => {
    if (ev.type === 'clear_all') {
      removeAllInlineCardElements();
      return;
    }
    if (ev.type === 'delete') {
      removeInlineCardElementByMesId(ev.mesId);
      return;
    }
    if (ev.type === 'upsert') {
      if (Array.isArray(ev.evictedMesIds)) {
        for (const oldMesId of ev.evictedMesIds) {
          removeInlineCardElementByMesId(oldMesId);
        }
      }
      mountOrUpdateInlineCardElement(ev.snapshot);
    }
  });

  subscribeFailureNotices((notice) => {
    if (notice?.toastMessage) {
      notifyToast('error', notice.toastMessage);
    }
  });
}

/**
 * 触发自定义渠道 Base URL 域名变更自动清空密钥时的 Toast + 高亮警示横幅
 * @param {string} [customMsg]
 */
function showOriginChangedKeyClearedAlert(customMsg = DOMAIN_CHANGED_KEY_CLEARED_MESSAGE) {
  const alertEl = queryPanelEl('st_sr_key_security_notice');
  if (alertEl) {
    alertEl.textContent = customMsg;
    alertEl.hidden = false;
  }
  notifyToast('warning', customMsg);
}

/**
 * 设置或隐藏密钥提示条
 * @param {string} [plainNotice]
 */
function setPlainKeyNotice(plainNotice = '') {
  const alertEl = queryPanelEl('st_sr_key_security_notice');
  if (!alertEl) return;
  if (!plainNotice) {
    alertEl.hidden = true;
    alertEl.textContent = '';
  } else {
    alertEl.textContent = plainNotice;
    alertEl.hidden = false;
  }
}

/**
 * 格式化冷却剩余秒数为简洁文本（如 4m 15s）
 * @param {number} sec
 * @returns {string}
 */
function formatCooldownSeconds(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${String(rem).padStart(2, '0')}s` : `${rem}s`;
}

/**
 * 初始化带 <optgroup> 分组的模型来源下拉框
 */
function populateGroupedProviderSelectUI() {
  const selectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_provider'));
  if (!selectEl) return;

  selectEl.replaceChildren();
  const groups = getGroupedChannelPresets();

  for (const { group, items } of groups) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = group;

    for (const { key, preset } of items) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = preset.label;
      optgroup.appendChild(opt);
    }

    selectEl.appendChild(optgroup);
  }
}

/**
 * 渲染当前渠道的模型下拉框与 datalist（保留当前已选/默认模型，拉取失败绝不锁定手填）
 * @param {Record<string, any>} cfg
 */
function renderModelDropdownUI(cfg) {
  const selectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_model_select'));
  const datalistEl = queryPanelEl('st_sr_fetched_models_datalist');
  if (!selectEl) return;

  const accountHandle = getHostAccountHandle(getHostContext());
  const providerId = cfg.activeProvider || 'deepseek';
  const preset = getChannelPreset(providerId);
  const state = getChannelState(cfg, providerId, accountHandle);
  const currentModel = state.model || '';

  const fetched = fetchedModelsByProvider.get(providerId) || [];
  const baseCandidates =
    fetched.length > 0
      ? fetched
      : providerId === 'vertex_ai'
        ? [...VERTEX_COMMON_MODELS]
        : preset.defaultModel
          ? [preset.defaultModel]
          : [];

  /** @type {string[]} */
  const mergedModels = [];
  const seen = new Set();
  if (currentModel && !seen.has(currentModel)) {
    seen.add(currentModel);
    mergedModels.push(currentModel);
  }
  for (const m of baseCandidates) {
    if (m && !seen.has(m)) {
      seen.add(m);
      mergedModels.push(m);
    }
  }

  selectEl.replaceChildren();
  if (mergedModels.length === 0) {
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '-- 点击右侧「刷新列表」或在下方手动输入模型 ID --';
    selectEl.appendChild(placeholder);
  } else {
    for (const id of mergedModels) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      opt.selected = id === currentModel;
      selectEl.appendChild(opt);
    }
  }

  if (datalistEl) {
    datalistEl.replaceChildren();
    for (const id of mergedModels) {
      const opt = document.createElement('option');
      opt.value = id;
      datalistEl.appendChild(opt);
    }
  }
}

/**
 * 渲染旧版迁移保留的同协议多 Profile 副本列表（支持逐条恢复与移除 P1-08）
 * @param {Record<string, any>} cfg
 */
function renderMigratedLegacyProfilesUI(cfg) {
  const box = queryPanelEl('st_sr_legacy_profiles_box');
  const listEl = queryPanelEl('st_sr_legacy_profiles_list');
  if (!box || !listEl) return;

  const copies = Array.isArray(cfg.migratedLegacyProfiles) ? cfg.migratedLegacyProfiles : [];
  if (copies.length === 0) {
    box.hidden = true;
    listEl.replaceChildren();
    return;
  }

  box.hidden = false;
  listEl.replaceChildren();

  for (const item of copies) {
    if (!item || typeof item.id !== 'string') continue;
    const li = document.createElement('li');
    li.className = 'st-sr-doc-item';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'st-sr-doc-info';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'st-sr-doc-name';
    const presetLabel = CHANNEL_PRESETS[item.provider]?.shortName || item.provider;
    nameSpan.textContent = `${item.name || item.id} [${presetLabel}]`;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'st-sr-doc-meta';
    const keyState = item.apiKey ? '含密钥' : '无密钥';
    metaSpan.textContent = `${item.baseUrl || '默认地址'} · ${item.model || '未填模型'} · ${keyState}`;

    infoDiv.appendChild(nameSpan);
    infoDiv.appendChild(metaSpan);

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'st-sr-failover-actions';

    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'menu_button st-sr-chip';
    restoreBtn.textContent = '恢复';
    restoreBtn.addEventListener('click', () => {
      const res = restoreMigratedLegacyProfile(getHostContext, item.id);
      if (res.ok) {
        syncFormFromConfig();
        notifyToast('info', `已恢复旧版配置：${item.name || item.id}`);
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'menu_button st-sr-chip';
    delBtn.textContent = '移除';
    delBtn.addEventListener('click', () => {
      discardMigratedLegacyProfile(getHostContext, item.id);
      syncFormFromConfig();
    });

    actionsDiv.appendChild(restoreBtn);
    actionsDiv.appendChild(delBtn);

    li.appendChild(infoDiv);
    li.appendChild(actionsDiv);
    listEl.appendChild(li);
  }
}

/**
 * 更新辅助模型容量提示
 * @param {string} modelName
 * @param {string} [provider]
 */
function updateModelCapacityHintUI(modelName, provider = '') {
  const hintEl = queryPanelEl('st_sr_model_capacity_hint');
  if (!hintEl) return;
  const info = inferModelCapacityHint(modelName, provider);
  hintEl.textContent = info.message;
}

/**
 * 渲染备用故障转移渠道勾选、优先级排序及实时冷却状态
 */
function renderFailoverPanelUI() {
  if (!mountedPanelRoot) return;
  const cfg = getConfig(getHostContext);
  const accountHandle = getHostAccountHandle(getHostContext());
  const failoverCfg = cfg.failover || { enabled: false, backupProviders: [] };

  const enabledEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_failover_enabled'));
  if (enabledEl) {
    enabledEl.checked = Boolean(failoverCfg.enabled);
  }

  const controlsEl = queryPanelEl('st_sr_failover_controls');
  if (controlsEl) {
    controlsEl.hidden = !failoverCfg.enabled;
  }

  const listEl = queryPanelEl('st_sr_failover_channel_list');
  if (listEl) {
    listEl.replaceChildren();
    const activeProvider = cfg.activeProvider || 'deepseek';
    const selectedOrder = (Array.isArray(failoverCfg.backupProviders) ? failoverCfg.backupProviders : [])
      .filter((id) => id !== activeProvider && Boolean(CHANNEL_PRESETS[id]));
    const selectedSet = new Set(selectedOrder);

    const allCandidates = getFailoverCandidatePresets(activeProvider);
    const orderedPresets = [
      ...selectedOrder.map((id) => CHANNEL_PRESETS[id]).filter(Boolean),
      ...allCandidates.filter((p) => !selectedSet.has(p.id)),
    ];

    for (const preset of orderedPresets) {
      const isChecked = selectedSet.has(preset.id);
      const selectedIdx = selectedOrder.indexOf(preset.id);
      const readiness = getChannelReadiness(cfg, preset.id, accountHandle);
      const cdInfo = getChannelCooldownInfo(preset.id);

      const row = document.createElement('div');
      row.className = 'st-sr-failover-row';

      const leftLabel = document.createElement('label');
      leftLabel.className = 'st-sr-failover-left';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = isChecked;
      cb.addEventListener('change', () => {
        mutateConfig(
          getHostContext,
          (draft) => {
            const cur = Array.isArray(draft.failover.backupProviders)
              ? draft.failover.backupProviders.filter((/** @type {string} */ x) => x !== preset.id)
              : [];
            if (cb.checked) {
              cur.push(preset.id);
            }
            draft.failover.backupProviders = cur;
          },
          { reason: 'update_failover_backups', bumpVersion: !cb.checked },
        );
        renderFailoverPanelUI();
      });

      const titleSpan = document.createElement('span');
      titleSpan.textContent = isChecked
        ? `#${selectedIdx + 1} ${preset.shortName}`
        : preset.shortName;

      leftLabel.appendChild(cb);
      leftLabel.appendChild(titleSpan);

      const rightDiv = document.createElement('div');
      rightDiv.className = 'st-sr-failover-actions';

      if (cdInfo) {
        const cdBadge = document.createElement('span');
        cdBadge.className = 'st-sr-status-pill';
        cdBadge.dataset.variant = 'warn';
        cdBadge.textContent = `冷却 ${formatCooldownSeconds(cdInfo.remainingSec)}`;
        rightDiv.appendChild(cdBadge);
      } else {
        const readyBadge = document.createElement('span');
        readyBadge.className = 'st-sr-status-pill';
        if (!readiness.ready) {
          readyBadge.dataset.variant = 'muted';
        }
        readyBadge.textContent = readiness.label;
        rightDiv.appendChild(readyBadge);
      }

      if (isChecked) {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'menu_button st-sr-mini-btn';
        upBtn.textContent = '↑';
        upBtn.title = '提高优先级';
        upBtn.disabled = selectedIdx <= 0;
        upBtn.addEventListener('click', () => {
          mutateConfig(
            getHostContext,
            (draft) => {
              const arr = [...(draft.failover.backupProviders || [])];
              const idx = arr.indexOf(preset.id);
              if (idx > 0) {
                [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
                draft.failover.backupProviders = arr;
              }
            },
            { reason: 'reorder_failover_backups', bumpVersion: false },
          );
          renderFailoverPanelUI();
        });

        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'menu_button st-sr-mini-btn';
        downBtn.textContent = '↓';
        downBtn.title = '降低优先级';
        downBtn.disabled = selectedIdx < 0 || selectedIdx >= selectedOrder.length - 1;
        downBtn.addEventListener('click', () => {
          mutateConfig(
            getHostContext,
            (draft) => {
              const arr = [...(draft.failover.backupProviders || [])];
              const idx = arr.indexOf(preset.id);
              if (idx >= 0 && idx < arr.length - 1) {
                [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
                draft.failover.backupProviders = arr;
              }
            },
            { reason: 'reorder_failover_backups', bumpVersion: false },
          );
          renderFailoverPanelUI();
        });

        rightDiv.appendChild(upBtn);
        rightDiv.appendChild(downBtn);
      }

      row.appendChild(leftLabel);
      row.appendChild(rightDiv);
      listEl.appendChild(row);
    }
  }

  const summaryEl = queryPanelEl('st_sr_cooldown_summary');
  if (summaryEl) {
    const cooling = getCooldownSnapshot();
    if (cooling.length === 0) {
      summaryEl.textContent = '当前无冷却中渠道（主渠道优先）';
    } else {
      const desc = cooling
        .map((c) => `${c.label} 剩余 ${formatCooldownSeconds(c.remainingSec)}`)
        .join('；');
      summaryEl.textContent = `冷却熔断中：${desc}`;
    }
  }
}

/**
 * 刷新并渲染原生世界书绑定核验状态与双绑避让预警条 (v1.7.0 §2.2)
 * @param {Awaited<ReturnType<typeof inspectHostWorldbookBindings>> | null} [preInspected]
 */
async function refreshOverlapWarningUI(preInspected = null) {
  const genAtStart = uiSessionGeneration;
  const warningEl = queryPanelEl('st_sr_overlap_warning');
  const unverifiedEl = queryPanelEl('st_sr_binding_unverified_warning');
  if (!warningEl && !unverifiedEl) return;

  const ctx = getHostContext();
  const cfg = getConfig(getHostContext);
  const scopeCtx = getActiveDocumentScopeContext(ctx);
  const accountScope = getHostAccountScope(ctx);
  const resolved = resolveEffectiveWorldbooks(cfg, {
    accountScopeKey: accountScope.handle,
    charScopeKey: scopeCtx.charScopeKey,
    isGroup: scopeCtx.isGroup,
  });

  const hostBindings = preInspected ?? (await inspectHostWorldbookBindings(ctx));
  if (genAtStart !== uiSessionGeneration) return;

  if (unverifiedEl) {
    if (!hostBindings.verified && resolved.effectiveBooks.length > 0) {
      unverifiedEl.textContent =
        '绑定状态待确认：当前无法核实酒馆原生世界书绑定状态，已自动暂停所有「蓝灯直通」以避免重复注入；请确认所选外挂书未在酒馆重复绑定。';
      unverifiedEl.hidden = false;
    } else {
      unverifiedEl.hidden = true;
      unverifiedEl.textContent = '';
    }
  }

  if (!warningEl) return;

  /** @type {Array<{ book: string; label: string }>} */
  const overlaps = [];
  for (const book of resolved.effectiveBooks) {
    const label = hostBindings.formatScopesForBook(book);
    if (label) {
      overlaps.push({ book, label });
    }
  }

  if (overlaps.length === 0) {
    warningEl.hidden = true;
    warningEl.textContent = '';
    return;
  }

  const injectionMode =
    cfg.retrieval?.injectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first';
  const detail = overlaps.map((o) => `「${o.book}」(${o.label})`).join('；');
  warningEl.textContent =
    injectionMode === 'native_trigger'
      ? `宿主已绑定提示：所选世界书 ${detail} 已在酒馆原生激活，当前处于原生触发模式（不会修改酒馆绑定）。`
      : `双绑避让提示：所选世界书 ${detail} 已由宿主原生绑定，默认已暂停插件接管（含绿灯候选与蓝灯直通）交由宿主处理。建议先在酒馆解除绑定，再仅作为插件外挂书使用（本扩展绝不会擅自修改你的酒馆配置）。`;
  warningEl.hidden = false;
}

/**
 * 渲染通用角色卡多选勾选列表（供「卷宗·世界书」、文档导入与文档编辑复用 v2.0.1 §2.1 & H03）
 * @param {{
 *   listEl: HTMLElement | null;
 *   searchEl: HTMLInputElement | null;
 *   selectedSet: Set<string>;
 *   extraCharKeys?: string[];
 *   onToggle: (charScopeKey: string, checked: boolean) => void;
 * }} params
 */
function renderCharacterMultiSelectChecklist(params) {
  const { listEl, searchEl, selectedSet, extraCharKeys = [], onToggle } = params;
  if (!listEl) return;

  const ctx = getHostContext();
  const hostChars = listAvailableCharacters(ctx);
  const byKey = new Map(hostChars.map((c) => [c.charScopeKey, c]));
  for (const extraKey of extraCharKeys) {
    const clean = typeof extraKey === 'string' ? extraKey.trim() : '';
    if (clean && !byKey.has(clean)) {
      byKey.set(clean, { charScopeKey: clean, name: clean, avatar: clean, isCurrent: false });
    }
  }
  for (const selKey of selectedSet) {
    const clean = typeof selKey === 'string' ? selKey.trim() : '';
    if (clean && !byKey.has(clean)) {
      byKey.set(clean, { charScopeKey: clean, name: clean, avatar: clean, isCurrent: false });
    }
  }

  const query = (searchEl?.value || '').trim().toLowerCase();
  const allItems = Array.from(byKey.values()).filter((item) => {
    if (!query) return true;
    return (
      item.name.toLowerCase().includes(query) ||
      item.charScopeKey.toLowerCase().includes(query)
    );
  });

  listEl.replaceChildren();
  if (allItems.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'st-sr-hint';
    hint.textContent = query ? '（无匹配的角色卡）' : '（当前宿主暂无可选角色卡）';
    listEl.appendChild(hint);
    return;
  }

  for (const ch of allItems) {
    const isChecked = selectedSet.has(ch.charScopeKey);
    const label = document.createElement('label');
    label.className = isChecked ? 'st-sr-char-check-item is-selected' : 'st-sr-char-check-item';
    label.dataset.charScopeKey = ch.charScopeKey;

    const left = document.createElement('span');
    left.className = 'st-sr-char-check-left';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = isChecked;
    cb.dataset.charScopeKey = ch.charScopeKey;
    cb.addEventListener('change', () => {
      onToggle(ch.charScopeKey, cb.checked);
    });

    const nameSpan = document.createElement('span');
    nameSpan.className = 'st-sr-char-check-name';
    nameSpan.textContent = ch.name === ch.charScopeKey ? ch.name : `${ch.name} (${ch.charScopeKey})`;

    left.append(cb, nameSpan);
    label.appendChild(left);

    if (ch.isCurrent) {
      const curBadge = document.createElement('span');
      curBadge.className = 'st-sr-badge st-sr-badge-accent';
      curBadge.textContent = '当前会话';
      label.appendChild(curBadge);
    }

    listEl.appendChild(label);
  }
}

/**
 * 刷新并纯文本渲染分层外挂世界书列表（当前角色专属 + 全局通用 + 双绑状态 + 按书蓝灯直通 v1.7.0 §2.1–§2.3）
 * @param {{ forceHostRefresh?: boolean }} [opts]
 */
async function renderLorebookChecklistUI(opts = {}) {
  const genAtStart = uiSessionGeneration;
  const globalListEl = queryPanelEl('st_sr_lorebook_list');
  const globalGroupEl = queryPanelEl('st_sr_global_lorebook_group');
  const globalHeadingEl = queryPanelEl('st_sr_global_lorebook_heading');
  const charListEl = queryPanelEl('st_sr_char_lorebook_list');
  const charGroupEl = queryPanelEl('st_sr_char_lorebook_group');
  const charHeadingEl = queryPanelEl('st_sr_char_lorebook_heading');
  const chatListEl = queryPanelEl('st_sr_chat_lorebook_list');
  const chatGroupEl = queryPanelEl('st_sr_chat_lorebook_group');
  const chatHeadingEl = queryPanelEl('st_sr_chat_lorebook_heading');
  const wbScopeSegEl = queryPanelEl('st_sr_wb_scope_seg');
  const wbScopeCharBtn = queryPanelEl('st_sr_wb_scope_char');
  const wbScopeChatBtn = queryPanelEl('st_sr_wb_scope_chat');
  const wbScopeGlobalBtn = queryPanelEl('st_sr_wb_scope_global');
  const wbCharPickerEl = queryPanelEl('st_sr_wb_char_picker');
  const wbCharSearchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_wb_char_search'));
  const wbCharListEl = queryPanelEl('st_sr_wb_char_list');
  const scopeHintEl = queryPanelEl('st_sr_lorebook_scope_hint');
  const legacyBannerEl = queryPanelEl('st_sr_legacy_global_banner');
  if (!globalListEl) return;

  const ctx = getHostContext();
  const cfg = getConfig(getHostContext);
  const scopeCtx = getActiveDocumentScopeContext(ctx);
  const accountScope = getHostAccountScope(ctx);

  if (!wbCharSelectionTouched && !scopeCtx.isGroup && scopeCtx.charScopeKey) {
    selectedWbCharKeys.clear();
    selectedWbCharKeys.add(scopeCtx.charScopeKey);
  }

  // 提取配置中已有绑定的角色键以便未进聊天时也可管理
  /** @type {string[]} */
  const existingBoundCharKeys = [];
  const accPrefix = `${accountScope.handle || 'default-user'}::`;
  for (const bKey of Object.keys(cfg.dataSources?.characterWorldbookBindings || {})) {
    if (bKey.startsWith(accPrefix)) {
      const ck = bKey.slice(accPrefix.length).trim();
      if (ck) existingBoundCharKeys.push(ck);
    }
  }

  if (wbScopeSegEl) {
    for (const [mode, btn] of [
      ['character', wbScopeCharBtn],
      ['chat', wbScopeChatBtn],
      ['global', wbScopeGlobalBtn],
    ]) {
      if (btn) {
        const active = activeWbScopeMode === mode;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
    }
  }
  if (wbCharPickerEl) {
    wbCharPickerEl.hidden = activeWbScopeMode !== 'character';
  }

  renderCharacterMultiSelectChecklist({
    listEl: wbCharListEl,
    searchEl: wbCharSearchEl,
    selectedSet: selectedWbCharKeys,
    extraCharKeys: existingBoundCharKeys,
    onToggle: (charKey, checked) => {
      wbCharSelectionTouched = true;
      if (checked) {
        selectedWbCharKeys.add(charKey);
        if (pendingWbUnassignedBooks.size > 0) {
          for (const book of pendingWbUnassignedBooks) {
            updateWorldbookBinding(getHostContext, {
              mode: 'toggle_characters',
              book,
              charScopeKeys: [charKey],
              accountScopeKey: accountScope.handle,
              selected: true,
            });
          }
          pendingWbUnassignedBooks.clear();
        }
      } else {
        selectedWbCharKeys.delete(charKey);
      }
      void renderLorebookChecklistUI({ forceHostRefresh: false });
    },
  });

  const resolved = resolveEffectiveWorldbooks(cfg, {
    accountScopeKey: accountScope.handle,
    charScopeKey: scopeCtx.charScopeKey,
    chatScopeKey: scopeCtx.chatScopeKey,
    isGroup: scopeCtx.isGroup,
  });

  const targetCharKeys =
    selectedWbCharKeys.size > 0
      ? Array.from(selectedWbCharKeys)
      : !scopeCtx.isGroup && scopeCtx.charScopeKey
        ? [scopeCtx.charScopeKey]
        : [];
  const canBindCharacter = targetCharKeys.length > 0;
  const canBindChat = Boolean(resolved.chatBindingKey && !scopeCtx.isGroup);
  const injectionMode =
    cfg.retrieval?.injectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first';

  if (scopeHintEl) {
    if (scopeCtx.isGroup) {
      scopeHintEl.textContent = '当前为群聊环境：不启用角色专属外挂书，仅全局通用外挂书生效。';
    } else if (canBindCharacter) {
      scopeHintEl.textContent = `已选角色卡：${targetCharKeys.join('、')} · 运行时自动合并「角色专属 + 当前聊天 + 全局通用」去重生效`;
    } else {
      scopeHintEl.textContent = '未进入角色会话时，可在上方「指定角色卡」直接勾选 1 或多张角色卡完成绑定。';
    }
  }

  if (charHeadingEl) {
    charHeadingEl.textContent = canBindCharacter
      ? `指定角色卡专属外挂书（${targetCharKeys.join('、')}）`
      : '指定角色卡专属外挂书（请先在上方勾选目标角色卡）';
  }
  if (chatHeadingEl) {
    chatHeadingEl.textContent = canBindChat
      ? `当前聊天专属外挂书（${scopeCtx.chatScopeKey}）`
      : '当前聊天专属外挂书（未打开单聊会话）';
  }
  if (globalHeadingEl) {
    globalHeadingEl.textContent = '全局通用外挂书';
  }

  if (legacyBannerEl) {
    legacyBannerEl.hidden = !(
      Boolean(cfg.dataSources?.legacyGlobalMigrated) && resolved.globalBooks.length > 0
    );
  }

  const [available, hostBindings] = await Promise.all([
    listAvailableLorebooks({ refresh: Boolean(opts.forceHostRefresh) }),
    inspectHostWorldbookBindings(ctx),
  ]);
  if (genAtStart !== uiSessionGeneration) return;

  const availableSet = new Set(available);
  const globalSet = new Set(resolved.globalBooks);
  const chatSet = new Set(resolved.chatBooks || []);
  const charSet = new Set();
  if (targetCharKeys.length > 0) {
    for (const ck of targetCharKeys) {
      const bk = buildCharacterWorldbookBindingKey(accountScope.handle, ck);
      const list = cfg.dataSources?.characterWorldbookBindings?.[bk] || [];
      for (const b of list) {
        if (typeof b === 'string' && b.trim()) charSet.add(b.trim());
      }
    }
  } else {
    for (const b of pendingWbUnassignedBooks) charSet.add(b);
  }
  const rawNames = Array.from(
    new Set([...available, ...Array.from(charSet), ...Array.from(chatSet), ...resolved.globalBooks]),
  );

  // 只读统计当前已勾选世界书的蓝灯（常驻）条数、Token 估算与特殊属性提示，同时排除改名后的专属前尘记忆书 (v2.0 Batch 1A §2.1.2)
  /** @type {Map<string, { totalEnabledConstants: number; estimatedTokens: number; specialWarningCount: number }>} */
  const constantStatsByBook = new Map();
  /** @type {Set<string>} */
  const excludedMemoryBooks = new Set();
  for (const name of rawNames) {
    if (isDedicatedMemoryBook(name, null, cfg)) {
      excludedMemoryBooks.add(name);
    }
  }
  const booksToInspect = resolved.effectiveBooks.filter(
    (b) => availableSet.has(b) && !excludedMemoryBooks.has(b),
  );
  await Promise.all(
    booksToInspect.map(async (bookName) => {
      try {
        const data = await readHostLorebook(bookName);
        if (data) {
          if (isDedicatedMemoryBook(bookName, data, cfg)) {
            excludedMemoryBooks.add(bookName);
            return;
          }
          constantStatsByBook.set(bookName, inspectLorebookConstantEntries(data));
        }
      } catch {
        // 忽略单本统计异常
      }
    }),
  );
  if (genAtStart !== uiSessionGeneration) return;

  const allNames = rawNames.filter((name) => !excludedMemoryBooks.has(name));

  /**
   * 构造单本世界书卡片 DOM（纯 DOM，零 innerHTML）
   * @param {string} bookName
   * @param {'character' | 'chat' | 'global'} sectionType
   * @returns {HTMLElement}
   */
  const createBookCard = (bookName, sectionType) => {
    const isSelected =
      sectionType === 'character'
        ? charSet.has(bookName)
        : sectionType === 'chat'
          ? chatSet.has(bookName)
          : globalSet.has(bookName);
    const isInBoth = charSet.has(bookName) && globalSet.has(bookName);
    const hostScopeLabel = hostBindings.formatScopesForBook(bookName);
    const isHostBound = Boolean(hostScopeLabel);
    const isDualYield = isSelected && isHostBound && injectionMode !== 'native_trigger';

    const card = document.createElement('div');
    card.className = 'st-sr-book-card';
    card.dataset.bookName = bookName;
    card.dataset.section = sectionType;
    card.dataset.selected = isSelected ? 'true' : 'false';
    card.dataset.dualBound = isDualYield ? 'true' : 'false';

    const topRow = document.createElement('div');
    topRow.className = 'st-sr-book-card-top';

    const mainLabel = document.createElement('label');
    mainLabel.className = 'st-sr-book-main-label';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = isSelected;
    checkbox.disabled =
      (sectionType === 'character' && scopeCtx.isGroup) ||
      (sectionType === 'chat' && !canBindChat);
    checkbox.addEventListener('change', () => {
      if (sectionType === 'character') {
        if (targetCharKeys.length > 0) {
          updateWorldbookBinding(getHostContext, {
            mode: 'toggle_characters',
            book: bookName,
            charScopeKeys: targetCharKeys,
            accountScopeKey: accountScope.handle,
            selected: checkbox.checked,
          });
        } else {
          if (checkbox.checked) pendingWbUnassignedBooks.add(bookName);
          else pendingWbUnassignedBooks.delete(bookName);
        }
      } else if (sectionType === 'chat') {
        updateWorldbookBinding(getHostContext, {
          mode: 'toggle_chat',
          book: bookName,
          chatBindingKey: resolved.chatBindingKey,
          selected: checkbox.checked,
        });
      } else {
        updateWorldbookBinding(getHostContext, {
          mode: 'toggle_global',
          book: bookName,
          selected: checkbox.checked,
        });
      }
      void renderLorebookChecklistUI({ forceHostRefresh: false });
    });

    const nameSpan = document.createElement('span');
    nameSpan.textContent = availableSet.has(bookName)
      ? bookName
      : `${bookName}（未找到，建议取消勾选）`;

    mainLabel.appendChild(checkbox);
    mainLabel.appendChild(nameSpan);
    topRow.appendChild(mainLabel);

    const actionsBox = document.createElement('div');
    actionsBox.className = 'st-sr-book-actions';

    if (isInBoth && isSelected) {
      const unionBadge = document.createElement('span');
      unionBadge.className = 'st-sr-badge';
      unionBadge.textContent = '全局+角色去重';
      actionsBox.appendChild(unionBadge);
    }

    if (sectionType === 'global' && isSelected && canBindCharacter) {
      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.className = 'menu_button st-sr-chip';
      moveBtn.dataset.action = 'move_global_to_character';
      moveBtn.textContent = '改绑当前角色';
      moveBtn.addEventListener('click', () => {
        const primaryBindKey =
          resolved.bindingKey ||
          buildCharacterWorldbookBindingKey(accountScope.handle, targetCharKeys[0]);
        updateWorldbookBinding(getHostContext, {
          mode: 'move_global_to_character',
          book: bookName,
          bindingKey: primaryBindKey,
        });
        void renderLorebookChecklistUI({ forceHostRefresh: false });
      });
      actionsBox.appendChild(moveBtn);
    } else if (sectionType === 'character' && isSelected && canBindCharacter) {
      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.className = 'menu_button st-sr-chip';
      moveBtn.dataset.action = 'move_character_to_global';
      moveBtn.textContent = '移至全局';
      moveBtn.addEventListener('click', () => {
        const primaryBindKey =
          resolved.bindingKey ||
          buildCharacterWorldbookBindingKey(accountScope.handle, targetCharKeys[0]);
        updateWorldbookBinding(getHostContext, {
          mode: 'move_character_to_global',
          book: bookName,
          bindingKey: primaryBindKey,
        });
        void renderLorebookChecklistUI({ forceHostRefresh: false });
      });
      actionsBox.appendChild(moveBtn);
    }

    if (actionsBox.childElementCount > 0) {
      topRow.appendChild(actionsBox);
    }
    card.appendChild(topRow);

    if (isSelected && isHostBound) {
      const dualBadge = document.createElement('div');
      dualBadge.className = 'st-sr-dual-badge';
      dualBadge.textContent =
        injectionMode === 'native_trigger'
          ? `已由宿主绑定（${hostScopeLabel}）· 原生触发模式可用`
          : `已由宿主绑定（${hostScopeLabel}）· 暂停插件接管，建议先在酒馆解绑`;
      card.appendChild(dualBadge);
    }

    // 仅在选中且本卡片为该书主展示位时渲染按书「蓝灯直通」控制行（避免双选时同一页重复两个控件）
    const showConstRowHere = isSelected && (sectionType === 'character' || !charSet.has(bookName));
    if (showConstRowHere) {
      const constRow = document.createElement('div');
      constRow.className = 'st-sr-book-const-row';

      const constToggleLabel = document.createElement('label');
      constToggleLabel.className = 'st-sr-book-const-toggle';

      const constCheckbox = document.createElement('input');
      constCheckbox.type = 'checkbox';
      constCheckbox.dataset.constPassthroughBook = bookName;
      constCheckbox.checked = isBookConstantPassthroughEnabled(cfg, bookName);
      constCheckbox.disabled = isHostBound || !hostBindings.verified;
      constCheckbox.addEventListener('change', () => {
        setBookConstantPassthrough(getHostContext, bookName, constCheckbox.checked);
        void renderLorebookChecklistUI({ forceHostRefresh: false });
      });

      const constTitleSpan = document.createElement('span');
      if (isHostBound) {
        constTitleSpan.textContent = '蓝灯直通（双绑已暂停，仅插件独占书可用）';
      } else if (!hostBindings.verified) {
        constTitleSpan.textContent = '蓝灯直通（绑定状态待确认 · 已暂停自动直通）';
      } else {
        constTitleSpan.textContent = '蓝灯直通（将本书常驻词条无条件全量透传，不占绿灯检索预算）';
      }

      constToggleLabel.appendChild(constCheckbox);
      constToggleLabel.appendChild(constTitleSpan);
      constRow.appendChild(constToggleLabel);

      const stats = constantStatsByBook.get(bookName);
      if (stats) {
        const metaEl = document.createElement('div');
        metaEl.className = 'st-sr-book-const-meta';
        metaEl.textContent =
          stats.totalEnabledConstants > 0
            ? `已启用蓝灯词条：${stats.totalEnabledConstants} 条 · 估算 ~${stats.estimatedTokens}t`
            : '当前书内无已启用的蓝灯（常驻）词条。';
        constRow.appendChild(metaEl);

        if (stats.specialWarningCount > 0) {
          const specialHint = document.createElement('div');
          specialHint.className = 'st-sr-book-const-meta';
          specialHint.textContent = `提示：本书含 ${stats.specialWarningCount} 条带特殊位置/概率/递归属性的常驻词条，插件仅做常规常驻文本直通。`;
          constRow.appendChild(specialHint);
        }
      }

      card.appendChild(constRow);
    }

    return card;
  };

  if (charListEl) {
    charListEl.replaceChildren();
    if (charGroupEl) {
      charGroupEl.hidden = activeWbScopeMode !== 'character';
    }
    if (scopeCtx.isGroup) {
      const hint = document.createElement('div');
      hint.className = 'st-sr-hint';
      hint.textContent = '群聊模式不启用角色专属外挂书。';
      charListEl.appendChild(hint);
    } else if (allNames.length === 0) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'st-sr-hint';
      emptyMsg.textContent = '当前未发现可用世界书（可点击右上角“刷新世界书”重试）。';
      charListEl.appendChild(emptyMsg);
    } else {
      if (!canBindCharacter) {
        const hint = document.createElement('div');
        hint.className = 'st-sr-hint';
        hint.textContent = '请在上方「指定角色卡」列表中勾选 1 或多张角色卡以绑定角色专属世界书。';
        charListEl.appendChild(hint);
      }
      for (const bookName of allNames) {
        charListEl.appendChild(createBookCard(bookName, 'character'));
      }
    }
  }

  if (chatListEl && chatGroupEl) {
    chatListEl.replaceChildren();
    chatGroupEl.hidden = activeWbScopeMode !== 'chat';
    if (!canBindChat) {
      const hint = document.createElement('div');
      hint.className = 'st-sr-hint';
      hint.textContent = '当前未打开单聊会话，无法绑定到「当前聊天」；可改选「指定角色卡」或「全局生效」。';
      chatListEl.appendChild(hint);
    } else if (allNames.length === 0) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'st-sr-hint';
      emptyMsg.textContent = '当前未发现可用世界书。';
      chatListEl.appendChild(emptyMsg);
    } else {
      for (const bookName of allNames) {
        chatListEl.appendChild(createBookCard(bookName, 'chat'));
      }
    }
  }

  if (globalGroupEl) {
    globalGroupEl.hidden = activeWbScopeMode !== 'global';
  }
  globalListEl.replaceChildren();
  if (allNames.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'st-sr-hint';
    emptyMsg.textContent = '当前未发现可用世界书（可点击右上角“刷新世界书”重试）。';
    globalListEl.appendChild(emptyMsg);
  } else {
    for (const bookName of allNames) {
      globalListEl.appendChild(createBookCard(bookName, 'global'));
    }
  }

  await refreshOverlapWarningUI(hostBindings);
  syncWorkspaceSummaryAndBadges();
}

/**
 * 同步导入/粘贴区的作用域绑定下拉框与当前上下文提示 (v1.6 §2.1)
 * @param {{ resetSelection?: boolean }} [opts]
 */
function syncImportScopeSelectorUI(opts = {}) {
  const scopeSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_md_import_scope'));
  const segEl = queryPanelEl('st_sr_md_import_scope_seg');
  const segCharBtn = queryPanelEl('st_sr_md_import_scope_char');
  const segChatBtn = queryPanelEl('st_sr_md_import_scope_chat');
  const segGlobalBtn = queryPanelEl('st_sr_md_import_scope_global');
  const charPickerEl = queryPanelEl('st_sr_md_import_char_picker');
  const charSearchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_import_char_search'));
  const charListEl = queryPanelEl('st_sr_md_import_char_list');
  const hintEl = queryPanelEl('st_sr_md_scope_context_hint');
  const ctx = getHostContext();
  const scopeCtx = getActiveDocumentScopeContext(ctx);

  if (!mdImportCharSelectionTouched || opts.resetSelection) {
    selectedMdImportCharKeys.clear();
    if (!scopeCtx.isGroup && scopeCtx.charScopeKey) {
      selectedMdImportCharKeys.add(scopeCtx.charScopeKey);
    }
  }

  if (scopeSelect && (opts.resetSelection || !scopeSelect.dataset.userTouched)) {
    const availableChars = listAvailableCharacters(ctx);
    scopeSelect.value =
      scopeCtx.charScopeKey || availableChars.length > 0
        ? 'character'
        : scopeCtx.defaultImportScope;
  }

  const activeScope =
    scopeSelect?.value === 'chat' || scopeSelect?.value === 'global' || scopeSelect?.value === 'character'
      ? scopeSelect.value
      : 'character';

  if (segEl) {
    for (const [sc, btn] of [
      ['character', segCharBtn],
      ['chat', segChatBtn],
      ['global', segGlobalBtn],
    ]) {
      if (btn) {
        const isAct = activeScope === sc;
        btn.classList.toggle('is-active', isAct);
        btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
      }
    }
  }

  if (charPickerEl) {
    charPickerEl.hidden = activeScope !== 'character';
  }

  renderCharacterMultiSelectChecklist({
    listEl: charListEl,
    searchEl: charSearchEl,
    selectedSet: selectedMdImportCharKeys,
    onToggle: (charKey, checked) => {
      mdImportCharSelectionTouched = true;
      if (checked) selectedMdImportCharKeys.add(charKey);
      else selectedMdImportCharKeys.delete(charKey);
      syncImportScopeSelectorUI();
    },
  });

  if (hintEl) {
    if (scopeCtx.isGroup) {
      hintEl.textContent = '当前为群聊环境（本扩展仅单聊生效），可先选“全局”管理通用文档。';
    } else {
      const pickedChars = Array.from(selectedMdImportCharKeys);
      const charPart =
        pickedChars.length > 0
          ? `已勾选角色卡：${pickedChars.join('、')}`
          : scopeCtx.charScopeKey
            ? `当前角色：${scopeCtx.charScopeKey}`
            : '未勾选角色卡';
      const chatPart = scopeCtx.chatScopeKey ? '已绑定当前聊天会话' : '未检测到当前聊天';
      hintEl.textContent = `${charPart} · ${chatPart}`;
    }
  }
}

/**
 * 关闭并彻底清空在线文档编辑面板的内存缓冲（关闭/取消/保存/切聊时必调 v1.6 §2.1）
 */
function closeMarkdownDocEditorUI() {
  editorLoadToken += 1;
  editingDocState = null;

  const panel = queryPanelEl('st_sr_md_editor_panel');
  const nameInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_edit_name'));
  const scopeSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_md_edit_scope'));
  const scopeHint = queryPanelEl('st_sr_md_edit_scope_hint');
  const contentArea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_md_edit_content'));
  const feedbackEl = queryPanelEl('st_sr_md_edit_feedback');
  const saveBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_md_edit_save_btn'));

  if (nameInput) nameInput.value = '';
  if (contentArea) {
    contentArea.value = '';
    contentArea.disabled = false;
  }
  if (scopeHint) scopeHint.textContent = '';
  if (feedbackEl) feedbackEl.textContent = '';
  if (saveBtn) saveBtn.disabled = false;
  if (scopeSelect) {
    const keepOpt = scopeSelect.querySelector('option[value="keep"]');
    if (keepOpt) keepOpt.remove();
    const emptyOpt = scopeSelect.querySelector('option[value=""]');
    if (emptyOpt) emptyOpt.remove();
  }
  if (panel) panel.hidden = true;
}

/**
 * 判断一条规范化文档元数据的作用域是否命中当前会话（不考虑 enabled 开关，用于 UI 分组展示 v1.6.1 §2.1）
 * - 待重绑文档（needsRebind）一律归入折叠组等待显式重绑
 * - chat 作用域必须同时匹配 charScopeKey 与 chatScopeKey
 * @param {NonNullable<ReturnType<typeof normalizeMarkdownDocMeta>>} doc
 * @param {ReturnType<typeof getActiveDocumentScopeContext>} scopeCtx
 * @returns {boolean}
 */
function isDocScopeMatchingCurrentSession(doc, scopeCtx) {
  if (doc.needsRebind) return false;
  if (doc.scope === 'global') return true;
  if (doc.scope === 'character') {
    if (!scopeCtx.charScopeKey) return false;
    if (Array.isArray(doc.charScopeKeys) && doc.charScopeKeys.includes(scopeCtx.charScopeKey)) {
      return true;
    }
    return Boolean(doc.charScopeKey && scopeCtx.charScopeKey === doc.charScopeKey);
  }
  if (doc.scope === 'chat') {
    return Boolean(
      scopeCtx.charScopeKey &&
        doc.charScopeKey &&
        scopeCtx.charScopeKey === doc.charScopeKey &&
        scopeCtx.chatScopeKey &&
        doc.chatScopeKey &&
        scopeCtx.chatScopeKey === doc.chatScopeKey,
    );
  }
  return false;
}

function syncEditScopeSelectorUI() {
  const scopeSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_md_edit_scope'));
  const segEl = queryPanelEl('st_sr_md_edit_scope_seg');
  const segCharBtn = queryPanelEl('st_sr_md_edit_scope_char');
  const segChatBtn = queryPanelEl('st_sr_md_edit_scope_chat');
  const segGlobalBtn = queryPanelEl('st_sr_md_edit_scope_global');
  const charPickerEl = queryPanelEl('st_sr_md_edit_char_picker');
  const charSearchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_edit_char_search'));
  const charListEl = queryPanelEl('st_sr_md_edit_char_list');

  const val = scopeSelect?.value || '';
  const effectiveTab =
    val === 'character' || val === 'chat' || val === 'global'
      ? val
      : val === 'keep' && editingDocState?.originalScope === 'character'
        ? 'character'
        : val === 'keep' && editingDocState?.originalScope === 'chat'
          ? 'chat'
          : '';

  if (segEl) {
    for (const [sc, btn] of [
      ['character', segCharBtn],
      ['chat', segChatBtn],
      ['global', segGlobalBtn],
    ]) {
      if (btn) {
        const isAct = effectiveTab === sc;
        btn.classList.toggle('is-active', isAct);
        btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
      }
    }
  }

  if (charPickerEl) {
    charPickerEl.hidden = effectiveTab !== 'character';
  }

  renderCharacterMultiSelectChecklist({
    listEl: charListEl,
    searchEl: charSearchEl,
    selectedSet: selectedMdEditCharKeys,
    onToggle: (charKey, checked) => {
      if (checked) selectedMdEditCharKeys.add(charKey);
      else selectedMdEditCharKeys.delete(charKey);
      if (scopeSelect && scopeSelect.value !== 'character') {
        scopeSelect.value = 'character';
      }
      syncEditScopeSelectorUI();
    },
  });
}

/**
 * 打开移动端友好在线查看 / 编辑面板并按需异步加载持久化正文 (v1.6.1 §2.1 / v1.6.2 §2.3)
 * @param {string} docId
 */
async function openMarkdownDocEditorUI(docId) {
  const panel = queryPanelEl('st_sr_md_editor_panel');
  const headingEl = queryPanelEl('st_sr_md_editor_heading');
  const nameInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_edit_name'));
  const scopeSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_md_edit_scope'));
  const scopeHint = queryPanelEl('st_sr_md_edit_scope_hint');
  const contentArea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_md_edit_content'));
  const feedbackEl = queryPanelEl('st_sr_md_edit_feedback');
  const saveBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_md_edit_save_btn'));
  if (!panel || !nameInput || !scopeSelect || !contentArea) return;

  const myToken = ++editorLoadToken;
  const genAtStart = uiSessionGeneration;

  panel.hidden = false;
  if (headingEl) headingEl.textContent = '正在加载文档正文...';
  nameInput.value = '';
  contentArea.value = '';
  contentArea.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  if (feedbackEl) feedbackEl.textContent = '按需从本地持久化存储加载中...';

  const res = await loadMarkdownDocForEditing(docId, getHostContext);
  if (myToken !== editorLoadToken || genAtStart !== uiSessionGeneration) {
    return;
  }

  if (!res.ok) {
    if (headingEl) headingEl.textContent = '加载失败';
    if (feedbackEl) feedbackEl.textContent = res.userMessage;
    contentArea.disabled = true;
    if (saveBtn) saveBtn.disabled = true;
    return;
  }

  const scopeCtx = getActiveDocumentScopeContext(getHostContext());
  const needsRebind = Boolean(res.meta.needsRebind);
  const isOutOfScope = !isDocScopeMatchingCurrentSession(res.meta, scopeCtx);
  editingDocState = {
    docId: res.meta.docId,
    originalScope: res.meta.scope,
    isOutOfScope,
    needsRebind,
  };
  selectedMdEditCharKeys.clear();
  if (Array.isArray(res.meta.charScopeKeys) && res.meta.charScopeKeys.length > 0) {
    for (const k of res.meta.charScopeKeys) {
      if (typeof k === 'string' && k.trim()) selectedMdEditCharKeys.add(k.trim());
    }
  } else if (res.meta.charScopeKey) {
    selectedMdEditCharKeys.add(res.meta.charScopeKey);
  } else if (!scopeCtx.isGroup && scopeCtx.charScopeKey) {
    selectedMdEditCharKeys.add(scopeCtx.charScopeKey);
  }

  if (headingEl) headingEl.textContent = `查看 / 编辑：${res.meta.name}`;
  nameInput.value = res.meta.name;

  const oldKeep = scopeSelect.querySelector('option[value="keep"]');
  if (oldKeep) oldKeep.remove();
  const oldEmpty = scopeSelect.querySelector('option[value=""]');
  if (oldEmpty) oldEmpty.remove();
  if (needsRebind) {
    const placeholderOpt = document.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.textContent = '请选择绑定范围';
    scopeSelect.insertBefore(placeholderOpt, scopeSelect.firstChild);
    scopeSelect.value = '';
  } else if (isOutOfScope) {
    const keepOpt = document.createElement('option');
    keepOpt.value = 'keep';
    keepOpt.textContent =
      res.meta.scope === 'character'
        ? '保持原绑定（其他角色）'
        : '保持原绑定（其他聊天）';
    scopeSelect.insertBefore(keepOpt, scopeSelect.firstChild);
    scopeSelect.value = 'keep';
  } else {
    scopeSelect.value = res.meta.scope;
  }
  syncEditScopeSelectorUI();

  if (scopeHint) {
    scopeHint.textContent = needsRebind
      ? '该文档缺少有效作用域归属键（已自动停用）。请先在上方下拉框显式选择“当前角色 / 当前聊天 / 全局”再点击保存完成重绑。'
      : isOutOfScope
        ? '该文档当前归属其他角色/会话；下拉改选“当前角色 / 当前聊天 / 全局”即可立即切换绑定。'
        : '切换作用域后将在保存修改时生效；仅本地存储标题与正文，不向模型泄露文件名。';
  }

  contentArea.value = res.rawText;
  contentArea.disabled = false;
  if (saveBtn) saveBtn.disabled = false;
  if (feedbackEl) {
    feedbackEl.textContent = `当前版本 ${res.meta.version || 'v1'} · ${res.meta.chunkCount} 条词条`;
  }

  try {
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch {
    // ignore
  }
}

/**
 * 构建单条独立文档卡片 DOM（纯文本渲染，含启用勾选、作用域/待重绑徽标、词条数、查看/编辑、删除）
 * @param {NonNullable<ReturnType<typeof normalizeMarkdownDocMeta>>} doc
 * @param {boolean} isOutOfScope
 * @returns {HTMLLIElement}
 */
function createMarkdownDocCardElement(doc, isOutOfScope) {
  const li = document.createElement('li');
  li.className = doc.enabled ? 'st-sr-doc-item' : 'st-sr-doc-item st-sr-doc-item-disabled';

  const leftDiv = document.createElement('div');
  leftDiv.className = 'st-sr-doc-left';

  const toggleCb = document.createElement('input');
  toggleCb.type = 'checkbox';
  toggleCb.className = 'st-sr-doc-toggle';
  toggleCb.checked = Boolean(doc.enabled);
  toggleCb.disabled = Boolean(doc.needsRebind);
  toggleCb.setAttribute('aria-label', `启用文档 ${doc.name}`);
  if (doc.needsRebind) {
    toggleCb.title = '待重绑：请点击“查看 / 编辑”显式选择绑定范围后保存';
  }
  toggleCb.addEventListener('change', async () => {
    if (doc.needsRebind) {
      toggleCb.checked = false;
      return;
    }
    toggleCb.disabled = true;
    const statusEl = queryPanelEl('st_sr_md_status');
    try {
      const res = await setMarkdownDocEnabled(doc.docId, toggleCb.checked, getHostContext);
      if (statusEl) {
        statusEl.textContent = res.ok
          ? toggleCb.checked
            ? `已启用文档「${doc.name}」`
            : `已停用文档「${doc.name}」（保留原文档，不参与检索）`
          : res.userMessage;
      }
      renderMarkdownDocsListUI();
    } catch {
      toggleCb.checked = !toggleCb.checked;
      toggleCb.disabled = false;
      if (statusEl) statusEl.textContent = '切换文档启用状态失败。';
    }
  });

  const infoDiv = document.createElement('div');
  infoDiv.className = 'st-sr-doc-info';

  const titleRow = document.createElement('div');
  titleRow.className = 'st-sr-doc-title-row';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'st-sr-doc-name';
  nameSpan.textContent = String(doc.name || doc.docId);

  const scopeBadge = document.createElement('span');
  scopeBadge.className = 'st-sr-scope-badge';
  if (doc.needsRebind) {
    scopeBadge.dataset.scope = 'rebind';
    scopeBadge.textContent = '待重绑（已停用）';
  } else if (isOutOfScope) {
    scopeBadge.dataset.scope = 'other';
    const charCount = Array.isArray(doc.charScopeKeys) ? doc.charScopeKeys.length : 0;
    scopeBadge.textContent =
      doc.scope === 'character'
        ? charCount > 1
          ? `指定角色 (${charCount})`
          : '其他角色'
        : '其他聊天';
  } else {
    scopeBadge.dataset.scope = doc.scope;
    const charCount = Array.isArray(doc.charScopeKeys) ? doc.charScopeKeys.length : 0;
    scopeBadge.textContent =
      doc.scope === 'character'
        ? charCount > 1
          ? `当前+多角色 (${charCount})`
          : '当前角色'
        : doc.scope === 'chat'
          ? '当前聊天'
          : '全局';
  }

  titleRow.appendChild(nameSpan);
  titleRow.appendChild(scopeBadge);

  const metaSpan = document.createElement('span');
  metaSpan.className = 'st-sr-doc-meta';
  const disabledTag = doc.needsRebind ? ' · 待重绑' : doc.enabled ? '' : ' · 已停用';
  metaSpan.textContent = `已拆分为 ${Number(doc.chunkCount) || 0} 条词条 · 共 ${Number(doc.charCount) || 0} 字${disabledTag}`;

  infoDiv.appendChild(titleRow);
  infoDiv.appendChild(metaSpan);

  leftDiv.appendChild(toggleCb);
  leftDiv.appendChild(infoDiv);

  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'st-sr-doc-actions';

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'menu_button st-sr-chip';
  editBtn.textContent = '查看 / 编辑';
  editBtn.addEventListener('click', () => {
    void openMarkdownDocEditorUI(doc.docId);
  });

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'menu_button st-sr-chip';
  delBtn.textContent = '删除';
  delBtn.addEventListener('click', async () => {
    delBtn.disabled = true;
    const statusEl = queryPanelEl('st_sr_md_status');
    try {
      const delRes = await removePersistedMarkdownDoc(doc.docId, getHostContext);
      if (!delRes.ok) {
        if (statusEl) {
          statusEl.textContent = delRes.userMessage;
        }
        notifyToast('warning', delRes.userMessage);
        delBtn.disabled = false;
        return;
      }
      if (editingDocState && editingDocState.docId === doc.docId) {
        closeMarkdownDocEditorUI();
      }
      if (statusEl) {
        statusEl.textContent = `已删除文档：${doc.name}`;
      }
      renderMarkdownDocsListUI();
    } catch {
      if (statusEl) {
        statusEl.textContent = '删除文档时发生存储错误';
      }
      delBtn.disabled = false;
    }
  });

  actionsDiv.appendChild(editBtn);
  actionsDiv.appendChild(delBtn);

  li.appendChild(leftDiv);
  li.appendChild(actionsDiv);
  return li;
}

/**
 * 纯文本渲染已导入的 Markdown / TXT 文档分组列表（当前会话生效文档 vs 其他角色/会话折叠组 v1.6 §2.1）
 */
function renderMarkdownDocsListUI() {
  const listEl = queryPanelEl('st_sr_md_doc_list');
  const otherDetails = queryPanelEl('st_sr_md_other_docs_details');
  const otherSummary = queryPanelEl('st_sr_md_other_docs_summary');
  const otherListEl = queryPanelEl('st_sr_md_other_doc_list');
  if (!listEl) return;

  const cfg = getConfig(getHostContext);
  const scopeCtx = getActiveDocumentScopeContext(getHostContext());
  const rawDocs = Array.isArray(cfg.dataSources?.markdownDocsMeta)
    ? cfg.dataSources.markdownDocsMeta
    : [];
  const docs = rawDocs
    .map((item) => normalizeMarkdownDocMeta(item))
    .filter((item) => item !== null);

  /** @type {Array<NonNullable<ReturnType<typeof normalizeMarkdownDocMeta>>>} */
  const activeScopeDocs = [];
  /** @type {Array<NonNullable<ReturnType<typeof normalizeMarkdownDocMeta>>>} */
  const otherScopeDocs = [];

  for (const doc of docs) {
    if (isDocScopeMatchingCurrentSession(doc, scopeCtx)) {
      activeScopeDocs.push(doc);
    } else {
      otherScopeDocs.push(doc);
    }
  }

  listEl.replaceChildren();
  if (activeScopeDocs.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'st-sr-hint';
    emptyLi.textContent =
      otherScopeDocs.length > 0
        ? '（当前会话暂无匹配作用域的文档，可在下方折叠分组中查看其他角色/会话文档）'
        : '（尚未导入独立 Markdown / TXT 设定文档）';
    listEl.appendChild(emptyLi);
  } else {
    for (const doc of activeScopeDocs) {
      listEl.appendChild(createMarkdownDocCardElement(doc, false));
    }
  }

  if (otherDetails && otherListEl && otherSummary) {
    otherListEl.replaceChildren();
    if (otherScopeDocs.length === 0) {
      otherDetails.hidden = true;
    } else {
      otherDetails.hidden = false;
      otherSummary.textContent = `其他角色 / 会话文档（${otherScopeDocs.length}）`;
      for (const doc of otherScopeDocs) {
        otherListEl.appendChild(createMarkdownDocCardElement(doc, true));
      }
    }
  }

  syncImportScopeSelectorUI();
  syncWorkspaceSummaryAndBadges();
}

/**
 * 将当前配置（含当前激活渠道的独立记忆状态）同步填充至设置面板表单控件
 */
function syncFormFromConfig() {
  if (!mountedPanelRoot) return;
  const cfg = getConfig(getHostContext);
  const accountHandle = getHostAccountHandle(getHostContext());
  const providerId = cfg.activeProvider || 'deepseek';
  const preset = getChannelPreset(providerId);
  const chState = getChannelState(cfg, providerId, accountHandle);
  const prof = getActiveProfile(cfg, accountHandle);

  const setCheck = (/** @type {string} */ id, /** @type {boolean} */ val) => {
    const el = queryPanelEl(id);
    if (el && 'checked' in el) /** @type {HTMLInputElement} */ (el).checked = Boolean(val);
  };
  const setVal = (/** @type {string} */ id, /** @type {string | number} */ val) => {
    const el = queryPanelEl(id);
    if (el && 'value' in el) /** @type {HTMLInputElement} */ (el).value = String(val ?? '');
  };
  const setText = (/** @type {string} */ id, /** @type {string} */ text) => {
    const el = queryPanelEl(id);
    if (el) el.textContent = text;
  };

  setCheck('st_sr_enabled', cfg.enabled);
  setCheck('st_sr_ws_enabled_toggle', cfg.enabled);
  setCheck('st_sr_reuse_on_swipe', cfg.reuseOnSwipe);
  setCheck('st_sr_show_inline_card', cfg.ui?.showInlineCard !== false);
  setCheck('st_sr_show_chat_archive_fab', cfg.ui?.showChatArchiveFab !== false);
  setCheck('st_sr_show_error_toast', cfg.ui?.showErrorToast !== false);
  setCheck('st_sr_show_live_status_toast', cfg.ui?.showLiveStatusToast !== false);

  setVal('st_sr_provider', providerId);

  const isFollowMain = providerId === 'follow_main';
  const isVertexAi = providerId === 'vertex_ai';
  const showCustomBaseUrl = Boolean(preset.showBaseUrl);

  const followBanner = queryPanelEl('st_sr_follow_main_banner');
  if (followBanner) followBanner.hidden = !isFollowMain;

  const baseUrlBox = queryPanelEl('st_sr_base_url_box');
  if (baseUrlBox) baseUrlBox.hidden = !showCustomBaseUrl;

  const apiKeyBox = queryPanelEl('st_sr_api_key_box');
  if (apiKeyBox) apiKeyBox.hidden = isFollowMain || isVertexAi;

  const vertexBox = queryPanelEl('st_sr_vertex_box');
  if (vertexBox) vertexBox.hidden = !isVertexAi;

  const modelBox = queryPanelEl('st_sr_model_box');
  if (modelBox) modelBox.hidden = isFollowMain;

  setText('st_sr_api_key_label', `${preset.shortName} API 密钥`);
  setText('st_sr_model_label', `${preset.shortName} 模型`);

  const keySavedBadge = queryPanelEl('st_sr_key_saved_badge');
  if (keySavedBadge) {
    keySavedBadge.hidden = !chState.apiKey;
  }

  if (showCustomBaseUrl) {
    setVal('st_sr_api_base_url', chState.baseUrl || '');
  }
  setVal('st_sr_api_key', chState.apiKey || '');
  setVal('st_sr_api_model', chState.model || '');

  // Vertex AI 服务账号脱敏状态与仅会话模式复选框 (P1-10)
  const vertexState = getChannelState(cfg, 'vertex_ai', accountHandle);
  setCheck('st_sr_vertex_session_only', Boolean(vertexState.vertexConfig?.sessionOnly));
  const vertexStatusEl = queryPanelEl('st_sr_vertex_status');
  if (vertexStatusEl) {
    if (vertexState.vertexConfig?.validated && vertexState.vertexConfig.clientEmail) {
      const modeTag = vertexState.vertexConfig.sessionOnly ? '仅会话就绪' : '已就绪';
      vertexStatusEl.textContent = `${modeTag} · ${maskClientEmail(vertexState.vertexConfig.clientEmail)}`;
      delete vertexStatusEl.dataset.variant;
    } else {
      vertexStatusEl.textContent = vertexState.vertexConfig?.sessionOnly
        ? '仅会话模式（待导入 JSON）'
        : '未配置服务账号 JSON';
      vertexStatusEl.dataset.variant = 'muted';
    }
  }
  setVal('st_sr_vertex_region', vertexState.vertexConfig?.region || DEFAULT_VERTEX_REGION);

  renderMigratedLegacyProfilesUI(cfg);
  renderModelDropdownUI(cfg);
  updateModelCapacityHintUI(chState.model || '', providerId);

  renderFailoverPanelUI();

  setVal('st_sr_max_output_tokens', cfg.advanced?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS);
  setVal('st_sr_total_timeout_ms', cfg.advanced?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  setVal('st_sr_aux_context_limit', cfg.advanced?.auxContextLimit ?? 128000);
  setVal('st_sr_max_retries', cfg.advanced?.maxRetries ?? 2);
  setVal(
    'st_sr_thinking_budget',
    cfg.advanced?.thinkingBudget !== null && cfg.advanced?.thinkingBudget !== undefined
      ? cfg.advanced.thinkingBudget
      : '',
  );
  setVal('st_sr_index_preview_chars', cfg.retrieval?.indexPreviewChars ?? 80);

  const geminiThinkingField = queryPanelEl('st_sr_gemini_thinking_field');
  if (geminiThinkingField) {
    geminiThinkingField.hidden = prof.protocol !== 'gemini' && prof.protocol !== 'vertex';
  }

  setCheck('st_sr_force_json_mode', Boolean(cfg.advanced?.forceJsonMode));
  const forceJsonEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_force_json_mode'));
  if (forceJsonEl) {
    forceJsonEl.disabled = prof.protocol !== 'openai';
  }

  setCheck('st_sr_non_constant_only', cfg.dataSources?.nonConstantOnly ?? true);

  setVal('st_sr_strategy', cfg.strategy || 'full_context_a');
  const inputMode = cfg.retrieval?.retrievalInputMode === 'full' ? 'full' : 'index';
  const injectionMode =
    cfg.retrieval?.injectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first';
  setVal('st_sr_retrieval_input_mode', inputMode);
  setVal('st_sr_injection_mode', injectionMode);

  const nativeWarningEl = queryPanelEl('st_sr_native_trigger_warning');
  if (nativeWarningEl) {
    nativeWarningEl.hidden = injectionMode !== 'native_trigger';
  }

  setCheck('st_sr_enable_summary', Boolean(cfg.retrieval?.enableSummary));
  setVal('st_sr_history_floors', cfg.retrieval?.historyFloors ?? 3);
  setVal('st_sr_max_entries', cfg.retrieval?.maxEntries ?? 8);
  setVal('st_sr_main_inject_budget', cfg.retrieval?.mainInjectBudget ?? 3000);
  setVal('st_sr_inject_depth', cfg.retrieval?.injectDepth ?? 1);
  setVal('st_sr_inject_role', cfg.retrieval?.injectRole || 'system');

  setCheck('st_sr_memory_enabled', Boolean(cfg.memoryConfig?.enabled));
  setVal('st_sr_mem_recent_window', cfg.memoryConfig?.recentWindowFloors ?? 10);
  setVal('st_sr_lorebook_budget_cap', cfg.memoryConfig?.lorebookBudgetCap ?? 2500);
  setVal('st_sr_memory_budget_cap', cfg.memoryConfig?.memoryBudgetCap ?? 1500);
  setVal('st_sr_mem_max_recent', cfg.memoryConfig?.maxRecentSummaries ?? 3);
  setVal('st_sr_mem_max_ondemand', cfg.memoryConfig?.maxOnDemandSummaries ?? 3);
  setVal('st_sr_mem_max_entities', cfg.memoryConfig?.maxOnDemandEntities ?? 4);

  const lsMode = cfg.memoryConfig?.liveStateTriggerMode || 'off';
  setCheck('st_sr_ls_mode_off', lsMode === 'off');
  setCheck('st_sr_ls_mode_before', lsMode === 'before_send');
  setCheck('st_sr_ls_mode_after', lsMode === 'after_reply');
  setVal('st_sr_ls_before_timeout', Math.round((cfg.memoryConfig?.beforeSendTimeoutMs ?? 7000) / 1000));
  setVal('st_sr_ls_after_debounce', Number(((cfg.memoryConfig?.afterReplyDebounceMs ?? 3500) / 1000).toFixed(1)));

  const autoMode = cfg.memoryConfig?.autoMemoryTriggerMode || 'off';
  setCheck('st_sr_mem_auto_mode_off', autoMode === 'off');
  setCheck('st_sr_mem_auto_mode_before', autoMode === 'before_send');
  setCheck('st_sr_mem_auto_mode_after', autoMode === 'after_reply');
  setVal('st_sr_mem_auto_every_n', cfg.memoryConfig?.autoSummarizeEveryNTurns ?? 6);
  setVal('st_sr_mem_auto_min_chars', cfg.memoryConfig?.autoSummarizeMinChars ?? 600);
  setVal('st_sr_mem_auto_batch_floors', cfg.memoryConfig?.autoMemoryBatchMaxFloors ?? 6);
  setVal('st_sr_quest_max_main', cfg.memoryConfig?.questMaxMain ?? 3);
  setVal('st_sr_quest_max_side', cfg.memoryConfig?.questMaxSide ?? 6);
  setVal('st_sr_archive_every_n', cfg.memoryConfig?.archiveRecordEveryNTurns ?? 1);
  setVal('st_sr_custom_sanitize_regex', cfg.memoryConfig?.customSanitizeRegex || '');
  setCheck('st_sr_mem_enable_factions', Boolean(cfg.memoryConfig?.enableFactionCards));

  setCheck('st_sr_mock_enabled', cfg.stage1Mock?.enabled);
  setVal('st_sr_mock_scenario', cfg.stage1Mock?.scenario || 'ok');
  setVal('st_sr_mock_read_delay', cfg.stage1Mock?.readDelayMs ?? 60);
  setVal('st_sr_mock_delay', cfg.stage1Mock?.delayMs ?? 220);

  const mockControls = queryPanelEl('st_sr_mock_controls');
  if (mockControls) {
    mockControls.hidden = !cfg.stage1Mock?.enabled;
  }

  renderMarkdownDocsListUI();

  const liveDbg = getDebugStateSnapshot();
  if (liveDbg.status === 'idle') {
    renderSanitizedDebugPanel(liveDbg);
  }
  syncWorkspaceSummaryAndBadges();
}

/**
 * 按 5 态 summaryStatus 格式化调试面板「浓缩摘要预览」纯文本 (v1.6.3 §2.1)
 * @param {ReturnType<import('./modules/flowController.js').getDebugStateSnapshot>} state
 * @param {boolean} enableSummaryConfig
 * @returns {string}
 */
function formatSummaryPreviewText(state, enableSummaryConfig) {
  const preview = typeof state.summaryPreview === 'string' ? state.summaryPreview.trim() : '';
  const status = state.summaryStatus;
  if (status === 'disabled') {
    return '(浓缩摘要未开启，可在设置中手动启用)';
  }
  if (status === 'empty_from_model') {
    return '(已开启浓缩摘要，但辅助 AI 本轮未返回内容)';
  }
  if (status === 'injected') {
    return preview ? `[已注入主提示]\n${preview}` : '[已注入主提示]';
  }
  if (status === 'preview_only_budget') {
    return preview
      ? `[仅预览 · 预算优先保留原文，未注入主提示]\n${preview}`
      : '[仅预览 · 预算优先保留原文，未注入主提示]';
  }
  if (status === 'write_failed') {
    return preview
      ? `[宿主写入失败 · 未注入主提示]\n${preview}`
      : '[宿主写入失败 · 未注入主提示]';
  }
  if (status === 'preview_only_empty_hit') {
    return preview
      ? `[仅预览 · 本轮空命中，未注入主提示]\n${preview}`
      : '[仅预览 · 本轮空命中，未注入主提示]';
  }
  if (preview) {
    return preview;
  }
  return enableSummaryConfig
    ? '(已开启浓缩摘要，待本轮检索生成预览)'
    : '(浓缩摘要未开启，可在设置中手动启用)';
}

/**
 * 格式化脱敏时序日志中的紧凑摘要状态标记 (v1.6.3 §2.1 & v1.6.5 §1.6)
 * @param {string | undefined} summaryStatus
 * @returns {string}
 */
function formatSummaryLogTag(summaryStatus) {
  if (summaryStatus === 'injected') return ' [摘要:已注入]';
  if (summaryStatus === 'write_failed') return ' [摘要:写入失败]';
  if (summaryStatus === 'preview_only_budget' || summaryStatus === 'preview_only_empty_hit') {
    return ' [摘要:仅预览]';
  }
  if (summaryStatus === 'disabled') return ' [摘要:关]';
  if (summaryStatus === 'empty_from_model') return ' [摘要:空]';
  return '';
}

/**
 * 纯文本渲染严格脱敏调试面板（仅展示结构化错误码、HTTP 状态、耗时、模式、触发词与 finishReason，严禁展示模型未受信任原文 P1-05）
 * @param {ReturnType<import('./modules/flowController.js').getDebugStateSnapshot>} state
 */
function renderSanitizedDebugPanel(state) {
  if (!mountedPanelRoot) return;

  const badgeEl = queryPanelEl('st_sr_dbg_badge');
  if (badgeEl) {
    badgeEl.textContent = STATUS_LABEL_MAP[state.status] || state.status;
    badgeEl.dataset.state = state.status;
  }

  const setText = (/** @type {string} */ id, /** @type {string} */ text) => {
    const el = queryPanelEl(id);
    if (el) el.textContent = text;
  };

  setText('st_sr_dbg_seq', `#${state.seq}`);
  setText('st_sr_dbg_latency', `${state.elapsedMs ?? state.latencyMs} ms`);
  const dbgConstTok = Number(state.constantTokens) || 0;
  const dbgDynTok =
    typeof state.dynamicTokens === 'number'
      ? state.dynamicTokens
      : Math.max(0, (Number(state.estimatedTokens) || 0) - dbgConstTok);
  setText(
    'st_sr_dbg_tokens',
    dbgConstTok > 0
      ? `${state.estimatedTokens} tok（蓝灯 ${dbgConstTok} + 绿灯 ${dbgDynTok}）`
      : `${state.estimatedTokens} tok`,
  );
  setText(
    'st_sr_dbg_key_state',
    state.clearFailure
      ? '清键重试失败（需关注）'
      : state.promptKeyActive
        ? '已写入 (待消费)'
        : '已释放 (空)',
  );
  setText(
    'st_sr_dbg_modes',
    `${state.inputMode || 'index'} / ${state.injectionMode || 'cache_first'}`,
  );
  const quarantinedCount = Number(state.quarantinedDocCount) || 0;
  const activeDocsExtra = state.unconfirmedAccountPaused
    ? '（账号未确认已暂停）'
    : quarantinedCount > 0
      ? `（隔离 ${quarantinedCount}）`
      : '';
  setText('st_sr_dbg_active_docs', `${state.activeDocCount ?? 0}${activeDocsExtra}`);
  setText(
    'st_sr_dbg_provider_model',
    state.provider || state.model ? `${state.provider || '-'} / ${state.model || '-'}` : '-',
  );
  setText(
    'st_sr_dbg_reason',
    state.httpStatus ? `${state.reason} (HTTP ${state.httpStatus})` : state.reason,
  );
  setText('st_sr_dbg_finish_reason', state.finishReason || '-');
  setText(
    'st_sr_dbg_req_count',
    `${state.skippedRestrictedCount ?? 0} / ${state.totalAuxRequests}`,
  );
  setText(
    'st_sr_dbg_skip_stats',
    `${state.duplicateMergedCount ?? 0} / ${state.budgetSkippedCount ?? 0}`,
  );
  setText('st_sr_dbg_attempt_info', state.attemptInfo || '-');

  const triggersBlock = queryPanelEl('st_sr_dbg_triggers_block');
  const triggersEl = queryPanelEl('st_sr_dbg_triggers');
  const keys = Array.isArray(state.triggerKeys) ? state.triggerKeys : [];
  const fallbackCount = Number(state.nativeFallbackCount) || 0;
  if (triggersBlock && triggersEl) {
    triggersBlock.hidden = state.injectionMode !== 'native_trigger' && keys.length === 0;
    if (keys.length > 0) {
      const fbNote =
        fallbackCount > 0 ? `；另有 ${fallbackCount} 条词条回退至预算内原文注入` : '';
      triggersEl.textContent = `已提交触发词（宿主激活未确认）：${keys.join(', ')}${fbNote}`;
    } else if (state.injectionMode === 'native_trigger' && fallbackCount > 0) {
      triggersEl.textContent = `（无可提交原生触发词，${fallbackCount} 条世界书词条已回退至原文注入）`;
    } else {
      triggersEl.textContent = '（当前未提交触发词）';
    }
  }

  const titlesList = queryPanelEl('st_sr_dbg_titles');
  if (titlesList) {
    titlesList.replaceChildren();
    if (!state.matchedTitles || state.matchedTitles.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.textContent = '（无命中或未注入词条）';
      emptyLi.style.opacity = '0.7';
      titlesList.appendChild(emptyLi);
    } else {
      state.matchedTitles.forEach((title, idx) => {
        const li = document.createElement('li');
        li.textContent = `${idx + 1}. ${title}`;
        titlesList.appendChild(li);
      });
    }
  }

  const enableSummaryConfig = Boolean(getConfig(getHostContext).retrieval?.enableSummary);
  setText('st_sr_dbg_summary', formatSummaryPreviewText(state, enableSummaryConfig));

  const allLogs = Array.isArray(state.recentLogs) ? state.recentLogs : [];
  const resolveLogLevel = (/** @type {any} */ item) => {
    if (item?.level === 'ERROR' || item?.level === 'WARN' || item?.level === 'INFO') {
      return item.level;
    }
    if (item?.status === 'error' || item?.status === 'timeout' || (typeof item?.httpStatus === 'number' && item.httpStatus >= 400)) {
      return 'ERROR';
    }
    if (item?.status === 'aux_over_budget' || item?.status === 'warn') return 'WARN';
    return 'INFO';
  };
  const errorLogsCount = allLogs.filter((item) => resolveLogLevel(item) === 'ERROR').length;

  const navLogBadge = queryPanelEl('st_sr_ws_badge_logs');
  if (navLogBadge) {
    navLogBadge.textContent = errorLogsCount > 99 ? '99+' : String(errorLogsCount);
    navLogBadge.hidden = errorLogsCount === 0;
  }
  const tabErrPill = queryPanelEl('st_sr_logs_error_count_pill');
  if (tabErrPill) {
    tabErrPill.textContent = errorLogsCount > 99 ? '99+' : String(errorLogsCount);
    tabErrPill.hidden = errorLogsCount === 0;
  }

  const visibleLogs =
    activeLogsFilter === 'errors'
      ? allLogs.filter((item) => resolveLogLevel(item) === 'ERROR')
      : allLogs;

  const logsList = queryPanelEl('st_sr_dbg_logs');
  if (logsList) {
    logsList.replaceChildren();
    if (visibleLogs.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'st-sr-log-empty';
      emptyLi.textContent =
        activeLogsFilter === 'errors'
          ? '（当前无未清空报错记录）'
          : '（尚无脱敏时序日志）';
      logsList.appendChild(emptyLi);
    } else {
      for (const item of visibleLogs) {
        const level = resolveLogLevel(item);
        const li = document.createElement('li');
        li.className = `st-sr-log-item is-${level.toLowerCase()}`;
        li.dataset.logLevel = level;

        const metaRow = document.createElement('div');
        metaRow.className = 'st-sr-log-item-head';

        const levelBadge = document.createElement('span');
        levelBadge.className = `st-sr-log-level-badge is-${level.toLowerCase()}`;
        levelBadge.textContent = level;

        const timeSpan = document.createElement('span');
        timeSpan.className = 'st-sr-log-time';
        timeSpan.textContent = `${item.timestamp || '--:--:--'} · #${item.seq ?? 0} · ${item.elapsedMs ?? item.latencyMs ?? 0}ms`;

        metaRow.appendChild(levelBadge);
        metaRow.appendChild(timeSpan);

        const bodyRow = document.createElement('div');
        bodyRow.className = 'st-sr-log-item-body';
        bodyRow.textContent = formatSanitizedTimelineLogText(item);

        li.appendChild(metaRow);
        li.appendChild(bodyRow);
        logsList.appendChild(li);
      }
    }
  }
  syncWorkspaceSummaryAndBadges(state);
}

/**
 * 格式化单条脱敏时序日志为可读文本（供日志列表展示与「复制日志」复用，0 密钥 / 0 聊天正文）
 * @param {any} item
 * @returns {string}
 */
function formatSanitizedTimelineLogText(item) {
  const provPart = item.provider || item.model ? ` [${item.provider || '-'}/${item.model || '-'}]` : '';
  const modePart = item.inputMode || item.injectionMode ? ` [${item.inputMode || 'index'}/${item.injectionMode || 'cache_first'}]` : '';
  const codePart = item.httpStatus ? ` [HTTP ${item.httpStatus}]` : '';
  const finishPart = item.finishReason ? ` [finish:${item.finishReason}]` : '';
  const attemptPart = item.attemptInfo ? ` [${item.attemptInfo}]` : '';
  const filterPart =
    item.skippedRestrictedCount && item.skippedRestrictedCount > 0
      ? ` [条件过滤:${item.skippedRestrictedCount}]`
      : '';
  const dedupPart =
    item.duplicateMergedCount && item.duplicateMergedCount > 0
      ? ` [去重:${item.duplicateMergedCount}]`
      : '';
  const budgetSkipPart =
    item.budgetSkippedCount && item.budgetSkippedCount > 0
      ? ` [超预算:${item.budgetSkippedCount}]`
      : '';
  const constTokSuffix =
    typeof item.constantTokens === 'number' && item.constantTokens > 0
      ? `·~${item.constantTokens}t`
      : '';
  const constPart =
    item.constantIncludedCount && item.constantIncludedCount > 0
      ? item.reason === 'constant_passthrough_only'
        ? ` [蓝灯直通:${item.constantIncludedCount}${constTokSuffix}·0辅助请求]`
        : ` [蓝灯直通:${item.constantIncludedCount}${constTokSuffix}]`
      : '';
  const memTokSuffix =
    typeof item.memoryTokens === 'number' && item.memoryTokens > 0
      ? `·~${item.memoryTokens}t`
      : '';
  const memPart =
    item.memoryIncludedCount && item.memoryIncludedCount > 0
      ? ` [前尘:${item.memoryIncludedCount}${memTokSuffix}]`
      : '';
  const degradePart =
    item.auxDegradedDroppedMemory && item.auxDegradedDroppedMemory > 0
      ? ` [前尘降级:-${item.auxDegradedDroppedMemory}]`
      : '';
  const yieldPart =
    item.yieldedDualBoundCount && item.yieldedDualBoundCount > 0
      ? ` [双绑避让:${item.yieldedDualBoundCount}]`
      : '';
  const summaryTag = formatSummaryLogTag(item.summaryStatus);
  const detailText = item.detail || item.errorShortLabel || '';
  const errorTag = detailText ? ` [详情:${detailText}]` : '';
  return `${item.status} | ${item.reason}${modePart}${provPart}${codePart}${finishPart}${attemptPart}${filterPart}${dedupPart}${budgetSkipPart}${constPart}${memPart}${degradePart}${yieldPart}${summaryTag}${errorTag}`;
}

/**
 * 绑定设置面板全部交互事件
 */
function bindPanelControls() {
  if (!mountedPanelRoot) return;

  const bindCheckbox = (
    /** @type {string} */ id,
    /** @type {(draft: Record<string, any>, chState: import('./modules/config.js').ChannelStateItem, checked: boolean) => void} */ updater,
    /** @type {{ bumpVersion?: boolean; reason?: string }} */ opts = {},
  ) => {
    const el = /** @type {HTMLInputElement | null} */ (queryPanelEl(id));
    if (!el) return;
    el.addEventListener('change', () => {
      mutateConfig(getHostContext, (draft, chState) => updater(draft, chState, el.checked), opts);
      syncFormFromConfig();
    });
  };

  const bindValue = (
    /** @type {string} */ id,
    /** @type {(draft: Record<string, any>, chState: import('./modules/config.js').ChannelStateItem, val: string) => void} */ updater,
    /** @type {{ bumpVersion?: boolean; reason?: string }} */ opts = {},
  ) => {
    const el = /** @type {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null} */ (
      queryPanelEl(id)
    );
    if (!el) return;
    el.addEventListener('change', () => {
      const res = mutateConfig(
        getHostContext,
        (draft, chState) => updater(draft, chState, el.value),
        opts,
      );
      if (res.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
      }
      syncFormFromConfig();
    });
  };

  // 1. 基础开关（抽屉总开关与全屏工作台顶栏总开关双向实时同步）
  bindCheckbox(
    'st_sr_enabled',
    (d, _ch, v) => {
      d.enabled = v;
    },
    { reason: 'toggle_enabled' },
  );

  bindCheckbox(
    'st_sr_ws_enabled_toggle',
    (d, _ch, v) => {
      d.enabled = v;
    },
    { reason: 'toggle_enabled_workspace' },
  );

  bindCheckbox(
    'st_sr_reuse_on_swipe',
    (d, _ch, v) => {
      d.reuseOnSwipe = v;
    },
    { bumpVersion: false, reason: 'toggle_reuse_swipe' },
  );

  bindCheckbox(
    'st_sr_show_inline_card',
    (d, _ch, v) => {
      if (!d.ui || typeof d.ui !== 'object') {
        d.ui = { showInlineCard: true, showErrorToast: true };
      }
      d.ui.showInlineCard = v;
      if (!v) {
        clearAllInlineCardSnapshots('setting_disabled');
        removeAllInlineCardElements();
      }
    },
    { bumpVersion: false, reason: 'toggle_show_inline_card' },
  );
  bindCheckbox(
    'st_sr_show_chat_archive_fab',
    (d, _ch, v) => {
      if (!d.ui || typeof d.ui !== 'object') {
        d.ui = { showInlineCard: true, showErrorToast: true, showLiveStatusToast: true, showChatArchiveFab: true };
      }
      d.ui.showChatArchiveFab = v;
    },
    { bumpVersion: false, reason: 'toggle_show_chat_archive_fab' },
  );

  bindCheckbox(
    'st_sr_show_error_toast',
    (d, _ch, v) => {
      if (!d.ui || typeof d.ui !== 'object') {
        d.ui = { showInlineCard: true, showErrorToast: true };
      }
      d.ui.showErrorToast = v;
    },
    { bumpVersion: false, reason: 'toggle_show_error_toast' },
  );

  bindCheckbox(
    'st_sr_show_live_status_toast',
    (d, _ch, v) => {
      if (!d.ui || typeof d.ui !== 'object') {
        d.ui = { showInlineCard: true, showErrorToast: true, showLiveStatusToast: true };
      }
      d.ui.showLiveStatusToast = v;
      if (!v) {
        dismissLiveStatusToast();
      }
    },
    { bumpVersion: false, reason: 'toggle_show_live_status_toast' },
  );
  // 2A. 模型来源切换
  const providerSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_provider'));
  if (providerSelect) {
    providerSelect.addEventListener('change', () => {
      vertexImportOpSeq += 1;
      selectActiveProvider(getHostContext, providerSelect.value);
      setPlainKeyNotice('');
      const fetchStatus = queryPanelEl('st_sr_model_fetch_status');
      if (fetchStatus) fetchStatus.textContent = '';
      const testStatus = queryPanelEl('st_sr_test_conn_status');
      if (testStatus) testStatus.textContent = '';
      syncFormFromConfig();
    });
  }

  // 2B. 仅自定义渠道下的 Base URL 跨域名修改密钥保护
  bindValue(
    'st_sr_api_base_url',
    (_d, chState, v) => {
      chState.baseUrl = v.trim();
    },
    { reason: 'change_custom_base_url' },
  );

  const baseUrlInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
  if (baseUrlInput) {
    baseUrlInput.addEventListener('input', () => {
      const cfg = getConfig(getHostContext);
      if (!isCustomChannel(cfg.activeProvider)) return;
      const chState = getChannelState(cfg, cfg.activeProvider);
      if (!chState.apiKey) return;
      const savedOrigin = extractNormalizedOrigin(chState.baseUrl || '');
      const typingOrigin = extractNormalizedOrigin(baseUrlInput.value || '');
      if (savedOrigin && typingOrigin && typingOrigin !== savedOrigin) {
        const res = mutateConfig(
          getHostContext,
          (_d, activeCh) => {
            activeCh.baseUrl = baseUrlInput.value.trim();
          },
          { reason: 'change_custom_base_url_live' },
        );
        if (res.keyClearedDueToOriginChange) {
          const keyInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
          if (keyInput) keyInput.value = '';
          const badge = queryPanelEl('st_sr_key_saved_badge');
          if (badge) badge.hidden = true;
          showOriginChangedKeyClearedAlert();
        }
      }
    });
  }

  bindValue(
    'st_sr_api_key',
    (_d, chState, v) => {
      chState.apiKey = v.trim();
      if (chState.apiKey) {
        setPlainKeyNotice('');
      }
    },
    { reason: 'change_api_key' },
  );

  const clearKeyBtn = queryPanelEl('st_sr_clear_key_btn');
  if (clearKeyBtn) {
    clearKeyBtn.addEventListener('click', () => {
      clearSavedApiKey(getHostContext);
      setPlainKeyNotice('已清除当前渠道保存的 API 密钥。');
      syncFormFromConfig();
    });
  }

  // 2C. Vertex AI 仅会话模式切换与 Service Account JSON 校验保存 (P1-10, P0-04 & v1.6.1 §2.5 UI2/UI3)
  const vertexSessionOnlyEl = /** @type {HTMLInputElement | null} */ (
    queryPanelEl('st_sr_vertex_session_only')
  );
  if (vertexSessionOnlyEl) {
    vertexSessionOnlyEl.addEventListener('change', () => {
      vertexImportOpSeq += 1;
      clearVertexTokenCache();
      const accountHandle = getHostAccountHandle(getHostContext());
      const res = setVertexSessionOnlyMode(
        getHostContext,
        vertexSessionOnlyEl.checked,
        accountHandle,
      );
      const feedbackEl = queryPanelEl('st_sr_vertex_feedback');
      if (vertexSessionOnlyEl.checked) {
        const msg = res.movedFromPersisted
          ? '已切换为仅本次会话有效：已从持久化设置中删除旧服务账号副本，当前凭证仅存于内存。'
          : '已切换为仅本次会话有效：后续导入的服务账号私钥仅存内存，绝不写入扩展持久化设置。';
        if (feedbackEl) feedbackEl.textContent = msg;
        notifyToast('info', msg);
      } else {
        const msg = '已切换为随扩展设置保存模式：请重新校验保存服务账号 JSON 才会写入持久化设置。';
        if (feedbackEl) feedbackEl.textContent = msg;
      }
      syncFormFromConfig();
    });
  }

  const saveVertexJson = (/** @type {string} */ rawText) => {
    const feedbackEl = queryPanelEl('st_sr_vertex_feedback');
    const saTextarea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_vertex_sa_json'));
    const check = parseAndValidateVertexServiceAccount(rawText);
    if (!check.valid) {
      if (feedbackEl) feedbackEl.textContent = `校验失败：${check.error}`;
      notifyToast('warning', check.error);
      return;
    }

    clearVertexTokenCache();
    const cfgNow = getConfig(getHostContext);
    const sessionOnly = Boolean(cfgNow.channelStates?.vertex_ai?.vertexConfig?.sessionOnly);
    const accountHandle = getHostAccountHandle(getHostContext());

    if (sessionOnly) {
      // P1-10：仅会话模式下绝不写入 extension_settings，仅存于扩展独立内存区！
      const memRes = setVertexSessionCredentials(rawText, accountHandle);
      if (!memRes.ok) {
        if (feedbackEl) feedbackEl.textContent = `校验失败：${memRes.error}`;
        return;
      }
      if (saTextarea) saTextarea.value = '';
      if (feedbackEl) {
        feedbackEl.textContent = `仅会话模式就绪（未写入持久化设置）：${memRes.maskedEmail} · project: ${memRes.projectId}`;
      }
      notifyToast('success', `Vertex AI 仅会话凭证已就绪：${memRes.maskedEmail}`);
      syncFormFromConfig();
      return;
    }

    mutateConfig(
      getHostContext,
      (draft) => {
        const vState = draft.channelStates.vertex_ai;
        vState.vertexConfig = createVertexConfig({
          serviceAccountJson: rawText.trim(),
          region: vState.vertexConfig?.region || DEFAULT_VERTEX_REGION,
          sessionOnly: false,
        });
        vState.savedAt = Date.now();
      },
      { reason: 'save_vertex_sa_json' },
    );

    if (saTextarea) saTextarea.value = '';
    if (feedbackEl) {
      feedbackEl.textContent = `服务账号校验通过并已保存（${check.maskedEmail} · project: ${check.projectId}）`;
    }
    notifyToast('success', `Vertex AI 服务账号已就绪：${check.maskedEmail}`);
    syncFormFromConfig();
  };

  const vertexSaveBtn = queryPanelEl('st_sr_vertex_save_btn');
  if (vertexSaveBtn) {
    vertexSaveBtn.addEventListener('click', () => {
      vertexImportOpSeq += 1;
      const saTextarea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_vertex_sa_json'));
      saveVertexJson(saTextarea?.value || '');
    });
  }

  const vertexFileInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_vertex_file_input'));
  if (vertexFileInput) {
    vertexFileInput.addEventListener('change', async () => {
      const myOpSeq = ++vertexImportOpSeq;
      const capturedGen = uiSessionGeneration;
      const capturedCtx = getHostContext();
      const capturedAccount = getHostAccountScope(capturedCtx);
      const capturedCfg = getConfig(getHostContext);
      const capturedSessionOnly = Boolean(
        capturedCfg.channelStates?.vertex_ai?.vertexConfig?.sessionOnly,
      );

      const isVertexImportStillValid = () => {
        if (myOpSeq !== vertexImportOpSeq || capturedGen !== uiSessionGeneration) {
          return false;
        }
        const liveCtx = getHostContext();
        const liveAccount = getHostAccountScope(liveCtx);
        if (liveAccount.handle !== capturedAccount.handle || liveAccount.confirmed !== capturedAccount.confirmed) {
          return false;
        }
        const liveCfg = getConfig(getHostContext);
        if (liveCfg.activeProvider !== 'vertex_ai') {
          return false;
        }
        const liveSessionOnly = Boolean(
          liveCfg.channelStates?.vertex_ai?.vertexConfig?.sessionOnly,
        );
        return liveSessionOnly === capturedSessionOnly;
      };

      try {
        const file = vertexFileInput.files?.[0];
        if (!file) return;
        if (file.size > 1024 * 1024) {
          if (isVertexImportStillValid()) {
            notifyToast('warning', '服务账号 JSON 文件过大（超过 1 MB），已拒绝读取。');
          }
          return;
        }
        const text = await file.text();
        if (!isVertexImportStillValid()) {
          return;
        }
        saveVertexJson(text);
      } catch {
        if (isVertexImportStillValid()) {
          notifyToast('error', '读取服务账号 JSON 文件失败。');
        }
      } finally {
        vertexFileInput.value = '';
      }
    });
  }

  const vertexClearBtn = queryPanelEl('st_sr_vertex_clear_btn');
  if (vertexClearBtn) {
    vertexClearBtn.addEventListener('click', () => {
      vertexImportOpSeq += 1;
      clearVertexTokenCache();
      clearVertexSessionCredentials();
      clearSavedApiKey(getHostContext, 'vertex_ai');
      const saTextarea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_vertex_sa_json'));
      if (saTextarea) saTextarea.value = '';
      const feedbackEl = queryPanelEl('st_sr_vertex_feedback');
      if (feedbackEl) feedbackEl.textContent = '已清除 Vertex AI 服务账号凭证与令牌缓存。';
      syncFormFromConfig();
    });
  }

  bindValue(
    'st_sr_vertex_region',
    (d, _ch, v) => {
      d.channelStates.vertex_ai.vertexConfig.region = v.trim() || DEFAULT_VERTEX_REGION;
    },
    { reason: 'change_vertex_region' },
  );

  // 2D. 模型选择、刷新列表与手动输入回退
  const modelSelectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_model_select'));
  if (modelSelectEl) {
    modelSelectEl.addEventListener('change', () => {
      const picked = modelSelectEl.value.trim();
      if (!picked) return;
      mutateConfig(
        getHostContext,
        (_d, chState) => {
          chState.model = picked;
        },
        { reason: 'select_model_from_dropdown' },
      );
      syncFormFromConfig();
    });
  }

  bindValue(
    'st_sr_api_model',
    (_d, chState, v) => {
      chState.model = v.trim();
    },
    { reason: 'manual_input_model' },
  );

  const modelInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_model'));
  if (modelInput) {
    modelInput.addEventListener('input', () => {
      const cfg = getConfig(getHostContext);
      updateModelCapacityHintUI(modelInput.value, cfg.activeProvider);
    });
  }

  const fetchModelsBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_fetch_models_btn'));
  if (fetchModelsBtn) {
    fetchModelsBtn.addEventListener('click', async () => {
      const genAtStart = uiSessionGeneration;
      const urlEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
      const keyEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
      const regionEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_vertex_region'));

      const flushRes = mutateConfig(
        getHostContext,
        (d, chState) => {
          if (isCustomChannel(d.activeProvider) && urlEl) {
            chState.baseUrl = urlEl.value.trim();
          }
          if (d.activeProvider !== 'follow_main' && d.activeProvider !== 'vertex_ai' && keyEl) {
            chState.apiKey = keyEl.value.trim();
          }
          if (d.activeProvider === 'vertex_ai' && regionEl) {
            chState.vertexConfig.region = regionEl.value.trim() || DEFAULT_VERTEX_REGION;
          }
        },
        { reason: 'flush_before_fetch_models' },
      );
      if (flushRes.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
        syncFormFromConfig();
        return;
      }

      const statusEl = queryPanelEl('st_sr_model_fetch_status');
      fetchModelsBtn.disabled = true;
      if (statusEl) statusEl.textContent = '正在刷新模型列表...';

      try {
        const cfg = getConfig(getHostContext);
        const prof = getActiveProfile(cfg, getHostAccountHandle(getHostContext()));
        const res = await fetchModelsForProfile(prof, {
          forceRefresh: true,
          ctx: getHostContext(),
        });
        if (genAtStart !== uiSessionGeneration) return;
        if (res.ok && res.models.length > 0) {
          fetchedModelsByProvider.set(prof.provider, res.models);
          renderModelDropdownUI(getConfig(getHostContext));
          if (statusEl) {
            statusEl.textContent = `${res.message}（可在上方下拉选择，或继续在下方手动输入）`;
          }
        } else if (statusEl) {
          statusEl.textContent = res.message;
        }
      } catch {
        if (genAtStart === uiSessionGeneration && statusEl) {
          statusEl.textContent = '拉取模型发生未知异常，您仍可直接手动输入模型 ID。';
        }
      } finally {
        fetchModelsBtn.disabled = false;
      }
    });
  }

  // 2E. 备用渠道故障转移无条件开关 + 一键重置冷却状态
  const failoverEnabledEl = /** @type {HTMLInputElement | null} */ (
    queryPanelEl('st_sr_failover_enabled')
  );
  if (failoverEnabledEl) {
    failoverEnabledEl.addEventListener('change', () => {
      setFailoverEnabled(getHostContext, failoverEnabledEl.checked);
      renderFailoverPanelUI();
    });
  }

  const resetCooldownBtn = queryPanelEl('st_sr_reset_cooldown_btn');
  if (resetCooldownBtn) {
    resetCooldownBtn.addEventListener('click', () => {
      const cleared = resetAllChannelCooldowns();
      renderFailoverPanelUI();
      notifyToast(
        'info',
        cleared > 0
          ? `已重置 ${cleared} 个渠道的冷却状态，主渠道优先级已恢复。`
          : '当前无冷却中渠道，主渠道已处于最高优先级。',
      );
    });
  }

  // 2F. 折叠高级参数
  bindValue('st_sr_max_output_tokens', (d, _ch, v) => {
    d.advanced.maxOutputTokens = Number(v);
  });

  bindValue(
    'st_sr_total_timeout_ms',
    (d, _ch, v) => {
      d.advanced.totalTimeoutMs = Number(v);
    },
    { bumpVersion: false },
  );

  const presetChips = queryPanelAll('.st-sr-chip[data-ctx]');
  presetChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const ctxVal = Number(/** @type {HTMLElement} */ (chip).dataset.ctx);
      const resVal = Number(/** @type {HTMLElement} */ (chip).dataset.res);
      mutateConfig(getHostContext, (d) => {
        if (ctxVal > 0) d.advanced.auxContextLimit = ctxVal;
        if (resVal > 0) d.advanced.maxOutputTokens = resVal;
      });
      syncFormFromConfig();
    });
  });

  bindValue('st_sr_aux_context_limit', (d, _ch, v) => {
    d.advanced.auxContextLimit = Number(v);
  });

  bindValue(
    'st_sr_max_retries',
    (d, _ch, v) => {
      d.advanced.maxRetries = Number(v);
    },
    { bumpVersion: false },
  );

  bindValue('st_sr_thinking_budget', (d, _ch, v) => {
    d.advanced.thinkingBudget = v.trim() === '' ? null : Number(v);
  });

  bindValue(
    'st_sr_index_preview_chars',
    (d, _ch, v) => {
      d.retrieval.indexPreviewChars = Number(v);
    },
    { reason: 'change_index_preview_chars' },
  );

  bindCheckbox('st_sr_force_json_mode', (d, _ch, v) => {
    d.advanced.forceJsonMode = v;
  });

  // 测试连接按钮（防过期回填，且仅写入结构化脱敏诊断）
  const testConnBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_test_conn_btn'));
  if (testConnBtn) {
    testConnBtn.addEventListener('click', async () => {
      const genAtStart = uiSessionGeneration;
      const urlEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
      const keyEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
      const modEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_model'));
      const regionEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_vertex_region'));

      const flushRes = mutateConfig(
        getHostContext,
        (d, chState) => {
          if (isCustomChannel(d.activeProvider) && urlEl) {
            chState.baseUrl = urlEl.value.trim();
          }
          if (d.activeProvider !== 'follow_main' && d.activeProvider !== 'vertex_ai' && keyEl) {
            chState.apiKey = keyEl.value.trim();
          }
          if (d.activeProvider !== 'follow_main' && modEl) {
            chState.model = modEl.value.trim();
          }
          if (d.activeProvider === 'vertex_ai' && regionEl) {
            chState.vertexConfig.region = regionEl.value.trim() || DEFAULT_VERTEX_REGION;
          }
        },
        { reason: 'flush_before_test_connection' },
      );

      if (flushRes.keyClearedDueToOriginChange) {
        syncFormFromConfig();
        showOriginChangedKeyClearedAlert();
        return;
      }

      const statusEl = queryPanelEl('st_sr_test_conn_status');
      testConnBtn.disabled = true;
      if (statusEl) statusEl.textContent = '正在测试连接...';
      try {
        const cfg = getConfig(getHostContext);
        const result = await testAuxiliaryConnection(cfg, { ctx: getHostContext() });
        if (genAtStart !== uiSessionGeneration) return;
        if (statusEl) {
          const codeStr = result.httpStatus ? ` [HTTP ${result.httpStatus}]` : '';
          statusEl.textContent = `${result.statusText}${codeStr} (${result.elapsedMs} ms)`;
        }
        if (!result.ok) {
          recordTestConnectionDiagnostic({
            reason: 'test_connection_failed',
            httpStatus: result.httpStatus ?? null,
            elapsedMs: result.elapsedMs,
            diagnostics: result.diagnostics,
          });
        }
      } catch {
        if (genAtStart === uiSessionGeneration && statusEl) {
          statusEl.textContent = '测试连接异常结束';
        }
      } finally {
        testConnBtn.disabled = false;
      }
    });
  }

  // 3. 数据源管理（P0-04：单文件隔离、前置大小校验、共享防凭证误收、finally 必清 value；v1.6 作用域绑定与在线编辑）
  bindCheckbox('st_sr_non_constant_only', (d, _ch, v) => {
    d.dataSources.nonConstantOnly = v;
  });

  const refreshBooksBtn = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_refresh_lorebooks_btn')
  );
  if (refreshBooksBtn) {
    refreshBooksBtn.addEventListener('click', async () => {
      refreshBooksBtn.disabled = true;
      try {
        await renderLorebookChecklistUI({ forceHostRefresh: true });
      } finally {
        refreshBooksBtn.disabled = false;
      }
    });
  }

  const keepLegacyGlobalBtn = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_keep_legacy_global_btn')
  );
  if (keepLegacyGlobalBtn) {
    keepLegacyGlobalBtn.addEventListener('click', () => {
      updateWorldbookBinding(getHostContext, { mode: 'keep_all_legacy_global' });
      void renderLorebookChecklistUI({ forceHostRefresh: false });
    });
  }

  for (const [mode, btnId] of /** @type {const} */ ([
    ['character', 'st_sr_wb_scope_char'],
    ['chat', 'st_sr_wb_scope_chat'],
    ['global', 'st_sr_wb_scope_global'],
  ])) {
    const btn = queryPanelEl(btnId);
    if (btn) {
      btn.addEventListener('click', () => {
        activeWbScopeMode = mode;
        void renderLorebookChecklistUI({ forceHostRefresh: false });
      });
    }
  }

  const wbCharSearchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_wb_char_search'));
  if (wbCharSearchEl) {
    wbCharSearchEl.addEventListener('input', () => {
      void renderLorebookChecklistUI({ forceHostRefresh: false });
    });
  }

  const wbCharClearBtn = queryPanelEl('st_sr_wb_char_clear_btn');
  if (wbCharClearBtn) {
    wbCharClearBtn.addEventListener('click', () => {
      wbCharSelectionTouched = true;
      selectedWbCharKeys.clear();
      if (wbCharSearchEl) wbCharSearchEl.value = '';
      void renderLorebookChecklistUI({ forceHostRefresh: false });
    });
  }

  const importScopeSelect = /** @type {HTMLSelectElement | null} */ (
    queryPanelEl('st_sr_md_import_scope')
  );
  if (importScopeSelect) {
    importScopeSelect.addEventListener('change', () => {
      importScopeSelect.dataset.userTouched = '1';
      mdImportOpSeq += 1;
      syncImportScopeSelectorUI();
    });
  }

  for (const [sc, btnId] of /** @type {const} */ ([
    ['character', 'st_sr_md_import_scope_char'],
    ['chat', 'st_sr_md_import_scope_chat'],
    ['global', 'st_sr_md_import_scope_global'],
  ])) {
    const btn = queryPanelEl(btnId);
    if (btn) {
      btn.addEventListener('click', () => {
        if (importScopeSelect) {
          importScopeSelect.value = sc;
          importScopeSelect.dataset.userTouched = '1';
        }
        mdImportOpSeq += 1;
        syncImportScopeSelectorUI();
      });
    }
  }

  const mdImportCharSearchEl = /** @type {HTMLInputElement | null} */ (
    queryPanelEl('st_sr_md_import_char_search')
  );
  if (mdImportCharSearchEl) {
    mdImportCharSearchEl.addEventListener('input', () => {
      syncImportScopeSelectorUI();
    });
  }

  const mdImportCharClearBtn = queryPanelEl('st_sr_md_import_char_clear_btn');
  if (mdImportCharClearBtn) {
    mdImportCharClearBtn.addEventListener('click', () => {
      mdImportCharSelectionTouched = true;
      selectedMdImportCharKeys.clear();
      if (mdImportCharSearchEl) mdImportCharSearchEl.value = '';
      syncImportScopeSelectorUI();
    });
  }

  const editScopeSelectEl = /** @type {HTMLSelectElement | null} */ (
    queryPanelEl('st_sr_md_edit_scope')
  );
  if (editScopeSelectEl) {
    editScopeSelectEl.addEventListener('change', () => {
      syncEditScopeSelectorUI();
    });
  }

  for (const [sc, btnId] of /** @type {const} */ ([
    ['character', 'st_sr_md_edit_scope_char'],
    ['chat', 'st_sr_md_edit_scope_chat'],
    ['global', 'st_sr_md_edit_scope_global'],
  ])) {
    const btn = queryPanelEl(btnId);
    if (btn) {
      btn.addEventListener('click', () => {
        if (editScopeSelectEl) {
          editScopeSelectEl.value = sc;
        }
        syncEditScopeSelectorUI();
      });
    }
  }

  const mdEditCharSearchEl = /** @type {HTMLInputElement | null} */ (
    queryPanelEl('st_sr_md_edit_char_search')
  );
  if (mdEditCharSearchEl) {
    mdEditCharSearchEl.addEventListener('input', () => {
      syncEditScopeSelectorUI();
    });
  }

  const mdEditCharClearBtn = queryPanelEl('st_sr_md_edit_char_clear_btn');
  if (mdEditCharClearBtn) {
    mdEditCharClearBtn.addEventListener('click', () => {
      selectedMdEditCharKeys.clear();
      if (mdEditCharSearchEl) mdEditCharSearchEl.value = '';
      syncEditScopeSelectorUI();
    });
  }

  const getSelectedImportScope = () => {
    const val = importScopeSelect?.value;
    if (val === 'character' || val === 'chat' || val === 'global') {
      return val;
    }
    return getActiveDocumentScopeContext(getHostContext()).defaultImportScope;
  };

  const getSelectedImportCharKeys = (/** @type {string} */ fallbackCharKey) => {
    if (selectedMdImportCharKeys.size > 0) {
      return Array.from(selectedMdImportCharKeys);
    }
    return fallbackCharKey ? [fallbackCharKey] : [];
  };

  const mdFileInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_file_input'));
  if (mdFileInput) {
    mdFileInput.addEventListener('change', async () => {
      const statusEl = queryPanelEl('st_sr_md_status');
      const myOpSeq = ++mdImportOpSeq;
      const myStartSeq = ++mdImportStartSeq;
      const capturedGen = uiSessionGeneration;
      const capturedCtx = getHostContext();
      const capturedAccount = getHostAccountScope(capturedCtx);
      const capturedScopeCtx = getActiveDocumentScopeContext(capturedCtx);
      const targetScope = getSelectedImportScope();
      const targetCharKeys = getSelectedImportCharKeys(capturedScopeCtx.charScopeKey);

      const isMdImportStillValid = () => {
        if (myOpSeq !== mdImportOpSeq || capturedGen !== uiSessionGeneration) {
          return false;
        }
        if (getSelectedImportScope() !== targetScope) {
          return false;
        }
        const liveCtx = getHostContext();
        const liveAccount = getHostAccountScope(liveCtx);
        if (
          !liveAccount.confirmed ||
          !capturedAccount.confirmed ||
          liveAccount.handle !== capturedAccount.handle
        ) {
          return false;
        }
        const liveScopeCtx = getActiveDocumentScopeContext(liveCtx);
        return (
          liveScopeCtx.charScopeKey === capturedScopeCtx.charScopeKey &&
          liveScopeCtx.chatScopeKey === capturedScopeCtx.chatScopeKey
        );
      };

      const reportStaleImportIfLatest = () => {
        if (capturedGen !== uiSessionGeneration || myStartSeq !== mdImportStartSeq) {
          return;
        }
        if (statusEl) {
          statusEl.textContent =
            getSelectedImportScope() !== targetScope
              ? '导入期间绑定范围已变更，已取消本次旧范围导入，请确认范围后重新导入。'
              : '导入期间会话或账号状态已变更，已取消本次导入。';
        }
      };

      try {
        const files = mdFileInput.files ? Array.from(mdFileInput.files) : [];
        if (files.length === 0) return;

        if (!isMdImportStillValid()) {
          reportStaleImportIfLatest();
          return;
        }
        if (statusEl) statusEl.textContent = `正在校验并导入 ${files.length} 个文件...`;

        let importedCount = 0;
        let rejectedCount = 0;
        let credentialRejectedCount = 0;
        let oversizedChunkTotal = 0;
        let oversizedBudgetRef = 3000;
        let scopeErrorMsg = '';
        let abortedBySwitch = false;

        for (const file of files) {
          if (!isMdImportStillValid()) {
            abortedBySwitch = true;
            break;
          }
          try {
            if (file.size > MAX_MARKDOWN_IMPORT_BYTES) {
              rejectedCount += 1;
              continue;
            }
            const rawText = await file.text();
            if (!isMdImportStillValid()) {
              abortedBySwitch = true;
              break;
            }
            const res = await importAndPersistMarkdownDoc(
              {
                name: file.name,
                rawText,
                sizeBytes: file.size,
                scope: targetScope,
                chatScopeKey: capturedScopeCtx.chatScopeKey,
                charScopeKey: targetCharKeys[0] || capturedScopeCtx.charScopeKey,
                charScopeKeys: targetCharKeys,
                verifyStillValid: isMdImportStillValid,
              },
              getHostContext,
            );
            if (!isMdImportStillValid() || (!res.ok && res.reason === 'import_aborted_stale')) {
              abortedBySwitch = true;
              break;
            }
            if (res.ok) {
              importedCount += 1;
              if (res.oversizedChunkCount > 0) {
                oversizedChunkTotal += res.oversizedChunkCount;
                oversizedBudgetRef = res.mainInjectBudget || oversizedBudgetRef;
              }
            } else {
              rejectedCount += 1;
              if (res.reason === 'credential_content_rejected') {
                credentialRejectedCount += 1;
              } else if (
                (res.reason === 'scope_identity_unavailable' ||
                  res.reason === 'account_unconfirmed') &&
                res.userMessage
              ) {
                scopeErrorMsg = res.userMessage;
              }
            }
          } catch {
            rejectedCount += 1;
          }
        }

        if (abortedBySwitch || !isMdImportStillValid()) {
          reportStaleImportIfLatest();
          return;
        }

        renderMarkdownDocsListUI();
        const oversizedNotice =
          oversizedChunkTotal > 0
            ? `检测到 ${oversizedChunkTotal} 个分块超过当前主注入预算（${oversizedBudgetRef} Token），建议用 ## 二级标题分段以便按需召回。`
            : '';
        if (statusEl) {
          if (importedCount > 0 && rejectedCount === 0) {
            statusEl.textContent = oversizedNotice
              ? `成功导入 ${importedCount} 个文档。${oversizedNotice}`
              : `成功导入 ${importedCount} 个文档。`;
          } else if (importedCount > 0 && rejectedCount > 0) {
            const credNote =
              credentialRejectedCount > 0
                ? `（含 ${credentialRejectedCount} 个凭证/私钥文件已拒绝）`
                : '';
            const baseText = `成功导入 ${importedCount} 个，拒绝 ${rejectedCount} 个不合规文件${credNote}。`;
            statusEl.textContent = oversizedNotice ? `${baseText}${oversizedNotice}` : baseText;
          } else if (credentialRejectedCount > 0) {
            statusEl.textContent =
              '已拒绝导入：检测到服务账号 JSON 或私钥内容（请移步 Vertex AI 凭证入口）。';
          } else if (scopeErrorMsg) {
            statusEl.textContent = scopeErrorMsg;
          } else {
            statusEl.textContent = '导入失败：文件为空、过大、非纯文本或存储不可用。';
          }
        }
        if (credentialRejectedCount > 0) {
          notifyToast('warning', '设定文档入口已拒绝服务账号 JSON / 私钥文件，未写入任何数据。');
        }
        if (oversizedNotice) {
          notifyToast('info', oversizedNotice);
        }
      } finally {
        mdFileInput.value = '';
      }
    });
  }

  const mdPasteBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_md_paste_btn'));
  if (mdPasteBtn) {
    mdPasteBtn.addEventListener('click', async () => {
      const nameEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_paste_name'));
      const contentEl = /** @type {HTMLTextAreaElement | null} */ (
        queryPanelEl('st_sr_md_paste_content')
      );
      const statusEl = queryPanelEl('st_sr_md_status');

      const rawText = contentEl?.value ?? '';
      if (!rawText.trim()) {
        if (statusEl) statusEl.textContent = '请先粘贴非空的设定文本内容。';
        return;
      }

      const myOpSeq = ++mdImportOpSeq;
      const myStartSeq = ++mdImportStartSeq;
      const capturedGen = uiSessionGeneration;
      const capturedCtx = getHostContext();
      const capturedAccount = getHostAccountScope(capturedCtx);
      const capturedScopeCtx = getActiveDocumentScopeContext(capturedCtx);
      const docName = nameEl?.value?.trim() || `粘贴设定_${new Date().toLocaleTimeString()}.md`;
      const targetScope = getSelectedImportScope();
      const targetCharKeys = getSelectedImportCharKeys(capturedScopeCtx.charScopeKey);

      const isPasteStillValid = () => {
        if (myOpSeq !== mdImportOpSeq || capturedGen !== uiSessionGeneration) {
          return false;
        }
        if (getSelectedImportScope() !== targetScope) {
          return false;
        }
        const liveCtx = getHostContext();
        const liveAccount = getHostAccountScope(liveCtx);
        if (
          !liveAccount.confirmed ||
          !capturedAccount.confirmed ||
          liveAccount.handle !== capturedAccount.handle
        ) {
          return false;
        }
        const liveScopeCtx = getActiveDocumentScopeContext(liveCtx);
        return (
          liveScopeCtx.charScopeKey === capturedScopeCtx.charScopeKey &&
          liveScopeCtx.chatScopeKey === capturedScopeCtx.chatScopeKey
        );
      };

      mdPasteBtn.disabled = true;
      try {
        const res = await importAndPersistMarkdownDoc(
          {
            name: docName,
            rawText,
            scope: targetScope,
            chatScopeKey: capturedScopeCtx.chatScopeKey,
            charScopeKey: targetCharKeys[0] || capturedScopeCtx.charScopeKey,
            charScopeKeys: targetCharKeys,
            verifyStillValid: isPasteStillValid,
          },
          getHostContext,
        );
        if (!isPasteStillValid() || (!res.ok && res.reason === 'import_aborted_stale')) {
          if (capturedGen === uiSessionGeneration && myStartSeq === mdImportStartSeq && statusEl) {
            statusEl.textContent =
              getSelectedImportScope() !== targetScope
                ? '导入期间绑定范围已变更，已取消本次旧范围导入，请确认范围后重新导入。'
                : '导入期间会话或账号状态已变更，已取消本次导入。';
          }
          return;
        }
        if (res.ok) {
          if (nameEl) nameEl.value = '';
          if (contentEl) contentEl.value = '';
          const oversizedHint = res.oversizedChunkHint || '';
          if (statusEl) {
            const baseText = `已保存「${res.meta.name}」（拆分为 ${res.meta.chunkCount} 条词条）。`;
            statusEl.textContent = oversizedHint ? `${baseText}${oversizedHint}` : baseText;
          }
          if (oversizedHint) {
            notifyToast('info', oversizedHint);
          }
          renderMarkdownDocsListUI();
        } else {
          if (statusEl) {
            statusEl.textContent = res.userMessage || `保存失败 (${res.reason})`;
          }
          if (res.reason === 'credential_content_rejected') {
            notifyToast('warning', res.userMessage || '已拒绝凭证内容导入文档库。');
          }
        }
      } catch {
        if (isPasteStillValid() && statusEl) {
          statusEl.textContent = '保存文档时发生持久化错误。';
        }
      } finally {
        mdPasteBtn.disabled = false;
      }
    });
  }

  // 在线查看 / 编辑面板按钮绑定 (v1.6.1 §2.1 / v1.6.2 §2.3)
  const editorCloseBtn = queryPanelEl('st_sr_md_editor_close_btn');
  if (editorCloseBtn) {
    editorCloseBtn.addEventListener('click', () => {
      closeMarkdownDocEditorUI();
    });
  }

  const editorCancelBtn = queryPanelEl('st_sr_md_edit_cancel_btn');
  if (editorCancelBtn) {
    editorCancelBtn.addEventListener('click', () => {
      closeMarkdownDocEditorUI();
    });
  }

  const editorSaveBtn = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_md_edit_save_btn')
  );
  if (editorSaveBtn) {
    editorSaveBtn.addEventListener('click', async () => {
      if (!editingDocState) return;
      const nameInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_edit_name'));
      const scopeSelect = /** @type {HTMLSelectElement | null} */ (
        queryPanelEl('st_sr_md_edit_scope')
      );
      const contentArea = /** @type {HTMLTextAreaElement | null} */ (
        queryPanelEl('st_sr_md_edit_content')
      );
      const feedbackEl = queryPanelEl('st_sr_md_edit_feedback');
      const statusEl = queryPanelEl('st_sr_md_status');

      const docId = editingDocState.docId;
      const nextName = nameInput?.value?.trim() || '';
      const rawScopeChoice = scopeSelect ? scopeSelect.value : '';
      const nextRawText = contentArea?.value ?? '';

      const isExplicitValidScope =
        rawScopeChoice === 'character' ||
        rawScopeChoice === 'chat' ||
        rawScopeChoice === 'global';

      // v1.6.2 §2.3：待重绑文档必须由用户显式选择有效绑定范围，禁止仅改标题即自动认领
      if (editingDocState.needsRebind && !isExplicitValidScope) {
        const msg = '请先显式选择绑定范围（当前角色 / 当前聊天 / 全局）后再保存重绑。';
        if (feedbackEl) feedbackEl.textContent = msg;
        notifyToast('warning', msg);
        return;
      }

      /** @type {{ name?: string; rawText: string; scope?: 'chat' | 'character' | 'global'; charScopeKey?: string; charScopeKeys?: string[]; rebindToCurrent?: boolean }} */
      const patch = {
        name: nextName || undefined,
        rawText: nextRawText,
      };
      if (isExplicitValidScope) {
        patch.scope = rawScopeChoice;
        if (rawScopeChoice === 'character' && selectedMdEditCharKeys.size > 0) {
          const editKeys = Array.from(selectedMdEditCharKeys);
          patch.charScopeKey = editKeys[0];
          patch.charScopeKeys = editKeys;
        }
        // 仅当文档为待重绑且用户明确选择并点击保存，或原本归属其他作用域/显式切换作用域时绑定至当前会话/角色
        patch.rebindToCurrent =
          editingDocState.needsRebind ||
          editingDocState.isOutOfScope ||
          rawScopeChoice !== editingDocState.originalScope;
      }

      editorSaveBtn.disabled = true;
      if (feedbackEl) feedbackEl.textContent = '正在校验并保存修改...';

      try {
        const res = await updatePersistedMarkdownDoc(docId, patch, getHostContext);
        if (!res.ok) {
          if (feedbackEl) feedbackEl.textContent = res.userMessage;
          if (res.reason === 'credential_content_rejected') {
            notifyToast('warning', res.userMessage);
          }
          editorSaveBtn.disabled = false;
          return;
        }
        closeMarkdownDocEditorUI();
        renderMarkdownDocsListUI();
        const oversizedHint = res.oversizedChunkHint || '';
        if (statusEl) {
          const baseText = `已保存修改「${res.meta.name}」（版本 ${res.meta.version} · ${res.meta.chunkCount} 条词条）。`;
          statusEl.textContent = oversizedHint ? `${baseText}${oversizedHint}` : baseText;
        }
        if (oversizedHint) {
          notifyToast('info', oversizedHint);
        }
      } catch {
        if (feedbackEl) feedbackEl.textContent = '保存修改时发生持久化错误。';
        editorSaveBtn.disabled = false;
      }
    });
  }

  // 4. 检索与注入参数
  bindValue('st_sr_strategy', (d, _ch, v) => {
    d.strategy = v;
  });

  bindValue(
    'st_sr_retrieval_input_mode',
    (d, _ch, v) => {
      d.retrieval.retrievalInputMode = v === 'full' ? 'full' : 'index';
    },
    { reason: 'change_retrieval_input_mode' },
  );

  bindValue(
    'st_sr_injection_mode',
    (d, _ch, v) => {
      d.retrieval.injectionMode = v === 'native_trigger' ? 'native_trigger' : 'cache_first';
    },
    { reason: 'change_injection_mode' },
  );

  const injectionModeEl = queryPanelEl('st_sr_injection_mode');
  if (injectionModeEl) {
    injectionModeEl.addEventListener('change', () => {
      void renderLorebookChecklistUI({ forceHostRefresh: false });
    });
  }

  bindCheckbox(
    'st_sr_enable_summary',
    (d, _ch, v) => {
      d.retrieval.enableSummary = v;
      if (isBuiltinSystemPrompt(d.retrieval.systemPrompt)) {
        d.retrieval.systemPrompt = getDefaultSystemPromptForSummaryMode(v);
      }
    },
    { reason: 'toggle_enable_summary' },
  );

  bindValue('st_sr_history_floors', (d, _ch, v) => {
    d.retrieval.historyFloors = Number(v);
  });

  bindValue('st_sr_max_entries', (d, _ch, v) => {
    d.retrieval.maxEntries = Number(v);
  });

  bindValue(
    'st_sr_main_inject_budget',
    (d, _ch, v) => {
      d.retrieval.mainInjectBudget = Number(v);
    },
    { reason: 'change_main_budget' },
  );

  bindValue(
    'st_sr_inject_depth',
    (d, _ch, v) => {
      d.retrieval.injectDepth = Number(v);
    },
    { reason: 'change_inject_depth' },
  );

  bindValue(
    'st_sr_inject_role',
    (d, _ch, v) => {
      d.retrieval.injectRole = v === 'user' ? 'user' : 'system';
    },
    { reason: 'change_inject_role' },
  );

  const retGotoPromptsBtn = queryPanelEl('st_sr_ret_goto_prompts_btn');
  if (retGotoPromptsBtn) {
    retGotoPromptsBtn.addEventListener('click', () => {
      openWorkspace('prompts', { promptSuite: 'retrieval' });
    });
  }

  // 5. 日志中心（透视镜 / 脱敏预览 / 报错日志）与离线 Mock
  const clearDbgBtn = queryPanelEl('st_sr_dbg_clear_btn');
  if (clearDbgBtn) {
    clearDbgBtn.addEventListener('click', () => {
      clearMemoryDebugPreview({ resetLogs: false });
    });
  }

  const logsTabsEl = queryPanelEl('st_sr_logs_tabs');
  if (logsTabsEl) {
    logsTabsEl.addEventListener('click', (ev) => {
      const btn = /** @type {HTMLElement | null} */ (ev.target)?.closest?.('.st-sr-logs-tab');
      if (!btn) return;
      const tab = btn.getAttribute('data-logs-tab');
      if (tab === 'inspector' || tab === 'preview' || tab === 'errors') {
        setLogsSubTab(tab);
      }
    });
  }

  const logsFilterBar = queryPanelEl('st_sr_logs_filter_bar');
  if (logsFilterBar) {
    logsFilterBar.addEventListener('click', (ev) => {
      const btn = /** @type {HTMLElement | null} */ (ev.target)?.closest?.('[data-logs-filter]');
      if (!btn) return;
      const nextFilter = btn.getAttribute('data-logs-filter') === 'errors' ? 'errors' : 'all';
      activeLogsFilter = nextFilter;
      for (const fBtn of logsFilterBar.querySelectorAll('[data-logs-filter]')) {
        fBtn.classList.toggle('is-active', fBtn.getAttribute('data-logs-filter') === activeLogsFilter);
      }
      renderSanitizedDebugPanel(getDebugStateSnapshot());
    });
  }

  const logsCopyBtn = queryPanelEl('st_sr_logs_copy_btn');
  if (logsCopyBtn) {
    logsCopyBtn.addEventListener('click', async () => {
      const fbEl = queryPanelEl('st_sr_logs_feedback');
      const snap = getDebugStateSnapshot();
      const allLogs = Array.isArray(snap.recentLogs) ? snap.recentLogs : [];
      const list =
        activeLogsFilter === 'errors'
          ? allLogs.filter(
              (item) =>
                item.level === 'ERROR' ||
                item.status === 'error' ||
                item.status === 'timeout' ||
                (typeof item.httpStatus === 'number' && item.httpStatus >= 400),
            )
          : allLogs;
      if (list.length === 0) {
        if (fbEl) fbEl.textContent = '当前筛选条件下没有可复制的日志。';
        return;
      }
      const text = list
        .map(
          (item) =>
            `[${item.timestamp || '--:--:--'}] [${item.level || 'INFO'}] #${item.seq ?? 0} ${formatSanitizedTimelineLogText(item)} (${item.elapsedMs ?? item.latencyMs ?? 0}ms)`,
        )
        .join('\n');
      const ok = await copyTextWithFallback(text);
      if (fbEl) {
        fbEl.textContent = ok
          ? `已复制 ${list.length} 条脱敏日志到剪贴板（0 密钥 / 0 聊天正文）。`
          : '当前环境剪贴板受限，请手动选择日志文本复制。';
      }
    });
  }

  const logsClearBtn = queryPanelEl('st_sr_logs_clear_btn');
  if (logsClearBtn) {
    logsClearBtn.addEventListener('click', () => {
      clearSanitizedTimelineLogs();
      const fbEl = queryPanelEl('st_sr_logs_feedback');
      if (fbEl) fbEl.textContent = '已清空全部脱敏时序与报错日志。';
    });
  }

  // 5B. R5 #4：本会话档案一键备份 / 还原（memoryBook + liveState/AR，0 API Key，串行队列原子写入）
  const memArchBackupBtn = queryPanelEl('st_sr_mem_archive_backup_btn');
  const memArchRestoreBtn = queryPanelEl('st_sr_mem_archive_restore_btn');
  const memArchFeedback = queryPanelEl('st_sr_mem_archive_feedback');
  const memArchRestoreBox = queryPanelEl('st_sr_mem_archive_restore_box');
  const memArchRestoreFile = /** @type {HTMLInputElement | null} */ (
    queryPanelEl('st_sr_mem_archive_restore_file')
  );
  const memArchRestoreTa = /** @type {HTMLTextAreaElement | null} */ (
    queryPanelEl('st_sr_mem_archive_restore_textarea')
  );
  const memArchRestorePreview = queryPanelEl('st_sr_mem_archive_restore_preview');
  const memArchRestoreCheckBtn = queryPanelEl('st_sr_mem_archive_restore_check_btn');
  const memArchRestoreConfirmBtn = queryPanelEl('st_sr_mem_archive_restore_confirm_btn');
  const memArchRestoreCancelBtn = queryPanelEl('st_sr_mem_archive_restore_cancel_btn');
  let pendingSessionArchiveJson = '';

  const resetSessionArchiveRestoreState = () => {
    pendingSessionArchiveJson = '';
    if (memArchRestorePreview) {
      memArchRestorePreview.textContent = '';
      memArchRestorePreview.hidden = true;
    }
    if (memArchRestoreConfirmBtn) memArchRestoreConfirmBtn.hidden = true;
  };

  if (memArchBackupBtn) {
    memArchBackupBtn.addEventListener('click', async () => {
      if (memArchFeedback) memArchFeedback.textContent = '正在打包本局档案...';
      const res = await exportCurrentSessionArchiveBundle(getHostContext());
      if (!res.ok || !res.jsonText) {
        if (memArchFeedback) memArchFeedback.textContent = res.userMessage || '导出本局档案失败。';
        return;
      }
      const mode = await downloadMemoryBooksJsonFile(
        res.jsonText,
        res.filename || 'ST-SmartRetriever-archive.json',
      );
      if (memArchFeedback) {
        memArchFeedback.textContent =
          mode === 'clipboard'
            ? `当前环境下载受限，已将本局档案 JSON 复制到剪贴板（${res.stats?.summaryCount ?? 0} 条纪要 · ${res.stats?.entityCount ?? 0} 张实体卡 · ${res.stats?.arCount ?? 0} 条 AR，0 密钥）。`
            : mode === 'failed'
              ? '当前环境下载与剪贴板均受限，请在桌面端或允许存储权限后重试。'
              : res.userMessage;
      }
    });
  }

  if (memArchRestoreBtn && memArchRestoreBox) {
    memArchRestoreBtn.addEventListener('click', () => {
      const nextHidden = !memArchRestoreBox.hidden;
      memArchRestoreBox.hidden = nextHidden;
      resetSessionArchiveRestoreState();
      if (!nextHidden && memArchRestoreTa) {
        memArchRestoreTa.value = '';
      }
    });
  }

  const runSessionArchivePreviewCheck = (/** @type {string} */ rawText) => {
    const trimmed = String(rawText || '').trim();
    resetSessionArchiveRestoreState();
    if (!trimmed) {
      if (memArchFeedback) memArchFeedback.textContent = '请先选择 .json 文件或粘贴本局档案 JSON。';
      return;
    }
    const checked = validateSessionArchiveBundleJson(trimmed);
    if (!checked.ok || !checked.parsed) {
      if (memArchFeedback) memArchFeedback.textContent = checked.userMessage;
      return;
    }
    pendingSessionArchiveJson = trimmed;
    if (memArchRestorePreview) {
      memArchRestorePreview.textContent = `校验通过（schemaVersion v${checked.parsed.schemaVersion} · 来源「${checked.parsed.sourceBookName}」）：含 ${checked.parsed.summaryCount} 条纪要、${checked.parsed.entityCount} 张实体卡、${checked.parsed.arCount} 条 AR 存档。点击「确认覆盖还原」将原子覆盖当前会话独立 IndexedDB 档案。`;
      memArchRestorePreview.hidden = false;
    }
    if (memArchRestoreConfirmBtn) memArchRestoreConfirmBtn.hidden = false;
    if (memArchFeedback) memArchFeedback.textContent = '请确认上方还原摘要后点击「确认覆盖还原」。';
  };

  if (memArchRestoreFile) {
    memArchRestoreFile.addEventListener('change', async () => {
      const file = memArchRestoreFile.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        if (memArchRestoreTa) memArchRestoreTa.value = text;
        runSessionArchivePreviewCheck(text);
      } catch {
        if (memArchFeedback) memArchFeedback.textContent = '读取档案文件失败，请尝试直接粘贴 JSON 文本。';
      } finally {
        memArchRestoreFile.value = '';
      }
    });
  }

  if (memArchRestoreCheckBtn) {
    memArchRestoreCheckBtn.addEventListener('click', () => {
      runSessionArchivePreviewCheck(memArchRestoreTa?.value || '');
    });
  }

  if (memArchRestoreConfirmBtn) {
    memArchRestoreConfirmBtn.addEventListener('click', async () => {
      const raw = pendingSessionArchiveJson || memArchRestoreTa?.value || '';
      if (!raw.trim()) return;
      if (memArchFeedback) memArchFeedback.textContent = '正在通过串行队列原子还原当前会话档案...';
      const res = await importCurrentSessionArchiveBundle(getHostContext, raw);
      if (memArchFeedback) memArchFeedback.textContent = res.userMessage;
      if (res.ok) {
        resetSessionArchiveRestoreState();
        if (memArchRestoreTa) memArchRestoreTa.value = '';
        if (memArchRestoreBox) memArchRestoreBox.hidden = true;
        await renderMemoryManagementUI();
        void renderMemoryBooksUI();
        syncWorkspaceSummaryAndBadges();
      }
    });
  }

  if (memArchRestoreCancelBtn) {
    memArchRestoreCancelBtn.addEventListener('click', () => {
      resetSessionArchiveRestoreState();
      if (memArchRestoreTa) memArchRestoreTa.value = '';
      if (memArchRestoreBox) memArchRestoreBox.hidden = true;
    });
  }

  bindCheckbox(
    'st_sr_mock_enabled',
    (d, _ch, v) => {
      d.stage1Mock.enabled = v;
    },
    { reason: 'toggle_mock_mode' },
  );

  bindValue(
    'st_sr_mock_scenario',
    (d, _ch, v) => {
      d.stage1Mock.scenario = v;
    },
    { reason: 'change_mock_scenario' },
  );

  bindValue(
    'st_sr_mock_read_delay',
    (d, _ch, v) => {
      d.stage1Mock.readDelayMs = Number(v);
    },
    { bumpVersion: false },
  );

  bindValue(
    'st_sr_mock_delay',
    (d, _ch, v) => {
      d.stage1Mock.delayMs = Number(v);
    },
    { bumpVersion: false },
  );

  // 3C. 前尘记忆管理（手动区间纪要）交互绑定 (v2.0 Batch 1A §2.3.2)
  bindCheckbox(
    'st_sr_memory_enabled',
    (d, _ch, checked) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.enabled = checked;
    },
    { bumpVersion: true, reason: 'memory_enabled_toggled' },
  );

  bindValue(
    'st_sr_mem_recent_window',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.recentWindowFloors = Math.max(0, Math.min(100, Math.floor(Number(v) || 0)));
    },
    { bumpVersion: true, reason: 'memory_recent_window_changed' },
  );

  bindValue(
    'st_sr_lorebook_budget_cap',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.lorebookBudgetCap = Math.max(
        100,
        Math.min(100000, Math.floor(Number(v) || 2500)),
      );
    },
    { bumpVersion: true, reason: 'lorebook_budget_cap_changed' },
  );

  bindValue(
    'st_sr_memory_budget_cap',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.memoryBudgetCap = Math.max(
        100,
        Math.min(100000, Math.floor(Number(v) || 1500)),
      );
    },
    { bumpVersion: true, reason: 'memory_budget_cap_changed' },
  );

  bindValue(
    'st_sr_mem_max_recent',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.maxRecentSummaries = Math.max(0, Math.min(3, Math.floor(Number(v) || 0)));
    },
    { bumpVersion: true, reason: 'memory_max_recent_changed' },
  );

  bindValue(
    'st_sr_mem_max_ondemand',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.maxOnDemandSummaries = Math.max(0, Math.min(3, Math.floor(Number(v) || 0)));
    },
    { bumpVersion: true, reason: 'memory_max_ondemand_changed' },
  );

  bindValue(
    'st_sr_mem_max_entities',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.maxOnDemandEntities = Math.max(0, Math.min(4, Math.floor(Number(v) || 0)));
    },
    { bumpVersion: true, reason: 'memory_max_entities_changed' },
  );

  // v2.0 Batch 2: 高频实时状态表触发时机 & 低频自动整理触发时机
  const bindRadioGroup = (groupName, setter, reason) => {
    const radios = queryPanelAll(`input[type="radio"][name="${groupName}"]`);
    for (const radio of radios) {
      const r = /** @type {HTMLInputElement} */ (radio);
      r.addEventListener('change', () => {
        if (!r.checked) return;
        mutateConfig(getHostContext, (d) => {
          if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
            d.memoryConfig = {};
          }
          setter(d, r.value);
        }, { bumpVersion: true, reason });
        syncWorkspaceSummaryAndBadges();
      });
    }
  };

  bindRadioGroup(
    'st_sr_ls_trigger_mode',
    (d, v) => {
      d.memoryConfig.liveStateTriggerMode =
        v === 'before_send' || v === 'after_reply' ? v : 'off';
    },
    'live_state_trigger_mode_changed',
  );

  bindRadioGroup(
    'st_sr_mem_auto_trigger_mode',
    (d, v) => {
      d.memoryConfig.autoMemoryTriggerMode =
        v === 'before_send' || v === 'after_reply' ? v : 'off';
    },
    'auto_memory_trigger_mode_changed',
  );

  bindValue(
    'st_sr_ls_before_timeout',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      const sec = Math.max(3, Math.min(15, Number(v) || 7));
      d.memoryConfig.beforeSendTimeoutMs = Math.round(sec * 1000);
    },
    { bumpVersion: true, reason: 'live_state_before_timeout_changed' },
  );

  bindValue(
    'st_sr_ls_after_debounce',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      const sec = Math.max(2, Math.min(15, Number(v) || 3.5));
      d.memoryConfig.afterReplyDebounceMs = Math.round(sec * 1000);
    },
    { bumpVersion: true, reason: 'live_state_after_debounce_changed' },
  );

  bindValue(
    'st_sr_mem_auto_every_n',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.autoSummarizeEveryNTurns = Math.max(3, Math.min(20, Math.floor(Number(v) || 6)));
    },
    { bumpVersion: true, reason: 'auto_summarize_every_n_changed' },
  );

  bindValue(
    'st_sr_mem_auto_min_chars',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.autoSummarizeMinChars = Math.max(100, Math.min(5000, Math.floor(Number(v) || 600)));
    },
    { bumpVersion: true, reason: 'auto_summarize_min_chars_changed' },
  );

  bindValue(
    'st_sr_mem_auto_batch_floors',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.autoMemoryBatchMaxFloors = Math.max(4, Math.min(8, Math.floor(Number(v) || 6)));
    },
    { bumpVersion: true, reason: 'auto_memory_batch_floors_changed' },
  );

  bindValue(
    'st_sr_quest_max_main',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.questMaxMain = Math.max(1, Math.min(20, Math.floor(Number(v) || 3)));
    },
    { bumpVersion: true, reason: 'quest_max_main_changed' },
  );

  bindValue(
    'st_sr_quest_max_side',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      const n = Number(v);
      d.memoryConfig.questMaxSide = Number.isFinite(n) ? Math.max(0, Math.min(50, Math.floor(n))) : 6;
    },
    { bumpVersion: true, reason: 'quest_max_side_changed' },
  );

  bindValue(
    'st_sr_archive_every_n',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      const n = Number(v);
      d.memoryConfig.archiveRecordEveryNTurns = Number.isFinite(n)
        ? Math.max(0, Math.min(20, Math.floor(n)))
        : 1;
    },
    { bumpVersion: true, reason: 'archive_record_freq_changed' },
  );

  bindValue(
    'st_sr_custom_sanitize_regex',
    (d, _ch, v) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.customSanitizeRegex = typeof v === 'string' ? v.slice(0, 2000) : '';
    },
    { bumpVersion: true, reason: 'custom_sanitize_regex_changed' },
  );

  bindValue(
    'st_sr_mem_enable_factions',
    (d, ch) => {
      if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
        d.memoryConfig = {};
      }
      d.memoryConfig.enableFactionCards = Boolean(ch);
    },
    { bumpVersion: true, reason: 'enable_faction_cards_toggled' },
  );

  bindMemoryManagementControls();
  bindMemoryBookLibraryControls();
  bindRedactedConfigTransferControls();
  bindWorkspaceShellControls();
}

/** @type {import('./modules/memoryManager.js').MemorySummaryRecord | null} */
let activeMemoryDraft = null;
/** @type {'all' | 'summary' | 'character' | 'quest' | 'faction'} */
let activeMemoryFilter = 'all';
let memoryOpInProgress = false;
let memoryRenderGen = 0;
/** @type {AbortController | null} */
let memoryExtractAbortController = null;
let memoryExtractToken = 0;
/** @type {Array<Record<string, any>>} */
let managedMemoryBooksCache = [];
let selectedMemoryBookSpaceId = '';
/** @type {'all' | 'summary' | 'character' | 'quest' | 'faction'} */
let memoryBookEntryFilter = 'all';
let memoryBookRoleFilter = 'all';
let memoryBookSearchQuery = '';
let memoryBookDeleteConfirmSpaceId = '';
let memoryBooksRenderGen = 0;

/**
 * 展示或隐藏「前尘记忆管理」区块的脱敏异常片段折叠详情（默认折叠，最多 500 字）
 * @param {string} [snippetText]
 */
function setMemoryErrorSnippetUI(snippetText = '') {
  const detailsEl = /** @type {HTMLDetailsElement | null} */ (queryPanelEl('st_sr_mem_error_details'));
  const preEl = queryPanelEl('st_sr_mem_error_snippet');
  if (!detailsEl || !preEl) return;
  const clean = typeof snippetText === 'string' ? snippetText.trim() : '';
  if (!clean) {
    preEl.textContent = '';
    detailsEl.open = false;
    detailsEl.hidden = true;
    return;
  }
  preEl.textContent = clean;
  detailsEl.open = false;
  detailsEl.hidden = false;
}

/**
 * 渲染单类实体提案卡片组（人物动态卡 / 任务与约定卡，支持勾选、操作/状态徽章与直接手改正文，纯 DOM 零 innerHTML）
 * @param {HTMLDetailsElement | null} detailsEl
 * @param {HTMLElement | null} summaryEl
 * @param {HTMLElement | null} listEl
 * @param {Array<Record<string, any>>} items
 * @param {'character' | 'quest'} kind
 * @param {boolean} readOnly
 */
function renderEntityProposalGroupUI(detailsEl, summaryEl, listEl, items, kind, readOnly) {
  if (!detailsEl || !summaryEl || !listEl) return;
  listEl.replaceChildren();
  const emptyTitle =
    kind === 'character'
      ? '角色动态卡提案（0）'
      : kind === 'faction'
        ? '势力局势卡提案（0）'
        : '任务与约定卡提案（0）';
  if (!Array.isArray(items) || items.length === 0) {
    detailsEl.open = false;
    detailsEl.hidden = true;
    summaryEl.textContent = emptyTitle;
    return;
  }

  const warnCount = items.filter((i) => i.hasUnverifiedQuotes).length;
  const baseLabel =
    kind === 'character'
      ? '角色动态卡提案'
      : kind === 'faction'
        ? '势力局势卡提案'
        : '任务与约定卡提案';
  summaryEl.textContent =
    warnCount > 0
      ? `${baseLabel}（${items.length} · 含 ${warnCount} 条待核实原话）`
      : `${baseLabel}（${items.length}）`;
  detailsEl.hidden = false;
  detailsEl.open = true;

  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'st-sr-mem-proposal-card';
    card.dataset.entityId = String(item.entityId || '');
    card.dataset.entityKind = kind;

    const head = document.createElement('div');
    head.className = 'st-sr-mem-proposal-head';

    const checkLabel = document.createElement('label');
    checkLabel.className = 'st-sr-mem-proposal-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = item.selected !== false;
    cb.disabled = readOnly;
    cb.addEventListener('change', () => {
      item.selected = cb.checked;
    });
    const titleSpan = document.createElement('span');
    titleSpan.textContent = String(item.title || item.name || '实体卡片');
    checkLabel.appendChild(cb);
    checkLabel.appendChild(titleSpan);
    head.appendChild(checkLabel);

    const actionBadge = document.createElement('span');
    actionBadge.className = 'st-sr-mem-badge';
    actionBadge.textContent = item.action === 'update' ? '增量更新' : '新建';
    head.appendChild(actionBadge);

    const typeBadge = document.createElement('span');
    typeBadge.className = `st-sr-mem-badge ${kind === 'character' ? 'is-character' : kind === 'faction' ? 'is-faction' : 'is-quest'}`;
    if (kind === 'character') {
      typeBadge.textContent = item.sourceOrigin === 'lorebook' ? '卷宗已有' : '新NPC';
    } else if (kind === 'faction') {
      typeBadge.textContent = '势力';
    } else {
      typeBadge.textContent =
        item.questStatus === 'completed'
          ? '已完成'
          : item.questStatus === 'failed'
            ? '已失效'
            : '进行中';
    }
    head.appendChild(typeBadge);

    if (item.hasUnverifiedQuotes) {
      const warnBadge = document.createElement('span');
      warnBadge.className = 'st-sr-mem-badge is-warn';
      warnBadge.textContent = '待核实原话';
      head.appendChild(warnBadge);
    }

    if (item.userEditedConflict) {
      const lockBadge = document.createElement('span');
      lockBadge.className = 'st-sr-mem-badge is-warn';
      lockBadge.textContent = '已手改保护';
      head.appendChild(lockBadge);
    }

    const area = document.createElement('textarea');
    area.className = 'text_pole st-sr-textarea st-sr-mem-card-textarea';
    area.rows = kind === 'character' ? 5 : 4;
    area.readOnly = readOnly;
    area.value = typeof item.editedContent === 'string' ? item.editedContent : String(item.content || '');
    area.addEventListener('input', () => {
      item.editedContent = area.value;
    });

    card.appendChild(head);
    card.appendChild(area);
    listEl.appendChild(card);
  }
}

/**
 * 渲染设置面板「前尘记忆管理（手动区间纪要与实体卡）」区块 (v2.0 Batch 1B §2.4.3)
 * - 纯 DOM 渲染，零 innerHTML，360px 移动端零横向溢出
 * - 按 draftBatchId 精准识别新草稿与在编草稿：新草稿必然回填纪要与实体提案，后续重渲染不清空用户手改内容
 * @param {{ preserveInputs?: boolean; forceFillDraft?: boolean }} [opts]
 */
async function renderMemoryManagementUI(opts = {}) {
  if (!mountedPanelRoot) return;
  const gen = ++memoryRenderGen;

  const unavailableHint = queryPanelEl('st_sr_mem_unavailable_hint');
  const workspaceEl = queryPanelEl('st_sr_mem_workspace');
  const warnBox = queryPanelEl('st_sr_mem_warning');
  const warnText = queryPanelEl('st_sr_mem_warning_text');
  const confirmBindBtn = queryPanelEl('st_sr_mem_confirm_bind_btn');
  const spaceIdEl = queryPanelEl('st_sr_mem_space_id');
  const bookNameEl = queryPanelEl('st_sr_mem_book_name');
  const rangesEl = queryPanelEl('st_sr_mem_confirmed_ranges');
  const watermarkEl = queryPanelEl('st_sr_mem_watermark');
  const startInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_mem_start_floor'));
  const endInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_mem_end_floor'));
  const draftBox = queryPanelEl('st_sr_mem_draft_box');
  const draftTitleInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_mem_draft_title'));
  const draftContentArea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_mem_draft_content'));
  const charsDetails = /** @type {HTMLDetailsElement | null} */ (queryPanelEl('st_sr_mem_draft_chars_details'));
  const charsSummary = queryPanelEl('st_sr_mem_draft_chars_summary');
  const charsList = queryPanelEl('st_sr_mem_draft_chars_list');
  const questsDetails = /** @type {HTMLDetailsElement | null} */ (queryPanelEl('st_sr_mem_draft_quests_details'));
  const questsSummary = queryPanelEl('st_sr_mem_draft_quests_summary');
  const questsList = queryPanelEl('st_sr_mem_draft_quests_list');
  const factionsDetails = /** @type {HTMLDetailsElement | null} */ (queryPanelEl('st_sr_mem_draft_factions_details'));
  const factionsSummary = queryPanelEl('st_sr_mem_draft_factions_summary');
  const factionsList = queryPanelEl('st_sr_mem_draft_factions_list');
  const commitBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_commit_btn'));
  const retryBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_retry_btn'));
  const filterBar = queryPanelEl('st_sr_mem_filter_bar');
  const entriesList = queryPanelEl('st_sr_mem_entries_list');

  const info = await inspectCurrentMemorySpaceForUI(getHostContext());
  if (gen !== memoryRenderGen || !mountedPanelRoot) return;
  latestMemoryUiInfo = info;

  if (!info.available || !info.space) {
    if (unavailableHint) {
      unavailableHint.textContent = info.reason || '当前会话暂不可用前尘记忆管理。';
      unavailableHint.hidden = false;
    }
    if (workspaceEl) workspaceEl.hidden = true;
    if (draftBox) {
      draftBox.hidden = true;
      delete draftBox.dataset.draftBatchId;
    }
    syncWorkspaceSummaryAndBadges();
    return;
  }

  if (unavailableHint) unavailableHint.hidden = true;
  if (workspaceEl) workspaceEl.hidden = false;

  const space = info.space;

  // 警告横幅：宿主原生绑定冲突 或 改名/复制/导入待确认
  if (warnBox && warnText && confirmBindBtn) {
    if (space.bindingStatus === 'needs_confirm') {
      warnText.textContent =
        space.bindingConflictReason || '当前记忆空间归属待确认，已暂停自动写入。';
      confirmBindBtn.hidden = false;
      warnBox.hidden = false;
    } else if (info.nativeBindConflict) {
      warnText.textContent = `专属记忆书「${space.bookName}」已被宿主原生绑定（${info.nativeBindConflictLabel}），已暂停插件重复注入，建议先在酒馆解绑。`;
      confirmBindBtn.hidden = true;
      warnBox.hidden = false;
    } else {
      warnBox.hidden = true;
      confirmBindBtn.hidden = true;
    }
  }

  if (spaceIdEl) spaceIdEl.textContent = space.spaceId;
  if (bookNameEl) bookNameEl.textContent = space.bookName || '-';
  if (rangesEl) rangesEl.textContent = formatConfirmedRangesLabel(space.confirmedRanges);
  if (watermarkEl) {
    watermarkEl.textContent = `第 ${space.lastSummarizedFloor} 楼 / 共 ${info.totalVisibleFloors} 可见楼层`;
  }

  // 智能预填未整理空档（不覆盖用户手动输入值）
  if (!opts.preserveInputs && startInput && endInput) {
    if (info.suggestedRange) {
      if (!startInput.dataset.userEdited) {
        startInput.value = String(info.suggestedRange.startFloor);
      }
      if (!endInput.dataset.userEdited) {
        endInput.value = String(info.suggestedRange.endFloor);
      }
    } else if (info.totalVisibleFloors > 0) {
      if (!startInput.dataset.userEdited) startInput.value = '1';
      if (!endInput.dataset.userEdited) endInput.value = String(info.totalVisibleFloors);
    }
  }

  // 待核对/同步失败提案 或 预览草稿展示（含角色动态卡与任务卡多卡片提案）
  const activePending = space.pendingBatch;
  const shownDraft = activePending || activeMemoryDraft;
  if (draftBox && draftTitleInput && draftContentArea && commitBtn && retryBtn) {
    if (shownDraft) {
      const draftKey = String(shownDraft.batchId || shownDraft.entryId || '');
      const isNewDraft = !draftKey || draftBox.dataset.draftBatchId !== draftKey;
      const isRetryPending = Boolean(
        activePending &&
          (activePending.status === 'sync_failed' ||
            activePending.status === 'deferred_foreground_busy' ||
            activePending.status === 'pending_commit'),
      );
      draftBox.hidden = false;
      if (opts.forceFillDraft || isNewDraft || !opts.preserveInputs) {
        draftTitleInput.value = shownDraft.title || '';
        draftContentArea.value = shownDraft.noNewFacts
          ? '（本区间经核查无新增剧情事实，确认后将推进区间记录）'
          : shownDraft.content || '';
        if (draftKey) {
          draftBox.dataset.draftBatchId = draftKey;
        }
        const proposalSource = isRetryPending
          ? Array.isArray(shownDraft.batchEntities)
            ? shownDraft.batchEntities
            : []
          : Array.isArray(shownDraft.entityProposals)
            ? shownDraft.entityProposals
            : [];
        const charItems = proposalSource.filter((x) => x && x.kind === 'character');
        const questItems = proposalSource.filter((x) => x && x.kind === 'quest');
        const factionItems = proposalSource.filter((x) => x && x.kind === 'faction');
        renderEntityProposalGroupUI(charsDetails, charsSummary, charsList, charItems, 'character', isRetryPending);
        renderEntityProposalGroupUI(questsDetails, questsSummary, questsList, questItems, 'quest', isRetryPending);
        renderEntityProposalGroupUI(factionsDetails, factionsSummary, factionsList, factionItems, 'faction', isRetryPending);
      }
      draftContentArea.readOnly = Boolean(shownDraft.noNewFacts || isRetryPending);
      retryBtn.hidden = !isRetryPending;
      commitBtn.hidden = isRetryPending;
    } else {
      draftBox.hidden = true;
      delete draftBox.dataset.draftBatchId;
      draftTitleInput.value = '';
      draftContentArea.value = '';
      draftContentArea.readOnly = false;
      renderEntityProposalGroupUI(charsDetails, charsSummary, charsList, [], 'character', false);
      renderEntityProposalGroupUI(questsDetails, questsSummary, questsList, [], 'quest', false);
      renderEntityProposalGroupUI(factionsDetails, factionsSummary, factionsList, [], 'faction', false);
      retryBtn.hidden = true;
      commitBtn.hidden = false;
    }
  }

  // 同步筛选按钮高亮态
  if (filterBar) {
    const btns = filterBar.querySelectorAll('.st-sr-mem-filter-btn');
    for (const btn of btns) {
      const fVal = btn.getAttribute('data-mem-filter') || 'all';
      btn.classList.toggle('is-active', fVal === activeMemoryFilter);
    }
  }

  // 已落盘前尘卡片浏览区（纪要 + 角色动态卡 + 任务与约定卡，按筛选器过滤，支持单条停用/启用）
  if (entriesList) {
    entriesList.replaceChildren();
    const summaryCards = (space.entries || [])
      .filter((e) => !e.noNewFacts)
      .map((e) => ({ ...e, _cardKind: /** @type {const} */ ('summary') }));
    const entityCards = (space.entities || []).map((e) => ({
      ...e,
      _cardKind: /** @type {'character' | 'quest' | 'faction'} */ (
        e.kind === 'quest' ? 'quest' : e.kind === 'faction' ? 'faction' : 'character'
      ),
    }));
    const allCards = [...summaryCards, ...entityCards];
    const invalidatedCount = allCards.filter(
      (c) => c.disableReason === 'source_invalidated' || c.status === 'source_invalidated',
    ).length;
    const purgeBtn = /** @type {HTMLButtonElement | null} */ (
      queryPanelEl('st_sr_mem_purge_invalidated_btn')
    );
    const purgeConfirmBar = queryPanelEl('st_sr_mem_purge_confirm_bar');
    const purgeConfirmText = queryPanelEl('st_sr_mem_purge_confirm_text');
    if (purgeBtn) {
      if (invalidatedCount > 0) {
        purgeBtn.disabled = false;
        purgeBtn.textContent = `清理已失效 (${invalidatedCount})`;
        purgeBtn.dataset.spaceId = space.spaceId;
        purgeBtn.dataset.count = String(invalidatedCount);
      } else {
        purgeBtn.disabled = true;
        purgeBtn.textContent = '无失效项';
        purgeBtn.dataset.spaceId = space.spaceId;
        purgeBtn.dataset.count = '0';
        if (purgeConfirmBar) purgeConfirmBar.hidden = true;
      }
    }
    if (purgeConfirmText && invalidatedCount > 0) {
      purgeConfirmText.textContent = `确认物理清理当前记忆空间中 ${invalidatedCount} 条「已失效隔离」条目？（仅删除独立 IndexedDB 中失效条目，保留所有生效中卡片）`;
    }

    const filteredCards =
      activeMemoryFilter === 'all'
        ? allCards
        : allCards.filter((c) => c._cardKind === activeMemoryFilter);

    const cardsFeedbackEl = queryPanelEl('st_sr_mem_cards_feedback');

    if (filteredCards.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'st-sr-hint';
      emptyEl.textContent =
        activeMemoryFilter === 'all' ? '（尚无已落盘前尘卡片）' : '（当前筛选分类下暂无卡片）';
      entriesList.appendChild(emptyEl);
    } else {
      for (const rec of filteredCards) {
        const item = document.createElement('div');
        item.className = 'st-sr-mem-entry-item';
        item.dataset.entryId = rec.entryId;
        item.dataset.cardKind = rec._cardKind;

        const head = document.createElement('div');
        head.className = 'st-sr-mem-entry-head';

        const titleWrap = document.createElement('span');
        titleWrap.className = 'st-sr-mem-entry-title';
        titleWrap.textContent = rec.title;

        const badge = document.createElement('span');
        badge.className = `st-sr-mem-badge ${
          rec._cardKind === 'character'
            ? 'is-character'
            : rec._cardKind === 'quest'
              ? 'is-quest'
              : rec._cardKind === 'faction'
                ? 'is-faction'
                : ''
        }`;
        if (rec._cardKind === 'character') {
          badge.textContent = /** @type {any} */ (rec).sourceOrigin === 'new_npc' ? '人物·新NPC' : '人物';
        } else if (rec._cardKind === 'quest') {
          const qs = /** @type {any} */ (rec).questStatus;
          badge.textContent =
            qs === 'completed'
              ? '任务·已完成'
              : qs === 'shelved'
                ? '任务·搁置中'
                : qs === 'failed'
                  ? '任务·已失效'
                  : '任务·进行中';
        } else if (rec._cardKind === 'faction') {
          badge.textContent = '势力';
        } else {
          badge.textContent = '纪要';
        }

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'menu_button st-sr-chip';
        const isInvalidated =
          rec.disableReason === 'source_invalidated' || rec.status === 'source_invalidated';
        const isUserDisabled = rec.disableReason === 'user_disabled';
        toggleBtn.textContent = isInvalidated
          ? '已失效隔离'
          : isUserDisabled
            ? '重新启用'
            : '手动停用';
        toggleBtn.disabled = isInvalidated;
        toggleBtn.addEventListener('click', async () => {
          await setMemoryEntryUserDisabled(getHostContext, rec.entryId, !isUserDisabled);
          await renderMemoryManagementUI({ preserveInputs: true });
        });

        head.appendChild(titleWrap);
        head.appendChild(badge);
        head.appendChild(toggleBtn);

        // v2.0.11 P1：已失效隔离 / 已手动停用条目提供单条物理删除 + 插件内轻量二次确认（0 原生弹窗确认）
        let inlineDeleteBar = /** @type {HTMLElement | null} */ (null);
        if (isInvalidated || isUserDisabled) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'menu_button st-sr-chip st-sr-chip-danger st-sr-mem-entry-delete-btn';
          delBtn.textContent = '删除';
          delBtn.dataset.entryId = rec.entryId;

          inlineDeleteBar = document.createElement('div');
          inlineDeleteBar.className = 'st-sr-inline-confirm-bar is-compact';
          inlineDeleteBar.hidden = true;

          const confirmTxt = document.createElement('span');
          confirmTxt.className = 'st-sr-inline-confirm-text';
          confirmTxt.textContent = `确认物理删除「${rec.title || rec.entryId}」？`;

          const confirmActions = document.createElement('div');
          confirmActions.className = 'st-sr-inline-confirm-actions';

          const confirmYesBtn = document.createElement('button');
          confirmYesBtn.type = 'button';
          confirmYesBtn.className = 'menu_button st-sr-chip st-sr-chip-danger st-sr-mem-entry-delete-confirm';
          confirmYesBtn.textContent = '确认删除';
          confirmYesBtn.addEventListener('click', async () => {
            confirmYesBtn.disabled = true;
            const res = await deleteManagedMemoryBookEntry(space.spaceId, rec.entryId);
            if (cardsFeedbackEl) {
              cardsFeedbackEl.textContent = res.ok
                ? `已物理删除条目「${rec.title || rec.entryId}」。`
                : res.userMessage || '删除失败，请重试。';
            }
            await renderMemoryManagementUI({ preserveInputs: true });
          });

          const confirmNoBtn = document.createElement('button');
          confirmNoBtn.type = 'button';
          confirmNoBtn.className = 'menu_button st-sr-chip';
          confirmNoBtn.textContent = '取消';
          confirmNoBtn.addEventListener('click', () => {
            if (inlineDeleteBar) inlineDeleteBar.hidden = true;
          });

          confirmActions.appendChild(confirmYesBtn);
          confirmActions.appendChild(confirmNoBtn);
          inlineDeleteBar.appendChild(confirmTxt);
          inlineDeleteBar.appendChild(confirmActions);

          delBtn.addEventListener('click', () => {
            if (inlineDeleteBar) inlineDeleteBar.hidden = !inlineDeleteBar.hidden;
          });
          head.appendChild(delBtn);
        }

        const metaEl = document.createElement('div');
        metaEl.className = 'st-sr-mem-entry-meta';
        const statusLabel = isInvalidated
          ? '来源楼层已变动 · 已隔离'
          : isUserDisabled
            ? '用户已停用（不复活）'
            : '生效中（绿灯按需/衔接）';
        const editLabel = rec.userEdited ? ' · 已手改保护' : '';
        const rangeLabel =
          rec._cardKind === 'summary'
            ? `区间 ${/** @type {any} */ (rec).startFloor}–${/** @type {any} */ (rec).endFloor} 层`
            : `更新至第 ${/** @type {any} */ (rec).lastEndFloor || 0} 楼`;
        metaEl.textContent = `${rangeLabel} · ${statusLabel}${editLabel}`;

        const previewEl = document.createElement('div');
        previewEl.className = 'st-sr-mem-entry-preview';
        const previewChars = Array.from(rec.content || '');
        previewEl.textContent =
          previewChars.length > 90
            ? `${previewChars.slice(0, 90).join('')}…`
            : rec.content || '';

        item.appendChild(head);
        if (inlineDeleteBar) item.appendChild(inlineDeleteBar);
        item.appendChild(metaEl);
        item.appendChild(previewEl);
        entriesList.appendChild(item);
      }
    }
  }
  void renderLiveStatePreviewUI(space);
  syncWorkspaceSummaryAndBadges();
}

/**
 * 渲染「实时状态 & 自动」子 Tab 中的 5 区块实时状态表预览与单条停用/手改微调控件 (v2.0 Batch 2)
 * @param {{ spaceId?: string } | null} [spaceOpt]
 */
async function renderLiveStatePreviewUI(spaceOpt = null) {
  if (!mountedPanelRoot) return;
  const floorBadge = queryPanelEl('st_sr_ls_checked_floor');
  const previewBox = queryPanelEl('st_sr_ls_preview_box');
  const itemsList = queryPanelEl('st_sr_ls_items_list');
  if (!floorBadge && !previewBox && !itemsList) return;

  const ctx = getHostContext();
  const spaceId =
    spaceOpt && typeof spaceOpt.spaceId === 'string' && spaceOpt.spaceId
      ? spaceOpt.spaceId
      : latestMemoryUiInfo?.space?.spaceId || '';

  if (!spaceId) {
    if (floorBadge) floorBadge.textContent = '已核对至第 0 楼';
    if (previewBox) {
      previewBox.replaceChildren();
      const hint = document.createElement('div');
      hint.className = 'st-sr-hint';
      hint.textContent = '（当前会话暂无可用记忆空间，无法加载实时状态表）';
      previewBox.appendChild(hint);
    }
    if (itemsList) itemsList.replaceChildren();
    return;
  }

  const record = await loadLiveStateForSpace(spaceId, ctx);
  if (!mountedPanelRoot || latestMemoryUiInfo?.space?.spaceId !== spaceId) return;

  const checkedFloor = Math.max(0, Number(record?.checkedFloor || 0));
  if (floorBadge) {
    floorBadge.textContent = `已核对至第 ${checkedFloor} 楼`;
  }

  const cur = record?.currentState || {
    timeAndPlace: '',
    protagonist: '',
    keyItems: [],
    activeQuests: [],
    situationFocus: '',
  };

  if (previewBox) {
    previewBox.replaceChildren();
    const hasAny =
      Boolean(describeLiveBlock(cur.timeAndPlace, 'timeAndPlace')) ||
      Boolean(describeLiveBlock(cur.protagonist, 'protagonist')) ||
      (Array.isArray(cur.keyItems) && cur.keyItems.length > 0) ||
      (Array.isArray(cur.activeQuests) && cur.activeQuests.length > 0) ||
      Boolean(cur.situationFocus);

    if (!hasAny) {
      const hint = document.createElement('div');
      hint.className = 'st-sr-hint';
      hint.textContent = '（尚无实时状态快照，开启下方自动触发或发送消息后更新）';
      previewBox.appendChild(hint);
    } else {
      const blocks = [
        { label: '时间地点', text: describeLiveBlock(cur.timeAndPlace, 'timeAndPlace') || '（待补充）' },
        { label: '主角状态', text: describeLiveBlock(cur.protagonist, 'protagonist') || '（待补充）' },
        {
          label: '关键物品归属',
          text:
            Array.isArray(cur.keyItems) && cur.keyItems.length > 0
              ? cur.keyItems
                  .map((it) => `${it.name}：${it.userDisabled ? '未知（已停用）' : it.holder || '未知'}${it.status ? `（${it.status}）` : ''}`)
                  .join('；')
              : '（暂无记录）',
        },
        {
          label: '进行中任务/约定',
          text:
            Array.isArray(cur.activeQuests) && cur.activeQuests.length > 0
              ? cur.activeQuests
                  .map((q) => `${q.title}${q.deadline ? `（期限：${q.deadline}）` : ''}${q.userDisabled ? ' [已停用]' : ''}`)
                  .join('；')
              : '（暂无进行中任务）',
        },
        { label: '当前局势焦点', text: cur.situationFocus || '（待补充）' },
      ];
      for (const blk of blocks) {
        const row = document.createElement('div');
        row.className = 'st-sr-ls-block-row';
        const lab = document.createElement('span');
        lab.className = 'st-sr-ls-block-label';
        lab.textContent = `${blk.label}：`;
        const val = document.createElement('span');
        val.className = 'st-sr-ls-block-value';
        val.textContent = blk.text;
        row.appendChild(lab);
        row.appendChild(val);
        previewBox.appendChild(row);
      }
    }
  }

  if (itemsList) {
    itemsList.replaceChildren();
    const keyItems = Array.isArray(cur.keyItems) ? cur.keyItems : [];
    const activeQuests = Array.isArray(cur.activeQuests) ? cur.activeQuests : [];
    if (keyItems.length === 0 && activeQuests.length === 0) {
      return;
    }

    for (const item of keyItems) {
      const row = document.createElement('div');
      row.className = 'st-sr-mem-entry-item';
      row.dataset.lsTargetId = item.itemId;

      const head = document.createElement('div');
      head.className = 'st-sr-mem-entry-head';

      const titleWrap = document.createElement('span');
      titleWrap.className = 'st-sr-mem-entry-title';
      titleWrap.textContent = `${item.name} · 持有者：${item.userDisabled ? '未知' : item.holder || '未知'}`;

      const badge = document.createElement('span');
      badge.className = 'st-sr-mem-badge';
      badge.textContent = item.userDisabled ? '已停用' : item.userEdited ? '已手改' : '物品';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'menu_button st-sr-chip';
      editBtn.textContent = '改持有者';
      editBtn.disabled = Boolean(item.userDisabled || item.needsReverify);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'menu_button st-sr-chip';
      // 聊天面板可以只停用一次交接。重新启用时必须操作原事件。
      const { eventId } = resolveMultiHopFactValue(record, item.itemId, 'holder');
      const toggleTarget = item.userDisabled && !record.disabledFactIds.includes(item.itemId) &&
        eventId && record.disabledFactIds.includes(eventId) ? eventId : item.itemId;
      toggleBtn.textContent = item.userDisabled ? '重新启用' : '手动停用';
      toggleBtn.addEventListener('click', async () => {
        if (latestMemoryUiInfo?.space?.spaceId !== spaceId) return;
        await setLiveStateFactDisabled(spaceId, toggleTarget, !item.userDisabled, ctx);
        await renderLiveStatePreviewUI({ spaceId });
      });

      const editWrap = document.createElement('div');
      editWrap.className = 'st-sr-action-row';
      editWrap.hidden = true;
      const holderInput = document.createElement('input');
      holderInput.type = 'text';
      holderInput.className = 'text_pole';
      holderInput.value = String(item.holder || '');
      holderInput.placeholder = '输入新持有者';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'menu_button st-sr-chip';
      saveBtn.textContent = '保存';
      saveBtn.addEventListener('click', async () => {
        if (latestMemoryUiInfo?.space?.spaceId !== spaceId) return;
        if (!isSafeHolderName(holderInput.value)) {
          notifyToast('warning', '请输入持有者名称，避免包含凭证');
          return;
        }
        await updateLiveStateOverrideManual(
          spaceId,
          item.itemId,
          { holder: holderInput.value.trim() || '未知' },
          ctx,
        );
        await renderLiveStatePreviewUI({ spaceId });
      });
      editWrap.appendChild(holderInput);
      editWrap.appendChild(saveBtn);

      editBtn.addEventListener('click', () => {
        editWrap.hidden = !editWrap.hidden;
      });

      head.appendChild(titleWrap);
      head.appendChild(badge);
      head.appendChild(editBtn);
      head.appendChild(toggleBtn);
      row.appendChild(head);
      row.appendChild(editWrap);
      itemsList.appendChild(row);
    }

    for (const q of activeQuests) {
      const row = document.createElement('div');
      row.className = 'st-sr-mem-entry-item';
      row.dataset.lsTargetId = q.entityId;

      const head = document.createElement('div');
      head.className = 'st-sr-mem-entry-head';

      const titleWrap = document.createElement('span');
      titleWrap.className = 'st-sr-mem-entry-title';
      titleWrap.textContent = `${q.title}${q.deadline ? `（${q.deadline}）` : ''}`;

      const badge = document.createElement('span');
      badge.className = 'st-sr-mem-badge is-quest';
      badge.textContent = q.userDisabled ? '已停用' : '进行中任务';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'menu_button st-sr-chip';
      toggleBtn.textContent = q.userDisabled ? '重新启用' : '手动停用';
      toggleBtn.addEventListener('click', async () => {
        if (latestMemoryUiInfo?.space?.spaceId !== spaceId) return;
        await setLiveStateFactDisabled(spaceId, q.entityId, !q.userDisabled, ctx);
        await renderLiveStatePreviewUI({ spaceId });
      });

      head.appendChild(titleWrap);
      head.appendChild(badge);
      head.appendChild(toggleBtn);
      row.appendChild(head);
      itemsList.appendChild(row);
    }
  }
}

/**
 * 同步抽屉极简入口卡、左侧导航计数徽章与总览状态面板（蓝灯/卷宗绿灯/前尘严格可加拆账）
 * @param {ReturnType<import('./modules/flowController.js').getDebugStateSnapshot>} [dbgOverride]
 */
function syncWorkspaceSummaryAndBadges(dbgOverride) {
  if (!mountedPanelRoot && !mountedWorkspaceRoot) return;
  const ctx = getHostContext();
  const cfg = getConfig(getHostContext);
  const scopeCtx = getActiveDocumentScopeContext(ctx);
  const dbg = dbgOverride || getDebugStateSnapshot();

  // 1. 生效世界书计数（排除专属记忆书）
  const resolvedBooks = resolveEffectiveWorldbooks(cfg, scopeCtx);
  const effectiveBooks = (resolvedBooks.effectiveBooks || []).filter(
    (name) => !isDedicatedMemoryBook(name, cfg),
  );
  const loreBookCount = effectiveBooks.length;

  // 2. 生效文档计数（匹配当前作用域且启用）
  const rawDocs = Array.isArray(cfg.dataSources?.markdownDocsMeta)
    ? cfg.dataSources.markdownDocsMeta
    : [];
  let activeDocCount = 0;
  for (const item of rawDocs) {
    const doc = normalizeMarkdownDocMeta(item);
    if (doc && doc.enabled && isDocScopeMatchingCurrentSession(doc, scopeCtx)) {
      activeDocCount += 1;
    }
  }

  // 3. 前尘有效记忆卡计数与分类统计
  const memSpace = latestMemoryUiInfo?.available ? latestMemoryUiInfo.space : null;
  const summaryCards = (memSpace?.entries || []).filter((e) => e && !e.noNewFacts);
  const entityCards = Array.isArray(memSpace?.entities) ? memSpace.entities : [];
  const totalMemoryCards = summaryCards.length + entityCards.length;
  const validSummaryCount = summaryCards.filter((e) => !e.disableReason).length;
  const validCharCount = entityCards.filter((e) => e.kind === 'character' && !e.disableReason).length;
  const validQuestCount = entityCards.filter((e) => e.kind === 'quest' && !e.disableReason).length;
  const validMemoryCount = validSummaryCount + validCharCount + validQuestCount;

  // 4. 上轮 Token 严格可加拆账：蓝灯直通 + 卷宗绿灯 + 前尘记忆 = 总计
  const blueTok = Math.max(0, Number(dbg.constantTokens) || 0);
  const dynTok =
    typeof dbg.dynamicTokens === 'number'
      ? Math.max(0, dbg.dynamicTokens)
      : Math.max(0, (Number(dbg.estimatedTokens) || 0) - blueTok);
  const memTok = Math.min(dynTok, Math.max(0, Number(dbg.memoryTokens) || 0));
  const loreGreenTok = Math.max(0, dynTok - memTok);
  const totalTok = blueTok + loreGreenTok + memTok;

  const setText = (/** @type {string} */ id, /** @type {string} */ text) => {
    const el = queryPanelEl(id);
    if (el) el.textContent = text;
  };

  // 更新左侧导航实时计数徽章与前尘子 Tab 计数
  setText('st_sr_ws_badge_lorebook', String(loreBookCount));
  setText('st_sr_ws_badge_documents', String(activeDocCount));
  setText('st_sr_ws_badge_memory', String(validMemoryCount));
  setText('st_sr_ws_badge_memory_books', String(managedMemoryBooksCache.length));
  setText('st_sr_mem_subtab_cards', `已落盘 (${totalMemoryCards})`);

  // 更新抽屉极简入口卡实时统计
  const charLabel = scopeCtx.isGroup
    ? '群聊模式（仅单聊生效）'
    : scopeCtx.charScopeKey
      ? `角色：${scopeCtx.charScopeKey}`
      : '未进入单聊';
  const spaceLabel = memSpace?.spaceId ? ` · 空间：${memSpace.spaceId}` : '';
  setText('st_sr_drawer_context_info', `${charLabel}${spaceLabel}`);
  setText('st_sr_drawer_stat_lore', `${loreBookCount} 书 · ${activeDocCount} 篇`);
  setText('st_sr_drawer_stat_memory', `${validMemoryCount} 条`);
  setText('st_sr_drawer_stat_tokens', totalTok > 0 ? `~${totalTok}t` : '0 tok');

  // 更新总览状态面板
  const ovPill = queryPanelEl('st_sr_ov_status_pill');
  if (ovPill) {
    ovPill.textContent = STATUS_LABEL_MAP[dbg.status] || dbg.status || '待命';
    ovPill.dataset.state = dbg.status || 'idle';
  }
  setText('st_sr_ov_char_name', charLabel);
  setText('st_sr_ov_space_id', memSpace?.spaceId || '-');
  setText('st_sr_ov_book_name', memSpace?.bookName || '-');
  setText(
    'st_sr_ov_confirmed_ranges',
    memSpace ? formatConfirmedRangesLabel(memSpace.confirmedRanges) : '（尚无已确认区间）',
  );
  setText(
    'st_sr_ov_watermark',
    memSpace
      ? `第 ${memSpace.lastSummarizedFloor} 楼 / 共 ${latestMemoryUiInfo?.totalVisibleFloors ?? 0} 可见楼层`
      : '第 0 楼 / 共 0 可见楼层',
  );
  setText(
    'st_sr_ov_mem_counts',
    `纪要 ${validSummaryCount} · 人物 ${validCharCount} · 任务 ${validQuestCount}`,
  );

  // 更新总览 Token 拆账进度条
  const bluePct = totalTok > 0 ? (blueTok / totalTok) * 100 : 0;
  const lorePct = totalTok > 0 ? (loreGreenTok / totalTok) * 100 : 0;
  const memPct = totalTok > 0 ? Math.max(0, 100 - bluePct - lorePct) : 0;
  const barBlue = queryPanelEl('st_sr_ov_tok_bar_blue');
  const barLore = queryPanelEl('st_sr_ov_tok_bar_lore');
  const barMem = queryPanelEl('st_sr_ov_tok_bar_mem');
  if (barBlue) barBlue.style.width = `${bluePct.toFixed(1)}%`;
  if (barLore) barLore.style.width = `${lorePct.toFixed(1)}%`;
  if (barMem) barMem.style.width = `${memPct.toFixed(1)}%`;

  setText('st_sr_ov_tok_total', `合计 ${totalTok} tok`);
  setText('st_sr_ov_tok_blue', `蓝灯直通 ${blueTok}t`);
  setText('st_sr_ov_tok_lore', `卷宗绿灯 ${loreGreenTok}t`);
  setText('st_sr_ov_tok_mem', `前尘记忆 ${memTok}t`);
  setText(
    'st_sr_ov_tok_status',
    dbg.seq > 0
      ? `第 #${dbg.seq} 轮 · ${STATUS_LABEL_MAP[dbg.status] || dbg.status}（${dbg.elapsedMs ?? dbg.latencyMs ?? 0} ms）`
      : '尚无检索记录，发送消息后自动更新拆账。',
  );
}

/**
 * 格式化记忆书更新时间（本地可读文本，失败回退原值）
 * @param {string} iso
 * @returns {string}
 */
function formatMemoryBookTime(iso) {
  if (!iso) return '-';
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? String(iso) : t.toLocaleString();
}

/**
 * 触发浏览器下载 JSON 备份文件（兼容 Android WebView / DocumentsUI，下载受限时降级剪贴板）
 * @param {string} json
 * @param {string} filename
 * @returns {Promise<'download' | 'clipboard' | 'failed'>}
 */
async function downloadMemoryBooksJsonFile(json, filename) {
  try {
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 1000);
    return 'download';
  } catch {
    const copied = await copyTextWithFallback(json);
    return copied ? 'clipboard' : 'failed';
  }
}

/**
 * 渲染左侧「记忆书库」管理模块（跨角色/跨对话列表 + 单卡编辑/停用/删除 + 整本删除确认 + JSON 导入导出）
 */
async function renderMemoryBooksUI() {
  if (!mountedPanelRoot) return;
  const gen = ++memoryBooksRenderGen;
  const statusEl = queryPanelEl('st_sr_ml_status');
  const listEl = queryPanelEl('st_sr_ml_book_list');
  const detailEl = queryPanelEl('st_sr_ml_book_detail');
  const roleSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_ml_role_filter'));
  const searchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_ml_search'));
  const setStatus = (/** @type {string} */ msg) => {
    if (statusEl) statusEl.textContent = msg;
  };
  const setText = (/** @type {string} */ id, /** @type {string} */ text) => {
    const el = queryPanelEl(id);
    if (el) el.textContent = text;
  };
  if (searchEl && searchEl.value !== memoryBookSearchQuery) {
    searchEl.value = memoryBookSearchQuery;
  }
  if (!listEl) return;
  let books = [];
  try {
    books = await listManagedMemoryBooks();
  } catch {
    setStatus('读取插件独立记忆书库失败，请稍后重试。');
    return;
  }
  if (gen !== memoryBooksRenderGen) return;
  managedMemoryBooksCache = books;
  setText('st_sr_ws_badge_memory_books', String(books.length));
  setText('st_sr_ml_total_badge', `${books.length} 本`);

  // 渲染覆盖前本地备份副本一键恢复入口（不混入常规记忆书列表与全量导出）
  const backupBar = queryPanelEl('st_sr_ml_backup_restore_bar');
  const backupText = queryPanelEl('st_sr_ml_backup_restore_text');
  const backupSel = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_ml_backup_select'));
  if (backupBar && backupSel) {
    try {
      const backups = await listPreOverwriteBackupSnapshots();
      if (gen !== memoryBooksRenderGen) return;
      if (backups.length > 0) {
        backupBar.hidden = false;
        if (backupText) {
          backupText.textContent = `本地留存 ${backups.length} 份覆盖前副本（不参与全量导出），可一键回滚：`;
        }
        const prevVal = backupSel.value;
        backupSel.replaceChildren();
        for (const bk of backups.slice(0, 20)) {
          const opt = document.createElement('option');
          opt.value = bk.backupKey;
          const timeShort = bk.backedUpAt ? bk.backedUpAt.slice(0, 19).replace('T', ' ') : '';
          opt.textContent = `${bk.bookName}（${bk.cardCount} 卡 · ${timeShort}）`;
          backupSel.appendChild(opt);
        }
        if (prevVal && backups.some((b) => b.backupKey === prevVal)) {
          backupSel.value = prevVal;
        }
      } else {
        backupBar.hidden = true;
        backupSel.replaceChildren();
      }
    } catch {
      backupBar.hidden = true;
    }
  }

  // 角色筛选项（全部角色 / 具体角色）
  if (roleSelect) {
    const roleMap = new Map();
    for (const book of books) {
      const key = String(book.charScopeKey || book.charDisplayShort || 'unknown');
      if (!roleMap.has(key)) {
        roleMap.set(key, String(book.charDisplayShort || book.charScopeKey || '未知角色'));
      }
    }
    if (memoryBookRoleFilter !== 'all' && !roleMap.has(memoryBookRoleFilter)) {
      memoryBookRoleFilter = 'all';
    }
    roleSelect.replaceChildren();
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = '全部角色';
    roleSelect.appendChild(allOpt);
    for (const [key, label] of roleMap.entries()) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = label;
      roleSelect.appendChild(opt);
    }
    roleSelect.value = memoryBookRoleFilter;
  }

  const q = memoryBookSearchQuery.trim().toLowerCase();
  const filteredBooks = books.filter((book) => {
    if (memoryBookRoleFilter !== 'all') {
      const key = String(book.charScopeKey || book.charDisplayShort || 'unknown');
      if (key !== memoryBookRoleFilter) return false;
    }
    if (!q) return true;
    return (
      String(book.bookName || '').toLowerCase().includes(q) ||
      String(book.charDisplayShort || book.charScopeKey || '').toLowerCase().includes(q) ||
      String(book.spaceId || '').toLowerCase().includes(q) ||
      String(book.fullChatId || '').toLowerCase().includes(q)
    );
  });
  if (
    selectedMemoryBookSpaceId &&
    !books.some((b) => b.spaceId === selectedMemoryBookSpaceId)
  ) {
    selectedMemoryBookSpaceId = '';
  }
  if (
    selectedMemoryBookSpaceId &&
    !filteredBooks.some((b) => b.spaceId === selectedMemoryBookSpaceId)
  ) {
    selectedMemoryBookSpaceId = '';
  }
  const currentSpaceId =
    latestMemoryUiInfo?.space?.spaceId ||
    getActiveMemorySpaceId(getHostContext()) ||
    '';

  listEl.replaceChildren();
  if (filteredBooks.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'st-sr-hint';
    hint.textContent = books.length === 0 ? '（尚无托管记忆书，可在前尘·记忆确认落盘后查看）' : '（当前筛选条件下无匹配记忆书）';
    listEl.appendChild(hint);
  } else {
    for (const book of filteredBooks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = book.spaceId === selectedMemoryBookSpaceId ? 'st-sr-ml-book-item is-selected' : 'st-sr-ml-book-item';
      btn.setAttribute('role', 'listitem');
      btn.dataset.mlBookSpaceId = book.spaceId;

      const head = document.createElement('div');
      head.className = 'st-sr-ml-book-head';
      const nameEl = document.createElement('span');
      nameEl.className = 'st-sr-ml-book-name';
      nameEl.textContent = book.bookName;
      head.appendChild(nameEl);
      if (book.spaceId === currentSpaceId) {
        const cur = document.createElement('span');
        cur.className = 'st-sr-badge st-sr-badge-accent';
        cur.textContent = '当前对话';
        head.appendChild(cur);
      }
      const meta = document.createElement('div');
      meta.className = 'st-sr-ml-book-meta';
      const counts = book.counts || {};
      meta.textContent = `角色：${book.charDisplayShort || book.charScopeKey || '未知'} · 纪要 ${counts.summary || 0} · 人物 ${counts.character || 0} · 任务 ${counts.quest || 0} · 势力 ${counts.faction || 0} · 更新：${formatMemoryBookTime(book.updatedAt)} · ${book.spaceId}`;
      btn.append(head, meta);
      btn.addEventListener('click', () => {
        selectedMemoryBookSpaceId = book.spaceId;
        memoryBookEntryFilter = 'all';
        memoryBookDeleteConfirmSpaceId = '';
        void renderMemoryBooksUI();
      });
      listEl.appendChild(btn);
    }
  }

  if (!detailEl) return;
  const selectedBook = books.find((b) => b.spaceId === selectedMemoryBookSpaceId);
  if (!selectedBook) {
    detailEl.hidden = true;
    return;
  }
  detailEl.hidden = false;
  const detailTitle = queryPanelEl('st_sr_ml_detail_title');
  if (detailTitle) detailTitle.textContent = `记忆书详情：${selectedBook.bookName}`;
  const detailMeta = queryPanelEl('st_sr_ml_detail_meta');
  if (detailMeta) {
    detailMeta.textContent = `角色：${selectedBook.charDisplayShort || selectedBook.charScopeKey || '未知'} · ${selectedBook.spaceId} · 更新：${formatMemoryBookTime(selectedBook.updatedAt)}`;
  }
  const confirmBox = queryPanelEl('st_sr_ml_delete_confirm');
  const confirmText = queryPanelEl('st_sr_ml_delete_confirm_text');
  if (confirmBox) {
    confirmBox.hidden = memoryBookDeleteConfirmSpaceId !== selectedBook.spaceId;
  }
  if (confirmText) {
    confirmText.textContent = `确定删除「${selectedBook.bookName}」整本记忆书吗？该操作只删除插件独立 IndexedDB 记忆书，不可撤销。`;
  }

  const filterButtons = queryPanelAll('[data-ml-entry-filter]');
  for (const b of filterButtons) {
    const el = /** @type {HTMLElement} */ (b);
    el.classList.toggle('is-active', el.dataset.mlEntryFilter === memoryBookEntryFilter);
  }

  const entryList = queryPanelEl('st_sr_ml_entry_list');
  if (!entryList) return;
  entryList.replaceChildren();
  const entries = (selectedBook.entries || [])
    .filter((e) => e && !e.noNewFacts)
    .map((e) => ({ ...e, _mlKind: 'summary' }));
  const entities = (selectedBook.entities || []).map((e) => ({ ...e, _mlKind: e.kind || 'character' }));
  let allCards = [...entries, ...entities];
  if (memoryBookEntryFilter !== 'all') {
    allCards = allCards.filter((c) => c._mlKind === memoryBookEntryFilter);
  }
  if (allCards.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'st-sr-hint';
    hint.textContent = '（该筛选条件下暂无卡片）';
    entryList.appendChild(hint);
    return;
  }
  for (const card of allCards) {
    const itemEl = document.createElement('div');
    itemEl.className = 'st-sr-ml-entry-card';
    const head = document.createElement('div');
    head.className = 'st-sr-ml-book-head';
    const kindEl = document.createElement('span');
    kindEl.className = 'st-sr-mem-badge';
    kindEl.textContent =
      card._mlKind === 'summary'
        ? '纪要'
        : card._mlKind === 'character'
          ? '人物'
          : card._mlKind === 'quest'
            ? '任务'
            : '势力';
    head.appendChild(kindEl);
    const flags = document.createElement('span');
    flags.className = 'st-sr-ml-book-meta';
    flags.textContent = `${card.disableReason ? '已停用' : ''}${card.disableReason && card.userEdited ? ' · ' : ''}${card.userEdited ? '已手改' : ''}`;
    head.appendChild(flags);
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'text_pole st-sr-ml-entry-title-input';
    titleInput.value = String(card.title || '');
    titleInput.setAttribute('aria-label', '卡片标题');
    const contentInput = document.createElement('textarea');
    contentInput.className = 'text_pole st-sr-ml-entry-content-input';
    contentInput.rows = 3;
    contentInput.value = String(card.content || '');
    contentInput.setAttribute('aria-label', '卡片正文');
    const actions = document.createElement('div');
    actions.className = 'st-sr-ml-entry-actions';
    const feedback = document.createElement('span');
    feedback.className = 'st-sr-hint';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'menu_button st-sr-chip';
    saveBtn.textContent = '保存修改';
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      const res = await updateManagedMemoryBookEntry(selectedBook.spaceId, card.entryId, {
        title: titleInput.value,
        content: contentInput.value,
      });
      if (!res.ok) {
        feedback.textContent = res.userMessage || '保存失败';
        saveBtn.disabled = false;
        return;
      }
      feedback.textContent = '已保存（已标记手改保护）';
      await renderMemoryBooksUI();
    });
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'menu_button st-sr-chip';
    toggleBtn.textContent = card.disableReason ? '恢复' : '停用';
    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      const res = await setManagedMemoryBookEntryDisabled(
        selectedBook.spaceId,
        card.entryId,
        !card.disableReason,
      );
      if (!res.ok) {
        feedback.textContent = res.userMessage || '操作失败';
        toggleBtn.disabled = false;
        return;
      }
      await renderMemoryBooksUI();
    });
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'menu_button st-sr-chip';
    deleteBtn.textContent = '删除卡片';
    deleteBtn.addEventListener('click', async () => {
      deleteBtn.disabled = true;
      const res = await deleteManagedMemoryBookEntry(selectedBook.spaceId, card.entryId);
      if (!res.ok) {
        feedback.textContent = res.userMessage || '删除失败';
        deleteBtn.disabled = false;
        return;
      }
      await renderMemoryBooksUI();
    });
    actions.append(saveBtn, toggleBtn, deleteBtn, feedback);
    itemEl.append(head, titleInput, contentInput, actions);
    entryList.appendChild(itemEl);
  }
}

/**
 * 绑定「记忆书库」模块的搜索、筛选、详情关闭、整本删除二次确认与 JSON 导入导出事件
 */
function bindMemoryBookLibraryControls() {
  const searchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_ml_search'));
  if (searchEl) {
    searchEl.addEventListener('input', () => {
      memoryBookSearchQuery = searchEl.value || '';
      void renderMemoryBooksUI();
    });
  }
  const roleSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_ml_role_filter'));
  if (roleSelect) {
    roleSelect.addEventListener('change', () => {
      memoryBookRoleFilter = roleSelect.value || 'all';
      void renderMemoryBooksUI();
    });
  }
  const detailCloseBtn = queryPanelEl('st_sr_ml_detail_close_btn');
  if (detailCloseBtn) {
    detailCloseBtn.addEventListener('click', () => {
      selectedMemoryBookSpaceId = '';
      memoryBookDeleteConfirmSpaceId = '';
      void renderMemoryBooksUI();
    });
  }
  const filters = queryPanelAll('[data-ml-entry-filter]');
  for (const filterBtn of filters) {
    filterBtn.addEventListener('click', () => {
      const v = /** @type {HTMLElement} */ (filterBtn).dataset.mlEntryFilter;
      if (v === 'all' || v === 'summary' || v === 'character' || v === 'quest' || v === 'faction') {
        memoryBookEntryFilter = v;
        void renderMemoryBooksUI();
      }
    });
  }
  const exportOneBtn = queryPanelEl('st_sr_ml_export_one_btn');
  if (exportOneBtn) {
    exportOneBtn.addEventListener('click', async () => {
      if (!selectedMemoryBookSpaceId) return;
      const res = await exportMemoryBookJson(selectedMemoryBookSpaceId);
      if (!res.ok || !res.json) {
        const statusEl = queryPanelEl('st_sr_ml_status');
        if (statusEl) statusEl.textContent = res.userMessage || '导出失败。';
        return;
      }
      const mode = await downloadMemoryBooksJsonFile(res.json, res.filename || 'memory-book.json');
      const statusEl = queryPanelEl('st_sr_ml_status');
      if (statusEl) {
        statusEl.textContent =
          mode === 'clipboard'
            ? `当前环境下载受限，已将记忆书 ${res.filename} JSON 复制到剪贴板（不含任何 API Key / 私钥）。`
            : mode === 'failed'
              ? '当前环境下载与剪贴板均受限，请在桌面端或允许存储权限后重试。'
              : `已导出记忆书 ${res.filename}（标准世界书 JSON，含 st_sr_meta，不含任何 API Key / 私钥）。`;
      }
    });
  }
  const exportAllBtn = queryPanelEl('st_sr_ml_export_all_btn');
  if (exportAllBtn) {
    exportAllBtn.addEventListener('click', async () => {
      const res = await exportAllMemoryBooksJson();
      const mode = await downloadMemoryBooksJsonFile(res.json, res.filename);
      const statusEl = queryPanelEl('st_sr_ml_status');
      if (statusEl) {
        statusEl.textContent =
          mode === 'clipboard'
            ? `当前环境下载受限，已将全部 ${res.count} 本记忆书备份 JSON 复制到剪贴板（不含任何 API Key / 私钥）。`
            : mode === 'failed'
              ? '当前环境下载与剪贴板均受限，请在桌面端或允许存储权限后重试。'
              : `已导出全部 ${res.count} 本记忆书备份（不含任何 API Key / 私钥）。`;
      }
    });
  }
  const deleteBookBtn = queryPanelEl('st_sr_ml_delete_book_btn');
  if (deleteBookBtn) {
    deleteBookBtn.addEventListener('click', () => {
      if (!selectedMemoryBookSpaceId) return;
      memoryBookDeleteConfirmSpaceId = selectedMemoryBookSpaceId;
      void renderMemoryBooksUI();
    });
  }
  const deleteCancelBtn = queryPanelEl('st_sr_ml_delete_cancel_btn');
  if (deleteCancelBtn) {
    deleteCancelBtn.addEventListener('click', () => {
      memoryBookDeleteConfirmSpaceId = '';
      void renderMemoryBooksUI();
    });
  }
  const deleteConfirmBtn = queryPanelEl('st_sr_ml_delete_confirm_btn');
  if (deleteConfirmBtn) {
    deleteConfirmBtn.addEventListener('click', async () => {
      const targetId = memoryBookDeleteConfirmSpaceId || selectedMemoryBookSpaceId;
      if (!targetId) return;
      const res = await deleteManagedMemoryBook(targetId);
      const statusEl = queryPanelEl('st_sr_ml_status');
      if (res.ok) {
        memoryBookDeleteConfirmSpaceId = '';
        selectedMemoryBookSpaceId = '';
        if (statusEl) statusEl.textContent = `已删除记忆书 ${res.bookName || targetId}。`;
        await renderMemoryBooksUI();
      } else if (statusEl) {
        statusEl.textContent = res.userMessage || '删除失败。';
      }
    });
  }
  const importInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_ml_import_input'));
  const importTargetSel = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_ml_import_target'));
  const importConfirmBox = queryPanelEl('st_sr_ml_import_confirm');
  const importConfirmText = queryPanelEl('st_sr_ml_import_confirm_text');
  const importConfirmBtn = queryPanelEl('st_sr_ml_import_confirm_btn');
  const importCancelBtn = queryPanelEl('st_sr_ml_import_cancel_btn');

  /** @type {{ parsedPayloads: any[]; target: 'original' | 'current'; lockedSession: ReturnType<typeof captureMemoryImportSessionSnapshot> } | null} */
  let pendingImportConfirm = null;
  /** @type {ReturnType<typeof captureMemoryImportSessionSnapshot> | null} */
  let importClickSessionSnapshot = null;

  const clearPendingImportConfirm = () => {
    pendingImportConfirm = null;
    if (importConfirmBox) importConfirmBox.hidden = true;
    if (importConfirmText) importConfirmText.textContent = '';
  };

  if (importTargetSel && importInput) {
    const syncMultipleAttr = () => {
      importInput.multiple = importTargetSel.value !== 'current';
      clearPendingImportConfirm();
    };
    syncMultipleAttr();
    importTargetSel.addEventListener('change', syncMultipleAttr);
  }

  if (importCancelBtn) {
    importCancelBtn.addEventListener('click', () => {
      clearPendingImportConfirm();
      const statusEl = queryPanelEl('st_sr_ml_status');
      if (statusEl) statusEl.textContent = '已取消覆盖导入，原存档未修改。';
    });
  }

  if (importConfirmBtn) {
    importConfirmBtn.addEventListener('click', async () => {
      const statusEl = queryPanelEl('st_sr_ml_status');
      const pending = pendingImportConfirm;
      clearPendingImportConfirm();
      if (!pending) return;
      const liveCtx = getHostContext();
      if (!isImportSessionSnapshotMatching(pending.lockedSession, liveCtx)) {
        if (statusEl) {
          statusEl.textContent = '导入已中止：确认覆盖前检测到已切换角色或会话，原存档未被修改。';
        }
        return;
      }
      const res = await importMemoryBooksFromJson(pending.parsedPayloads, {
        target: pending.target,
        ctx: liveCtx,
        expectedSession: pending.lockedSession,
        confirmOverwrite: true,
      });
      if (statusEl) {
        statusEl.textContent = res.ok
          ? `已确认覆盖并导入恢复 ${res.count || 0} 本记忆书（覆盖前已自动留存本地备份）。`
          : res.userMessage || res.reason || '覆盖导入失败。';
      }
      await renderMemoryBooksUI();
    });
  }

  if (importInput) {
    importInput.addEventListener('click', () => {
      importClickSessionSnapshot = captureMemoryImportSessionSnapshot(getHostContext());
    });
    importInput.addEventListener('change', async () => {
      const statusEl = queryPanelEl('st_sr_ml_status');
      const target = importTargetSel?.value === 'current' ? 'current' : 'original';
      const lockedSession = captureMemoryImportSessionSnapshot(getHostContext());
      const clickSnapshot = importClickSessionSnapshot;
      importClickSessionSnapshot = null;
      clearPendingImportConfirm();

      const files = importInput.files ? Array.from(importInput.files) : [];
      if (files.length === 0) return;

      if (clickSnapshot && !isImportSessionSnapshotMatching(clickSnapshot, getHostContext())) {
        importInput.value = '';
        if (statusEl) {
          statusEl.textContent = '导入已中止：选择备份文件期间检测到已切换角色或会话，原存档未被修改。';
        }
        return;
      }

      if (target === 'current' && files.length > 1) {
        importInput.value = '';
        if (statusEl) {
          statusEl.textContent = '恢复为当前会话时整个批次仅支持选择 1 个备份文件。';
        }
        return;
      }

      /** @type {any[]} */
      const parsedPayloads = [];
      for (const file of files) {
        try {
          const raw = await file.text();
          // 每次异步读完文件后立即核对会话是否已切换
          if (!isImportSessionSnapshotMatching(lockedSession, getHostContext())) {
            importInput.value = '';
            if (statusEl) {
              statusEl.textContent = '导入已中止：读取备份期间检测到已切换角色或会话，原存档未被修改。';
            }
            return;
          }
          parsedPayloads.push(JSON.parse(raw));
        } catch {
          importInput.value = '';
          if (statusEl) {
            statusEl.textContent = '导入失败：备份文件读取失败或不是合法 JSON。';
          }
          return;
        }
      }

      importInput.value = '';
      const liveCtx = getHostContext();
      if (!isImportSessionSnapshotMatching(lockedSession, liveCtx)) {
        if (statusEl) {
          statusEl.textContent = '导入已中止：读取备份期间检测到已切换角色或会话，原存档未被修改。';
        }
        return;
      }

      const res = await importMemoryBooksFromJson(parsedPayloads, {
        target,
        ctx: liveCtx,
        expectedSession: lockedSession,
        confirmOverwrite: false,
      });

      if (res.requiresConfirm && Array.isArray(res.conflicts) && res.conflicts.length > 0) {
        pendingImportConfirm = { parsedPayloads, target, lockedSession };
        if (importConfirmText) {
          const summary = res.conflicts
            .map((c) => `「${c.bookName}」（原 ${c.existingCardCount} 卡 → 导入 ${c.incomingCardCount} 卡）`)
            .join('、');
          importConfirmText.textContent = `检测到已有记忆书冲突：${summary}。确认覆盖前将自动保留覆盖前本地备份。`;
        }
        if (importConfirmBox) importConfirmBox.hidden = false;
        if (statusEl) statusEl.textContent = res.userMessage || '目标记忆书已存在，请在下方确认是否覆盖。';
        return;
      }

      if (statusEl) {
        statusEl.textContent = res.ok
          ? res.userMessage || `已导入恢复 ${res.count || 0} 本记忆书。`
          : res.userMessage || res.reason || '导入失败：未识别记忆书备份。';
      }
      await renderMemoryBooksUI();
    });
  }

  const backupRestoreBtn = queryPanelEl('st_sr_ml_backup_restore_btn');
  if (backupRestoreBtn) {
    backupRestoreBtn.addEventListener('click', async () => {
      const backupSel = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_ml_backup_select'));
      const statusEl = queryPanelEl('st_sr_ml_status');
      const key = backupSel?.value || '';
      if (!key) return;
      const res = await restorePreOverwriteBackupSnapshot(key);
      if (statusEl) {
        statusEl.textContent = res.userMessage || (res.ok ? '已恢复覆盖前副本。' : '恢复覆盖前副本失败。');
      }
      await renderMemoryBooksUI();
    });
  }
}

/**
 * 判断当前是否处于手机端工作台视口（< 768px）
 * @returns {boolean}
 */
function isMobileWorkspaceViewport() {
  return typeof window !== 'undefined' && window.innerWidth < 768;
}

/**
 * 读取持久化桌面端侧栏收缩偏好
 * @returns {boolean}
 */
function loadDesktopSidebarCollapsedPref() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(WORKSPACE_SIDEBAR_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * 保存桌面端侧栏收缩偏好
 * @param {boolean} collapsed
 */
function saveDesktopSidebarCollapsedPref(collapsed) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(WORKSPACE_SIDEBAR_PREF_KEY, collapsed ? '1' : '0');
    }
  } catch {
    // 忽略无痕模式或受限环境存储异常
  }
}

/**
 * 同步左侧可收缩导航栏双端状态与遮罩显隐
 */
function applySidebarLayoutState() {
  const sidebar = queryPanelEl('st_sr_ws_sidebar');
  const backdrop = queryPanelEl('st_sr_ws_backdrop');
  const collapseLabel = queryPanelEl('st_sr_ws_sidebar_collapse_label');
  const isMobile = isMobileWorkspaceViewport();
  if (!isMobile && mobileSidebarOpen) {
    mobileSidebarOpen = false;
  }
  if (sidebar) {
    sidebar.dataset.desktopCollapsed = desktopSidebarCollapsed ? 'true' : 'false';
    sidebar.dataset.mobileOpen = mobileSidebarOpen ? 'true' : 'false';
  }
  if (backdrop) {
    backdrop.hidden = !(isMobile && mobileSidebarOpen);
  }
  if (collapseLabel) {
    collapseLabel.textContent = isMobile
      ? mobileSidebarOpen
        ? '收起侧栏'
        : '展开侧栏'
      : desktopSidebarCollapsed
        ? '展开侧栏'
        : '收起侧栏';
  }
}

/**
 * 切换全屏工作台右侧活动模块（仅显示当前模块、右侧滚动归零、手机端自动收起浮层侧栏）
 * 兼容旧导航键值 'api_debug' -> 'api_config'（R1 / R4）
 * @param {string} rawPanelId
 */
function setWorkspacePanel(rawPanelId) {
  const panelId = /** @type {any} */ (rawPanelId === 'api_debug' ? 'api_config' : rawPanelId);
  if (!WORKSPACE_PANEL_IDS.includes(panelId)) return;
  activeWorkspacePanel = panelId;
  if (mountedWorkspaceRoot) {
    mountedWorkspaceRoot.dataset.activePanel = panelId;
  }
  const panels = queryPanelAll('.st-sr-ws-panel[data-panel]');
  for (const panel of panels) {
    const htmlPanel = /** @type {HTMLElement} */ (panel);
    htmlPanel.hidden = htmlPanel.dataset.panel !== panelId;
  }
  const navItems = queryPanelAll('.st-sr-ws-nav-item[data-nav-target]');
  for (const item of navItems) {
    const htmlItem = /** @type {HTMLElement} */ (item);
    const active = htmlItem.dataset.navTarget === panelId;
    htmlItem.classList.toggle('is-active', active);
    htmlItem.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  const mainEl = queryPanelEl('st_sr_ws_main');
  if (mainEl) {
    mainEl.scrollTop = 0;
  }
  if (isMobileWorkspaceViewport() && mobileSidebarOpen) {
    mobileSidebarOpen = false;
    applySidebarLayoutState();
  }
  if (panelId === 'memory_books') {
    void renderMemoryBooksUI();
  } else if (panelId === 'prompts') {
    renderPromptWorkbenchUI();
  } else if (panelId === 'logs') {
    setLogsSubTab(activeLogsSubTab);
    renderPacketInspectorUI();
    renderSanitizedDebugPanel(getDebugStateSnapshot());
  }
}

/**
 * 切换「日志」模块内的二级子标签（发包透视镜 | 脱敏预览 | 报错日志，v2.1.0 R2）
 * @param {'inspector' | 'preview' | 'errors'} tabId
 */
function setLogsSubTab(tabId) {
  activeLogsSubTab = tabId === 'preview' ? 'preview' : tabId === 'errors' ? 'errors' : 'inspector';
  const tabs = queryPanelAll('.st-sr-logs-tab[data-logs-tab]');
  for (const tab of tabs) {
    const el = /** @type {HTMLElement} */ (tab);
    const active = el.dataset.logsTab === activeLogsSubTab;
    el.classList.toggle('is-active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  const subpanels = queryPanelAll('.st-sr-logs-subpanel[data-logs-panel]');
  for (const sub of subpanels) {
    const el = /** @type {HTMLElement} */ (sub);
    el.hidden = el.dataset.logsPanel !== activeLogsSubTab;
  }
}

/**
 * 切换「前尘·记忆」模块内的二级子 Tab（手动提炼 | 已落盘卡片 | 实时状态 & 自动）
 * @param {'extract' | 'cards' | 'livestate'} tabId
 */
function setMemorySubTab(tabId) {
  activeMemorySubTab = tabId === 'cards' ? 'cards' : tabId === 'livestate' ? 'livestate' : 'extract';
  const tabs = queryPanelAll('.st-sr-ws-subtab[data-mem-subtab]');
  for (const tab of tabs) {
    const el = /** @type {HTMLElement} */ (tab);
    const active = el.dataset.memSubtab === activeMemorySubTab;
    el.classList.toggle('is-active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  const subpanels = queryPanelAll('.st-sr-ws-subpanel[data-mem-subpanel]');
  for (const sub of subpanels) {
    const el = /** @type {HTMLElement} */ (sub);
    el.hidden = el.dataset.memSubpanel !== activeMemorySubTab;
  }
}

/**
 * 打开顶层全屏工作台并锁定底层页面滚动（隐藏保活，保留未落盘草稿）
 * @param {string} [targetPanel]
 * @param {{ memorySubTab?: 'extract' | 'cards' | 'livestate'; promptSuite?: 'liveState' | 'summary' | 'retrieval'; logsTab?: 'inspector' | 'preview' | 'errors' }} [opts]
 */
function openWorkspace(targetPanel, opts = {}) {
  if (!mountedWorkspaceRoot || typeof document === 'undefined') return;
  if (!workspaceOpen) {
    savedUnderlyingScrollOverflow = {
      htmlOverflow: document.documentElement.style.overflow,
      bodyOverflow: document.body ? document.body.style.overflow : '',
    };
    document.documentElement.style.overflow = 'hidden';
    if (document.body) {
      document.body.style.overflow = 'hidden';
    }
  }
  workspaceOpen = true;
  mobileSidebarOpen = false;
  mountedWorkspaceRoot.hidden = false;
  mountedWorkspaceRoot.dataset.open = 'true';
  applySidebarLayoutState();
  if (
    opts.promptSuite === 'liveState' ||
    opts.promptSuite === 'summary' ||
    opts.promptSuite === 'retrieval'
  ) {
    activePromptSuiteKey = opts.promptSuite;
  }
  if (opts.logsTab === 'inspector' || opts.logsTab === 'preview' || opts.logsTab === 'errors') {
    activeLogsSubTab = opts.logsTab;
  }
  setWorkspacePanel(targetPanel || activeWorkspacePanel || 'overview');
  if (opts.memorySubTab) {
    setMemorySubTab(opts.memorySubTab);
  }
  syncWorkspaceSummaryAndBadges();
}

/**
 * 关闭顶层全屏工作台（仅切换显隐不销毁 DOM，严格恢复底层滚动）
 */
function closeWorkspace() {
  if (!mountedWorkspaceRoot || typeof document === 'undefined') return;
  workspaceOpen = false;
  mobileSidebarOpen = false;
  mountedWorkspaceRoot.hidden = true;
  mountedWorkspaceRoot.dataset.open = 'false';
  applySidebarLayoutState();
  if (savedUnderlyingScrollOverflow) {
    document.documentElement.style.overflow = savedUnderlyingScrollOverflow.htmlOverflow;
    if (document.body) {
      document.body.style.overflow = savedUnderlyingScrollOverflow.bodyOverflow;
    }
    savedUnderlyingScrollOverflow = null;
  }
}

/**
 * 绑定全屏工作台开关、左侧可收缩导航栏、总览快捷跳转与前尘二级子 Tab 事件
 */
function bindWorkspaceShellControls() {
  desktopSidebarCollapsed = loadDesktopSidebarCollapsedPref();
  applySidebarLayoutState();
  setWorkspacePanel(activeWorkspacePanel);
  setMemorySubTab(activeMemorySubTab);
  setLogsSubTab(activeLogsSubTab);

  const openBtn = queryPanelEl('st_sr_open_workspace_btn');
  if (openBtn) {
    openBtn.addEventListener('click', () => {
      openWorkspace(activeWorkspacePanel || 'overview');
    });
  }

  const quickMemBtn = queryPanelEl('st_sr_quick_memory_btn');
  if (quickMemBtn) {
    quickMemBtn.addEventListener('click', () => {
      openWorkspace('memory', { memorySubTab: 'extract' });
    });
  }

  const closeBtn = queryPanelEl('st_sr_ws_close_btn');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      closeWorkspace();
    });
  }

  const toggleSidebar = () => {
    if (isMobileWorkspaceViewport()) {
      mobileSidebarOpen = !mobileSidebarOpen;
    } else {
      desktopSidebarCollapsed = !desktopSidebarCollapsed;
      saveDesktopSidebarCollapsedPref(desktopSidebarCollapsed);
    }
    applySidebarLayoutState();
  };

  const navToggleBtn = queryPanelEl('st_sr_ws_nav_toggle_btn');
  if (navToggleBtn) {
    navToggleBtn.addEventListener('click', toggleSidebar);
  }

  const sidebarCollapseBtn = queryPanelEl('st_sr_ws_sidebar_collapse_btn');
  if (sidebarCollapseBtn) {
    sidebarCollapseBtn.addEventListener('click', toggleSidebar);
  }

  const backdrop = queryPanelEl('st_sr_ws_backdrop');
  if (backdrop) {
    backdrop.addEventListener('click', () => {
      if (mobileSidebarOpen) {
        mobileSidebarOpen = false;
        applySidebarLayoutState();
      }
    });
  }

  const navItems = queryPanelAll('.st-sr-ws-nav-item[data-nav-target]');
  for (const item of navItems) {
    item.addEventListener('click', () => {
      const target = /** @type {any} */ (/** @type {HTMLElement} */ (item).dataset.navTarget);
      if (WORKSPACE_PANEL_IDS.includes(target)) {
        setWorkspacePanel(target);
      }
    });
  }

  // 总览快捷跳转按钮
  const bindQuickNav = (/** @type {string} */ btnId, /** @type {string} */ target) => {
    const btn = queryPanelEl(btnId);
    if (btn) {
      btn.addEventListener('click', () => {
        setWorkspacePanel(target);
      });
    }
  };
  bindQuickNav('st_sr_ov_goto_memory_btn', 'memory');
  bindQuickNav('st_sr_ov_goto_api_btn', 'api_config');
  bindQuickNav('st_sr_ov_goto_lorebook_btn', 'lorebook');
  bindQuickNav('st_sr_ov_goto_retrieval_btn', 'retrieval');

  // 前尘·记忆二级子 Tab
  const subtabs = queryPanelAll('.st-sr-ws-subtab[data-mem-subtab]');
  for (const tab of subtabs) {
    tab.addEventListener('click', () => {
      const target = /** @type {HTMLElement} */ (tab).dataset.memSubtab;
      if (target === 'extract' || target === 'cards' || target === 'livestate') {
        setMemorySubTab(target);
      }
    });
  }

  if (!workspaceGlobalListenersBound && typeof document !== 'undefined') {
    workspaceGlobalListenersBound = true;
    document.addEventListener('keydown', (ev) => {
      if (workspaceOpen && ev.key === 'Escape') {
        closeWorkspace();
      }
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        applySidebarLayoutState();
      });
    }
  }
}

/**
 * 绑定脱敏配置导入导出（零密钥/零私钥，保留 Android DocumentsUI 无 accept 兼容文件选择）
 */
function bindRedactedConfigTransferControls() {
  const exportBtn = queryPanelEl('st_sr_cfg_export_btn');
  const importInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_cfg_import_file'));
  const statusEl = queryPanelEl('st_sr_cfg_transfer_status');

  const setStatus = (/** @type {string} */ text) => {
    if (statusEl) statusEl.textContent = text;
  };

  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      try {
        const cfg = getConfig(getHostContext);
        const safePayload = {
          format: 'st-smart-retriever-redacted-config',
          schemaVersion: 1,
          exportedAt: new Date().toISOString(),
          strategy: cfg.strategy || 'full_context_a',
          reuseOnSwipe: Boolean(cfg.reuseOnSwipe),
          activeProvider: cfg.activeProvider || 'deepseek',
          ui: {
            showInlineCard: cfg.ui?.showInlineCard !== false,
            showErrorToast: cfg.ui?.showErrorToast !== false,
          },
          retrieval: {
            retrievalInputMode: cfg.retrieval?.retrievalInputMode === 'full' ? 'full' : 'index',
            injectionMode:
              cfg.retrieval?.injectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first',
            enableSummary: Boolean(cfg.retrieval?.enableSummary),
            historyFloors: Number(cfg.retrieval?.historyFloors ?? 3),
            maxEntries: Number(cfg.retrieval?.maxEntries ?? 8),
            mainInjectBudget: Number(cfg.retrieval?.mainInjectBudget ?? 3000),
            injectDepth: Number(cfg.retrieval?.injectDepth ?? 1),
            injectRole: cfg.retrieval?.injectRole === 'user' ? 'user' : 'system',
            indexPreviewChars: Number(cfg.retrieval?.indexPreviewChars ?? 80),
          },
          advanced: {
            maxOutputTokens: Number(cfg.advanced?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
            totalTimeoutMs: Number(cfg.advanced?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS),
            auxContextLimit: Number(cfg.advanced?.auxContextLimit ?? 128000),
            maxRetries: Number(cfg.advanced?.maxRetries ?? 2),
            thinkingBudget: cfg.advanced?.thinkingBudget ?? null,
            forceJsonMode: Boolean(cfg.advanced?.forceJsonMode),
          },
          memoryConfig: {
            enabled: Boolean(cfg.memoryConfig?.enabled),
            recentWindowFloors: Number(cfg.memoryConfig?.recentWindowFloors ?? 10),
            lorebookBudgetCap: Number(cfg.memoryConfig?.lorebookBudgetCap ?? 2500),
            memoryBudgetCap: Number(cfg.memoryConfig?.memoryBudgetCap ?? 1500),
            maxRecentSummaries: Number(cfg.memoryConfig?.maxRecentSummaries ?? 3),
            maxOnDemandSummaries: Number(cfg.memoryConfig?.maxOnDemandSummaries ?? 3),
            maxOnDemandEntities: Number(cfg.memoryConfig?.maxOnDemandEntities ?? 4),
          },
        };
        const blob = new Blob([JSON.stringify(safePayload, null, 2)], {
          type: 'application/json;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'st-smart-retriever-config-redacted.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus('已导出脱敏配置文件（不含任何 API 密钥或服务账号私钥）。');
      } catch {
        setStatus('导出配置文件失败。');
      }
    });
  }

  if (importInput) {
    importInput.addEventListener('change', async () => {
      try {
        const file = importInput.files?.[0];
        if (!file) return;
        if (file.size > 512 * 1024) {
          setStatus('配置文件过大（超过 512 KB），已拒绝导入。');
          return;
        }
        const raw = await file.text();
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          setStatus('导入失败：不是合法的 JSON 配置文件。');
          return;
        }
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          parsed.type === 'service_account' ||
          typeof parsed.private_key === 'string'
        ) {
          setStatus('已拒绝导入：检测到服务账号凭证，请前往 Vertex AI 凭证入口导入。');
          return;
        }
        if (parsed.format !== 'st-smart-retriever-redacted-config') {
          setStatus('导入失败：仅支持本扩展导出的脱敏配置 JSON 文件。');
          return;
        }
        mutateConfig(
          getHostContext,
          (d) => {
            if (typeof parsed.reuseOnSwipe === 'boolean') d.reuseOnSwipe = parsed.reuseOnSwipe;
            if (parsed.ui && typeof parsed.ui === 'object') {
              d.ui = {
                showInlineCard: parsed.ui.showInlineCard !== false,
                showErrorToast: parsed.ui.showErrorToast !== false,
              };
            }
            if (parsed.retrieval && typeof parsed.retrieval === 'object') {
              if (parsed.retrieval.retrievalInputMode === 'full' || parsed.retrieval.retrievalInputMode === 'index') {
                d.retrieval.retrievalInputMode = parsed.retrieval.retrievalInputMode;
              }
              if (parsed.retrieval.injectionMode === 'native_trigger' || parsed.retrieval.injectionMode === 'cache_first') {
                d.retrieval.injectionMode = parsed.retrieval.injectionMode;
              }
              if (typeof parsed.retrieval.enableSummary === 'boolean') {
                d.retrieval.enableSummary = parsed.retrieval.enableSummary;
              }
              if (Number.isFinite(Number(parsed.retrieval.historyFloors))) {
                d.retrieval.historyFloors = Number(parsed.retrieval.historyFloors);
              }
              if (Number.isFinite(Number(parsed.retrieval.maxEntries))) {
                d.retrieval.maxEntries = Number(parsed.retrieval.maxEntries);
              }
              if (Number.isFinite(Number(parsed.retrieval.mainInjectBudget))) {
                d.retrieval.mainInjectBudget = Number(parsed.retrieval.mainInjectBudget);
              }
              if (Number.isFinite(Number(parsed.retrieval.injectDepth))) {
                d.retrieval.injectDepth = Number(parsed.retrieval.injectDepth);
              }
              if (parsed.retrieval.injectRole === 'user' || parsed.retrieval.injectRole === 'system') {
                d.retrieval.injectRole = parsed.retrieval.injectRole;
              }
              if (Number.isFinite(Number(parsed.retrieval.indexPreviewChars))) {
                d.retrieval.indexPreviewChars = Number(parsed.retrieval.indexPreviewChars);
              }
            }
            if (parsed.advanced && typeof parsed.advanced === 'object') {
              if (Number.isFinite(Number(parsed.advanced.maxOutputTokens))) {
                d.advanced.maxOutputTokens = Number(parsed.advanced.maxOutputTokens);
              }
              if (Number.isFinite(Number(parsed.advanced.totalTimeoutMs))) {
                d.advanced.totalTimeoutMs = Number(parsed.advanced.totalTimeoutMs);
              }
              if (Number.isFinite(Number(parsed.advanced.auxContextLimit))) {
                d.advanced.auxContextLimit = Number(parsed.advanced.auxContextLimit);
              }
              if (Number.isFinite(Number(parsed.advanced.maxRetries))) {
                d.advanced.maxRetries = Number(parsed.advanced.maxRetries);
              }
              if (typeof parsed.advanced.forceJsonMode === 'boolean') {
                d.advanced.forceJsonMode = parsed.advanced.forceJsonMode;
              }
            }
            if (parsed.memoryConfig && typeof parsed.memoryConfig === 'object') {
              if (!d.memoryConfig || typeof d.memoryConfig !== 'object') {
                d.memoryConfig = {};
              }
              if (typeof parsed.memoryConfig.enabled === 'boolean') {
                d.memoryConfig.enabled = parsed.memoryConfig.enabled;
              }
              if (Number.isFinite(Number(parsed.memoryConfig.recentWindowFloors))) {
                d.memoryConfig.recentWindowFloors = Math.max(
                  0,
                  Math.min(100, Math.floor(Number(parsed.memoryConfig.recentWindowFloors))),
                );
              }
              if (Number.isFinite(Number(parsed.memoryConfig.lorebookBudgetCap))) {
                d.memoryConfig.lorebookBudgetCap = Math.max(
                  100,
                  Math.min(100000, Math.floor(Number(parsed.memoryConfig.lorebookBudgetCap))),
                );
              }
              if (Number.isFinite(Number(parsed.memoryConfig.memoryBudgetCap))) {
                d.memoryConfig.memoryBudgetCap = Math.max(
                  100,
                  Math.min(100000, Math.floor(Number(parsed.memoryConfig.memoryBudgetCap))),
                );
              }
              if (Number.isFinite(Number(parsed.memoryConfig.maxRecentSummaries))) {
                d.memoryConfig.maxRecentSummaries = Math.max(
                  0,
                  Math.min(3, Math.floor(Number(parsed.memoryConfig.maxRecentSummaries))),
                );
              }
              if (Number.isFinite(Number(parsed.memoryConfig.maxOnDemandSummaries))) {
                d.memoryConfig.maxOnDemandSummaries = Math.max(
                  0,
                  Math.min(3, Math.floor(Number(parsed.memoryConfig.maxOnDemandSummaries))),
                );
              }
              if (Number.isFinite(Number(parsed.memoryConfig.maxOnDemandEntities))) {
                d.memoryConfig.maxOnDemandEntities = Math.max(
                  0,
                  Math.min(4, Math.floor(Number(parsed.memoryConfig.maxOnDemandEntities))),
                );
              }
            }
          },
          { reason: 'import_redacted_config' },
        );
        syncFormFromConfig();
        setStatus('已导入脱敏配置并应用参数（未触碰任何已保存的 API 密钥或记忆空间）。');
      } catch {
        setStatus('读取配置文件时发生异常。');
      } finally {
        importInput.value = '';
      }
    });
  }
}

/**
 * 绑定「前尘记忆管理」交互事件（提炼预览、多卡片勾选手改落盘、仅重试同步、放弃草稿、归属确认与分类筛选）
 */
function bindMemoryManagementControls() {
  const startInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_mem_start_floor'));
  const endInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_mem_end_floor'));
  const extractBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_extract_btn'));
  const commitBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_commit_btn'));
  const retryBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_retry_btn'));
  const discardBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_discard_btn'));
  const confirmBindBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_confirm_bind_btn'));
  const filterBar = queryPanelEl('st_sr_mem_filter_bar');
  const feedbackEl = queryPanelEl('st_sr_mem_feedback');
  const commitFeedbackEl = queryPanelEl('st_sr_mem_commit_feedback');
  const draftTitleInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_mem_draft_title'));
  const draftContentArea = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_mem_draft_content'));

  const setFeedback = (/** @type {string} */ msg) => {
    if (feedbackEl) feedbackEl.textContent = msg;
  };
  const setCommitFeedback = (/** @type {string} */ msg) => {
    if (commitFeedbackEl) commitFeedbackEl.textContent = msg;
  };

  if (filterBar) {
    const filterBtns = filterBar.querySelectorAll('.st-sr-mem-filter-btn');
    for (const btn of filterBtns) {
      btn.addEventListener('click', () => {
        const nextFilter = btn.getAttribute('data-mem-filter');
        if (
          nextFilter === 'all' ||
          nextFilter === 'summary' ||
          nextFilter === 'character' ||
          nextFilter === 'quest' ||
          nextFilter === 'faction'
        ) {
          activeMemoryFilter = nextFilter;
          void renderMemoryManagementUI({ preserveInputs: true });
        }
      });
    }
  }

  const purgeBtn = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_mem_purge_invalidated_btn')
  );
  const purgeConfirmBar = queryPanelEl('st_sr_mem_purge_confirm_bar');
  const purgeConfirmYes = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_mem_purge_confirm_yes')
  );
  const purgeConfirmNo = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_mem_purge_confirm_no')
  );
  const cardsFeedbackEl = queryPanelEl('st_sr_mem_cards_feedback');
  if (purgeBtn && purgeConfirmBar) {
    purgeBtn.addEventListener('click', () => {
      if (purgeBtn.disabled) return;
      purgeConfirmBar.hidden = !purgeConfirmBar.hidden;
    });
  }
  if (purgeConfirmNo && purgeConfirmBar) {
    purgeConfirmNo.addEventListener('click', () => {
      purgeConfirmBar.hidden = true;
    });
  }
  if (purgeConfirmYes && purgeConfirmBar) {
    purgeConfirmYes.addEventListener('click', async () => {
      const targetSpaceId = purgeBtn?.dataset.spaceId || '';
      if (!targetSpaceId) {
        purgeConfirmBar.hidden = true;
        return;
      }
      purgeConfirmYes.disabled = true;
      try {
        const res = await purgeInvalidatedMemoryBookEntries(targetSpaceId);
        purgeConfirmBar.hidden = true;
        if (cardsFeedbackEl) {
          cardsFeedbackEl.textContent = res.ok
            ? `已物理清理 ${res.removedCount || 0} 条已失效隔离条目。`
            : res.userMessage || '批量清理失败，请重试。';
        }
        await renderMemoryManagementUI({ preserveInputs: true });
      } finally {
        purgeConfirmYes.disabled = false;
      }
    });
  }

  if (startInput) {
    startInput.addEventListener('input', () => {
      startInput.dataset.userEdited = '1';
    });
  }
  if (endInput) {
    endInput.addEventListener('input', () => {
      endInput.dataset.userEdited = '1';
    });
  }

  if (confirmBindBtn) {
    confirmBindBtn.addEventListener('click', async () => {
      const res = await confirmCurrentMemorySpaceBinding(getHostContext);
      setFeedback(res.ok ? '已确认当前记忆空间归属。' : '当前会话无法确认记忆空间归属。');
      await renderMemoryManagementUI({ preserveInputs: true });
    });
  }

  if (extractBtn) {
    extractBtn.addEventListener('click', async () => {
      if (memoryOpInProgress && memoryExtractAbortController) {
        // 提炼进行中：按钮切换为「取消提炼」，立即中止在途 AbortController 并恢复可点
        memoryExtractToken += 1;
        try {
          memoryExtractAbortController.abort(new DOMException('Manual extraction cancelled', 'AbortError'));
        } catch {
          // ignore
        }
        memoryExtractAbortController = null;
        memoryOpInProgress = false;
        extractBtn.disabled = false;
        extractBtn.textContent = '提炼纪要';
        setFeedback('已取消提炼。');
        setCommitFeedback('');
        emitLiveStatusToast({
          kind: 'memory',
          phase: 'success',
          text: '已取消提炼',
          reason: 'manual_extract_cancelled',
        });
        appendSanitizedTimelineLogSync({
          status: 'skipped',
          reason: 'manual_memory_extract_cancelled',
          latencyMs: 0,
        });
        return;
      }
      if (memoryOpInProgress) return;
      memoryOpInProgress = true;
      memoryExtractToken += 1;
      const myToken = memoryExtractToken;
      const extractAbort = new AbortController();
      memoryExtractAbortController = extractAbort;
      const mySessionGen = uiSessionGeneration;
      const lockedExtractSession = captureMemoryImportSessionSnapshot(getHostContext());
      extractBtn.disabled = false;
      extractBtn.textContent = '取消提炼';
      setCommitFeedback('');
      setMemoryErrorSnippetUI('');
      setFeedback('正在调用辅助模型联合提炼所选区间纪要与实体档案（仅取材授权可见对话）...');
      emitLiveStatusToast({
        kind: 'memory',
        phase: 'running',
        text: '前尘记忆整理中…',
        reason: 'manual_extract_start',
      });
      try {
        const sFloor = Number(startInput?.value) || 1;
        const eFloor = Number(endInput?.value) || sFloor;
        const res = await extractManualSummaryProposal(getHostContext, {
          startFloor: sFloor,
          endFloor: eFloor,
          onlyFillGaps: true,
          triggerSource: 'manual',
          signal: extractAbort.signal,
        });
        if (
          myToken !== memoryExtractToken ||
          mySessionGen !== uiSessionGeneration ||
          !isImportSessionSnapshotMatching(lockedExtractSession, getHostContext())
        ) {
          return;
        }
        if (!res.ok || !res.proposal || !String(res.proposal.content || '').trim()) {
          activeMemoryDraft = null;
          setFeedback(
            res?.userMessage || '纪要提炼失败：解析后纪要正文为空，已拒绝生成空草稿。',
          );
          emitLiveStatusToast({
            kind: 'memory',
            phase: 'error',
            text: res?.userMessage || '前尘记忆整理失败',
            reason: res?.reason || 'manual_extract_failed',
          });
          appendSanitizedTimelineLogSync({
            status: res?.reason === 'aborted' ? 'skipped' : 'error',
            reason: `manual_memory_extract_failed (${res?.reason || 'unknown'})`,
            latencyMs: 0,
          });
          setMemoryErrorSnippetUI(res?.errorSnippet || '');
          await renderMemoryManagementUI({ preserveInputs: true });
          return;
        }
        activeMemoryDraft = res.proposal;
        setMemoryErrorSnippetUI('');
        const cCount = Array.isArray(res.characterProposals) ? res.characterProposals.length : 0;
        const qCount = Array.isArray(res.questProposals) ? res.questProposals.length : 0;
        const extraParts = [];
        if (cCount > 0) extraParts.push(`${cCount} 张人物卡`);
        if (qCount > 0) extraParts.push(`${qCount} 张任务卡`);
        const extraSuffix = extraParts.length > 0 ? `（含 ${extraParts.join('、')}）` : '';
        setFeedback(
          `已提炼 ${res.targetRange[0]}–${res.targetRange[1]} 层纪要草稿${extraSuffix}，可在下方勾选手改后点击「确认落盘」。`,
        );
        emitLiveStatusToast({
          kind: 'memory',
          phase: 'success',
          text: '记忆提炼完成',
          reason: 'manual_extract_done',
        });
        await renderMemoryManagementUI({ preserveInputs: true, forceFillDraft: true });
      } finally {
        if (myToken === memoryExtractToken) {
          memoryOpInProgress = false;
          memoryExtractAbortController = null;
          extractBtn.disabled = false;
          extractBtn.textContent = '提炼纪要';
        }
      }
    });
  }

  if (commitBtn) {
    commitBtn.addEventListener('click', async () => {
      if (memoryOpInProgress || !activeMemoryDraft) return;
      const draftSnapshot = /** @type {any} */ (activeMemoryDraft).sourceSessionSnapshot;
      if (draftSnapshot && !isImportSessionSnapshotMatching(draftSnapshot, getHostContext())) {
        activeMemoryDraft = null;
        setFeedback('已阻止落盘：草稿所属会话与当前会话不一致，已清空旧草稿。');
        setCommitFeedback('落盘已中止：会话已切换');
        await renderMemoryManagementUI();
        return;
      }
      memoryOpInProgress = true;
      commitBtn.disabled = true;
      const commitStartedAt = performance.now();
      setFeedback('正在安全落盘至插件独立记忆书库并执行 IndexedDB 回读核验...');
      setCommitFeedback('记忆落盘中…');
      emitLiveStatusToast({
        kind: 'memory',
        phase: 'running',
        text: '记忆落盘中…',
        reason: 'memory_commit_start',
      });
      try {
        const entitySelections = Array.isArray(activeMemoryDraft.entityProposals)
          ? activeMemoryDraft.entityProposals.map((ep) => ({
              entityId: ep.entityId,
              selected: ep.selected !== false,
              ...(typeof ep.editedContent === 'string' ? { editedContent: ep.editedContent } : {}),
            }))
          : [];
        const res = await commitMemorySummaryProposal(getHostContext, activeMemoryDraft, {
          editedTitle: draftTitleInput?.value ?? activeMemoryDraft.title,
          editedContent: activeMemoryDraft.noNewFacts
            ? ''
            : draftContentArea?.value ?? activeMemoryDraft.content,
          entitySelections,
        });
        setFeedback(res.userMessage);
        setCommitFeedback(res.ok ? `落盘成功：${res.userMessage}` : `落盘失败：${res.userMessage}`);
        emitLiveStatusToast({
          kind: 'memory',
          phase: res.ok ? 'success' : 'error',
          text: res.ok ? '记忆落盘成功' : '记忆落盘失败',
          reason: res.reason || (res.ok ? 'confirmed' : 'failed'),
        });
        appendSanitizedTimelineLogSync({
          status: res.ok ? 'ok' : res.status === 'deferred_foreground_busy' ? 'skipped' : 'error',
          reason: `memory_commit_${res.ok ? 'ok' : 'failed'} (${res.reason || res.status || 'unknown'})`,
          latencyMs: Math.round(performance.now() - commitStartedAt),
        });
        if (res.ok) {
          activeMemoryDraft = null;
          setMemoryErrorSnippetUI('');
          if (startInput) delete startInput.dataset.userEdited;
          if (endInput) delete endInput.dataset.userEdited;
          await renderLorebookChecklistUI({ forceHostRefresh: false });
        }
        await renderMemoryManagementUI();
        void renderMemoryBooksUI();
      } finally {
        memoryOpInProgress = false;
        commitBtn.disabled = false;
      }
    });
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', async () => {
      if (memoryOpInProgress) return;
      memoryOpInProgress = true;
      retryBtn.disabled = true;
      const retryStartedAt = performance.now();
      setFeedback('正在将待核对草稿写入插件独立记忆书库并执行 IndexedDB 回读核验（0 额外辅助 AI 调用）...');
      setCommitFeedback('记忆落盘中…');
      emitLiveStatusToast({
        kind: 'memory',
        phase: 'running',
        text: '记忆落盘中…',
        reason: 'memory_retry_start',
      });
      try {
        const res = await retrySyncPendingMemoryBatch(getHostContext);
        setFeedback(res.userMessage);
        setCommitFeedback(res.ok ? `落盘成功：${res.userMessage}` : `落盘失败：${res.userMessage}`);
        emitLiveStatusToast({
          kind: 'memory',
          phase: res.ok ? 'success' : 'error',
          text: res.ok ? '记忆落盘成功' : '记忆落盘失败',
          reason: res.reason || (res.ok ? 'confirmed' : 'failed'),
        });
        appendSanitizedTimelineLogSync({
          status: res.ok ? 'ok' : 'error',
          reason: `memory_retry_${res.ok ? 'ok' : 'failed'} (${res.reason || res.status || 'unknown'})`,
          latencyMs: Math.round(performance.now() - retryStartedAt),
        });
        if (res.ok) {
          activeMemoryDraft = null;
          setMemoryErrorSnippetUI('');
          if (startInput) delete startInput.dataset.userEdited;
          if (endInput) delete endInput.dataset.userEdited;
          await renderLorebookChecklistUI({ forceHostRefresh: false });
        }
        await renderMemoryManagementUI();
        void renderMemoryBooksUI();
      } finally {
        memoryOpInProgress = false;
        retryBtn.disabled = false;
      }
    });
  }

  if (discardBtn) {
    discardBtn.addEventListener('click', async () => {
      activeMemoryDraft = null;
      setMemoryErrorSnippetUI('');
      await discardPendingMemoryBatch(getHostContext);
      setFeedback('已放弃待核对草稿。');
      setCommitFeedback('已放弃待核对草稿。');
      await renderMemoryManagementUI({ preserveInputs: true });
    });
  }
}

// ==================== v2.0.11 P3：最近发包透视镜 & P4：辅助 AI 提示词打磨台 ====================

/** @type {'main' | 'live' | 'extract'} */
let activeInspectorTab = 'main';
let lastInspectorCopyText = '';

/**
 * Android TauriTavern / WebView 兼容的剪贴板写入（优先 Clipboard API，降级 execCommand）
 * @param {string} text
 * @returns {Promise<boolean>}
 */
async function copyTextWithFallback(text) {
  const payload = String(text || '');
  if (!payload) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(payload);
      return true;
    }
  } catch {
    // 降级到 textarea + execCommand
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = payload;
    ta.setAttribute('readonly', 'readonly');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, payload.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

/**
 * 创建可折叠透视代码块（移动端 320/360px 强制折行 0 横向溢出）
 * @param {string} title
 * @param {string} content
 * @param {boolean} [openByDefault]
 * @returns {HTMLDetailsElement}
 */
function createInspectorCodeBlock(title, content, openByDefault = false) {
  const details = document.createElement('details');
  details.className = 'st-sr-paste-details st-sr-inspector-block';
  if (openByDefault) details.open = true;

  const summary = document.createElement('summary');
  summary.className = 'st-sr-paste-summary';
  summary.textContent = `${title}（${String(content || '').length} 字）`;

  const pre = document.createElement('pre');
  pre.className = 'st-sr-inspector-pre';
  pre.textContent = content || '（空）';

  details.appendChild(summary);
  details.appendChild(pre);
  return details;
}

/**
 * 渲染工作台「最近发包透视镜」（按当前会话 spaceId 隔离，0 密钥泄露）
 */
function renderPacketInspectorUI() {
  if (!mountedPanelRoot) return;
  const metaEl = queryPanelEl('st_sr_inspector_meta');
  const bodyEl = queryPanelEl('st_sr_inspector_body');
  const tabsEl = queryPanelEl('st_sr_inspector_tabs');
  if (!bodyEl) return;

  if (tabsEl) {
    const btns = tabsEl.querySelectorAll('.st-sr-inspector-tab');
    for (const btn of btns) {
      const t = btn.getAttribute('data-inspector-tab') || 'main';
      const active = t === activeInspectorTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  const sessionKey = getActiveMemorySpaceId(getHostContext());
  const bundle = getInspectorSnapshotForSession(sessionKey);
  bodyEl.replaceChildren();
  lastInspectorCopyText = '';

  const formatTime = (/** @type {string} */ iso) => {
    if (!iso) return '-';
    try {
      return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
    } catch {
      return iso;
    }
  };

  if (activeInspectorTab === 'main') {
    const snap = bundle.mainInjection;
    if (!snap) {
      if (metaEl) metaEl.textContent = '本会话尚未触发主 AI 注入';
      const empty = document.createElement('div');
      empty.className = 'st-sr-hint';
      empty.textContent = '发送一条消息触发检索与注入后，此处将展示主模型实际收到的完整注入文本与命中清单。';
      bodyEl.appendChild(empty);
      return;
    }
    if (metaEl) {
      metaEl.textContent = `时间 ${formatTime(snap.timestamp)} · ${snap.charCount} 字 · 约 ${snap.estimatedTokens} tok · 命中 ${snap.hitItems.length} 项`;
    }
    lastInspectorCopyText = snap.fullText || '';

    const hitBox = document.createElement('div');
    hitBox.className = 'st-sr-inspector-hits';
    const hitTitle = document.createElement('div');
    hitTitle.className = 'st-sr-debug-subtitle';
    hitTitle.textContent = `命中条目清单（共 ${snap.hitItems.length} 项）`;
    hitBox.appendChild(hitTitle);

    if (snap.hitItems.length === 0) {
      const none = document.createElement('div');
      none.className = 'st-sr-hint';
      none.textContent = '（无命中条目）';
      hitBox.appendChild(none);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'st-sr-inspector-hit-list';
      for (const h of snap.hitItems) {
        const li = document.createElement('li');
        li.className = 'st-sr-inspector-hit-item';
        const codePart = h.code ? `[${h.code}] ` : '';
        const srcPart = h.source ? ` · ${h.source}` : '';
        li.textContent = `${h.type} · ${codePart}${h.title || '未命名'}${srcPart}`;
        ul.appendChild(li);
      }
      hitBox.appendChild(ul);
    }
    bodyEl.appendChild(hitBox);
    bodyEl.appendChild(createInspectorCodeBlock('主 AI 实际注入完整文本', snap.fullText || '', true));
    return;
  }

  const appendAssembledMessagesAndThought = (/** @type {any} */ snap) => {
    const msgs = Array.isArray(snap.messages) ? snap.messages : [];
    if (msgs.length > 0) {
      msgs.forEach((/** @type {any} */ m, /** @type {number} */ idx) => {
        const roleTag = `[${String(m.role || 'user').toUpperCase()}]`;
        const namePart = m.name ? ` ${m.name}` : ` 段落 #${idx + 1}`;
        bodyEl.appendChild(
          createInspectorCodeBlock(`${roleTag}${namePart}`, m.content || '', m.role !== 'system'),
        );
      });
    } else {
      bodyEl.appendChild(createInspectorCodeBlock('[SYSTEM] System Prompt（最终生效原文）', snap.systemPrompt, false));
      bodyEl.appendChild(createInspectorCodeBlock('[USER] User Payload', snap.userPayload, true));
    }
    if (snap.thought) {
      bodyEl.appendChild(createInspectorCodeBlock('辅助 AI 思考要点 (<thought>)', snap.thought, false));
    }
    bodyEl.appendChild(createInspectorCodeBlock('辅助 AI 原始返回', snap.rawResponse, true));
  };

  const formatCopyPayloadForAux = (/** @type {any} */ snap) => {
    const msgs = Array.isArray(snap.messages) ? snap.messages : [];
    const parts =
      msgs.length > 0
        ? msgs.map(
            (/** @type {any} */ m, /** @type {number} */ idx) =>
              `=== [${String(m.role || 'user').toUpperCase()}] ${m.name || `Block #${idx + 1}`} ===\n${m.content || ''}`,
          )
        : [
            `=== System Prompt ===\n${snap.systemPrompt || ''}`,
            `=== User Payload ===\n${snap.userPayload || ''}`,
          ];
    if (snap.thought) {
      parts.push(`=== Thought ===\n${snap.thought}`);
    }
    parts.push(`=== Raw Response ===\n${snap.rawResponse || ''}`);
    return parts.join('\n\n');
  };

  if (activeInspectorTab === 'live') {
    const snap = bundle.liveStateCall;
    if (!snap) {
      if (metaEl) metaEl.textContent = '本会话尚未触发高频实时 / AR 调用';
      const empty = document.createElement('div');
      empty.className = 'st-sr-hint';
      empty.textContent = '触发一次「刷新实时状态」后，此处将展示发给辅助 AI 的多段消息、思考要点与原始返回。';
      bodyEl.appendChild(empty);
      return;
    }
    const statusTxt = snap.parseOk ? 'JSON 解析成功' : `失败 (${snap.parseReason || 'error'})`;
    const msgCountTxt = Array.isArray(snap.messages) && snap.messages.length ? ` · ${snap.messages.length} 段` : '';
    if (metaEl) {
      metaEl.textContent = `时间 ${formatTime(snap.timestamp)} · 耗时 ${snap.elapsedMs}ms · ${statusTxt}${msgCountTxt} · ${snap.charCount} 字 · 约 ${snap.estimatedTokens} tok`;
    }
    lastInspectorCopyText = formatCopyPayloadForAux(snap);
    appendAssembledMessagesAndThought(snap);
    return;
  }

  const snap = bundle.extractionCall;
  if (!snap) {
    if (metaEl) metaEl.textContent = '本会话尚未触发前尘提炼 / AM 调用';
    const empty = document.createElement('div');
    empty.className = 'st-sr-hint';
    empty.textContent = '触发一次「提炼纪要」后，此处将展示发给辅助 AI 的多段消息、思考要点与原始返回。';
    bodyEl.appendChild(empty);
    return;
  }
  const statusTxt = snap.parseOk ? 'JSON 解析成功' : `失败 (${snap.parseReason || 'error'})`;
  const msgCountTxt = Array.isArray(snap.messages) && snap.messages.length ? ` · ${snap.messages.length} 段` : '';
  if (metaEl) {
    metaEl.textContent = `时间 ${formatTime(snap.timestamp)} · ${snap.rangeLabel || ''} · 耗时 ${snap.elapsedMs}ms · ${statusTxt}${msgCountTxt} · ${snap.charCount} 字 · 约 ${snap.estimatedTokens} tok`;
  }
  lastInspectorCopyText = formatCopyPayloadForAux(snap);

  if (snap.summaryBrief) {
    const briefEl = document.createElement('div');
    briefEl.className = 'st-sr-hint';
    briefEl.textContent = `结果摘要：${snap.summaryBrief}`;
    bodyEl.appendChild(briefEl);
  }
  appendAssembledMessagesAndThought(snap);
}

/** @type {'liveState' | 'summary' | 'retrieval'} */
let activePromptSuiteKey = 'liveState';
/** @type {Record<'liveState' | 'summary' | 'retrieval', Array<Record<string, any>> | null>} */
const promptWorkbenchDrafts = {
  liveState: null,
  summary: null,
  retrieval: null,
};

/**
 * 加载指定套组在工作台编辑态中的段落副本
 * @param {'liveState' | 'summary' | 'retrieval'} suiteKey
 * @param {boolean} [forceReload]
 */
function ensurePromptWorkbenchDraft(suiteKey, forceReload = false) {
  if (!forceReload && Array.isArray(promptWorkbenchDrafts[suiteKey])) {
    return promptWorkbenchDrafts[suiteKey];
  }
  const cfg = getConfig(getHostContext);
  const resolved = resolveEffectivePromptBlocks(suiteKey, cfg);
  promptWorkbenchDrafts[suiteKey] = resolved.blocks.map((b) => ({ ...b }));
  return promptWorkbenchDrafts[suiteKey];
}

/**
 * 渲染工作台「辅助 AI 提示词打磨台」（v2.0.12 M2：移动端模块化分段编辑器）
 * @param {Record<string, any>} [cfgOpt]
 * @param {{ reloadFromConfig?: boolean }} [opts]
 */
function renderPromptWorkbenchUI(cfgOpt, opts = {}) {
  if (!mountedPanelRoot) return;
  const cfg = cfgOpt || getConfig(getHostContext);
  const suiteKey = activePromptSuiteKey;
  const meta = PROMPT_SUITE_META[suiteKey];
  const resolved = resolveEffectivePromptBlocks(suiteKey, cfg);
  const draftBlocks = ensurePromptWorkbenchDraft(suiteKey, Boolean(opts.reloadFromConfig));

  const tabsEl = queryPanelEl('st_sr_prompt_wb_tabs');
  if (tabsEl) {
    const btns = tabsEl.querySelectorAll('.st-sr-pwb-tab');
    for (const btn of btns) {
      const k = btn.getAttribute('data-pwb-suite') || 'liveState';
      const active = k === suiteKey;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  const badgeEl = queryPanelEl('st_sr_prompt_wb_status_badge');
  if (badgeEl) {
    badgeEl.textContent = resolved.isCustom ? '已自定义' : '默认';
    badgeEl.classList.toggle('is-custom', Boolean(resolved.isCustom));
  }
  const descEl = queryPanelEl('st_sr_prompt_wb_suite_desc');
  if (descEl && meta) {
    descEl.textContent = `${meta.description}（未保存自定义或恢复默认后自动跟随版本内置精修升级）`;
  }

  const fbEl = queryPanelEl('st_sr_prompt_wb_feedback');
  const varsCountEl = queryPanelEl('st_sr_prompt_wb_vars_count');
  if (varsCountEl && meta) {
    varsCountEl.textContent = String(meta.placeholders.length);
  }
  const varsBar = queryPanelEl('st_sr_prompt_wb_vars_bar');
  if (varsBar && meta) {
    varsBar.replaceChildren();
    const chipWrap = document.createElement('div');
    chipWrap.className = 'st-sr-prompt-wb-var-chips';
    for (const item of meta.placeholders) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'st-sr-prompt-wb-var-chip st-sr-pwb-var-btn';
      btn.title = item.desc;
      btn.textContent = `${item.token} · ${item.desc}`;
      btn.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(item.token);
        if (fbEl) {
          fbEl.textContent = ok ? `已复制占位符 ${item.token}` : `占位符：${item.token}`;
        }
      });
      chipWrap.appendChild(btn);
    }
    varsBar.appendChild(chipWrap);
  }

  const listEl = queryPanelEl('st_sr_prompt_wb_blocks_list');
  if (!listEl) return;
  listEl.replaceChildren();

  draftBlocks.forEach((blk, idx) => {
    const card = document.createElement('div');
    card.className = `st-sr-pwb-block-card${blk.enabled === false ? ' is-disabled' : ''}${blk.isContract ? ' is-contract' : ''}`;
    card.dataset.blockIndex = String(idx);
    card.dataset.blockId = String(blk.id || '');

    const head = document.createElement('div');
    head.className = 'st-sr-pwb-block-head';

    // 第 1 行：#N ROLE 角色标签 + 完整段落名 + 可选 契约 徽章（绝不与操作按钮挤同行）
    const leftRow = document.createElement('div');
    leftRow.className = 'st-sr-pwb-block-title-row';

    const seqRoleBadge = document.createElement('span');
    seqRoleBadge.className = 'st-sr-pwb-seq st-sr-pwb-role-pill';
    seqRoleBadge.textContent = `#${idx + 1} ${String(blk.role || 'system').toUpperCase()}`;

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'text_pole st-sr-pwb-name-input';
    nameInput.value = String(blk.name || '');
    nameInput.placeholder = `段落 #${idx + 1}`;
    nameInput.setAttribute('aria-label', `段落 ${idx + 1} 名称`);
    nameInput.addEventListener('input', () => {
      blk.name = nameInput.value;
    });

    leftRow.appendChild(seqRoleBadge);
    leftRow.appendChild(nameInput);
    if (blk.isContract) {
      const contractBadge = document.createElement('span');
      contractBadge.className = 'st-sr-badge st-sr-pwb-contract-badge';
      contractBadge.textContent = '契约';
      leftRow.appendChild(contractBadge);
    }

    // 第 2 行：右对齐紧凑操作按钮条
    const ctrlRow = document.createElement('div');
    ctrlRow.className = 'st-sr-pwb-block-ctrls';

    const roleSelect = document.createElement('select');
    roleSelect.className = 'text_pole st-sr-pwb-role-select';
    roleSelect.setAttribute('aria-label', `段落 ${idx + 1} 角色`);
    for (const rVal of ['system', 'user', 'assistant']) {
      const opt = document.createElement('option');
      opt.value = rVal;
      opt.textContent = rVal.toUpperCase();
      if (blk.role === rVal) opt.selected = true;
      roleSelect.appendChild(opt);
    }
    roleSelect.addEventListener('change', () => {
      blk.role = roleSelect.value;
      seqRoleBadge.textContent = `#${idx + 1} ${String(blk.role || 'system').toUpperCase()}`;
    });

    const enableLabel = document.createElement('label');
    enableLabel.className = 'st-sr-pwb-enable-toggle';
    const enableCb = document.createElement('input');
    enableCb.type = 'checkbox';
    enableCb.checked = blk.enabled !== false;
    enableCb.setAttribute('aria-label', `启用段落 ${idx + 1}`);
    enableCb.addEventListener('change', () => {
      blk.enabled = enableCb.checked;
      card.classList.toggle('is-disabled', !blk.enabled);
    });
    const enableTxt = document.createElement('span');
    enableTxt.textContent = '启用';
    enableLabel.appendChild(enableCb);
    enableLabel.appendChild(enableTxt);

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'menu_button st-sr-chip st-sr-pwb-move-up';
    upBtn.textContent = '↑';
    upBtn.title = '上移段落';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => {
      if (idx <= 0) return;
      const tmp = draftBlocks[idx - 1];
      draftBlocks[idx - 1] = draftBlocks[idx];
      draftBlocks[idx] = tmp;
      renderPromptWorkbenchUI(cfg);
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'menu_button st-sr-chip st-sr-pwb-move-down';
    downBtn.textContent = '↓';
    downBtn.title = '下移段落';
    downBtn.disabled = idx === draftBlocks.length - 1;
    downBtn.addEventListener('click', () => {
      if (idx >= draftBlocks.length - 1) return;
      const tmp = draftBlocks[idx + 1];
      draftBlocks[idx + 1] = draftBlocks[idx];
      draftBlocks[idx] = tmp;
      renderPromptWorkbenchUI(cfg);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'menu_button st-sr-chip st-sr-chip-danger st-sr-pwb-del-btn';
    delBtn.textContent = '删除';
    delBtn.disabled = draftBlocks.length <= 1;

    const delConfirmBar = document.createElement('div');
    delConfirmBar.className = 'st-sr-inline-confirm-bar is-compact';
    delConfirmBar.hidden = true;
    const delConfirmTxt = document.createElement('span');
    delConfirmTxt.className = 'st-sr-inline-confirm-text';
    delConfirmTxt.textContent = `确认删除段落「${blk.name || `#${idx + 1}`}」？`;
    const delConfirmActions = document.createElement('div');
    delConfirmActions.className = 'st-sr-inline-confirm-actions';
    const delYes = document.createElement('button');
    delYes.type = 'button';
    delYes.className = 'menu_button st-sr-chip st-sr-chip-danger st-sr-pwb-del-confirm';
    delYes.textContent = '确认删除';
    delYes.addEventListener('click', () => {
      if (draftBlocks.length <= 1) return;
      draftBlocks.splice(idx, 1);
      renderPromptWorkbenchUI(cfg);
      if (fbEl) fbEl.textContent = '已移除该段落（点「保存自定义」后生效）。';
    });
    const delNo = document.createElement('button');
    delNo.type = 'button';
    delNo.className = 'menu_button st-sr-chip';
    delNo.textContent = '取消';
    delNo.addEventListener('click', () => {
      delConfirmBar.hidden = true;
    });
    delConfirmActions.appendChild(delYes);
    delConfirmActions.appendChild(delNo);
    delConfirmBar.appendChild(delConfirmTxt);
    delConfirmBar.appendChild(delConfirmActions);

    delBtn.addEventListener('click', () => {
      delConfirmBar.hidden = !delConfirmBar.hidden;
    });

    ctrlRow.appendChild(roleSelect);
    ctrlRow.appendChild(enableLabel);
    ctrlRow.appendChild(upBtn);
    ctrlRow.appendChild(downBtn);
    ctrlRow.appendChild(delBtn);

    head.appendChild(leftRow);
    head.appendChild(ctrlRow);
    card.appendChild(head);
    card.appendChild(delConfirmBar);

    const ta = document.createElement('textarea');
    ta.className = 'text_pole st-sr-textarea st-sr-prompt-wb-textarea st-sr-pwb-content-input';
    ta.rows = Math.max(4, Math.min(12, String(blk.content || '').split('\n').length + 1));
    ta.value = String(blk.content || '');
    ta.setAttribute('aria-label', `段落 ${idx + 1} 内容`);
    ta.addEventListener('input', () => {
      blk.content = ta.value;
    });

    if (blk.isContract) {
      const details = document.createElement('details');
      details.className = 'st-sr-paste-details st-sr-pwb-contract-details';
      const summary = document.createElement('summary');
      summary.className = 'st-sr-paste-summary';
      summary.textContent = '展开查看 / 微调输出契约（默认折叠防误改 JSON 结构）';
      details.appendChild(summary);
      details.appendChild(ta);
      card.appendChild(details);
    } else {
      card.appendChild(ta);
    }

    listEl.appendChild(card);
  });
}

/**
 * 绑定 P3 透视镜与 M2 模块化提示词打磨台交互事件
 */
function bindInspectorAndPromptWorkbenchControls() {
  const tabsEl = queryPanelEl('st_sr_inspector_tabs');
  const copyBtn = queryPanelEl('st_sr_inspector_copy_btn');
  const clearBtn = queryPanelEl('st_sr_inspector_clear_btn');
  const inspectorFeedback = queryPanelEl('st_sr_inspector_feedback');

  if (tabsEl) {
    const btns = tabsEl.querySelectorAll('.st-sr-inspector-tab');
    for (const btn of btns) {
      btn.addEventListener('click', () => {
        const nextTab = btn.getAttribute('data-inspector-tab');
        if (nextTab === 'main' || nextTab === 'live' || nextTab === 'extract') {
          activeInspectorTab = nextTab;
          if (inspectorFeedback) inspectorFeedback.textContent = '';
          renderPacketInspectorUI();
        }
      });
    }
  }

  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      if (!lastInspectorCopyText) {
        if (inspectorFeedback) inspectorFeedback.textContent = '当前标签暂无可复制的内容。';
        return;
      }
      const ok = await copyTextWithFallback(lastInspectorCopyText);
      if (inspectorFeedback) {
        inspectorFeedback.textContent = ok
          ? `已复制当前透视内容（${lastInspectorCopyText.length} 字）。`
          : '剪贴板写入受限，请展开下方文本块长按全选复制。';
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      clearInspectorSnapshots();
      if (inspectorFeedback) inspectorFeedback.textContent = '已清空本会话透视快照。';
    });
  }

  // M2：套组切换与操作栏
  const pwbTabs = queryPanelEl('st_sr_prompt_wb_tabs');
  const pwbFb = queryPanelEl('st_sr_prompt_wb_feedback');
  const setPwbFeedback = (/** @type {string} */ msg) => {
    if (pwbFb) pwbFb.textContent = msg;
  };

  if (pwbTabs) {
    const btns = pwbTabs.querySelectorAll('.st-sr-pwb-tab');
    for (const btn of btns) {
      btn.addEventListener('click', () => {
        const nextSuite = btn.getAttribute('data-pwb-suite');
        if (nextSuite === 'liveState' || nextSuite === 'summary' || nextSuite === 'retrieval') {
          activePromptSuiteKey = nextSuite;
          setPwbFeedback('');
          renderPromptWorkbenchUI();
        }
      });
    }
  }

  const addBtn = queryPanelEl('st_sr_prompt_wb_add_btn');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      const blocks = ensurePromptWorkbenchDraft(activePromptSuiteKey);
      blocks.push({
        id: `custom_${Date.now().toString(36)}_${blocks.length + 1}`,
        name: `自定义段落 #${blocks.length + 1}`,
        role: 'system',
        enabled: true,
        content: '',
      });
      renderPromptWorkbenchUI();
      setPwbFeedback('已新增段落，编辑后点「保存自定义」生效。');
    });
  }

  const saveBtn = queryPanelEl('st_sr_prompt_wb_save_btn');
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      const suiteKey = activePromptSuiteKey;
      const blocks = ensurePromptWorkbenchDraft(suiteKey).map((b, i) => ({
        id: String(b.id || `blk_${i + 1}`).trim() || `blk_${i + 1}`,
        name: String(b.name || `段落 #${i + 1}`).trim() || `段落 #${i + 1}`,
        role: b.role === 'user' || b.role === 'assistant' ? b.role : 'system',
        enabled: b.enabled !== false,
        content: String(b.content || ''),
        ...(b.isContract ? { isContract: true } : {}),
      }));
      mutateConfig(getHostContext, (d) => {
        if (!d.memoryConfig.customPromptBlocks || typeof d.memoryConfig.customPromptBlocks !== 'object') {
          d.memoryConfig.customPromptBlocks = { liveState: null, summary: null, retrieval: null };
        }
        d.memoryConfig.customPromptBlocks[suiteKey] = blocks;
        if (suiteKey === 'liveState') d.memoryConfig.customLiveStatePrompt = '';
        if (suiteKey === 'summary') d.memoryConfig.customSummaryPrompt = '';
      });
      promptWorkbenchDrafts[suiteKey] = blocks.map((b) => ({ ...b }));
      renderPromptWorkbenchUI(undefined, { reloadFromConfig: true });
      setPwbFeedback(`已保存「${PROMPT_SUITE_META[suiteKey].label}」自定义分段提示词（共 ${blocks.length} 段），下次调用即刻生效。`);
    });
  }

  const resetBtn = queryPanelEl('st_sr_prompt_wb_reset_btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      const suiteKey = activePromptSuiteKey;
      mutateConfig(getHostContext, (d) => {
        if (!d.memoryConfig.customPromptBlocks || typeof d.memoryConfig.customPromptBlocks !== 'object') {
          d.memoryConfig.customPromptBlocks = { liveState: null, summary: null, retrieval: null };
        }
        d.memoryConfig.customPromptBlocks[suiteKey] = null;
        if (suiteKey === 'liveState') d.memoryConfig.customLiveStatePrompt = '';
        if (suiteKey === 'summary') d.memoryConfig.customSummaryPrompt = '';
        if (suiteKey === 'retrieval') {
          d.retrieval.systemPrompt = getDefaultSystemPromptForSummaryMode(
            Boolean(d.retrieval?.enableSummary),
          );
        }
      });
      promptWorkbenchDrafts[suiteKey] = getDefaultPromptBlocks(suiteKey);
      if (suiteKey === 'retrieval') syncFormFromConfig();
      renderPromptWorkbenchUI(undefined, { reloadFromConfig: true });
      setPwbFeedback(`已恢复「${PROMPT_SUITE_META[suiteKey].label}」为内置默认分段（后续版本将自动跟随升级）。`);
    });
  }

  const exportBtn = queryPanelEl('st_sr_prompt_wb_export_btn');
  if (exportBtn) {
    exportBtn.addEventListener('click', async () => {
      const suiteKey = activePromptSuiteKey;
      const jsonStr = exportPromptBlocksJson(suiteKey, ensurePromptWorkbenchDraft(suiteKey));
      try {
        const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ST-SmartRetriever-prompt-${suiteKey}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setPwbFeedback(`已导出 JSON 文件（ST-SmartRetriever-prompt-${suiteKey}.json）。`);
      } catch {
        const copied = await copyTextWithFallback(jsonStr);
        setPwbFeedback(
          copied
            ? '当前环境下载受限，已自动将导出 JSON 复制到剪贴板。'
            : '导出受限，请点「复制 JSON」手动备份。',
        );
      }
    });
  }

  const copyJsonBtn = queryPanelEl('st_sr_prompt_wb_copy_json_btn');
  if (copyJsonBtn) {
    copyJsonBtn.addEventListener('click', async () => {
      const suiteKey = activePromptSuiteKey;
      const jsonStr = exportPromptBlocksJson(suiteKey, ensurePromptWorkbenchDraft(suiteKey));
      const ok = await copyTextWithFallback(jsonStr);
      setPwbFeedback(
        ok
          ? `已复制「${PROMPT_SUITE_META[suiteKey].label}」提示词 JSON（${jsonStr.length} 字）。`
          : '剪贴板写入受限，请尝试使用「导出 JSON」。',
      );
    });
  }

  const importBtn = queryPanelEl('st_sr_prompt_wb_import_btn');
  const importBox = queryPanelEl('st_sr_prompt_wb_import_box');
  const importFile = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_prompt_wb_import_file'));
  const importTextarea = /** @type {HTMLTextAreaElement | null} */ (
    queryPanelEl('st_sr_prompt_wb_import_textarea')
  );
  const importConfirm = queryPanelEl('st_sr_prompt_wb_import_confirm');
  const importCancel = queryPanelEl('st_sr_prompt_wb_import_cancel');

  if (importBtn && importBox) {
    importBtn.addEventListener('click', () => {
      importBox.hidden = !importBox.hidden;
    });
  }
  if (importCancel && importBox) {
    importCancel.addEventListener('click', () => {
      importBox.hidden = true;
    });
  }
  if (importFile && importTextarea) {
    importFile.addEventListener('change', async () => {
      const file = importFile.files?.[0];
      if (!file) return;
      try {
        importTextarea.value = await file.text();
      } catch {
        setPwbFeedback('读取文件失败，请直接粘贴 JSON 内容。');
      }
    });
  }
  if (importConfirm && importTextarea && importBox) {
    importConfirm.addEventListener('click', () => {
      const suiteKey = activePromptSuiteKey;
      const parsed = parseImportedPromptBlocksJson(importTextarea.value, suiteKey);
      if (!parsed.ok) {
        setPwbFeedback(`导入失败：${parsed.error}`);
        return;
      }
      mutateConfig(getHostContext, (d) => {
        if (!d.memoryConfig.customPromptBlocks || typeof d.memoryConfig.customPromptBlocks !== 'object') {
          d.memoryConfig.customPromptBlocks = { liveState: null, summary: null, retrieval: null };
        }
        d.memoryConfig.customPromptBlocks[suiteKey] = parsed.blocks;
        if (suiteKey === 'liveState') d.memoryConfig.customLiveStatePrompt = '';
        if (suiteKey === 'summary') d.memoryConfig.customSummaryPrompt = '';
      });
      promptWorkbenchDrafts[suiteKey] = parsed.blocks.map((b) => ({ ...b }));
      importTextarea.value = '';
      if (importFile) importFile.value = '';
      importBox.hidden = true;
      renderPromptWorkbenchUI(undefined, { reloadFromConfig: true });
      setPwbFeedback(`导入成功：已载入并保存 ${parsed.blocks.length} 个分段。`);
    });
  }
}

/**
 * 加载并挂载 settings.html（抽屉极简入口卡挂入 #extensions_settings，全屏工作台挂入 document.body 顶层，具备幂等防重保护）
 */
async function mountSettingsPanelIfPossible() {
  if (typeof document === 'undefined') return;
  if (mountedPanelRoot || mountInProgress) return;
  if (document.getElementById('st_smart_retriever_settings')) return;

  const container =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');

  if (!container) return;

  mountInProgress = true;
  try {
    const templateUrl = new URL('./settings.html', import.meta.url).href;
    const res = await fetch(templateUrl);
    if (!res.ok) {
      return;
    }
    const html = await res.text();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html.trim();
    const rootEl = /** @type {HTMLElement | null} */ (
      wrapper.querySelector('#st_smart_retriever_settings') || wrapper.firstElementChild
    );
    const overlayEl = /** @type {HTMLElement | null} */ (
      wrapper.querySelector('#st_sr_workspace_overlay')
    );
    if (!rootEl) return;

    container.appendChild(rootEl);
    mountedPanelRoot = rootEl;

    if (overlayEl && document.body) {
      // 幂等防重：清理任何残留旧顶层工作台节点后挂载至 document.body 顶层
      const existingOverlays = document.querySelectorAll('#st_sr_workspace_overlay');
      for (const stale of existingOverlays) {
        if (stale !== overlayEl) stale.remove();
      }
      document.body.appendChild(overlayEl);
      mountedWorkspaceRoot = overlayEl;
    }

    const situationRoot = wrapper.querySelector('#st_sr_situation');
    if (situationRoot instanceof HTMLElement) {
      mountSituationPanel(situationRoot, {
        onOpenWorkspace: (panelId, opts) => openWorkspace(panelId, opts),
        onDraftCreated: (proposal) => {
          activeMemoryDraft = proposal || null;
          openWorkspace('memory', { memorySubTab: 'extract' });
          void renderMemoryManagementUI({ preserveInputs: true, forceFillDraft: true });
        },
        onRenderError: (_err, viewName) => {
          appendSanitizedTimelineLogSync({
            status: 'error',
            level: 'ERROR',
            reason: `archive_render_fallback (${String(viewName || 'unknown')})`,
            detail: '档案弹窗单视图渲染异常已自动熔断隔离，不影响主对话。',
          });
        },
      });
    }

    const topToastTemplate = wrapper.querySelector('#st_sr_top_status_toast');
    ensureTopStatusToastMounted(topToastTemplate instanceof HTMLElement ? topToastTemplate : null);
    renderTopStatusToastUI(getLiveStatusToastState());

    populateGroupedProviderSelectUI();
    syncFormFromConfig();
    bindPanelControls();
    bindInspectorAndPromptWorkbenchControls();
    renderPromptWorkbenchUI();
    renderPacketInspectorUI();
    renderSanitizedDebugPanel(getDebugStateSnapshot());
    await renderLorebookChecklistUI({ forceHostRefresh: false });
    await renderMemoryManagementUI();
    void renderMemoryBooksUI();
    syncWorkspaceSummaryAndBadges();
    subscribeDebugState(renderSanitizedDebugPanel);
    subscribeInspector(renderPacketInspectorUI);
    subscribeCooldownState(renderFailoverPanelUI);
    subscribeMemoryState(() => {
      void renderMemoryManagementUI({ preserveInputs: true });
      void renderMemoryBooksUI();
    });
    subscribeLiveState(() => {
      void renderLiveStatePreviewUI();
    });
  } catch {
    // 静默隔离 UI 面板加载错误，不影响拦截器核心功能
  } finally {
    mountInProgress = false;
  }
}

/**
 * 初始化扩展运行时
 */
async function initExtension() {
  await preloadHostPromptEnums();
  bindFlowLifecycleHandlers();

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const clearSessionSecrets = () => {
      clearVertexSessionCredentials();
      clearVertexTokenCache();
    };
    window.addEventListener('pagehide', clearSessionSecrets);
    window.addEventListener('beforeunload', clearSessionSecrets);
  }

  if (typeof document === 'undefined') {
    return;
  }

  bindRuntimeInlineAndToastSubscriptions();
  await mountSettingsPanelIfPossible();

  const ctx = getHostContext();
  const evSrc = ctx?.eventSource;
  const evTypes = ctx?.eventTypes;

  if (evSrc && typeof evSrc.on === 'function' && evTypes) {
    if (evTypes.APP_READY) {
      evSrc.on(evTypes.APP_READY, () => {
        bindFlowLifecycleHandlers();
        bindRuntimeInlineAndToastSubscriptions();
        void mountSettingsPanelIfPossible();
        void renderLorebookChecklistUI({ forceHostRefresh: false });
        renderMarkdownDocsListUI();
        void renderMemoryManagementUI();
      });
    }
    if (evTypes.CHAT_CHANGED) {
      evSrc.on(evTypes.CHAT_CHANGED, () => {
        uiSessionGeneration += 1;
        switchInspectorSession(getActiveMemorySpaceId(getHostContext()));
        renderPacketInspectorUI();
        mdImportOpSeq += 1;
        vertexImportOpSeq += 1;
        memoryExtractToken += 1;
        if (memoryExtractAbortController) {
          try {
            memoryExtractAbortController.abort(new DOMException('Chat changed during extraction', 'AbortError'));
          } catch {
            // ignore
          }
          memoryExtractAbortController = null;
        }
        memoryOpInProgress = false;
        activeMemoryDraft = null;
        const extractBtnEl = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_mem_extract_btn'));
        if (extractBtnEl) {
          extractBtnEl.disabled = false;
          extractBtnEl.textContent = '提炼纪要';
        }
        const draftBoxEl = queryPanelEl('st_sr_mem_draft_box');
        if (draftBoxEl) draftBoxEl.hidden = true;
        const draftContentEl = /** @type {HTMLTextAreaElement | null} */ (queryPanelEl('st_sr_mem_draft_content'));
        if (draftContentEl) draftContentEl.value = '';
        wbCharSelectionTouched = false;
        mdImportCharSelectionTouched = false;
        closeMarkdownDocEditorUI();
        const importScopeEl = queryPanelEl('st_sr_md_import_scope');
        if (importScopeEl) delete importScopeEl.dataset.userTouched;
        const memStartEl = queryPanelEl('st_sr_mem_start_floor');
        const memEndEl = queryPanelEl('st_sr_mem_end_floor');
        if (memStartEl) delete memStartEl.dataset.userEdited;
        if (memEndEl) delete memEndEl.dataset.userEdited;
        const memFbEl = queryPanelEl('st_sr_mem_feedback');
        if (memFbEl) memFbEl.textContent = '';
        setMemoryErrorSnippetUI('');
        syncImportScopeSelectorUI({ resetSelection: true });
        renderMarkdownDocsListUI();
        const testStatus = queryPanelEl('st_sr_test_conn_status');
        if (testStatus) testStatus.textContent = '';
        void renderLorebookChecklistUI({ forceHostRefresh: false });
        void renderMemoryManagementUI();
      });
    }
    if (evTypes.SETTINGS_UPDATED) {
      evSrc.on(evTypes.SETTINGS_UPDATED, () => {
        void renderLorebookChecklistUI({ forceHostRefresh: false });
        void renderMemoryManagementUI({ preserveInputs: true });
      });
    }
    if (evTypes.WORLDINFO_UPDATED) {
      evSrc.on(evTypes.WORLDINFO_UPDATED, () => {
        void renderLorebookChecklistUI({ forceHostRefresh: false });
        void renderMemoryManagementUI({ preserveInputs: true });
      });
    }
  }

  if (!mountedPanelRoot && typeof MutationObserver !== 'undefined' && document.body) {
    const observer = new MutationObserver(() => {
      if (mountedPanelRoot) {
        observer.disconnect();
        return;
      }
      if (
        document.getElementById('extensions_settings2') ||
        document.getElementById('extensions_settings')
      ) {
        observer.disconnect();
        void mountSettingsPanelIfPossible();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

void initExtension();
