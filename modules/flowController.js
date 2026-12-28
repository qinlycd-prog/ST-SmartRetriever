// @ts-check
/**
 * ST-SmartRetriever v1.5.1 核心流程控制器 (flowController.js)
 *
 * 【核心权限约束】：
 * 只有本模块有权调用 setExtensionPrompt 写入/清空宿主提示键，以及更新脱敏调试面板状态。
 *
 * 【v1.5.1 安全与稳定性加固】：
 * - P0-02：监听配置撤销/关闭备用/数据源变更并立即中止在途任务；每次网络发送前经 beforeNetworkSend 复核守卫
 * - P0-03：彻底移除依赖全局静默计数跳过正常生成的逻辑，连接测试与普通检索完全解耦
 * - P1-04：检查点复核本轮正文、参考历史与角色/标签/人设身份签名，并监听 MESSAGE_EDITED / WORLDINFO_UPDATED 立即失效旧任务
 * - P1-05：常规日志与调试状态绝不记录未受信任模型原始响应片段；换聊同步清空调试预览与 recentLogs
 * - P1-07：保留精确 auxTokenBudget = auxContextLimit - auxOutputReserve（零或负值直接 aux_over_budget）
 * - P1-09：setExtensionPrompt 失败返回 false 并记 status='error'、promptKeyActive=false；
 *          CHAT_COMPLETION_PROMPT_READY 核验载荷确已消费本次注入，GENERATION_ENDED 核验轮次长度防迟到旧事件误清
 * - P2-11：缓存键纳入 follow_main 实时 source+model，并核验上轮备用成功路由一致性
 * - P2-12：将 AbortSignal 纳入最外层 Promise.race，停止生成时立即释放拦截器并清理定时器与监听器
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
  subscribeConfig,
} from './config.js';
import { bumpDataVersion, getDataVersion, subscribeDataInvalidation } from './storage.js';
import {
  computeLiveTurnDependencySignature,
  getActiveDocumentScopeContext,
  getHostAccountHandle,
  getHostContext,
  getHostPromptEnumsSync,
  getSessionIdentity,
  inspectAndExtractTurn,
  isExtensionDisabledInHost,
  resolveFollowMainConnection,
  verifyLiveTurnStillCurrent,
} from './hostAdapter.js';
import { computeCandidateManifestFingerprint, loadCandidateEntries } from './dataSources.js';
import { requestAuxiliarySelection } from './apiClient.js';
import { buildRetrievedContextPrompt } from './promptBuilder.js';
import { createFullContextStrategyA } from './strategies/fullContextA.js';
import { createFuzzySearchStrategyB } from './strategies/fuzzySearchB.js';
import { createVectorHybridStrategyC } from './strategies/vectorHybridC.js';

const MAX_DEBUG_HISTORY = 12;

let currentGenSeq = 0;
/** @type {AbortController | null} */
let activeAbortController = null;

/**
 * 当前已成功写入宿主且等待消费的注入持有人信息（用于 P1-09 防止无关事件/迟到结束事件误清）
 * @type {{
 *   seq: number;
 *   prompt: string;
 *   triggerPrompt: string;
 *   chatId: string;
 *   chatLengthAtInject: number;
 *   normalizedType: 'normal' | 'swipe' | 'regenerate';
 *   consumed: boolean;
 * } | null}
 */
let activeInjection = null;

let internalSubsBound = false;
let hostEventsBound = false;
/** @type {Array<() => void>} */
const lifecycleUnsubscribers = [];

/**
 * 内存级检索结果缓存（含 P2-11 实际成功渠道/模型记录）
 * @type {{
 *   cacheKey: string;
 *   status: 'ok' | 'empty';
 *   summary: string;
 *   ranked: ReadonlyArray<{ sourceKey: string; version: string }>;
 *   warnings: ReadonlyArray<string>;
 *   succeededProvider: string;
 *   succeededModel: string;
 *   usedBackup: boolean;
 * } | null}
 */
let retrievalCache = null;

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
    triggerKeys: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
    nativeFallbackCount: 0,
    latencyMs: 0,
    elapsedMs: 0,
    estimatedTokens: 0,
    skippedRestrictedCount: 0,
    matchedTitles: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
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
 * 同步清空本扩展占用的双宿主提示键（EXT_TRIGGER_KEY 与 EXT_PROMPT_KEY）(v1.6 §2.3 & P1-09)
 * 绝不遗留任一提示键残留。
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
  let ok = true;
  try {
    ctx.setExtensionPrompt(EXT_TRIGGER_KEY, '', types.IN_CHAT, 1, false, roles.SYSTEM);
  } catch {
    ok = false;
  }
  try {
    ctx.setExtensionPrompt(EXT_PROMPT_KEY, '', types.IN_CHAT, 1, false, roles.SYSTEM);
  } catch {
    ok = false;
  }
  if (memoryDebugState.promptKeyActive) {
    memoryDebugState = { ...memoryDebugState, promptKeyActive: false };
    notifyDebugListeners();
  }
  return ok;
}

/**
 * 唯一宿主提示词双轨写入出口（同步执行，v1.6 §2.3 & P1-09）
 * - EXT_PROMPT_KEY：强制 IN_CHAT、显式 depth/role、scan = false
 * - EXT_TRIGGER_KEY：仅在 native_trigger 有有效触发词时写入 IN_CHAT、depth = 1、scan = true、显式 role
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

  let wroteOk = true;
  try {
    if (safeTrigger) {
      // 原生触发模式：先同步 EXT_PROMPT_KEY（含摘要或回退词条，或清空），再写入 EXT_TRIGGER_KEY (scan = true)
      ctx.setExtensionPrompt(EXT_PROMPT_KEY, safePrompt, types.IN_CHAT, safeDepth, false, roleEnum);
      ctx.setExtensionPrompt(EXT_TRIGGER_KEY, safeTrigger, types.IN_CHAT, 1, true, roleEnum);
    } else {
      // 缓存优先模式（或无原生触发词回退）：EXT_TRIGGER_KEY 已在入口清空，最后写入 EXT_PROMPT_KEY (scan = false)
      ctx.setExtensionPrompt(EXT_PROMPT_KEY, safePrompt, types.IN_CHAT, safeDepth, false, roleEnum);
    }
  } catch {
    wroteOk = false;
    try {
      ctx.setExtensionPrompt(EXT_TRIGGER_KEY, '', types.IN_CHAT, 1, false, roles.SYSTEM);
    } catch {
      // ignore rollback error
    }
    try {
      ctx.setExtensionPrompt(EXT_PROMPT_KEY, '', types.IN_CHAT, 1, false, roles.SYSTEM);
    } catch {
      // ignore rollback error
    }
  }

  const nextActive = wroteOk && (safePrompt.length > 0 || safeTrigger.length > 0);
  if (memoryDebugState.promptKeyActive !== nextActive) {
    memoryDebugState = {
      ...memoryDebugState,
      promptKeyActive: nextActive,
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
 *   triggerKeys?: ReadonlyArray<string>;
 *   nativeFallbackCount?: number;
 *   latencyMs: number;
 *   estimatedTokens?: number;
 *   skippedRestrictedCount?: number;
 *   matchedTitles?: ReadonlyArray<string>;
 *   summaryPreview?: string;
 * }} update
 */
function commitSanitizedDebugStateSync(update) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const skippedRestricted = Math.max(0, Number(update.skippedRestrictedCount) || 0);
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
  const triggerKeys = Object.freeze([...(update.triggerKeys || [])]);
  const nativeFallbackCount = Math.max(0, Number(update.nativeFallbackCount ?? 0) || 0);
  const elapsedMs = Math.max(0, Math.round(update.latencyMs));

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
    triggerCount: triggerKeys.length,
    nativeFallbackCount,
    skippedRestrictedCount: skippedRestricted,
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
    triggerKeys,
    nativeFallbackCount,
    latencyMs: elapsedMs,
    elapsedMs,
    estimatedTokens: update.estimatedTokens ?? 0,
    skippedRestrictedCount: skippedRestricted,
    matchedTitles: Object.freeze([...(update.matchedTitles || [])]),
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
    triggerKeys: Object.freeze([]),
    nativeFallbackCount: 0,
    latencyMs: 0,
    elapsedMs: 0,
    estimatedTokens: 0,
    skippedRestrictedCount: 0,
    matchedTitles: Object.freeze([]),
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
    retrievalCache = null;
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
      triggerKeys: Object.freeze([]),
      nativeFallbackCount: 0,
      latencyMs: 0,
      elapsedMs: 0,
      estimatedTokens: 0,
      skippedRestrictedCount: 0,
      matchedTitles: Object.freeze([]),
      summaryPreview: '',
      promptKeyActive: false,
      recentLogs: Object.freeze([]),
    };
    notifyDebugListeners();
  }
}

/**
 * 宿主完成本次真实生成的提示词组装后，立即释放本扩展占用的全部提示键（双键同清）
 * @param {string} _triggerEvent
 */
export function releaseConsumedPromptKey(_triggerEvent) {
  activeInjection = null;
  clearAllHostPromptKeysSync();
}

/**
 * 检查 CHAT_COMPLETION_PROMPT_READY 的 chat 载荷是否确实包含了本轮注入块或触发注释（P1-09 & v1.6 §2.3）
 * @param {any} payload
 * @param {{ prompt: string; triggerPrompt?: string } | null} injection
 * @returns {boolean}
 */
function payloadConsumedInjectedPrompt(payload, injection) {
  if (!injection) return false;
  const targets = [injection.prompt, injection.triggerPrompt].filter(
    (s) => typeof s === 'string' && s.length > 0,
  );
  if (targets.length === 0) return false;
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  if (Array.isArray(payload.chat)) {
    for (const msg of payload.chat) {
      if (!msg || typeof msg !== 'object') continue;
      if (typeof msg.content === 'string' && targets.some((t) => msg.content.includes(t))) {
        return true;
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part.text === 'string' && targets.some((t) => part.text.includes(t))) {
            return true;
          }
        }
      }
    }
    return false;
  }
  if (typeof payload.prompt === 'string') {
    return targets.some((t) => payload.prompt.includes(t));
  }
  return false;
}

/**
 * @typedef {Object} ExecutionGuard
 * @property {number} seq
 * @property {string} chatId
 * @property {string} characterKey
 * @property {string} turnKey
 * @property {'normal' | 'swipe' | 'regenerate'} normalizedType
 * @property {number} historyFloors
 * @property {string} dependencySignature
 * @property {number} configVersion
 * @property {number} dataVersion
 * @property {number} deadlineMs
 * @property {AbortController} controller
 */

/**
 * 多点状态复核核心断言 (P0-02 & P1-04)
 * 同时核对：genSeq、总开关、宿主启用状态、会话 ID、角色标识、当前轮次、本轮正文/历史/身份依赖签名、
 * 数据与配置版本、取消状态及截止时间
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
 * 计算检索结果缓存唯一键（纳入会话/角色作用域绑定键防串台 v1.6 §2.1）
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
 * 核验上轮若经由备用渠道成功，当前备用配置与目标备用模型是否依然一致（P2-11）
 * @param {Record<string, any>} configSnapshot
 * @param {NonNullable<typeof retrievalCache>} cached
 * @param {string} accountHandle
 * @returns {boolean}
 */
function isCachedRouteStillConsistent(configSnapshot, cached, accountHandle) {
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
  const liveBackupProf = resolveChannelProfile(configSnapshot, cached.succeededProvider, accountHandle);
  const expectedModel = liveBackupProf.model || '';
  if (expectedModel && cached.succeededModel && expectedModel !== cached.succeededModel) {
    return false;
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
        ctx: getHostContext(),
        // P0-02：每一次实际 fetch 前（含退避重试后、切换备用前、OAuth 前后）均重新复核完整守卫！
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
      retrievalCache = null;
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
      // P1-09：忽略 dryRun，且必须核验载荷确实消费了当前注入块或触发注释，防止无关 raw 请求误清待消费提示！
      if (payload && payload.dryRun === true) {
        return;
      }
      if (!activeInjection || (!activeInjection.prompt && !activeInjection.triggerPrompt)) {
        return;
      }
      if (!payloadConsumedInjectedPrompt(payload, activeInjection)) {
        return;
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
      if (
        payload &&
        typeof payload === 'object' &&
        typeof payload.prompt === 'string' &&
        !payloadConsumedInjectedPrompt(payload, activeInjection)
      ) {
        return;
      }
      activeInjection.consumed = true;
      releaseConsumedPromptKey('generate_after_combine_prompts');
    };

    const onGenerationEnded = (/** @type {any} */ endedChatLength) => {
      // P1-09 (E13)：宿主的 GENERATION_ENDED 传入的是聊天消息数（非请求 ID）。
      // 若本次注入尚未消费，且传入的消息数说明其属于更早/上一轮的迟到结束事件，绝不抹去新一轮待消费提示！
      if (!activeInjection) {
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

    const onWorldInfoUpdated = () => {
      // P1-04 (用例 21)：等待中世界书被修改/禁用词条时递增数据版本并立即使旧任务失效
      bumpDataVersion('worldinfo_updated');
      invalidateAllInFlightAndClearKey('worldinfo_updated', {
        clearPreview: false,
        clearCache: true,
      });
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
  });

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
    // 阶段 A：读取并过滤候选数据源（内部已支持 AbortSignal 即时中止与文档作用域隔离）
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
    if (entries.length === 0) {
      settled = true;
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'empty',
        reason: 'no_candidate_entries',
        inputMode,
        injectionMode,
        activeDocCount,
        skippedRestrictedCount,
        latencyMs: performance.now() - startedAt,
      });
      return;
    }

    // 阶段 B：计算同轮检索缓存键（含 P2-11 follow_main 实时路由指纹 + v1.6 作用域绑定键）并检查 Swipe / Regenerate 可复用性
    const accountHandle = getHostAccountHandle(ctx);
    let followMainRoute = {};
    if (configSnapshot.activeProvider === 'follow_main') {
      const conn = resolveFollowMainConnection(ctx);
      if (conn.available) {
        followMainRoute = {
          followMainSource: conn.source,
          followMainModel: conn.activeModel,
        };
      }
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

    const canReuseCache =
      Boolean(configSnapshot.reuseOnSwipe) &&
      (turnCheck.normalizedType === 'swipe' || turnCheck.normalizedType === 'regenerate') &&
      retrievalCache !== null &&
      retrievalCache.cacheKey === cacheKey &&
      isCachedRouteStillConsistent(configSnapshot, retrievalCache, accountHandle);

    /** @type {'ok' | 'empty'} */
    let resolvedStatus = 'empty';
    let resolvedSummary = '';
    /** @type {ReadonlyArray<{ sourceKey: string; version: string }>} */
    let resolvedRanked = Object.freeze([]);
    let fromCache = false;

    if (canReuseCache && retrievalCache) {
      fromCache = true;
      resolvedStatus = retrievalCache.status;
      resolvedSummary = retrievalCache.summary;
      resolvedRanked = retrievalCache.ranked;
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
          systemPrompt: configSnapshot.retrieval?.systemPrompt || '',
          retrievalInputMode: inputMode,
          indexPreviewChars,
        }),
        Object.freeze({
          signal: controller.signal,
          deadlineMs,
          auxTokenBudget,
        }),
      );

      // 网络返回后立即检查任务是否已被切聊/停止/禁用/编辑/世界书更新/超时废止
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
          skippedRestrictedCount,
          latencyMs: performance.now() - startedAt,
        });
        return;
      }

      resolvedStatus = strategyResult.status;
      resolvedSummary = strategyResult.status === 'ok' ? strategyResult.summary : '';
      resolvedRanked = strategyResult.status === 'ok' ? strategyResult.ranked : Object.freeze([]);

      // 写入内存检索结果缓存（含实际成功渠道与模型用于 P2-11 一致性复核）
      retrievalCache = {
        cacheKey,
        status: resolvedStatus,
        summary: resolvedSummary,
        ranked: resolvedRanked,
        warnings: strategyResult.warnings ?? Object.freeze([]),
        succeededProvider: diag?.provider || configSnapshot.activeProvider || '',
        succeededModel: diag?.model || '',
        usedBackup: Boolean(diag?.usedBackup),
      };
    }

    // 阶段 C：本地回表、双轨注入组装与主注入 Token 预算裁剪（同步纯函数）
    const built =
      resolvedStatus === 'empty'
        ? {
            status: /** @type {'empty'} */ ('empty'),
            prompt: '',
            triggerPrompt: '',
            triggerKeys: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
            nativeTriggeredCount: 0,
            nativeFallbackCount: 0,
            includedTitles: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
            includedCount: 0,
            droppedByBudgetCount: 0,
            summaryIncluded: false,
            estimatedTokens: 0,
            notes: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
          }
        : buildRetrievedContextPrompt({
            summary: resolvedSummary,
            ranked: resolvedRanked,
            entries,
            mainInjectBudget: Number(configSnapshot.retrieval?.mainInjectBudget) || 3000,
            injectionMode,
          });

    // 【检查点 ③】：本地回表与预算计数完成后、写入宿主前最终复核！
    // 此检查与 writeHostDualPromptsSync 之间绝无任何 await！
    if (settled || !isExecutionGuardValid(guard)) {
      return;
    }
    settled = true;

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
          attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
          inputMode,
          injectionMode,
          activeDocCount,
          skippedRestrictedCount,
          latencyMs: performance.now() - startedAt,
        });
        return;
      }

      const liveChatLen = Array.isArray(ctx.chat) ? ctx.chat.length : 0;
      activeInjection = {
        seq: mySeq,
        prompt: built.prompt,
        triggerPrompt: built.triggerPrompt,
        chatId: guard.chatId,
        chatLengthAtInject: liveChatLen,
        normalizedType: guard.normalizedType,
        consumed: false,
      };

      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'ok',
        reason: fromCache ? 'reused_same_turn_cache' : 'retrieved_and_injected',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
        inputMode,
        injectionMode,
        activeDocCount,
        triggerKeys: built.triggerKeys,
        nativeFallbackCount: built.nativeFallbackCount,
        latencyMs: performance.now() - startedAt,
        estimatedTokens: built.estimatedTokens,
        skippedRestrictedCount,
        matchedTitles: built.includedTitles,
        summaryPreview: built.summaryIncluded ? resolvedSummary : '',
      });
    } else if (built.status === 'budget_skipped') {
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'budget_skipped',
        reason: fromCache ? 'budget_skipped_on_cached_result' : 'main_inject_over_budget',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
        inputMode,
        injectionMode,
        activeDocCount,
        skippedRestrictedCount,
        latencyMs: performance.now() - startedAt,
      });
    } else {
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'empty',
        reason: fromCache ? 'reused_empty_cache' : 'no_relevant_entries',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
        inputMode,
        injectionMode,
        activeDocCount,
        skippedRestrictedCount,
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
  }
}
