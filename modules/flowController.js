// @ts-check
/**
 * ST-SmartRetriever v1.6.1 核心流程控制器 (flowController.js)
 *
 * 【核心权限约束】：
 * 只有本模块有权调用 setExtensionPrompt 写入/清空宿主提示键，以及更新脱敏调试面板状态。
 *
 * 【v1.6.1 第一阶段封版收口加固】：
 * - §2.1：账户确认状态、存量文档安全隔离与双键文档作用域签名透传至检查点与缓存
 * - §2.2：可选原生触发严格使用宿主枚举 types.NONE (-1) + scan=true，逐键失败重试、仅扫描键可归属清理与状态区分
 * - §2.3：默认关闭摘要开关（enableSummary=false），证据优先预算裁剪，仅切换注入模式可复用同轮排序并实时复核绑定
 * - §2.4：按真实候选书依赖（读取中/已读未命中/缓存/待消费）精确处理 WORLDINFO_UPDATED，无关书不触发全局失效
 * - §2.5：任务开始固定主备 follow_main 路由签名，发送前/重试前/切备前/提交前/缓存复用前全链路复核
 */

import { DEFAULT_TOTAL_TIMEOUT_MS } from './constants.js';
import {
  EXT_PROMPT_KEY,
  EXT_TRIGGER_KEY,
  getActiveProfile,
  getConfig,
  getConfigVersion,
  getRetrievalConfigFingerprint,
  hashStringFNV1a,
  resolveChannelProfile,
  resolveEffectiveSystemPrompt,
  subscribeConfig,
} from './config.js';
import { bumpDataVersion, getDataVersion, subscribeDataInvalidation } from './storage.js';
import {
  computeFollowMainRouteSignature,
  computeLiveTurnDependencySignature,
  getActiveDocumentScopeContext,
  getHostAccountHandle,
  getHostActiveBoundLorebooks,
  getHostContext,
  getHostPromptEnumsSync,
  getSessionIdentity,
  inspectAndExtractTurn,
  isExtensionDisabledInHost,
  resolveFollowMainConnection,
  verifyLiveTurnStillCurrent,
} from './hostAdapter.js';
import {
  computeCandidateManifestFingerprint,
  evaluateEntryNativeTriggerWithLiveBindings,
  loadCandidateEntries,
  raceWithAbortSignal,
} from './dataSources.js';
import { requestAuxiliarySelection } from './apiClient.js';
import { buildRetrievedContextPrompt } from './promptBuilder.js';
import { createFullContextStrategyA } from './strategies/fullContextA.js';
import { createFuzzySearchStrategyB } from './strategies/fuzzySearchB.js';
import { createVectorHybridStrategyC } from './strategies/vectorHybridC.js';

const MAX_DEBUG_HISTORY = 12;
const RETRIEVAL_CACHE_TTL_MS = 15 * 60 * 1000; // 15 分钟 TTL（不低于 10 分钟，单会话短时阅读后重生成可稳定复用）
const MAX_RETRIEVAL_CACHE_ENTRIES = 8;

let currentGenSeq = 0;
/** @type {AbortController | null} */
let activeAbortController = null;
/** @type {ExecutionGuard | null} */
let activeTaskGuard = null;

/**
 * 当前已成功写入宿主且等待消费的注入持有人信息（用于 P1-09 & v1.6.1 §2.2/§2.4）
 * @type {{
 *   seq: number;
 *   prompt: string;
 *   triggerPrompt: string;
 *   hasDirectPrompt: boolean;
 *   scanOnly: boolean;
 *   chatId: string;
 *   turnKey: string;
 *   chatLengthAtInject: number;
 *   normalizedType: 'normal' | 'swipe' | 'regenerate' | 'continue';
 *   dependentBooks: ReadonlySet<string>;
 *   consumed: boolean;
 * } | null}
 */
let activeInjection = null;

let internalSubsBound = false;
let hostEventsBound = false;
/** @type {Array<() => void>} */
const lifecycleUnsubscribers = [];

/**
 * @typedef {{
 *   cacheKey: string;
 *   cachedAt: number;
 *   status: 'ok' | 'empty';
 *   summary: string;
 *   ranked: ReadonlyArray<{ sourceKey: string; version: string }>;
 *   warnings: ReadonlyArray<string>;
 *   succeededProvider: string;
 *   succeededModel: string;
 *   succeededFollowMainRouteSig: string;
 *   usedBackup: boolean;
 *   dependentBooks: ReadonlySet<string>;
 * }} CachedRetrievalEntry
 */

/**
 * 内存级检索结果缓存（含 15 分钟 TTL、容量上限 8 条、真实候选书依赖与 follow_main 路由签名 v1.6.3 §2.2）
 * @type {Map<string, CachedRetrievalEntry>}
 */
const retrievalCacheMap = new Map();

/**
 * @param {string} cacheKey
 * @returns {CachedRetrievalEntry | null}
 */
function getValidCachedRetrieval(cacheKey) {
  const entry = retrievalCacheMap.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > RETRIEVAL_CACHE_TTL_MS) {
    retrievalCacheMap.delete(cacheKey);
    return null;
  }
  // 刷新 LRU 顺序
  retrievalCacheMap.delete(cacheKey);
  retrievalCacheMap.set(cacheKey, entry);
  return entry;
}

/**
 * @param {CachedRetrievalEntry} entry
 */
function setCachedRetrieval(entry) {
  retrievalCacheMap.delete(entry.cacheKey);
  retrievalCacheMap.set(entry.cacheKey, entry);
  while (retrievalCacheMap.size > MAX_RETRIEVAL_CACHE_ENTRIES) {
    const oldestKey = retrievalCacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    retrievalCacheMap.delete(oldestKey);
  }
}

/**
 * @param {string} bookName
 * @returns {boolean}
 */
function hasCachedDependentBook(bookName) {
  for (const entry of retrievalCacheMap.values()) {
    if (!bookName || entry.dependentBooks.has(bookName)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} bookName
 */
function deleteCachedEntriesByBook(bookName) {
  if (!bookName) {
    retrievalCacheMap.clear();
    return;
  }
  for (const [key, entry] of retrievalCacheMap.entries()) {
    if (entry.dependentBooks.has(bookName)) {
      retrievalCacheMap.delete(key);
    }
  }
}

function clearAllRetrievalCache() {
  retrievalCacheMap.clear();
}

/**
 * 仅存内存的脱敏调试状态（绝不包含密钥、私钥、Token 或模型原始未受信任正文片段）
 */
let memoryDebugState = createInitialDebugState();

/** @type {Set<(state: typeof memoryDebugState) => void>} */
const debugListeners = new Set();

function createInitialDebugState() {
  return {
    seq: 0,
    status: /** @type {'idle' | 'ok' | 'cache_hit' | 'empty' | 'skipped' | 'budget_skipped' | 'aux_over_budget' | 'timeout' | 'error'} */ ('idle'),
    reason: 'ready',
    httpStatus: /** @type {number | null} */ (null),
    finishReason: /** @type {string | null} */ (null),
    rawPreview: '',
    provider: '',
    model: '',
    attemptInfo: '',
    inputMode: /** @type {'index' | 'full'} */ ('index'),
    injectionMode: /** @type {'cache_first' | 'native_trigger'} */ ('cache_first'),
    activeDocCount: 0,
    quarantinedDocCount: 0,
    unconfirmedAccountPaused: false,
    triggerKeys: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
    nativeTriggerStatus: /** @type {'none' | 'submitted_unconfirmed' | 'fallback_only'} */ ('none'),
    nativeFallbackCount: 0,
    clearFailure: false,
    latencyMs: 0,
    elapsedMs: 0,
    estimatedTokens: 0,
    skippedRestrictedCount: 0,
    duplicateMergedCount: 0,
    budgetSkippedCount: 0,
    matchedTitles: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
    summaryStatus: /** @type {'idle' | import('./promptBuilder.js').SummaryStatus} */ ('idle'),
    summaryPreview: '',
    promptKeyActive: false,
    totalAuxRequests: 0,
    recentLogs: /** @type {ReadonlyArray<any>} */ (Object.freeze([])),
  };
}

/**
 * 获取当前内存脱敏调试快照（供 UI 纯文本渲染与验收断言使用）
 */
export function getDebugStateSnapshot() {
  return memoryDebugState;
}

/**
 * 订阅脱敏调试面板更新
 * @param {(state: typeof memoryDebugState) => void} listener
 * @returns {() => void}
 */
export function subscribeDebugState(listener) {
  debugListeners.add(listener);
  try {
    listener(memoryDebugState);
  } catch {
    // 忽略订阅者异常
  }
  return () => debugListeners.delete(listener);
}

function notifyDebugListeners() {
  for (const fn of debugListeners) {
    try {
      fn(memoryDebugState);
    } catch {
      // 隔离 UI 渲染异常
    }
  }
}

/**
 * 单键清空（最多重试 1 次，失败如实返回 false，绝不静默宣称成功 v1.6.1 §2.2）
 * @param {any} ctx
 * @param {string} key
 * @param {number} position
 * @param {number} depth
 * @param {number} role
 * @returns {boolean}
 */
function clearSingleHostPromptKeyWithRetry(ctx, key, position, depth, role) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      ctx.setExtensionPrompt(key, '', position, depth, false, role);
      return true;
    } catch {
      // retry once
    }
  }
  return false;
}

/**
 * 同步清空本扩展占用的双宿主提示键（EXT_TRIGGER_KEY 与 EXT_PROMPT_KEY）(v1.6.1 §2.2 & P1-09)
 * 逐键记录失败并有限重试，绝不遗留任一提示键残留或静默宣称成功。
 * @returns {boolean}
 */
function clearAllHostPromptKeysSync() {
  const ctx = getHostContext();
  if (!ctx || typeof ctx.setExtensionPrompt !== 'function') {
    if (memoryDebugState.promptKeyActive) {
      memoryDebugState = { ...memoryDebugState, promptKeyActive: false };
      notifyDebugListeners();
    }
    return false;
  }
  const { types, roles } = getHostPromptEnumsSync();
  const triggerClearPos = types.NONE === -1 ? types.NONE : types.IN_CHAT;
  const triggerClearDepth = types.NONE === -1 ? 0 : 1;

  const triggerOk = clearSingleHostPromptKeyWithRetry(
    ctx,
    EXT_TRIGGER_KEY,
    triggerClearPos,
    triggerClearDepth,
    roles.SYSTEM,
  );
  const promptOk = clearSingleHostPromptKeyWithRetry(
    ctx,
    EXT_PROMPT_KEY,
    types.IN_CHAT,
    1,
    roles.SYSTEM,
  );
  const allOk = triggerOk && promptOk;

  if (memoryDebugState.promptKeyActive || memoryDebugState.clearFailure !== !allOk) {
    memoryDebugState = {
      ...memoryDebugState,
      promptKeyActive: allOk ? false : memoryDebugState.promptKeyActive,
      clearFailure: !allOk,
    };
    notifyDebugListeners();
  }
  return allOk;
}

/**
 * 唯一宿主提示词双轨写入出口（同步执行，v1.6.1 §2.2 & P1-09）
 * - EXT_PROMPT_KEY：强制 IN_CHAT、显式 depth/role、scan = false
 * - EXT_TRIGGER_KEY：仅在 native_trigger 且宿主支持 types.NONE (-1) 时写入 types.NONE (-1)、depth = 0、scan = true、显式 role
 * - 任一写入失败均回滚清空双键并返回 false，绝不宣称成功！
 *
 * @param {{
 *   prompt: string;
 *   triggerPrompt?: string;
 *   depth?: number;
 *   roleName?: 'system' | 'user';
 * }} payload
 * @returns {boolean}
 */
function writeHostDualPromptsSync(payload) {
  const ctx = getHostContext();
  if (!ctx || typeof ctx.setExtensionPrompt !== 'function') {
    if (memoryDebugState.promptKeyActive) {
      memoryDebugState = { ...memoryDebugState, promptKeyActive: false };
      notifyDebugListeners();
    }
    return false;
  }
  const { types, roles } = getHostPromptEnumsSync();
  const safePrompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const safeTrigger = typeof payload.triggerPrompt === 'string' ? payload.triggerPrompt : '';
  const safeDepth = Number.isFinite(Number(payload.depth))
    ? Math.max(0, Math.round(Number(payload.depth)))
    : 1;
  const roleEnum = payload.roleName === 'user' ? roles.USER : roles.SYSTEM;

  if (!safePrompt && !safeTrigger) {
    return clearAllHostPromptKeysSync();
  }

  // 安全防线：若存在触发词但宿主枚举不支持 NONE (-1)，拒绝把 0 (IN_PROMPT) 当作 NONE
  if (safeTrigger && types.NONE !== -1) {
    clearAllHostPromptKeysSync();
    return false;
  }

  let wroteOk = true;
  try {
    if (safeTrigger) {
      // 原生触发模式：先同步 EXT_PROMPT_KEY（含回退原文/文档，或清空），再写入 EXT_TRIGGER_KEY (NONE=-1, scan=true)
      ctx.setExtensionPrompt(EXT_PROMPT_KEY, safePrompt, types.IN_CHAT, safeDepth, false, roleEnum);
      ctx.setExtensionPrompt(EXT_TRIGGER_KEY, safeTrigger, types.NONE, 0, true, roleEnum);
    } else {
      // 缓存优先模式（或无原生触发词回退）：EXT_TRIGGER_KEY 已在入口清空，最后写入 EXT_PROMPT_KEY (scan = false)
      ctx.setExtensionPrompt(EXT_PROMPT_KEY, safePrompt, types.IN_CHAT, safeDepth, false, roleEnum);
    }
  } catch {
    wroteOk = false;
    clearAllHostPromptKeysSync();
  }

  const nextActive = wroteOk && (safePrompt.length > 0 || safeTrigger.length > 0);
  if (memoryDebugState.promptKeyActive !== nextActive || (wroteOk && memoryDebugState.clearFailure)) {
    memoryDebugState = {
      ...memoryDebugState,
      promptKeyActive: nextActive,
      clearFailure: wroteOk ? false : memoryDebugState.clearFailure,
    };
    notifyDebugListeners();
  }
  return wroteOk;
}

/**
 * 记录一条完全脱敏的运行状态（严禁传入 API Key、私钥、模型原始返回片段或用户聊天正文 P1-05）
 * @param {{
 *   seq: number;
 *   status: typeof memoryDebugState.status;
 *   reason: string;
 *   httpStatus?: number | null;
 *   finishReason?: string | null;
 *   provider?: string;
 *   model?: string;
 *   attemptInfo?: string;
 *   inputMode?: 'index' | 'full';
 *   injectionMode?: 'cache_first' | 'native_trigger';
 *   activeDocCount?: number;
 *   quarantinedDocCount?: number;
 *   unconfirmedAccountPaused?: boolean;
 *   triggerKeys?: ReadonlyArray<string>;
 *   nativeTriggerStatus?: 'none' | 'submitted_unconfirmed' | 'fallback_only';
 *   nativeFallbackCount?: number;
 *   latencyMs: number;
 *   estimatedTokens?: number;
 *   skippedRestrictedCount?: number;
 *   duplicateMergedCount?: number;
 *   budgetSkippedCount?: number;
 *   matchedTitles?: ReadonlyArray<string>;
 *   summaryStatus?: 'idle' | import('./promptBuilder.js').SummaryStatus;
 *   summaryPreview?: string;
 * }} update
 */
function commitSanitizedDebugStateSync(update) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const skippedRestricted = Math.max(0, Number(update.skippedRestrictedCount) || 0);
  const duplicateMerged = Math.max(0, Number(update.duplicateMergedCount) || 0);
  const budgetSkipped = Math.max(0, Number(update.budgetSkippedCount) || 0);
  const finishReason = update.finishReason ?? null;
  const provider = typeof update.provider === 'string' ? update.provider : '';
  const model = typeof update.model === 'string' ? update.model : '';
  const attemptInfo = typeof update.attemptInfo === 'string' ? update.attemptInfo : '';
  const inputMode = update.inputMode === 'full' ? 'full' : (update.inputMode ?? memoryDebugState.inputMode ?? 'index');
  const injectionMode =
    update.injectionMode === 'native_trigger'
      ? 'native_trigger'
      : (update.injectionMode ?? memoryDebugState.injectionMode ?? 'cache_first');
  const activeDocCount = Math.max(0, Number(update.activeDocCount ?? 0) || 0);
  const quarantinedDocCount = Math.max(0, Number(update.quarantinedDocCount ?? 0) || 0);
  const unconfirmedAccountPaused = Boolean(update.unconfirmedAccountPaused);
  const triggerKeys = Object.freeze([...(update.triggerKeys || [])]);
  const nativeTriggerStatus =
    update.nativeTriggerStatus === 'submitted_unconfirmed' ||
    update.nativeTriggerStatus === 'fallback_only'
      ? update.nativeTriggerStatus
      : 'none';
  const nativeFallbackCount = Math.max(0, Number(update.nativeFallbackCount ?? 0) || 0);
  const elapsedMs = Math.max(0, Math.round(update.latencyMs));
  /** @type {'idle' | import('./promptBuilder.js').SummaryStatus} */
  const summaryStatus =
    update.summaryStatus === 'injected' ||
    update.summaryStatus === 'preview_only_budget' ||
    update.summaryStatus === 'preview_only_empty_hit' ||
    update.summaryStatus === 'disabled' ||
    update.summaryStatus === 'empty_from_model'
      ? update.summaryStatus
      : 'idle';

  const logEntry = Object.freeze({
    seq: update.seq,
    status: update.status,
    reason: update.reason,
    httpStatus: update.httpStatus ?? null,
    finishReason,
    rawPreview: '',
    provider,
    model,
    attemptInfo,
    inputMode,
    injectionMode,
    activeDocCount,
    quarantinedDocCount,
    triggerCount: triggerKeys.length,
    nativeTriggerStatus,
    nativeFallbackCount,
    skippedRestrictedCount: skippedRestricted,
    duplicateMergedCount: duplicateMerged,
    budgetSkippedCount: budgetSkipped,
    summaryStatus,
    latencyMs: elapsedMs,
    elapsedMs,
    timestamp: `${hh}:${mm}:${ss}`,
  });

  const nextLogs = Object.freeze([logEntry, ...memoryDebugState.recentLogs].slice(0, MAX_DEBUG_HISTORY));

  memoryDebugState = {
    ...memoryDebugState,
    seq: update.seq,
    status: update.status,
    reason: update.reason,
    httpStatus: update.httpStatus ?? null,
    finishReason,
    rawPreview: '',
    provider,
    model,
    attemptInfo,
    inputMode,
    injectionMode,
    activeDocCount,
    quarantinedDocCount,
    unconfirmedAccountPaused,
    triggerKeys,
    nativeTriggerStatus,
    nativeFallbackCount,
    latencyMs: elapsedMs,
    elapsedMs,
    estimatedTokens: update.estimatedTokens ?? 0,
    skippedRestrictedCount: skippedRestricted,
    duplicateMergedCount: duplicateMerged,
    budgetSkippedCount: budgetSkipped,
    matchedTitles: Object.freeze([...(update.matchedTitles || [])]),
    summaryStatus,
    summaryPreview: typeof update.summaryPreview === 'string' ? update.summaryPreview : '',
    recentLogs: nextLogs,
  };

  notifyDebugListeners();
}

/**
 * 记录「测试连接失败」的脱敏诊断摘要（严禁包含任何密钥、私钥或模型原始返回片段 P1-05）
 * @param {{
 *   reason?: string;
 *   httpStatus?: number | null;
 *   elapsedMs?: number;
 *   diagnostics?: import('./strategies/baseStrategy.js').RetrievalDiagnostics;
 * }} testResult
 */
export function recordTestConnectionDiagnostic(testResult) {
  const diag = testResult?.diagnostics;
  commitSanitizedDebugStateSync({
    seq: memoryDebugState.seq,
    status: 'error',
    reason: testResult?.reason || 'test_connection_failed',
    httpStatus: diag?.httpStatus ?? testResult?.httpStatus ?? null,
    finishReason: diag?.finishReason ?? null,
    provider: diag?.provider ?? '',
    model: diag?.model ?? '',
    attemptInfo: diag?.attemptInfo ?? '',
    latencyMs: Number(diag?.elapsedMs ?? testResult?.elapsedMs) || 0,
  });
}

/**
 * 手动清空内存中的调试预览（UI 按钮或切聊时调用）
 * @param {{ resetLogs?: boolean }} [options]
 */
export function clearMemoryDebugPreview(options = {}) {
  memoryDebugState = {
    ...memoryDebugState,
    status: 'idle',
    reason: 'cleared',
    httpStatus: null,
    finishReason: null,
    rawPreview: '',
    provider: '',
    model: '',
    attemptInfo: '',
    activeDocCount: 0,
    quarantinedDocCount: 0,
    unconfirmedAccountPaused: false,
    triggerKeys: Object.freeze([]),
    nativeTriggerStatus: 'none',
    nativeFallbackCount: 0,
    clearFailure: false,
    latencyMs: 0,
    elapsedMs: 0,
    estimatedTokens: 0,
    skippedRestrictedCount: 0,
    duplicateMergedCount: 0,
    budgetSkippedCount: 0,
    matchedTitles: Object.freeze([]),
    summaryStatus: 'idle',
    summaryPreview: '',
    recentLogs: options.resetLogs ? Object.freeze([]) : memoryDebugState.recentLogs,
  };
  notifyDebugListeners();
}

/**
 * 取消当前在途任务
 * @param {string} reason
 */
function cancelActiveInFlightTask(reason) {
  activeTaskGuard = null;
  if (activeAbortController) {
    try {
      activeAbortController.abort(new DOMException(reason, 'AbortError'));
    } catch {
      // ignore
    }
    activeAbortController = null;
  }
}

/**
 * 外部生命周期事件触发的立即失效与清键（切聊 / 切角色 / 停止生成 / 禁用扩展 / 凭证与数据源撤销）
 * P1-05：clearPreview=true（换聊/切角色）时同步清空当前调试预览与 recentLogs！
 *
 * @param {string} reason
 * @param {{ clearPreview?: boolean; clearCache?: boolean }} [opts]
 */
export function invalidateAllInFlightAndClearKey(reason, opts = {}) {
  currentGenSeq += 1;
  activeInjection = null;
  cancelActiveInFlightTask(reason);
  clearAllHostPromptKeysSync();

  if (opts.clearCache) {
    clearAllRetrievalCache();
  }
  if (opts.clearPreview) {
    memoryDebugState = {
      ...memoryDebugState,
      status: 'idle',
      reason: reason || 'cleared',
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      provider: '',
      model: '',
      attemptInfo: '',
      activeDocCount: 0,
      quarantinedDocCount: 0,
      unconfirmedAccountPaused: false,
      triggerKeys: Object.freeze([]),
      nativeTriggerStatus: 'none',
      nativeFallbackCount: 0,
      clearFailure: false,
      latencyMs: 0,
      elapsedMs: 0,
      estimatedTokens: 0,
      skippedRestrictedCount: 0,
      duplicateMergedCount: 0,
      budgetSkippedCount: 0,
      matchedTitles: Object.freeze([]),
      summaryStatus: 'idle',
      summaryPreview: '',
      promptKeyActive: false,
      recentLogs: Object.freeze([]),
    };
    notifyDebugListeners();
  }
}

/**
 * 宿主完成本次真实生成的提示词组装或结束后，立即释放本扩展占用的全部提示键（双键同清；绝不误清检索结果缓存）
 * @param {string} _triggerEvent
 */
export function releaseConsumedPromptKey(_triggerEvent) {
  activeInjection = null;
  clearAllHostPromptKeysSync();
}

/**
 * 检查 CHAT_COMPLETION_PROMPT_READY 的 chat 载荷是否确实包含了本轮直注块（P1-09 & v1.6.1 §2.2）
 * @param {any} payload
 * @param {{ prompt: string }} injection
 * @returns {boolean}
 */
function payloadConsumedDirectPrompt(payload, injection) {
  const target = typeof injection?.prompt === 'string' ? injection.prompt : '';
  if (!target) return false;
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  if (Array.isArray(payload.chat)) {
    for (const msg of payload.chat) {
      if (!msg || typeof msg !== 'object') continue;
      if (typeof msg.content === 'string' && msg.content.includes(target)) {
        return true;
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part.text === 'string' && part.text.includes(target)) {
            return true;
          }
        }
      }
    }
    return false;
  }
  if (typeof payload.prompt === 'string') {
    return payload.prompt.includes(target);
  }
  return false;
}

/**
 * @typedef {Object} ExecutionGuard
 * @property {number} seq
 * @property {string} chatId
 * @property {string} characterKey
 * @property {string} turnKey
 * @property {'normal' | 'swipe' | 'regenerate' | 'continue'} normalizedType
 * @property {number} historyFloors
 * @property {string} dependencySignature
 * @property {number} configVersion
 * @property {number} dataVersion
 * @property {number} deadlineMs
 * @property {AbortController} controller
 * @property {ReadonlySet<string>} dependentBooks
 * @property {string} pinnedFollowMainRouteSig
 */

/**
 * 多点状态复核核心断言 (P0-02, P1-04 & v1.6.1 §2.5)
 * 同时核对：genSeq、总开关、宿主启用状态、会话 ID、角色标识、当前轮次、本轮正文/历史/身份依赖签名、
 * 固定 follow_main 路由签名、数据与配置版本、取消状态及截止时间
 *
 * @param {ExecutionGuard} guard
 * @param {{ ignoreDeadline?: boolean; ignoreAbort?: boolean }} [opts]
 * @returns {boolean}
 */
function isExecutionGuardValid(guard, opts = {}) {
  if (guard.seq !== currentGenSeq) {
    return false;
  }
  if (!opts.ignoreAbort && guard.controller.signal.aborted) {
    return false;
  }
  if (!opts.ignoreDeadline && performance.now() >= guard.deadlineMs) {
    return false;
  }

  const ctx = getHostContext();
  if (!ctx) {
    return false;
  }
  if (isExtensionDisabledInHost(ctx)) {
    return false;
  }

  const liveCfg = getConfig(getHostContext);
  if (!liveCfg.enabled) {
    return false;
  }

  if (getConfigVersion() !== guard.configVersion) {
    return false;
  }
  if (getDataVersion() !== guard.dataVersion) {
    return false;
  }

  // v1.6.1 §2.5：若本轮涉及 follow_main（主选或备用），复核当前宿主实际路由未发生变更
  if (guard.pinnedFollowMainRouteSig) {
    const liveRouteSig = computeFollowMainRouteSignature(ctx);
    if (liveRouteSig !== guard.pinnedFollowMainRouteSig) {
      return false;
    }
  }

  const liveSession = getSessionIdentity(ctx);
  if (liveSession.isGroup) {
    return false;
  }
  if (liveSession.chatId !== guard.chatId || liveSession.characterKey !== guard.characterKey) {
    return false;
  }

  if (
    !verifyLiveTurnStillCurrent(ctx, guard.turnKey, guard.normalizedType, {
      historyFloors: guard.historyFloors,
      expectedDependencySignature: guard.dependencySignature,
    })
  ) {
    return false;
  }

  return true;
}

/**
 * 计算检索结果缓存唯一键（纳入会话/角色作用域绑定键防串台 v1.6.1 §2.1）
 * @param {{
 *   chatId: string;
 *   characterKey: string;
 *   chatScopeKey: string;
 *   charScopeKey: string;
 *   turnKey: string;
 *   retrievalContext: import('./strategies/baseStrategy.js').RetrievalContext;
 *   candidateFingerprint: string;
 *   retrievalConfigFingerprint: string;
 * }} input
 * @returns {string}
 */
function buildRetrievalCacheKey(input) {
  const raw = JSON.stringify({
    chatId: input.chatId,
    characterKey: input.characterKey,
    chatScopeKey: input.chatScopeKey,
    charScopeKey: input.charScopeKey,
    turnKey: input.turnKey,
    recentMessages: input.retrievalContext.recentMessages,
    latestInput: input.retrievalContext.latestInput,
    candidates: input.candidateFingerprint,
    cfg: input.retrievalConfigFingerprint,
  });
  return hashStringFNV1a(raw);
}

/**
 * 核验上轮成功渠道路由（尤其是备用渠道或 follow_main 实际路由）是否依然一致 (P2-11 & v1.6.1 §2.5)
 * @param {Record<string, any>} configSnapshot
 * @param {CachedRetrievalEntry} cached
 * @param {string} accountHandle
 * @param {any} liveCtx
 * @returns {boolean}
 */
function isCachedRouteStillConsistent(configSnapshot, cached, accountHandle, liveCtx) {
  if (cached.succeededProvider === 'follow_main') {
    const liveSig = computeFollowMainRouteSignature(liveCtx);
    if (!cached.succeededFollowMainRouteSig || liveSig !== cached.succeededFollowMainRouteSig) {
      return false;
    }
  }
  if (!cached.usedBackup) {
    return true;
  }
  if (!configSnapshot.failover?.enabled) {
    return false;
  }
  const backups = Array.isArray(configSnapshot.failover.backupProviders)
    ? configSnapshot.failover.backupProviders
    : [];
  if (!backups.includes(cached.succeededProvider)) {
    return false;
  }
  if (cached.succeededProvider !== 'follow_main') {
    const liveBackupProf = resolveChannelProfile(configSnapshot, cached.succeededProvider, accountHandle);
    const expectedModel = liveBackupProf.model || '';
    if (expectedModel && cached.succeededModel && expectedModel !== cached.succeededModel) {
      return false;
    }
  }
  return true;
}

// 初始化策略实例表
const strategyB = createFuzzySearchStrategyB();
const strategyC = createVectorHybridStrategyC();

/**
 * 根据策略标识创建本轮绑定了检查点 ② 及逐次网络发送前复核的策略执行器
 * @param {string} strategyId
 * @param {Record<string, any>} configSnapshot
 * @param {ExecutionGuard} guard
 * @param {(status: number | null, diag?: import('./strategies/baseStrategy.js').RetrievalDiagnostics | null) => void} onHttpStatus
 * @returns {import('./strategies/baseStrategy.js').Strategy}
 */
function resolveStrategyForTurn(strategyId, configSnapshot, guard, onHttpStatus) {
  if (strategyId === 'fuzzy_search_b') {
    return strategyB;
  }
  if (strategyId === 'vector_hybrid_c') {
    return strategyC;
  }

  return createFullContextStrategyA({
    async requestSelectionJson(reqParams) {
      if (!isExecutionGuardValid(guard)) {
        return { ok: false, reason: 'stale_before_network' };
      }

      memoryDebugState = {
        ...memoryDebugState,
        totalAuxRequests: memoryDebugState.totalAuxRequests + 1,
      };

      const res = await requestAuxiliarySelection(configSnapshot, {
        systemPrompt: reqParams.systemPrompt,
        userPayload: reqParams.userPayload,
        candidateIds: reqParams.candidateIds,
        signal: reqParams.signal,
        deadlineMs: reqParams.deadlineMs,
        getLiveCtx: getHostContext,
        pinnedFollowMainRouteSig: guard.pinnedFollowMainRouteSig,
        // P0-02 & v1.6.1 §2.5：每一次实际 fetch 前（含退避重试后、切换备用前、OAuth 前后）均重新复核完整守卫！
        beforeNetworkSend: () => isExecutionGuardValid(guard),
      });

      onHttpStatus(res.httpStatus ?? null, res.diagnostics ?? null);
      return res;
    },
  });
}

/**
 * 绑定宿主事件清理与配置/数据失效监听（幂等）
 */
export function bindFlowLifecycleHandlers() {
  if (!internalSubsBound) {
    const unsubCfg = subscribeConfig((cfg, meta) => {
      if (!cfg.enabled) {
        invalidateAllInFlightAndClearKey('extension_disabled', { clearPreview: false });
        return;
      }
      const hasRevocation =
        meta.revokedProviders.length > 0 ||
        meta.failoverDisabled ||
        meta.backupProvidersRemoved.length > 0 ||
        meta.dataSourcesChanged;
      if (hasRevocation) {
        // P0-02：撤销凭证、关闭备用、移除备用渠道或移除数据源时立即中止在途任务！
        invalidateAllInFlightAndClearKey(meta.reason || 'config_revoked', {
          clearPreview: false,
          clearCache: true,
        });
      }
    });
    lifecycleUnsubscribers.push(unsubCfg);

    const unsubData = subscribeDataInvalidation((ev) => {
      if (ev.sourceKeyPrefix && ev.sourceKeyPrefix.startsWith('lb:') && retrievalCacheMap.size > 0) {
        const bookKey = ev.sourceKeyPrefix.slice(3).replace(/:$/, '');
        if (bookKey) {
          deleteCachedEntriesByBook(bookKey);
          strategyB.invalidateIndex?.(ev.sourceKeyPrefix);
          strategyC.invalidateIndex?.(ev.sourceKeyPrefix);
          return;
        }
      }
      clearAllRetrievalCache();
      strategyB.invalidateIndex?.(ev.sourceKeyPrefix);
      strategyC.invalidateIndex?.(ev.sourceKeyPrefix);
    });
    lifecycleUnsubscribers.push(unsubData);
    internalSubsBound = true;
  }

  if (hostEventsBound) {
    return;
  }

  const ctx = getHostContext();
  const eventSource = ctx?.eventSource;
  const eventTypes = ctx?.eventTypes;

  if (eventSource && typeof eventSource.on === 'function' && eventTypes) {
    const onPromptReady = (/** @type {any} */ payload) => {
      // P1-09 & v1.6.1 §2.2：忽略 dryRun，核验当前会话归属；
      // 有直注块时必须核验载荷确实消费了当前直注块；仅扫描键仅在载荷显式确认扫描完成时清理，否则交由可归属结束事件兜底
      if (payload && payload.dryRun === true) {
        return;
      }
      if (!activeInjection || (!activeInjection.prompt && !activeInjection.triggerPrompt)) {
        return;
      }
      const liveSession = getSessionIdentity(getHostContext());
      if (liveSession.chatId !== activeInjection.chatId) {
        return;
      }
      if (activeInjection.hasDirectPrompt) {
        if (!payloadConsumedDirectPrompt(payload, activeInjection)) {
          return;
        }
      } else if (activeInjection.scanOnly) {
        if (payload?.scanCompleted !== true && payload?.worldInfoScanned !== true) {
          return;
        }
      }
      activeInjection.consumed = true;
      releaseConsumedPromptKey('chat_completion_prompt_ready');
    };

    const onTextPromptReady = (/** @type {any} */ payload) => {
      if (payload && payload.dryRun === true) {
        return;
      }
      if (!activeInjection || (!activeInjection.prompt && !activeInjection.triggerPrompt)) {
        return;
      }
      const liveSession = getSessionIdentity(getHostContext());
      if (liveSession.chatId !== activeInjection.chatId) {
        return;
      }
      if (activeInjection.hasDirectPrompt) {
        if (
          payload &&
          typeof payload === 'object' &&
          typeof payload.prompt === 'string' &&
          !payloadConsumedDirectPrompt(payload, activeInjection)
        ) {
          return;
        }
      } else if (activeInjection.scanOnly) {
        if (payload?.scanCompleted !== true && payload?.worldInfoScanned !== true) {
          return;
        }
      }
      activeInjection.consumed = true;
      releaseConsumedPromptKey('generate_after_combine_prompts');
    };

    const onGenerationEnded = (/** @type {any} */ endedChatLength) => {
      // P1-09 (E13) & v1.6.1 §2.2 (T24)：宿主的 GENERATION_ENDED 传入聊天消息数。
      // 同时覆盖直注块与仅扫描键兜底清理，且核验会话归属与消息数，防止迟到旧事件误清新一轮待消费提示！
      if (!activeInjection) {
        return;
      }
      const liveSession = getSessionIdentity(getHostContext());
      if (liveSession.chatId !== activeInjection.chatId) {
        return;
      }
      if (typeof endedChatLength === 'number' && Number.isFinite(endedChatLength)) {
        if (endedChatLength < activeInjection.chatLengthAtInject) {
          return;
        }
        if (
          activeInjection.normalizedType === 'normal' &&
          endedChatLength <= activeInjection.chatLengthAtInject &&
          !activeInjection.consumed
        ) {
          return;
        }
      }
      releaseConsumedPromptKey('generation_ended');
    };

    const onGenerationStopped = () => {
      invalidateAllInFlightAndClearKey('generation_stopped', { clearPreview: false });
    };

    const onChatChanged = () => {
      invalidateAllInFlightAndClearKey('chat_changed', {
        clearPreview: true,
        clearCache: true,
      });
    };

    const onMessageEdited = () => {
      // P1-04 (用例 20)：等待中编辑消息时立即使旧任务与缓存失效
      invalidateAllInFlightAndClearKey('message_edited', {
        clearPreview: false,
        clearCache: true,
      });
    };

    const onWorldInfoUpdated = (/** @type {any} */ bookName) => {
      // v1.6.1 §2.4 (T25-T29)：按真实候选书依赖（读取中、已读未命中、缓存复用、待消费）精确失效；
      // 明确指向无关世界书时，绝不递增全局 dataVersion、不取消在途检索、不清提示、不误清缓存！
      const normalizedBook =
        typeof bookName === 'string' && bookName.trim() ? bookName.trim() : '';
      const isUnknownBook = !normalizedBook;

      const activeTaskAffected =
        activeTaskGuard !== null &&
        (isUnknownBook || activeTaskGuard.dependentBooks.has(normalizedBook));
      const activeInjectionAffected =
        activeInjection !== null &&
        (isUnknownBook || activeInjection.dependentBooks.has(normalizedBook));
      const cacheAffected =
        retrievalCacheMap.size > 0 &&
        (isUnknownBook || hasCachedDependentBook(normalizedBook));

      if (!activeTaskAffected && !activeInjectionAffected && !cacheAffected) {
        if (normalizedBook) {
          strategyB.invalidateIndex?.(`lb:${normalizedBook}:`);
          strategyC.invalidateIndex?.(`lb:${normalizedBook}:`);
        }
        return;
      }

      if (activeTaskAffected || activeInjectionAffected) {
        bumpDataVersion(
          'worldinfo_updated',
          normalizedBook ? `lb:${normalizedBook}:` : undefined,
        );
        invalidateAllInFlightAndClearKey('worldinfo_updated', {
          clearPreview: false,
          clearCache: isUnknownBook,
        });
        if (!isUnknownBook && cacheAffected) {
          deleteCachedEntriesByBook(normalizedBook);
        }
      } else if (cacheAffected) {
        deleteCachedEntriesByBook(normalizedBook);
        if (normalizedBook) {
          strategyB.invalidateIndex?.(`lb:${normalizedBook}:`);
          strategyC.invalidateIndex?.(`lb:${normalizedBook}:`);
        }
      }
    };

    if (eventTypes.CHAT_COMPLETION_PROMPT_READY) {
      eventSource.on(eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    }
    if (eventTypes.GENERATE_AFTER_COMBINE_PROMPTS) {
      eventSource.on(eventTypes.GENERATE_AFTER_COMBINE_PROMPTS, onTextPromptReady);
    }
    if (eventTypes.GENERATION_ENDED) {
      eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
    }
    if (eventTypes.GENERATION_STOPPED) {
      eventSource.on(eventTypes.GENERATION_STOPPED, onGenerationStopped);
    }
    if (eventTypes.CHAT_CHANGED) {
      eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
    }
    if (eventTypes.MESSAGE_EDITED) {
      eventSource.on(eventTypes.MESSAGE_EDITED, onMessageEdited);
    }
    if (eventTypes.WORLDINFO_UPDATED) {
      eventSource.on(eventTypes.WORLDINFO_UPDATED, onWorldInfoUpdated);
    }

    hostEventsBound = true;
  }
}

/**
 * 宿主 generate_interceptor 主入口
 * 签名严格遵循：async function(chat, contextSize, abort, type)
 *
 * 【警告】：严禁调用第三个入参 _hostAbort（它会中止主模型生成）！
 *
 * @param {any[]} rawChat
 * @param {number} _contextSize
 * @param {Function} _hostAbort_NEVER_CALL
 * @param {string | undefined} type
 * @returns {Promise<void>}
 */
export async function executeGenerateInterceptor(rawChat, _contextSize, _hostAbort_NEVER_CALL, type) {
  bindFlowLifecycleHandlers();

  const startedAt = performance.now();

  // ================= 1. 入口即重置（双提示键同清） =================
  const mySeq = ++currentGenSeq;
  activeInjection = null;
  cancelActiveInFlightTask('superseded_by_new_interceptor_call');
  clearAllHostPromptKeysSync();

  const ctx = getHostContext();
  if (!ctx || isExtensionDisabledInHost(ctx)) {
    return;
  }

  const configSnapshot = JSON.parse(JSON.stringify(getConfig(getHostContext)));
  const inputMode =
    configSnapshot.retrieval?.retrievalInputMode === 'full' ? 'full' : 'index';
  const indexPreviewChars = Number(configSnapshot.retrieval?.indexPreviewChars) || 80;
  const injectionMode =
    configSnapshot.retrieval?.injectionMode === 'native_trigger'
      ? 'native_trigger'
      : 'cache_first';
  const enableSummary = Boolean(configSnapshot.retrieval?.enableSummary);
  const effectiveSystemPrompt = resolveEffectiveSystemPrompt(configSnapshot);

  if (!configSnapshot.enabled) {
    commitSanitizedDebugStateSync({
      seq: mySeq,
      status: 'skipped',
      reason: 'extension_disabled',
      inputMode,
      injectionMode,
      latencyMs: performance.now() - startedAt,
    });
    return;
  }

  const configVerAtStart = getConfigVersion();
  const dataVerAtStart = getDataVersion();
  const sessionAtStart = getSessionIdentity(ctx);
  const scopeAtStart = getActiveDocumentScopeContext(ctx);
  const historyFloors = configSnapshot.retrieval?.historyFloors ?? 3;

  // ================= 2. 生成类型、工具续轮与本轮干净上下文提取 =================
  const turnCheck = inspectAndExtractTurn(rawChat, type, ctx, historyFloors);

  if (!turnCheck.allowed) {
    if (mySeq === currentGenSeq) {
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'skipped',
        reason: turnCheck.reason,
        inputMode,
        injectionMode,
        latencyMs: performance.now() - startedAt,
      });
    }
    return;
  }

  const dependencySignature = computeLiveTurnDependencySignature(
    ctx,
    turnCheck.normalizedType,
    historyFloors,
  );
  if (!dependencySignature) {
    if (mySeq === currentGenSeq) {
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'skipped',
        reason: 'live_dependency_unverified',
        inputMode,
        injectionMode,
        latencyMs: performance.now() - startedAt,
      });
    }
    return;
  }

  // v1.6.1 §2.4 & §2.5：固定本轮全部候选世界书依赖与主备 follow_main 路由签名
  const selectedBookList = Array.isArray(configSnapshot.dataSources?.lorebooks)
    ? Array.from(
        new Set(
          configSnapshot.dataSources.lorebooks
            .filter((b) => typeof b === 'string' && b.trim())
            .map((b) => b.trim()),
        ),
      )
    : [];
  /** @type {ReadonlySet<string>} */
  const dependentBooks = new Set(selectedBookList);

  const backupProviders = Array.isArray(configSnapshot.failover?.backupProviders)
    ? configSnapshot.failover.backupProviders
    : [];
  const turnUsesFollowMain =
    configSnapshot.activeProvider === 'follow_main' ||
    (Boolean(configSnapshot.failover?.enabled) && backupProviders.includes('follow_main'));
  const pinnedFollowMainRouteSig = turnUsesFollowMain
    ? computeFollowMainRouteSignature(ctx)
    : '';

  // ================= 3. 构建独立取消控制器与总等待上限/即时中止竞争 (P2-12) =================
  const timeoutMs = Math.max(
    2000,
    Number(
      configSnapshot.advanced?.totalTimeoutMs ??
        configSnapshot.api?.totalTimeoutMs ??
        (Number(configSnapshot.api?.timeoutSec)
          ? Number(configSnapshot.api.timeoutSec) * 1000
          : DEFAULT_TOTAL_TIMEOUT_MS),
    ) || DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const deadlineMs = startedAt + timeoutMs;
  const controller = new AbortController();
  activeAbortController = controller;

  /** @type {ExecutionGuard} */
  const guard = Object.freeze({
    seq: mySeq,
    chatId: sessionAtStart.chatId,
    characterKey: sessionAtStart.characterKey,
    turnKey: turnCheck.turnKey,
    normalizedType: turnCheck.normalizedType,
    historyFloors,
    dependencySignature,
    configVersion: configVerAtStart,
    dataVersion: dataVerAtStart,
    deadlineMs,
    controller,
    dependentBooks,
    pinnedFollowMainRouteSig,
  });
  activeTaskGuard = guard;

  let settled = false;
  /** @type {number | null} */
  let lastHttpStatus = null;
  /** @type {import('./strategies/baseStrategy.js').RetrievalDiagnostics | null} */
  let lastDiagnostics = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let deadlineTimer = null;
  /** @type {(() => void) | null} */
  let abortListenerCleanup = null;

  const abortPromise = new Promise((resolve) => {
    if (controller.signal.aborted) {
      resolve(undefined);
      return;
    }
    const onAbort = () => resolve(undefined);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    abortListenerCleanup = () => controller.signal.removeEventListener('abort', onAbort);
  });

  const deadlinePromise = new Promise((resolve) => {
    const remaining = Math.max(0, deadlineMs - performance.now());
    deadlineTimer = setTimeout(() => {
      if (settled) {
        resolve(undefined);
        return;
      }
      const wasStillCurrentTurn =
        isExecutionGuardValid(guard, {
          ignoreDeadline: true,
          ignoreAbort: true,
        }) && !guard.controller.signal.aborted;

      settled = true;
      try {
        controller.abort(new DOMException('Total deadline exceeded', 'TimeoutError'));
      } catch {
        // ignore
      }

      if (wasStillCurrentTurn) {
        activeInjection = null;
        clearAllHostPromptKeysSync();
        commitSanitizedDebugStateSync({
          seq: mySeq,
          status: 'timeout',
          reason: 'deadline_exceeded',
          httpStatus: lastHttpStatus,
          finishReason: lastDiagnostics?.finishReason ?? null,
          provider: lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
          model: lastDiagnostics?.model ?? '',
          attemptInfo: lastDiagnostics?.attemptInfo ?? '',
          inputMode,
          injectionMode,
          latencyMs: performance.now() - startedAt,
        });
      }
      resolve(undefined);
    }, remaining);
  });

  const pipelinePromise = (async () => {
    // 阶段 A：读取并过滤候选数据源（内部已支持 AbortSignal 即时中止、账户确认、双键作用域隔离与存量凭证核验）
    const sourceRes = await loadCandidateEntries(
      configSnapshot,
      { normalizedType: turnCheck.normalizedType, ctx },
      { signal: controller.signal },
    );

    // 【检查点 ①】：读取数据源完成后复核状态
    if (settled || !isExecutionGuardValid(guard)) {
      return;
    }

    if (!sourceRes.ok) {
      settled = true;
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'skipped',
        reason: sourceRes.reason || 'source_unavailable',
        inputMode,
        injectionMode,
        latencyMs: performance.now() - startedAt,
      });
      return;
    }

    const entries = sourceRes.entries;
    const skippedRestrictedCount = sourceRes.skippedRestrictedCount ?? 0;
    const activeDocCount = sourceRes.activeDocCount ?? 0;
    const quarantinedDocCount = sourceRes.quarantinedDocCount ?? 0;
    const unconfirmedAccountPaused = Boolean(sourceRes.unconfirmedAccountPaused);

    if (entries.length === 0) {
      settled = true;
      const emptyReason = unconfirmedAccountPaused
        ? 'account_unconfirmed_docs_paused'
        : quarantinedDocCount > 0
          ? 'docs_quarantined'
          : 'no_candidate_entries';
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'empty',
        reason: emptyReason,
        inputMode,
        injectionMode,
        activeDocCount,
        quarantinedDocCount,
        unconfirmedAccountPaused,
        skippedRestrictedCount,
        summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
        summaryPreview: '',
        latencyMs: performance.now() - startedAt,
      });
      return;
    }

    // 阶段 B：计算同轮检索缓存键（含 follow_main 完整脱敏路由签名、enableSummary、有效提示词及作用域双键）并检查 Regenerate / Swipe 可复用性 (v1.6.3 §2.2)
    const liveCtxNow = getHostContext() ?? ctx;
    const accountHandle = getHostAccountHandle(liveCtxNow);
    let followMainRoute = {};
    if (configSnapshot.activeProvider === 'follow_main') {
      const conn = resolveFollowMainConnection(liveCtxNow);
      followMainRoute = {
        followMainSource: conn.available ? conn.source : '',
        followMainModel: conn.available ? conn.activeModel : '',
        followMainRouteSig: pinnedFollowMainRouteSig || computeFollowMainRouteSignature(liveCtxNow),
      };
    }

    const candidateFingerprint = computeCandidateManifestFingerprint(entries);
    const retrievalConfigFingerprint = getRetrievalConfigFingerprint(configSnapshot, followMainRoute);
    const cacheKey = buildRetrievalCacheKey({
      chatId: guard.chatId,
      characterKey: guard.characterKey,
      chatScopeKey: scopeAtStart.chatScopeKey,
      charScopeKey: scopeAtStart.charScopeKey,
      turnKey: guard.turnKey,
      retrievalContext: turnCheck.retrievalContext,
      candidateFingerprint,
      retrievalConfigFingerprint,
    });

    const cachedEntry =
      Boolean(configSnapshot.reuseOnSwipe) && turnCheck.normalizedType !== 'continue'
        ? getValidCachedRetrieval(cacheKey)
        : null;
    const canReuseCache =
      cachedEntry !== null &&
      isCachedRouteStillConsistent(configSnapshot, cachedEntry, accountHandle, liveCtxNow);

    /** @type {'ok' | 'empty'} */
    let resolvedStatus = 'empty';
    let resolvedSummary = '';
    /** @type {ReadonlyArray<{ sourceKey: string; version: string }>} */
    let resolvedRanked = Object.freeze([]);
    let fromCache = false;

    if (canReuseCache && cachedEntry) {
      fromCache = true;
      resolvedStatus = cachedEntry.status;
      resolvedSummary = enableSummary ? cachedEntry.summary : '';
      resolvedRanked = cachedEntry.ranked;
    } else {
      // 【检查点 ②（外层）】：进入策略与网络请求前复核状态
      if (settled || !isExecutionGuardValid(guard)) {
        return;
      }

      const activeProfile = getActiveProfile(configSnapshot, accountHandle);
      const auxContextLimit = Number(
        configSnapshot.advanced?.auxContextLimit ?? configSnapshot.api?.auxContextLimit,
      );
      const auxOutputReserve = Number(
        activeProfile.maxOutputTokens ?? configSnapshot.api?.auxOutputReserve,
      );
      // P1-07：保留零与负值，不再用 Math.max(0, ...) 吞掉预算超限！
      const auxTokenBudget =
        (Number.isFinite(auxContextLimit) ? auxContextLimit : 0) -
        (Number.isFinite(auxOutputReserve) ? auxOutputReserve : 0);

      const strategy = resolveStrategyForTurn(
        configSnapshot.strategy,
        configSnapshot,
        guard,
        (httpCode, diag) => {
          lastHttpStatus = httpCode;
          lastDiagnostics = diag ?? null;
        },
      );

      const strategyResult = await strategy.retrieve(
        turnCheck.retrievalContext,
        entries,
        Object.freeze({
          maxEntries: Number(configSnapshot.retrieval?.maxEntries) || 8,
          systemPrompt: effectiveSystemPrompt,
          retrievalInputMode: inputMode,
          indexPreviewChars,
          enableSummary,
        }),
        Object.freeze({
          signal: controller.signal,
          deadlineMs,
          auxTokenBudget,
        }),
      );

      // 网络返回后立即检查任务是否已被切聊/停止/禁用/编辑/世界书更新/路由变更/超时废止
      if (settled || !isExecutionGuardValid(guard)) {
        return;
      }

      const diag = strategyResult.diagnostics ?? lastDiagnostics;

      if (strategyResult.status === 'skipped' || strategyResult.status === 'error') {
        settled = true;
        const mappedStatus =
          strategyResult.reason === 'aux_over_budget'
            ? 'aux_over_budget'
            : strategyResult.reason === 'timeout'
              ? 'timeout'
              : strategyResult.status === 'skipped'
                ? 'skipped'
                : 'error';

        commitSanitizedDebugStateSync({
          seq: mySeq,
          status: mappedStatus,
          reason: strategyResult.reason,
          httpStatus: diag?.httpStatus ?? lastHttpStatus,
          finishReason: diag?.finishReason ?? null,
          provider: diag?.provider ?? configSnapshot.activeProvider ?? '',
          model: diag?.model ?? '',
          attemptInfo: diag?.attemptInfo ?? '',
          inputMode,
          injectionMode,
          activeDocCount,
          quarantinedDocCount,
          unconfirmedAccountPaused,
          skippedRestrictedCount,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          latencyMs: performance.now() - startedAt,
        });
        return;
      }

      resolvedStatus = strategyResult.status;
      resolvedSummary =
        enableSummary && (strategyResult.status === 'ok' || strategyResult.status === 'empty')
          ? typeof strategyResult.summary === 'string'
            ? strategyResult.summary.trim()
            : ''
          : '';
      resolvedRanked = strategyResult.status === 'ok' ? strategyResult.ranked : Object.freeze([]);

      const succeededProvider = diag?.provider || configSnapshot.activeProvider || '';
      const succeededFollowMainRouteSig =
        succeededProvider === 'follow_main'
          ? diag?.followMainRouteSig || pinnedFollowMainRouteSig || computeFollowMainRouteSignature(getHostContext())
          : '';

      // 写入内存检索结果缓存（含 15 分钟 TTL、真实候选书依赖与 follow_main 路由签名；continue 不污染用户轮缓存）
      if (turnCheck.normalizedType !== 'continue') {
        setCachedRetrieval({
          cacheKey,
          cachedAt: Date.now(),
          status: resolvedStatus,
          summary: resolvedSummary,
          ranked: resolvedRanked,
          warnings: strategyResult.warnings ?? Object.freeze([]),
          succeededProvider,
          succeededModel: diag?.model || '',
          succeededFollowMainRouteSig,
          usedBackup: Boolean(diag?.usedBackup),
          dependentBooks,
        });
      }
    }

    // 若缓存命中且当前处于 native_trigger 模式，实时重新核验宿主激活绑定状态 (v1.6.1 §2.3)
    /** @type {ReadonlySet<string> | null} */
    let liveHostBoundBooksForCache = null;
    if (fromCache && injectionMode === 'native_trigger' && resolvedStatus === 'ok') {
      try {
        liveHostBoundBooksForCache = await raceWithAbortSignal(
          getHostActiveBoundLorebooks(getHostContext()),
          controller.signal,
        );
      } catch {
        liveHostBoundBooksForCache = new Set();
      }
      if (settled || !isExecutionGuardValid(guard)) {
        return;
      }
    }

    // 阶段 C：本地回表、双轨注入组装与证据优先预算裁剪（同步纯函数）
    const { types: promptTypes } = getHostPromptEnumsSync();
    const hostSupportsNone = promptTypes?.NONE === -1;
    /** @type {import('./promptBuilder.js').SummaryStatus} */
    const emptyHitSummaryStatus = !enableSummary
      ? 'disabled'
      : resolvedSummary
        ? 'preview_only_empty_hit'
        : 'empty_from_model';
    const built =
      resolvedStatus === 'empty'
        ? {
            status: /** @type {'empty'} */ ('empty'),
            prompt: '',
            triggerPrompt: '',
            triggerKeys: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
            nativeTriggerStatus: /** @type {'none'} */ ('none'),
            nativeTriggeredCount: 0,
            nativeFallbackCount: 0,
            includedTitles: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
            includedCount: 0,
            duplicateMergedCount: 0,
            droppedByBudgetCount: 0,
            summaryIncluded: false,
            summaryStatus: emptyHitSummaryStatus,
            summaryPreview: enableSummary ? resolvedSummary : '',
            estimatedTokens: 0,
            notes: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
          }
        : buildRetrievedContextPrompt({
            summary: enableSummary ? resolvedSummary : '',
            ranked: resolvedRanked,
            entries,
            mainInjectBudget: Number(configSnapshot.retrieval?.mainInjectBudget) || 3000,
            injectionMode,
            enableSummary,
            hostSupportsNone,
            ...(liveHostBoundBooksForCache
              ? {
                  nativeTriggerEligibleResolver: (entry) =>
                    evaluateEntryNativeTriggerWithLiveBindings(entry, liveHostBoundBooksForCache),
                }
              : {}),
          });

    // 【检查点 ③】：本地回表与预算计数完成后、写入宿主前最终复核！
    // 此检查与 writeHostDualPromptsSync 之间绝无任何 await！
    if (settled || !isExecutionGuardValid(guard)) {
      return;
    }
    settled = true;

    const cacheReuseTag =
      turnCheck.normalizedType === 'normal' ? 'same_turn' : turnCheck.normalizedType;

    if (built.status === 'ok' && (built.prompt || built.triggerPrompt)) {
      const wroteOk = writeHostDualPromptsSync({
        prompt: built.prompt,
        triggerPrompt: built.triggerPrompt,
        depth: configSnapshot.retrieval?.injectDepth ?? 1,
        roleName: configSnapshot.retrieval?.injectRole === 'user' ? 'user' : 'system',
      });

      // P1-09 (用例 23)：宿主 setExtensionPrompt 失败或抛错时绝不宣称成功，标记 status='error' 且不登记持有者
      if (!wroteOk) {
        activeInjection = null;
        commitSanitizedDebugStateSync({
          seq: mySeq,
          status: 'error',
          reason: 'host_prompt_write_failed',
          httpStatus: fromCache ? null : lastHttpStatus,
          finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
          provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
          model: fromCache ? '' : lastDiagnostics?.model ?? '',
          attemptInfo: fromCache ? `cache_reuse:${cacheReuseTag}` : lastDiagnostics?.attemptInfo ?? '',
          inputMode,
          injectionMode,
          activeDocCount,
          quarantinedDocCount,
          unconfirmedAccountPaused,
          skippedRestrictedCount,
          duplicateMergedCount: built.duplicateMergedCount,
          budgetSkippedCount: built.droppedByBudgetCount,
          summaryStatus: built.summaryStatus,
          summaryPreview: built.summaryPreview,
          latencyMs: performance.now() - startedAt,
        });
        return;
      }

      const liveChatRef = getHostContext()?.chat ?? ctx.chat;
      const liveChatLen = Array.isArray(liveChatRef) ? liveChatRef.length : 0;
      activeInjection = {
        seq: mySeq,
        prompt: built.prompt,
        triggerPrompt: built.triggerPrompt,
        hasDirectPrompt: Boolean(built.prompt),
        scanOnly: !built.prompt && Boolean(built.triggerPrompt),
        chatId: guard.chatId,
        turnKey: guard.turnKey,
        chatLengthAtInject: liveChatLen,
        normalizedType: guard.normalizedType,
        dependentBooks,
        consumed: false,
      };

      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'ok',
        reason: fromCache ? `cache_hit (${cacheReuseTag})` : 'retrieved_and_injected',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? `cache_reuse:${cacheReuseTag}` : lastDiagnostics?.attemptInfo ?? '',
        inputMode,
        injectionMode,
        activeDocCount,
        quarantinedDocCount,
        unconfirmedAccountPaused,
        triggerKeys: built.triggerKeys,
        nativeTriggerStatus: built.nativeTriggerStatus,
        nativeFallbackCount: built.nativeFallbackCount,
        latencyMs: performance.now() - startedAt,
        estimatedTokens: built.estimatedTokens,
        skippedRestrictedCount,
        duplicateMergedCount: built.duplicateMergedCount,
        budgetSkippedCount: built.droppedByBudgetCount,
        matchedTitles: built.includedTitles,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
      });
    } else if (built.status === 'budget_skipped') {
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'budget_skipped',
        reason: fromCache
          ? `budget_skipped_on_cached_result (${cacheReuseTag})`
          : 'main_inject_over_budget',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? `cache_reuse:${cacheReuseTag}` : lastDiagnostics?.attemptInfo ?? '',
        inputMode,
        injectionMode,
        activeDocCount,
        quarantinedDocCount,
        unconfirmedAccountPaused,
        nativeTriggerStatus: built.nativeTriggerStatus,
        nativeFallbackCount: built.nativeFallbackCount,
        skippedRestrictedCount,
        duplicateMergedCount: built.duplicateMergedCount,
        budgetSkippedCount: built.droppedByBudgetCount,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        latencyMs: performance.now() - startedAt,
      });
    } else {
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'empty',
        reason: fromCache ? `cache_hit_empty (${cacheReuseTag})` : 'no_relevant_entries',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? `cache_reuse:${cacheReuseTag}` : lastDiagnostics?.attemptInfo ?? '',
        inputMode,
        injectionMode,
        activeDocCount,
        quarantinedDocCount,
        unconfirmedAccountPaused,
        skippedRestrictedCount,
        duplicateMergedCount: built.duplicateMergedCount,
        budgetSkippedCount: built.droppedByBudgetCount,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        latencyMs: performance.now() - startedAt,
      });
    }
  })();

  // 吸收迟到未捕获拒绝，防止停止生成后悬挂 Promise 泄漏异常
  pipelinePromise.catch(() => {});

  try {
    await Promise.race([pipelinePromise, deadlinePromise, abortPromise]);
  } catch {
    if (!settled && isExecutionGuardValid(guard, { ignoreAbort: true })) {
      settled = true;
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'error',
        reason: 'internal_pipeline_exception',
        httpStatus: lastHttpStatus,
        inputMode,
        injectionMode,
        latencyMs: performance.now() - startedAt,
      });
    }
  } finally {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (abortListenerCleanup) {
      abortListenerCleanup();
      abortListenerCleanup = null;
    }
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
    if (activeTaskGuard === guard) {
      activeTaskGuard = null;
    }
  }
}
