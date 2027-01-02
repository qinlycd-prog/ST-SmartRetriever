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
  isBookConstantPassthroughEnabled,
  resolveChannelProfile,
  resolveEffectiveSystemPrompt,
  resolveEffectiveWorldbooks,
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
  inspectHostWorldbookBindingsSync,
  isExtensionDisabledInHost,
  isHiddenOrSystemMessage,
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
import {
  buildRetrievedContextPrompt,
  estimateTokensConservative,
} from './promptBuilder.js';
import {
  recordMainInjectionSnapshot,
  switchInspectorSession,
} from './debugInspector.js';
import { assemblePromptMessages } from './promptAssembler.js';
import {
  ERROR_RAW_SNIPPET_MAX_CHARS,
  sanitizeDiagnosticText,
} from './parser.js';
import { createFullContextStrategyA } from './strategies/fullContextA.js';
import { createFuzzySearchStrategyB } from './strategies/fuzzySearchB.js';
import { createVectorHybridStrategyC } from './strategies/vectorHybridC.js';
import {
  getActiveMemorySpaceId,
  getOrLoadCurrentMemorySpace,
  getVisibleChatFloors,
  handleLiveChatMutationForMemory,
  maybeRunAutoMemoryConsolidation,
  registerForegroundBusyChecker,
  registerMemoryConsolidationObserver,
} from './memoryManager.js';
import {
  reconcileLiveStateWithVisibleFloors,
  registerLiveStateObserver,
  updateLiveStateForTurn,
} from './liveStateManager.js';

let inFlightForegroundCount = 0;
registerForegroundBusyChecker(() => inFlightForegroundCount > 0);

/**
 * @typedef {Object} LiveStatusToastState
 * @property {boolean} visible
 * @property {'livestate' | 'memory' | 'retrieval'} kind
 * @property {'running' | 'success' | 'error' | 'clear'} phase
 * @property {string} text
 * @property {string} reason
 * @property {number} timestamp
 */

/** @type {LiveStatusToastState} */
let currentLiveStatusToastState = Object.freeze({
  visible: false,
  kind: 'retrieval',
  phase: 'clear',
  text: '',
  reason: '',
  timestamp: 0,
});

/** @type {Set<(state: LiveStatusToastState) => void>} */
const liveStatusToastListeners = new Set();

/**
 * 订阅聊天顶部非阻断实时进度与结果浮条状态 (v2.0.1 §2.3 & H05)
 * @param {(state: LiveStatusToastState) => void} listener
 * @returns {() => void}
 */
export function subscribeLiveStatusToast(listener) {
  if (typeof listener === 'function') {
    liveStatusToastListeners.add(listener);
  }
  return () => liveStatusToastListeners.delete(listener);
}

/**
 * 获取当前顶部实时浮条状态快照
 * @returns {LiveStatusToastState}
 */
export function getLiveStatusToastState() {
  return currentLiveStatusToastState;
}

/**
 * 触发聊天顶部非阻断实时进度/结果浮条播报（自动校验 showLiveStatusToast 开关并严格脱敏）
 * @param {{
 *   kind: 'livestate' | 'memory' | 'retrieval';
 *   phase: 'running' | 'success' | 'error' | 'clear';
 *   text?: string;
 *   reason?: string;
 * }} payload
 */
export function emitLiveStatusToast(payload) {
  const cfg = getConfig(getHostContext);
  if (cfg?.ui?.showLiveStatusToast === false || payload.phase === 'clear') {
    currentLiveStatusToastState = Object.freeze({
      visible: false,
      kind: payload.kind || 'retrieval',
      phase: 'clear',
      text: '',
      reason: payload.phase === 'clear' ? 'cleared' : 'disabled',
      timestamp: Date.now(),
    });
  } else {
    const safeText = sanitizeDiagnosticText(String(payload.text || ''), { maxChars: 120 });
    const safeReason = sanitizeDiagnosticText(String(payload.reason || ''), { maxChars: 80 });
    currentLiveStatusToastState = Object.freeze({
      visible: Boolean(safeText),
      kind: payload.kind || 'retrieval',
      phase: payload.phase,
      text: safeText,
      reason: safeReason,
      timestamp: Date.now(),
    });
  }
  for (const fn of liveStatusToastListeners) {
    try {
      fn(currentLiveStatusToastState);
    } catch {
      // 忽略单个 UI 监听异常
    }
  }
}

/**
 * 手动关闭当前顶部非阻断实时浮条（错误态轻点提前关闭或开关关闭时调用）
 */
export function dismissLiveStatusToast() {
  emitLiveStatusToast({ kind: currentLiveStatusToastState.kind, phase: 'clear' });
}

/** @type {ReturnType<typeof setTimeout> | null} */
let afterReplyDebounceTimer = null;
/** @type {AbortController | null} */
let afterReplyAbortController = null;
let afterReplyOpSeq = 0;

// 前台提示可在 READY 时提前消费，也可能空命中。独立保留本轮的空间和末楼指纹。
/** @type {{ spaceId: string; floor: number; textHash: string; seq: number; floorsFp: string } | null} */
let pendingReply = null;
let interceptorStartedSeq = 0;
let stoppedGenSeq = -1;
let lastHandledReplySig = '';
let scheduledReplyFloorsFp = '';
let sessionHasGenerationEvidence = false;
let chatChangedInitialFloorsFp = '';

/**
 * 计算当前可见楼层序列指纹（用于区分真实编辑 vs 回复渲染期 MESSAGE_UPDATED）
 * @param {any} ctx
 * @returns {string}
 */
function computeVisibleFloorsFingerprint(ctx) {
  const floors = getVisibleChatFloors(ctx);
  if (floors.length === 0) return 'empty';
  return floors.map((f) => `${f.floor}:${f.role}:${f.swipeId}:${f.textHash}`).join('|');
}

/**
 * 处理宿主回复完成事件（同时兼容 GENERATION_ENDED、MESSAGE_RECEIVED 与 CHARACTER_MESSAGE_RENDERED，严格去重只跑 1 次 v2.0.1 §1.2.2 & H02）
 * @param {unknown} endedPayload
 * @param {'generation_ended' | 'message_received' | 'character_rendered'} [eventKind]
 * @param {unknown} [eventType]
 */
function handleCompletedReply(endedPayload, eventKind = 'generation_ended', eventType = '') {
  if (stoppedGenSeq > 0 && stoppedGenSeq === currentGenSeq) return;
  const normalizedEventType = typeof eventType === 'string' ? eventType.trim().toLowerCase() : '';
  if (
    normalizedEventType === 'first_message' ||
    normalizedEventType === 'welcome' ||
    normalizedEventType === 'greeting' ||
    normalizedEventType === 'history' ||
    normalizedEventType === 'chat_load' ||
    normalizedEventType === 'rerender' ||
    normalizedEventType === 'render_history'
  ) {
    return;
  }

  const pending = pendingReply;
  const ctx = getHostContext();
  if (!ctx) return;
  const activeSpaceId = getActiveMemorySpaceId(ctx);
  if (!activeSpaceId) return;

  if (interceptorStartedSeq === currentGenSeq && currentGenSeq > 0) {
    if (!pending || pending.seq !== currentGenSeq || pending.spaceId !== activeSpaceId) return;
  } else if (pending && (pending.seq !== currentGenSeq || pending.spaceId !== activeSpaceId)) {
    return;
  }

  const chatLen = Array.isArray(ctx.chat) ? ctx.chat.length : 0;
  if (typeof endedPayload === 'number' && Number.isFinite(endedPayload)) {
    if (eventKind === 'generation_ended') {
      if (endedPayload !== chatLen) return;
    } else if (endedPayload !== chatLen - 1 && endedPayload !== chatLen) {
      return;
    }
  }

  const visibleFloors = getVisibleChatFloors(ctx);
  const tail = visibleFloors.at(-1);
  if (!tail || tail.role !== 'assistant') return;
  for (let i = tail.rawIndex + 1; i < chatLen; i += 1) {
    const trailing = ctx.chat[i];
    if (trailing && !isHiddenOrSystemMessage(trailing)) return;
  }

  // 无待处理轮次的兼容调度路径：必须具备本轮真实生成证据或楼层相对入聊快照有真实新增变化，严禁开场白、切聊历史重绘或孤立 GENERATION_ENDED 误触发（v2.0.6 R09）
  if (!pending) {
    const currentFp = computeVisibleFloorsFingerprint(ctx);
    const hasUserTurn = visibleFloors.some((f) => f.role === 'user');
    if (!sessionHasGenerationEvidence && currentFp === chatChangedInitialFloorsFp) {
      return;
    }
    if (!sessionHasGenerationEvidence && !hasUserTurn) {
      return;
    }
  }

  if (pending) {
    if (
      tail.floor < pending.floor ||
      (tail.floor === pending.floor && tail.textHash === pending.textHash)
    ) {
      return;
    }
  }

  const replySig = `${activeSpaceId}|${currentGenSeq}|${tail.floor}|${tail.swipeId}:${tail.textHash}`;
  if (replySig === lastHandledReplySig) return;

  lastHandledReplySig = replySig;
  pendingReply = null;
  sessionHasGenerationEvidence = false;
  scheduleAfterReplyDualFrequencyTasks();
}

/**
 * 立即取消尚未执行或在途的回复后异步更新任务（Swipe / 删楼 / 编辑 / 切聊 / 停止生成时必调）
 */
export function cancelAfterReplyBackgroundTasks() {
  pendingReply = null;
  scheduledReplyFloorsFp = '';
  afterReplyOpSeq += 1;
  if (afterReplyDebounceTimer !== null) {
    clearTimeout(afterReplyDebounceTimer);
    afterReplyDebounceTimer = null;
  }
  if (afterReplyAbortController) {
    try {
      afterReplyAbortController.abort(new DOMException('Background update superseded', 'AbortError'));
    } catch {
      // ignore
    }
    afterReplyAbortController = null;
  }
}

/**
 * 立即同步执行实时状态表 0-AI 瞬时回退（用于删楼/Swipe/编辑/切聊）
 */
function triggerLiveStateReconcileAsync() {
  const ctx = getHostContext();
  if (!ctx || !getConfig(() => ctx).memoryConfig?.enabled) return;
  void (async () => {
    try {
      const space = await getOrLoadCurrentMemorySpace(ctx);
      if (space?.spaceId) {
        const disabledIds = new Set(
          (space.entities || [])
            .filter((e) => e.disableReason === 'user_disabled' && e.entityId)
            .map((e) => e.entityId),
        );
        await reconcileLiveStateWithVisibleFloors(space.spaceId, ctx, { disabledEntityIds: disabledIds });
      }
    } catch {
      // ignore
    }
  })();
}

/**
 * 调度回复后防抖异步双频更新（默认 3.5s 防抖，遇 Swipe/切聊/新发送立即取消或丢弃）
 */
export function scheduleAfterReplyDualFrequencyTasks() {
  const ctx = getHostContext();
  if (!ctx) return;
  const cfg = getConfig(() => ctx);
  if (!cfg.enabled || !cfg.memoryConfig?.enabled) return;

  const liveMode = cfg.memoryConfig?.liveStateTriggerMode || 'off';
  const autoMode = cfg.memoryConfig?.autoMemoryTriggerMode || 'off';
  if (liveMode !== 'after_reply' && autoMode !== 'after_reply') return;

  cancelAfterReplyBackgroundTasks();
  const myOpSeq = afterReplyOpSeq;
  const scheduledSpace = getActiveMemorySpaceId(ctx);
  if (!scheduledSpace) return;
  scheduledReplyFloorsFp = computeVisibleFloorsFingerprint(ctx);
  const debounceMs = Math.max(2000, Math.min(15000, Number(cfg.memoryConfig?.afterReplyDebounceMs ?? 3500)));

  afterReplyDebounceTimer = setTimeout(() => {
    afterReplyDebounceTimer = null;
    if (myOpSeq !== afterReplyOpSeq) return;
    const liveCtx = getHostContext();
    if (!liveCtx) return;
    if (getActiveMemorySpaceId(liveCtx) !== scheduledSpace) return;

    const controller = new AbortController();
    afterReplyAbortController = controller;

    void (async () => {
      try {
        const liveCfg = getConfig(() => liveCtx);
        if (!liveCfg.enabled || !liveCfg.memoryConfig?.enabled) return;
        const space = await getOrLoadCurrentMemorySpace(liveCtx);
        if (
          !space?.spaceId ||
          space.spaceId !== scheduledSpace ||
          getActiveMemorySpaceId(getHostContext()) !== scheduledSpace ||
          myOpSeq !== afterReplyOpSeq ||
          controller.signal.aborted
        ) {
          return;
        }
        if (space.bindingStatus !== 'bound') {
          appendSanitizedTimelineLogSync({
            status: 'skipped',
            reason: 'livestate_skipped (space_binding_needs_confirm, after_reply)',
            latencyMs: 0,
          });
          return;
        }

        const disabledIds = new Set(
          (space.entities || [])
            .filter((e) => e.disableReason === 'user_disabled' && e.entityId)
            .map((e) => e.entityId),
        );

        if (liveCfg.memoryConfig?.liveStateTriggerMode === 'after_reply') {
          await updateLiveStateForTurn(getHostContext, space.spaceId, {
            signal: controller.signal,
            disabledEntityIds: disabledIds,
            triggerSource: 'after_reply',
          });
        }
        if (
          myOpSeq === afterReplyOpSeq &&
          !controller.signal.aborted &&
          getActiveMemorySpaceId(getHostContext()) === scheduledSpace &&
          liveCfg.memoryConfig?.autoMemoryTriggerMode === 'after_reply'
        ) {
          await maybeRunAutoMemoryConsolidation(getHostContext, {
            signal: controller.signal,
            skipNewestTurns: 1,
            triggerSource: 'after_reply',
            isForegroundBusy: () => inFlightForegroundCount > 0,
          });
        }
      } catch {
        // 后台异步异常静默隔离，绝不干扰前台
      } finally {
        if (afterReplyAbortController === controller) {
          afterReplyAbortController = null;
        }
      }
    })();
  }, debounceMs);
}

/**
 * 发送前串行双频更新（带可配超时护栏，默认 7s；超时/报错立即跳过并进入联合召回与主回复，绝不卡死发送）
 * @param {Record<string, any>} configSnapshot
 * @param {any} ctx
 */
export async function runBeforeSendDualFrequencyUpdates(configSnapshot, ctx) {
  if (!configSnapshot?.memoryConfig?.enabled) return;
  const liveMode = configSnapshot.memoryConfig?.liveStateTriggerMode || 'off';
  const autoMode = configSnapshot.memoryConfig?.autoMemoryTriggerMode || 'off';
  if (liveMode !== 'before_send' && autoMode !== 'before_send') return;

  const timeoutMs = Math.max(3000, Math.min(15000, Number(configSnapshot.memoryConfig?.beforeSendTimeoutMs ?? 7000)));
  const controller = new AbortController();
  let timerId = null;

  const timeoutPromise = new Promise((resolve) => {
    timerId = setTimeout(() => {
      try {
        controller.abort(new DOMException('Before-send update timeout', 'AbortError'));
      } catch {
        // ignore
      }
      resolve('timeout');
    }, timeoutMs);
  });

  const workPromise = (async () => {
    const space = await getOrLoadCurrentMemorySpace(ctx);
    if (!space?.spaceId || space.bindingStatus !== 'bound' || controller.signal.aborted ||
        getActiveMemorySpaceId(getHostContext()) !== space.spaceId) return;
    const disabledIds = new Set(
      (space.entities || [])
        .filter((e) => e.disableReason === 'user_disabled' && e.entityId)
        .map((e) => e.entityId),
    );
    if (liveMode === 'before_send') {
      await updateLiveStateForTurn(getHostContext, space.spaceId, {
        signal: controller.signal,
        disabledEntityIds: disabledIds,
        triggerSource: 'before_send',
      });
    }
    if (!controller.signal.aborted && autoMode === 'before_send' &&
        getActiveMemorySpaceId(getHostContext()) === space.spaceId) {
      await maybeRunAutoMemoryConsolidation(() => ctx, {
        signal: controller.signal,
        skipNewestTurns: 0,
        triggerSource: 'before_send',
      });
    }
  })();

  try {
    await Promise.race([workPromise, timeoutPromise]);
  } catch {
    // 强制护栏：任何超时或 429/网络异常立即放行，绝不阻塞主生成
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

const MAX_DEBUG_HISTORY = 24;
const RETRIEVAL_CACHE_TTL_MS = 15 * 60 * 1000; // 15 分钟 TTL（不低于 10 分钟，单会话短时阅读后重生成可稳定复用）
const MAX_RETRIEVAL_CACHE_ENTRIES = 8;
const MAX_INLINE_CARD_FLOORS = 10; // 聊天内联折叠卡仅内存动态保留最近 10 层 (v1.6.4 §2.1)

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
 * @typedef {'timeout' | 'network_error' | 'auth_error' | 'config_error' | 'rate_limit' | 'server_error' | 'failover_exhausted' | 'parse_error' | 'truncated' | 'aborted_route_change' | 'unknown_error'} ErrorCategory
 */

/**
 * @typedef {{
 *   category: ErrorCategory;
 *   shortLabel: string;
 *   userMessage: string;
 *   stage: string;
 *   httpStatus: number | null;
 *   finishReason: string | null;
 *   attemptInfo: string;
 *   hint: string;
 *   rawSnippet: string;
 * }} StructuredErrorInfo
 */

/**
 * @typedef {{
 *   seq: number;
 *   chatId: string;
 *   mesId: number;
 *   turnKey: string;
 *   normalizedType: 'normal' | 'swipe' | 'regenerate' | 'continue';
 *   fromCache: boolean;
 *   status: 'ok' | 'cache_hit' | 'empty' | 'budget_skipped' | 'aux_over_budget' | 'timeout' | 'error' | 'skipped';
 *   reason: string;
 *   inputMode: 'index' | 'full';
 *   injectionMode: 'cache_first' | 'native_trigger';
 *   nativeTriggerStatus: 'none' | 'submitted_unconfirmed' | 'fallback_only';
 *   nativeTriggeredCount: number;
 *   nativeFallbackCount: number;
 *   directInjectTokens: number;
 *   userTokens: number;
 *   injectTokens: number;
 *   auxInputTokens: number;
 *   elapsedMs: number;
 *   summaryStatus: 'idle' | 'write_failed' | import('./promptBuilder.js').SummaryStatus;
 *   summaryPreview: string;
 *   includedEntries: ReadonlyArray<import('./promptBuilder.js').IncludedCardEntry>;
 *   skippedEntries: ReadonlyArray<import('./promptBuilder.js').SkippedCardEntry>;
 *   constantIncludedCount: number;
 *   constantTokens: number;
 *   dynamicTokens: number;
 *   memoryIncludedCount: number;
 *   memoryTokens: number;
 *   constantLargeWarning: boolean;
 *   auxDegradation: import('./strategies/baseStrategy.js').AuxDegradationInfo | null;
 *   yieldedDualBoundBooks: ReadonlyArray<{ book: string; scopes: ReadonlyArray<string>; label: string }>;
 *   hostBindingVerified: boolean;
 *   unverifiedPassthroughPausedBooks: ReadonlyArray<string>;
 *   memories: ReadonlyArray<import('./promptBuilder.js').IncludedCardEntry>;
 *   errorInfo: StructuredErrorInfo | null;
 * }} InlineCardSnapshot
 */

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

const PENDING_REGEN_WINDOW_MS = 15 * 1000;

/**
 * 内存级检索结果缓存（含 15 分钟 TTL、容量上限 8 条、真实候选书依赖与 follow_main 路由签名 v1.6.3 §2.2）
 * @type {Map<string, CachedRetrievalEntry>}
 */
const retrievalCacheMap = new Map();

/**
 * 宿主真实 Regenerate 删楼顺序（先 MESSAGE_DELETED 删除末尾 AI，紧接着触发 regenerate）专用短期候选快照 (v1.6.5 §1.2)
 * 仅允许紧随其后的 regenerate 在严格核验后消费一次，任何编辑/切聊/二次删楼/非 regenerate 触发立即清空。
 * @type {{ movedAt: number; entries: Map<string, CachedRetrievalEntry> } | null}
 */
let pendingRegenCache = null;

/**
 * 聊天内联折叠卡内存滑动窗口（仅保留最近 10 层，按 mesId 去重并支持 Regenerate/Swipe 原地更新 v1.6.4 §2.1）
 * @type {Map<number, InlineCardSnapshot>}
 */
const inlineCardSnapshots = new Map();

/**
 * 单楼层最新已提交尝试序号（防止旧异步检索晚归覆盖同一楼层的新结果 v1.6.5 §1.3）
 * @type {Map<number, number>}
 */
const inlineCardFloorSeqMap = new Map();

/** @type {Set<(ev: { type: 'upsert'; snapshot: InlineCardSnapshot; evictedMesIds: number[] } | { type: 'delete'; mesId: number } | { type: 'clear_all'; reason: string }) => void>} */
const inlineCardListeners = new Set();

/** @type {Set<(notice: { errorInfo: StructuredErrorInfo; mesId: number | null; toastMessage: string }) => void>} */
const failureNoticeListeners = new Set();

/**
 * 统一构造脱敏结构化错误诊断对象 (v1.6.4 §2.2)
 * - 覆盖超时/断连、鉴权/配置、限流/服务端/主备耗尽、输出截断/解析失败、路由变更中止五大类
 * - 仅在 parse_error / truncated 时保留 <=500 字脱敏 rawSnippet，其余场景恒为空串
 * - 全字段经过 sanitizeDiagnosticText 清洗，严禁泄露密钥/私钥/JWT/Cookie 或用户私密聊天正文
 *
 * @param {{
 *   reason: string;
 *   httpStatus?: number | null;
 *   finishReason?: string | null;
 *   attemptInfo?: string;
 *   rawSnippet?: string;
 *   userMessage?: string;
 *   stage?: string;
 *   elapsedMs?: number;
 *   timeoutMs?: number;
 *   privateTexts?: ReadonlyArray<string>;
 * }} input
 * @returns {StructuredErrorInfo}
 */
export function buildStructuredErrorInfo(input) {
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'unknown_error';
  const httpStatus =
    typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus)
      ? input.httpStatus
      : null;
  const finishReason =
    typeof input.finishReason === 'string' && input.finishReason.trim()
      ? input.finishReason.trim()
      : null;
  const privateTexts = Array.isArray(input.privateTexts) ? input.privateTexts : [];
  const scrub = (/** @type {string} */ s, maxChars = 240, preserveNewlines = false) =>
    sanitizeDiagnosticText(s, { maxChars, preserveNewlines, privateTexts });

  const cleanAttemptInfo = scrub(input.attemptInfo || '', 300, false);
  const stage = input.stage || 'aux_request';
  const isTruncatedFinish =
    finishReason === 'MAX_TOKENS' ||
    finishReason === 'length' ||
    finishReason === 'max_tokens';
  const hasBackupAttempts = cleanAttemptInfo.includes('backup#');

  /** @type {ErrorCategory} */
  let category = 'unknown_error';
  let shortLabel = '检索异常';
  let userMessage = '';
  let hint = '请检查辅助渠道配置与网络连接，或打开插件调试面板查看完整诊断信息。';
  let resolvedStage = stage;

  if (
    reason === 'follow_main_route_changed' ||
    reason === 'revoked_before_send' ||
    reason === 'credentials_revoked' ||
    reason === 'failover_revoked' ||
    reason === 'backup_provider_revoked'
  ) {
    category = 'aborted_route_change';
    shortLabel = '路由变更中止';
    userMessage = '主 API 目标或渠道配置变化，已中止旧检索';
    hint = '当前会话配置已变更，下一轮对话将自动使用最新路由。';
    resolvedStage = 'route_guard';
  } else if (
    reason === 'timeout' ||
    reason === 'deadline_exceeded' ||
    reason === 'attempt_timeout'
  ) {
    category = 'timeout';
    const sec = Math.max(1, Math.round((Number(input.elapsedMs) || Number(input.timeoutMs) || 15000) / 1000));
    shortLabel = '请求超时';
    userMessage = `请求超时 (${sec}s)`;
    hint = '请检查代理/VPN 连接，或在高级参数中适当调大「总等待上限」。';
  } else if (reason === 'network_error' || reason === 'vertex_token_network_error') {
    category = 'network_error';
    shortLabel = '网络异常';
    userMessage = '网络连接失败';
    hint = '请检查网络、代理/VPN 或自定义 Base URL 是否可达，或启用国内备用渠道。';
  } else if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    reason === 'http_401' ||
    reason === 'http_403'
  ) {
    category = 'auth_error';
    shortLabel = '鉴权失败';
    userMessage = `HTTP ${httpStatus ?? (reason === 'http_403' ? 403 : 401)} 鉴权失败`;
    hint = '请核对当前辅助渠道的 API 密钥或服务账号权限是否有效。';
  } else if (
    reason === 'missing_api_key' ||
    reason === 'missing_base_url' ||
    reason === 'missing_model' ||
    reason === 'invalid_custom_url' ||
    reason === 'vertex_sa_invalid' ||
    reason === 'vertex_token_missing' ||
    reason === 'vertex_webcrypto_unavailable' ||
    reason === 'follow_main_unavailable' ||
    reason === 'aux_over_budget' ||
    reason === 'source_unavailable'
  ) {
    category = 'config_error';
    shortLabel = reason === 'aux_over_budget' ? '输入超限' : '配置异常';
    if (reason === 'missing_api_key') {
      userMessage = 'API Key 未配置';
      hint = '请在插件设置中为当前辅助渠道填写有效 API 密钥。';
    } else if (reason.startsWith('vertex_')) {
      userMessage = 'Vertex 私钥或凭证签发失败';
      hint = '请重新导入有效的 Google 服务账号 JSON 并核对区域配置。';
    } else if (reason === 'aux_over_budget') {
      userMessage = '辅助模型输入超出上下文预算';
      hint = '建议切回 index 轻量目录模式、减少参考楼层数，或调大「辅助上下文上限」。';
    } else if (reason === 'source_unavailable') {
      userMessage = '候选世界书或外挂文档读取失败';
      hint = '请确认已勾选的世界书存在，或重新检查外挂文档完整性。';
      resolvedStage = 'data_source';
    } else if (reason === 'follow_main_unavailable') {
      userMessage = '当前宿主主 API 不可用于同源检索';
      hint = '请确认酒馆已切至聊天补全模式，或改用独立辅助渠道。';
    } else {
      userMessage = '渠道模型或接口地址未正确配置';
      hint = '请在插件设置中核对当前辅助渠道的 Base URL 与模型 ID。';
    }
  } else if (
    reason === 'invalid_json' ||
    reason === 'invalid_json_shape' ||
    reason === 'invalid_http_json' ||
    reason === 'empty_response' ||
    reason === 'safety_blocked' ||
    isTruncatedFinish
  ) {
    resolvedStage = 'response_parse';
    if (isTruncatedFinish) {
      category = 'truncated';
      shortLabel = '输出截断';
      userMessage =
        finishReason === 'MAX_TOKENS'
          ? '辅助模型输出达到长度上限被截断（MAX_TOKENS）'
          : `输出达 ${finishReason} 截断`;
      hint = '请在高级参数中适当调大「辅助输出预留 (maxOutputTokens)」或精简候选条目。';
    } else if (reason === 'safety_blocked') {
      category = 'parse_error';
      shortLabel = '内容拦截';
      userMessage = '辅助模型触发安全策略拦截';
      hint = '可尝试切换其他辅助模型或启用备用渠道。';
    } else {
      category = 'parse_error';
      shortLabel = '解析异常';
      userMessage = reason === 'empty_response' ? '辅助模型返回空内容' : '返回格式非有效 JSON';
      hint = '请检查模型是否支持 JSON 输出，或适当调大「辅助输出预留」。';
    }
  } else if (
    reason === 'all_channels_in_cooldown' ||
    (hasBackupAttempts &&
      (httpStatus === 429 ||
        (httpStatus !== null && httpStatus >= 500) ||
        reason.startsWith('http_5') ||
        reason === 'http_429'))
  ) {
    category = 'failover_exhausted';
    shortLabel = '主备耗尽';
    userMessage =
      reason === 'all_channels_in_cooldown'
        ? '主备渠道均处于冷却期'
        : '主备渠道均失败';
    hint = '请检查主备渠道网络与配额，或点击「重置渠道冷却状态」后重试。';
  } else if (httpStatus === 429 || reason === 'http_429') {
    category = 'rate_limit';
    shortLabel = '触发限流';
    userMessage = 'HTTP 429 触发限流';
    hint = '请求频率超限，建议稍后重试或配置备用渠道故障转移。';
  } else if (
    (httpStatus !== null && httpStatus >= 500 && httpStatus < 600) ||
    reason === 'http_502' ||
    reason === 'http_503' ||
    reason === 'http_504' ||
    reason === 'http_5xx'
  ) {
    category = 'server_error';
    shortLabel = '服务异常';
    userMessage = `HTTP ${httpStatus ?? '5xx'} 服务端异常`;
    hint = '辅助模型服务暂时波动，可稍后重试或开启备用渠道。';
  } else if (reason === 'host_prompt_write_failed') {
    category = 'unknown_error';
    shortLabel = '注入失败';
    userMessage = '宿主提示词写入失败';
    hint = '宿主 setExtensionPrompt 调用异常，请重载页面后重试。';
    resolvedStage = 'host_inject';
  } else {
    category = 'unknown_error';
    shortLabel = '检索异常';
    userMessage = input.userMessage ? scrub(input.userMessage, 160, false) : `检索失败 (${reason})`;
  }

  // 若故障转移走了备用渠道且最终仍失败（除明确鉴权/解析错误外），归类为主备耗尽便于定位
  if (
    hasBackupAttempts &&
    (category === 'timeout' || category === 'network_error' || category === 'rate_limit' || category === 'server_error')
  ) {
    category = 'failover_exhausted';
    shortLabel = '主备耗尽';
    userMessage = `主备渠道均失败（最终：${userMessage}）`;
    hint = '已尝试全部可用主备渠道均失败，请检查网络/配额或查看下方调度链路。';
  }

  const allowRawSnippet = category === 'parse_error' || category === 'truncated';
  const cleanRawSnippet =
    allowRawSnippet && typeof input.rawSnippet === 'string' && input.rawSnippet.trim()
      ? scrub(input.rawSnippet, ERROR_RAW_SNIPPET_MAX_CHARS, true)
      : '';

  return Object.freeze({
    category,
    shortLabel: scrub(shortLabel, 40, false),
    userMessage: scrub(userMessage, 180, false),
    stage: resolvedStage,
    httpStatus,
    finishReason,
    attemptInfo: cleanAttemptInfo,
    hint: scrub(hint, 180, false),
    rawSnippet: cleanRawSnippet,
  });
}

/**
 * 获取当前内存中保留的聊天内联折叠卡快照（最多最近 10 层 v1.6.4 §2.1）
 * @returns {ReadonlyArray<InlineCardSnapshot>}
 */
export function getInlineCardSnapshots() {
  return Object.freeze(Array.from(inlineCardSnapshots.values()));
}

/**
 * 订阅聊天内联折叠卡更新（挂载、原地更新、滑窗淘汰、删楼与清屏）
 * @param {(ev: { type: 'upsert'; snapshot: InlineCardSnapshot; evictedMesIds: number[] } | { type: 'delete'; mesId: number } | { type: 'clear_all'; reason: string }) => void} listener
 * @returns {() => void}
 */
export function subscribeInlineCards(listener) {
  inlineCardListeners.add(listener);
  return () => inlineCardListeners.delete(listener);
}

/**
 * 订阅检索失败/异常时的轻量 Toast 提醒（仅异常时触发，正常成功与缓存复用绝不触发 v1.6.4 §2.2）
 * @param {(notice: { errorInfo: StructuredErrorInfo; mesId: number | null; toastMessage: string }) => void} listener
 * @returns {() => void}
 */
export function subscribeFailureNotices(listener) {
  failureNoticeListeners.add(listener);
  return () => failureNoticeListeners.delete(listener);
}

/**
 * @param {{ type: 'upsert'; snapshot: InlineCardSnapshot; evictedMesIds: number[] } | { type: 'delete'; mesId: number } | { type: 'clear_all'; reason: string }} ev
 */
function notifyInlineCardListeners(ev) {
  for (const fn of inlineCardListeners) {
    try {
      fn(ev);
    } catch {
      // 隔离 UI 渲染异常
    }
  }
}

/**
 * 清空全部内联折叠卡快照并通知 UI 卸载所有已挂载折叠卡（切聊 / 关闭开关时调用 v1.6.4 §2.1）
 * @param {string} reason
 */
export function clearAllInlineCardSnapshots(reason = 'cleared') {
  inlineCardSnapshots.clear();
  inlineCardFloorSeqMap.clear();
  notifyInlineCardListeners({ type: 'clear_all', reason });
}

/**
 * 解析宿主消息事件负载中的楼层下标（支持 number、纯数字字符串、对象或无参）
 * @param {any} payload
 * @returns {number}
 */
function parseHostMessageIndexPayload(payload) {
  if (typeof payload === 'number') {
    return payload;
  }
  if (typeof payload === 'string' && /^\d+$/.test(payload.trim())) {
    return Number(payload.trim());
  }
  if (payload && typeof payload === 'object') {
    const candidate = payload.mesId ?? payload.messageId ?? payload.id ?? payload.index;
    if (
      typeof candidate === 'number' ||
      (typeof candidate === 'string' && /^\d+$/.test(candidate.trim()))
    ) {
      return Number(candidate);
    }
  }
  return NaN;
}

/**
 * 楼层编辑时同步清除对应楼层的旧折叠卡快照与 DOM，杜绝编辑后展示过期检索内容 (v1.6.5 §1.3)
 * @param {any} editedPayload
 */
export function handleInlineCardMessageEdited(editedPayload) {
  const numId = parseHostMessageIndexPayload(editedPayload);
  if (!Number.isInteger(numId) || numId < 0) {
    clearAllInlineCardSnapshots('message_edited');
    return;
  }
  if (inlineCardSnapshots.has(numId)) {
    inlineCardSnapshots.delete(numId);
    inlineCardFloorSeqMap.delete(numId);
    notifyInlineCardListeners({ type: 'delete', mesId: numId });
  }
}

/**
 * 楼层删除时同步清理对应折叠卡快照（及后续下标已位移的旧快照防错挂）
 * 兼容 SillyTavern 传入删除后 chat.length、被删 mesId 数字/字符串、对象或无参事件
 * @param {any} deletedPayload
 */
export function handleInlineCardMessageDeleted(deletedPayload) {
  const numId = parseHostMessageIndexPayload(deletedPayload);

  const liveChat = getHostContext()?.chat;
  const hasLiveChat = Array.isArray(liveChat);

  if (!Number.isInteger(numId) || numId < 0) {
    if (!hasLiveChat) {
      clearAllInlineCardSnapshots('message_deleted');
      return;
    }
    for (const existingId of Array.from(inlineCardSnapshots.keys())) {
      const liveMsg = liveChat[existingId];
      if (!liveMsg || liveMsg.is_user === false) {
        inlineCardSnapshots.delete(existingId);
        inlineCardFloorSeqMap.delete(existingId);
        notifyInlineCardListeners({ type: 'delete', mesId: existingId });
      }
    }
    return;
  }

  for (const existingId of Array.from(inlineCardSnapshots.keys())) {
    const liveMsg = hasLiveChat ? liveChat[existingId] : undefined;
    if (existingId >= numId || (hasLiveChat && (!liveMsg || liveMsg.is_user === false))) {
      inlineCardSnapshots.delete(existingId);
      inlineCardFloorSeqMap.delete(existingId);
      notifyInlineCardListeners({ type: 'delete', mesId: existingId });
    }
  }
}

/**
 * 写入或原地更新某用户消息楼层的内联折叠卡快照，并严格维护最近 10 层滑动窗口与单楼层递增序号保护 (v1.6.4 §2.1 & v1.6.5 §1.3)
 * @param {InlineCardSnapshot} snapshot
 */
function upsertInlineCardSnapshot(snapshot) {
  const liveCfg = getConfig(getHostContext);
  if (liveCfg.ui?.showInlineCard === false) {
    return;
  }
  const prevFloorSeq = inlineCardFloorSeqMap.get(snapshot.mesId) ?? 0;
  if (snapshot.seq < prevFloorSeq) {
    return;
  }
  inlineCardFloorSeqMap.set(snapshot.mesId, snapshot.seq);

  const frozenSnap = Object.freeze(snapshot);
  inlineCardSnapshots.delete(frozenSnap.mesId);
  inlineCardSnapshots.set(frozenSnap.mesId, frozenSnap);
  /** @type {number[]} */
  const evictedMesIds = [];
  while (inlineCardSnapshots.size > MAX_INLINE_CARD_FLOORS) {
    const oldestMesId = inlineCardSnapshots.keys().next().value;
    if (oldestMesId === undefined) break;
    inlineCardSnapshots.delete(oldestMesId);
    inlineCardFloorSeqMap.delete(oldestMesId);
    evictedMesIds.push(oldestMesId);
  }
  notifyInlineCardListeners({
    type: 'upsert',
    snapshot: frozenSnap,
    evictedMesIds,
  });
}

/**
 * 触发一次脱敏失败 Toast 提醒（仅异常/超时/耗尽/解析失败触发，受 ui.showErrorToast 控制）
 * @param {StructuredErrorInfo} errorInfo
 * @param {number | null} mesId
 * @param {number} [constantPreservedCount]
 */
function emitFailureToastNotice(errorInfo, mesId, constantPreservedCount = 0) {
  const liveCfg = getConfig(getHostContext);
  if (liveCfg.ui?.showErrorToast === false) {
    return;
  }
  const cardTip =
    liveCfg.ui?.showInlineCard !== false && mesId !== null
      ? '（点击消息下折叠条查看详情）'
      : '（可在插件调试面板查看详情）';
  const preservedCount = Math.max(0, Number(constantPreservedCount) || 0);
  const bodyMsg =
    preservedCount > 0
      ? `ST-SmartRetriever：${errorInfo.userMessage}，绿灯检索失败（已保留 ${preservedCount} 条蓝灯常驻）${cardTip}`
      : `ST-SmartRetriever：${errorInfo.userMessage}，本轮未注入设定${cardTip}`;
  const toastMessage = sanitizeDiagnosticText(bodyMsg, {
    maxChars: 200,
    preserveNewlines: false,
  });
  for (const fn of failureNoticeListeners) {
    try {
      fn({ errorInfo, mesId, toastMessage });
    } catch {
      // 隔离 UI 回调异常
    }
  }
}

function clearPendingRegenCache() {
  pendingRegenCache = null;
}

/**
 * 宿主 MESSAGE_DELETED 触发时：将当前活跃缓存转存为短期「待重生成候选快照」并清空主缓存 (v1.6.5 §1.2)
 * - 若当前仅剩末尾用户消息（典型 ST 1.20.1 / TT v2.5.1 删除末尾 AI 后紧接 regenerate），保留短期候选供 regenerate 严格复核复用；
 * - 若主缓存为空（例如连续多次手动删楼）或当前末尾非用户消息，则直接清空待重生成候选。
 */
function stashRetrievalCacheForPendingRegen() {
  if (retrievalCacheMap.size === 0) {
    pendingRegenCache = null;
    return;
  }
  const liveChat = getHostContext()?.chat;
  let tailIsUser = false;
  if (Array.isArray(liveChat) && liveChat.length > 0) {
    let idx = liveChat.length - 1;
    while (idx >= 0 && liveChat[idx]?.is_system) {
      idx -= 1;
    }
    if (idx >= 0) {
      const tail = liveChat[idx];
      tailIsUser = Boolean(tail && (tail.is_user === true || tail.role === 'user'));
    }
  }

  if (tailIsUser) {
    pendingRegenCache = {
      movedAt: Date.now(),
      entries: new Map(retrievalCacheMap),
    };
  } else {
    pendingRegenCache = null;
  }
  retrievalCacheMap.clear();
}

/**
 * 仅在紧随 MESSAGE_DELETED 的 regenerate 触发时尝试消费短期候选快照 (v1.6.5 §1.2)
 * 无论命中与否均立即清空待重生成暂存区；命中时晋升回主缓存，确保连续多次重生成也可复用。
 * @param {string} cacheKey
 * @returns {CachedRetrievalEntry | null}
 */
function consumePendingRegenCache(cacheKey) {
  const pending = pendingRegenCache;
  pendingRegenCache = null;
  if (!pending) return null;
  const now = Date.now();
  if (now - pending.movedAt > PENDING_REGEN_WINDOW_MS) {
    return null;
  }
  const entry = pending.entries.get(cacheKey);
  if (!entry) return null;
  if (now - entry.cachedAt > RETRIEVAL_CACHE_TTL_MS) {
    return null;
  }
  setCachedRetrieval(entry);
  return entry;
}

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
  if (pendingRegenCache) {
    for (const entry of pendingRegenCache.entries.values()) {
      if (!bookName || entry.dependentBooks.has(bookName)) {
        return true;
      }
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
    pendingRegenCache = null;
    return;
  }
  for (const [key, entry] of retrievalCacheMap.entries()) {
    if (entry.dependentBooks.has(bookName)) {
      retrievalCacheMap.delete(key);
    }
  }
  if (pendingRegenCache) {
    for (const [key, entry] of pendingRegenCache.entries.entries()) {
      if (entry.dependentBooks.has(bookName)) {
        pendingRegenCache.entries.delete(key);
      }
    }
    if (pendingRegenCache.entries.size === 0) {
      pendingRegenCache = null;
    }
  }
}

function clearAllRetrievalCache() {
  retrievalCacheMap.clear();
  pendingRegenCache = null;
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
    constantIncludedCount: 0,
    constantTokens: 0,
    dynamicTokens: 0,
    memoryIncludedCount: 0,
    memoryTokens: 0,
    constantLargeWarning: false,
    auxDegradation: /** @type {import('./strategies/baseStrategy.js').AuxDegradationInfo | null} */ (null),
    yieldedDualBoundBooks: /** @type {ReadonlyArray<{ book: string; scopes: ReadonlyArray<string>; label: string }>} */ (Object.freeze([])),
    hostBindingVerified: true,
    unverifiedPassthroughPausedBooks: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
    matchedTitles: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
    summaryStatus: /** @type {'idle' | import('./promptBuilder.js').SummaryStatus} */ ('idle'),
    summaryPreview: '',
    errorInfo: /** @type {StructuredErrorInfo | null} */ (null),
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
 *   constantIncludedCount?: number;
 *   constantTokens?: number;
 *   dynamicTokens?: number;
 *   constantLargeWarning?: boolean;
 *   yieldedDualBoundBooks?: ReadonlyArray<{ book: string; scopes: ReadonlyArray<string>; label: string }>;
 *   hostBindingVerified?: boolean;
 *   unverifiedPassthroughPausedBooks?: ReadonlyArray<string>;
 *   matchedTitles?: ReadonlyArray<string>;
 *   summaryStatus?: 'idle' | import('./promptBuilder.js').SummaryStatus;
 *   summaryPreview?: string;
 *   errorInfo?: StructuredErrorInfo | null;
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
  const constantIncludedCount = Math.max(0, Number(update.constantIncludedCount) || 0);
  const constantTokens = Math.max(0, Number(update.constantTokens) || 0);
  const dynamicTokens =
    update.dynamicTokens !== undefined
      ? Math.max(0, Number(update.dynamicTokens) || 0)
      : Math.max(0, (Number(update.estimatedTokens) || 0) - constantTokens);
  const constantLargeWarning = Boolean(update.constantLargeWarning);
  const yieldedDualBoundBooks = Object.freeze([...(update.yieldedDualBoundBooks || [])]);
  const hostBindingVerified = update.hostBindingVerified !== false;
  const unverifiedPassthroughPausedBooks = Object.freeze([
    ...(update.unverifiedPassthroughPausedBooks || []),
  ]);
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
  /** @type {'idle' | 'write_failed' | import('./promptBuilder.js').SummaryStatus} */
  const summaryStatus =
    update.summaryStatus === 'injected' ||
    update.summaryStatus === 'preview_only_budget' ||
    update.summaryStatus === 'preview_only_empty_hit' ||
    update.summaryStatus === 'disabled' ||
    update.summaryStatus === 'empty_from_model' ||
    update.summaryStatus === 'write_failed'
      ? update.summaryStatus
      : 'idle';
  const cleanSummaryPreview =
    typeof update.summaryPreview === 'string' && update.summaryPreview.trim()
      ? sanitizeDiagnosticText(update.summaryPreview, {
          maxChars: 1200,
          preserveNewlines: true,
        })
      : '';
  const errorInfo = update.errorInfo ?? null;
  const memoryIncludedCount = Math.max(0, Number(update.memoryIncludedCount) || 0);
  const memoryTokens = Math.max(0, Number(update.memoryTokens) || 0);
  const auxDegradation = update.auxDegradation ?? null;

  const level = classifyTimelineLogLevel(
    update.status,
    update.reason,
    errorInfo?.category || '',
    update.httpStatus ?? null,
    summaryStatus,
  );
  const safeDetail = sanitizeDiagnosticText(
    String(errorInfo?.shortLabel || errorInfo?.category || ''),
    { maxChars: 200 },
  );

  const logEntry = Object.freeze({
    seq: update.seq,
    level,
    status: update.status,
    reason: update.reason,
    detail: safeDetail,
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
    constantIncludedCount,
    constantTokens,
    dynamicTokens,
    memoryIncludedCount,
    memoryTokens,
    constantLargeWarning,
    auxDegradedDroppedMemory: auxDegradation?.degraded ? auxDegradation.droppedMemoryCount : 0,
    yieldedDualBoundCount: yieldedDualBoundBooks.length,
    hostBindingVerified,
    summaryStatus,
    errorCategory: errorInfo?.category ?? '',
    errorShortLabel: errorInfo?.shortLabel ?? '',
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
    constantIncludedCount,
    constantTokens,
    dynamicTokens,
    memoryIncludedCount,
    memoryTokens,
    constantLargeWarning,
    auxDegradation,
    yieldedDualBoundBooks,
    hostBindingVerified,
    unverifiedPassthroughPausedBooks,
    matchedTitles: Object.freeze([...(update.matchedTitles || [])]),
    summaryStatus,
    summaryPreview: cleanSummaryPreview,
    errorInfo,
    recentLogs: nextLogs,
  };

  notifyDebugListeners();
}

/**
 * 统一归类脱敏时序日志级别（ERROR / WARN / INFO，供 R2 日志中心筛选与红点计数）
 * @param {string} status
 * @param {string} reason
 * @param {string} [errorCategory]
 * @param {number | null} [httpStatus]
 * @param {string} [summaryStatus]
 * @returns {'ERROR' | 'WARN' | 'INFO'}
 */
function classifyTimelineLogLevel(status, reason, errorCategory = '', httpStatus = null, summaryStatus = '') {
  const st = String(status || '').toLowerCase();
  const rs = String(reason || '').toLowerCase();
  if (
    st === 'error' ||
    st === 'timeout' ||
    st === 'write_failed' ||
    summaryStatus === 'write_failed' ||
    (typeof httpStatus === 'number' && httpStatus >= 400) ||
    Boolean(errorCategory)
  ) {
    return 'ERROR';
  }
  if (
    st === 'aux_over_budget' ||
    st === 'warn' ||
    /degrad|timeout|invalid|failed|truncat|fallback|empty_live_state|over_budget|mismatch|unverified/.test(rs)
  ) {
    return 'WARN';
  }
  return 'INFO';
}

/**
 * 追加一条完全脱敏的辅助任务（高频实时状态 / 低频自动整理 / 熔断告警）时序日志，
 * 不覆盖最近一轮主检索的 matchedTitles / summaryPreview / Token 拆账快照 (v2.0.1 §1.2.2 & v2.1.0 R2)
 * @param {{
 *   status: 'ok' | 'skipped' | 'error' | 'timeout' | 'warn';
 *   level?: 'ERROR' | 'WARN' | 'INFO';
 *   reason: string;
 *   detail?: string;
 *   httpStatus?: number | null;
 *   finishReason?: string | null;
 *   provider?: string;
 *   model?: string;
 *   attemptInfo?: string;
 *   latencyMs?: number;
 * }} entry
 */
export function appendSanitizedTimelineLogSync(entry) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const elapsedMs = Math.max(0, Math.round(Number(entry.latencyMs) || 0));
  const safeReason = sanitizeDiagnosticText(String(entry.reason || 'aux_task'), { maxChars: 160 });
  const safeDetail = sanitizeDiagnosticText(String(entry.detail || ''), { maxChars: 240 });
  const safeProvider = sanitizeDiagnosticText(String(entry.provider || ''), { maxChars: 40 });
  const safeModel = sanitizeDiagnosticText(String(entry.model || ''), { maxChars: 80 });
  const safeAttempt = sanitizeDiagnosticText(String(entry.attemptInfo || ''), { maxChars: 160 });
  const level =
    entry.level === 'ERROR' || entry.level === 'WARN' || entry.level === 'INFO'
      ? entry.level
      : classifyTimelineLogLevel(entry.status || 'ok', safeReason, '', entry.httpStatus ?? null);

  const logEntry = Object.freeze({
    seq: currentGenSeq || memoryDebugState.seq || 1,
    level,
    status: entry.status || 'ok',
    reason: safeReason,
    detail: safeDetail,
    httpStatus: entry.httpStatus ?? null,
    finishReason: entry.finishReason ?? null,
    rawPreview: '',
    provider: safeProvider,
    model: safeModel,
    attemptInfo: safeAttempt,
    inputMode: memoryDebugState.inputMode ?? 'index',
    injectionMode: memoryDebugState.injectionMode ?? 'cache_first',
    activeDocCount: 0,
    quarantinedDocCount: 0,
    triggerCount: 0,
    nativeTriggerStatus: 'none',
    nativeFallbackCount: 0,
    skippedRestrictedCount: 0,
    duplicateMergedCount: 0,
    budgetSkippedCount: 0,
    constantIncludedCount: 0,
    constantTokens: 0,
    dynamicTokens: 0,
    memoryIncludedCount: 0,
    memoryTokens: 0,
    constantLargeWarning: false,
    auxDegradedDroppedMemory: 0,
    yieldedDualBoundCount: 0,
    hostBindingVerified: true,
    summaryStatus: 'idle',
    errorCategory: level === 'ERROR' ? safeReason : '',
    errorShortLabel: safeDetail,
    latencyMs: elapsedMs,
    elapsedMs,
    timestamp: `${hh}:${mm}:${ss}`,
  });

  const nextLogs = Object.freeze([logEntry, ...memoryDebugState.recentLogs].slice(0, MAX_DEBUG_HISTORY));
  memoryDebugState = {
    ...memoryDebugState,
    recentLogs: nextLogs,
  };
  notifyDebugListeners();
}

registerLiveStateObserver((ev) => {
  const src = ev.triggerSource || 'auto';
  const diag = ev.diagnostics || {};
  if (ev.phase === 'start') {
    appendSanitizedTimelineLogSync({
      status: 'ok',
      reason: `livestate_start (${src}, floor=${ev.checkedFloor || 0})`,
      provider: diag.provider || '',
      model: diag.model || '',
      latencyMs: 0,
    });
    emitLiveStatusToast({
      kind: 'livestate',
      phase: 'running',
      text: '状态更新中…',
      reason: ev.reason,
    });
    return;
  }
  if (ev.phase === 'success') {
    appendSanitizedTimelineLogSync({
      status: 'ok',
      reason: `livestate_updated (${src}, floor=${ev.checkedFloor || 0})`,
      httpStatus: diag.httpStatus ?? 200,
      finishReason: diag.finishReason ?? 'stop',
      provider: diag.provider || '',
      model: diag.model || '',
      attemptInfo: diag.attemptInfo || '',
      latencyMs: ev.elapsedMs,
    });
    emitLiveStatusToast({
      kind: 'livestate',
      phase: 'success',
      text: '状态更新成功',
      reason: 'updated',
    });
    return;
  }
  if (ev.phase === 'timeout') {
    appendSanitizedTimelineLogSync({
      status: 'timeout',
      reason: `livestate_timeout (${ev.reason}, ${src})`,
      httpStatus: diag.httpStatus ?? null,
      finishReason: diag.finishReason ?? null,
      provider: diag.provider || '',
      model: diag.model || '',
      attemptInfo: diag.attemptInfo || '',
      latencyMs: ev.elapsedMs,
    });
    emitLiveStatusToast({
      kind: 'livestate',
      phase: 'error',
      text: '状态更新超时（已跳过）',
      reason: ev.reason,
    });
    return;
  }
  if (ev.phase === 'error') {
    appendSanitizedTimelineLogSync({
      status: 'error',
      level: 'ERROR',
      reason: `livestate_failed (${ev.reason}, ${src})`,
      detail: ev.userMessage || '',
      httpStatus: diag.httpStatus ?? null,
      finishReason: diag.finishReason ?? null,
      provider: diag.provider || '',
      model: diag.model || '',
      attemptInfo: diag.attemptInfo || '',
      latencyMs: ev.elapsedMs,
    });
    emitLiveStatusToast({
      kind: 'livestate',
      phase: 'error',
      text:
        diag.finishReason === 'MAX_TOKENS'
          ? `状态更新失败：${ev.userMessage || '辅助模型输出达到长度上限被截断（MAX_TOKENS）'}`
          : '状态更新失败（已跳过）',
      reason: ev.reason,
    });
    return;
  }
  if (ev.phase === 'skipped') {
    appendSanitizedTimelineLogSync({
      status: 'skipped',
      reason: `livestate_skipped (${ev.reason}, ${src})`,
      provider: diag.provider || '',
      model: diag.model || '',
      latencyMs: ev.elapsedMs,
    });
    if (
      currentLiveStatusToastState.visible &&
      currentLiveStatusToastState.kind === 'livestate' &&
      currentLiveStatusToastState.phase === 'running'
    ) {
      dismissLiveStatusToast();
    }
  }
});

registerMemoryConsolidationObserver((ev) => {
  const src = ev.triggerSource || 'auto';
  const diag = ev.diagnostics || {};
  const rangeTag = Array.isArray(ev.targetRange) ? `, floors=${ev.targetRange[0]}-${ev.targetRange[1]}` : '';
  if (ev.phase === 'start') {
    appendSanitizedTimelineLogSync({
      status: 'ok',
      reason: `automem_start (${src}${rangeTag})`,
      provider: diag.provider || '',
      model: diag.model || '',
      latencyMs: 0,
    });
    emitLiveStatusToast({
      kind: 'memory',
      phase: 'running',
      text: '前尘记忆整理中…',
      reason: ev.reason,
    });
    return;
  }
  if (ev.phase === 'success') {
    appendSanitizedTimelineLogSync({
      status: 'ok',
      reason: `automem_consolidated (${src}${rangeTag})`,
      provider: diag.provider || '',
      model: diag.model || '',
      latencyMs: ev.elapsedMs,
    });
    emitLiveStatusToast({
      kind: 'memory',
      phase: 'success',
      text: '记忆更新成功',
      reason: ev.reason,
    });
    return;
  }
  if (ev.phase === 'error') {
    appendSanitizedTimelineLogSync({
      status: 'error',
      reason: `automem_failed (${ev.reason}, ${src}${rangeTag})`,
      provider: diag.provider || '',
      model: diag.model || '',
      latencyMs: ev.elapsedMs,
    });
    emitLiveStatusToast({
      kind: 'memory',
      phase: 'error',
      text:
        diag.finishReason === 'MAX_TOKENS'
          ? `记忆更新失败：${diag.userMessage || '辅助模型输出达到长度上限被截断（MAX_TOKENS）'}`
          : '记忆更新失败',
      reason: ev.reason,
    });
    return;
  }
  if (ev.phase === 'skipped') {
    appendSanitizedTimelineLogSync({
      status: 'skipped',
      reason: `automem_skipped (${ev.reason}, ${src})`,
      provider: diag.provider || '',
      model: diag.model || '',
      latencyMs: ev.elapsedMs,
    });
  }
});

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
    constantIncludedCount: 0,
    constantTokens: 0,
    dynamicTokens: 0,
    constantLargeWarning: false,
    yieldedDualBoundBooks: Object.freeze([]),
    hostBindingVerified: true,
    unverifiedPassthroughPausedBooks: Object.freeze([]),
    matchedTitles: Object.freeze([]),
    summaryStatus: 'idle',
    summaryPreview: '',
    errorInfo: null,
    recentLogs: options.resetLogs ? Object.freeze([]) : memoryDebugState.recentLogs,
  };
  notifyDebugListeners();
}

/**
 * 仅清空「日志 → 报错日志」中的脱敏时序日志列表（保留脱敏预览统计快照，v2.1.0 R2）
 */
export function clearSanitizedTimelineLogs() {
  memoryDebugState = {
    ...memoryDebugState,
    recentLogs: Object.freeze([]),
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
 * P1-05：clearPreview=true（换聊/切角色）时同步清空当前调试预览、recentLogs 与内联折叠卡队列！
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
    clearAllInlineCardSnapshots(reason || 'cleared');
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
      constantIncludedCount: 0,
      constantTokens: 0,
      dynamicTokens: 0,
      constantLargeWarning: false,
      yieldedDualBoundBooks: Object.freeze([]),
      hostBindingVerified: true,
      unverifiedPassthroughPausedBooks: Object.freeze([]),
      matchedTitles: Object.freeze([]),
      summaryStatus: 'idle',
      summaryPreview: '',
      errorInfo: null,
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
 * 计算检索结果缓存唯一键（纳入账号、会话/角色作用域绑定键防串台 v1.6.1 §2.1 & v1.6.5 §1.2）
 * @param {{
 *   accountHandle?: string;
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
    accountHandle: input.accountHandle || '',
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
 * @param {() => boolean} [extraBeforeNetworkSend]
 * @returns {import('./strategies/baseStrategy.js').Strategy}
 */
function resolveStrategyForTurn(
  strategyId,
  configSnapshot,
  guard,
  onHttpStatus,
  extraBeforeNetworkSend,
) {
  if (strategyId === 'fuzzy_search_b') {
    return strategyB;
  }
  if (strategyId === 'vector_hybrid_c') {
    return strategyC;
  }

  const checkBeforeSend = () =>
    isExecutionGuardValid(guard) &&
    (typeof extraBeforeNetworkSend === 'function' ? Boolean(extraBeforeNetworkSend()) : true);

  return createFullContextStrategyA({
    async requestSelectionJson(reqParams) {
      if (!checkBeforeSend()) {
        return { ok: false, reason: 'stale_before_network' };
      }

      memoryDebugState = {
        ...memoryDebugState,
        totalAuxRequests: memoryDebugState.totalAuxRequests + 1,
      };

      const assembledRet = assemblePromptMessages(
        'retrieval',
        configSnapshot,
        {
          retrievalSystemRule: reqParams.systemPrompt,
          cleanMessages: reqParams.userPayload,
        },
        {
          requiredContextToken: '{{cleanMessages}}',
          fallbackUserPayload: reqParams.userPayload,
        },
      );
      const res = await requestAuxiliarySelection(configSnapshot, {
        systemPrompt: assembledRet.systemPrompt || reqParams.systemPrompt,
        userPayload: assembledRet.userPayload || reqParams.userPayload,
        messages: assembledRet.messages,
        candidateIds: reqParams.candidateIds,
        signal: reqParams.signal,
        deadlineMs: reqParams.deadlineMs,
        getLiveCtx: getHostContext,
        pinnedFollowMainRouteSig: guard.pinnedFollowMainRouteSig,
        // P0-02, v1.6.1 §2.5 & v1.7.0 §2.2：每一次实际 fetch 前均重新复核完整守卫与宿主绑定状态！
        beforeNetworkSend: checkBeforeSend,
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
      if (cfg.ui?.showLiveStatusToast === false && currentLiveStatusToastState.visible) {
        dismissLiveStatusToast();
      }
      if (!cfg.enabled || !cfg.memoryConfig?.enabled || meta.revokedProviders.length ||
          meta.failoverDisabled || meta.backupProvidersRemoved.length || meta.dataSourcesChanged) {
        cancelAfterReplyBackgroundTasks();
      }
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
      handleCompletedReply(endedChatLength, 'generation_ended');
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

    const onMessageReceived = (/** @type {any} */ receivedPayload, /** @type {any} */ eventType) => {
      handleCompletedReply(receivedPayload, 'message_received', eventType);
    };

    const onCharacterMessageRendered = (/** @type {any} */ renderedPayload, /** @type {any} */ eventType) => {
      handleCompletedReply(renderedPayload, 'character_rendered', eventType);
    };

    const onGenerationStarted = (/** @type {any} */ genType, /** @type {any} */ _opts, /** @type {any} */ dryRun) => {
      if (dryRun === true || genType === 'quiet') return;
      sessionHasGenerationEvidence = true;
    };

    const onMessageSent = () => {
      sessionHasGenerationEvidence = true;
    };

    const onGenerationStopped = () => {
      stoppedGenSeq = currentGenSeq;
      sessionHasGenerationEvidence = false;
      cancelAfterReplyBackgroundTasks();
      invalidateAllInFlightAndClearKey('generation_stopped', { clearPreview: false });
    };

    const onChatChanged = () => {
      lastHandledReplySig = '';
      sessionHasGenerationEvidence = false;
      const nextCtx = getHostContext();
      switchInspectorSession(getActiveMemorySpaceId(nextCtx));
      chatChangedInitialFloorsFp = computeVisibleFloorsFingerprint(nextCtx);
      cancelAfterReplyBackgroundTasks();
      invalidateAllInFlightAndClearKey('chat_changed', {
        clearPreview: true,
        clearCache: true,
      });
      void handleLiveChatMutationForMemory(nextCtx, 'chat_changed');
      triggerLiveStateReconcileAsync();
    };

    const onMessageEdited = (editedPayload) => {
      // P1-04 (用例 20) & v1.6.5 §1.3 & v2.0 Batch 1A (V37)：编辑消息时同步清除对应楼层旧折叠卡、隔离失效前尘纪要并使旧任务与缓存失效
      cancelAfterReplyBackgroundTasks();
      handleInlineCardMessageEdited(editedPayload);
      invalidateAllInFlightAndClearKey('message_edited', {
        clearPreview: false,
        clearCache: true,
      });
      void handleLiveChatMutationForMemory(getHostContext(), 'message_edited');
      triggerLiveStateReconcileAsync();
    };

    const onMessageUpdated = (updatedPayload) => {
      // TauriTavern / ST 在流式生成或回复落盘渲染后会触发 MESSAGE_UPDATED；
      // 若可见楼层内容指纹未发生任何变化，绝不误杀待执行的 after_reply 防抖任务！
      const liveCtx = getHostContext();
      const currentFp = computeVisibleFloorsFingerprint(liveCtx);
      const isUnchangedScheduledReply =
        (afterReplyDebounceTimer !== null || afterReplyAbortController !== null) &&
        scheduledReplyFloorsFp &&
        currentFp === scheduledReplyFloorsFp;
      const isStreamingActiveTurn =
        pendingReply !== null &&
        pendingReply.seq === currentGenSeq &&
        (() => {
          const floors = getVisibleChatFloors(liveCtx);
          if (pendingReply.floor === 0) return true;
          const baseFloor = floors.find((f) => f.floor === pendingReply.floor);
          return Boolean(baseFloor && baseFloor.textHash === pendingReply.textHash);
        })();

      if (!isUnchangedScheduledReply && !isStreamingActiveTurn) {
        cancelAfterReplyBackgroundTasks();
      }
      if (!isUnchangedScheduledReply) {
        handleInlineCardMessageEdited(updatedPayload);
        invalidateAllInFlightAndClearKey('message_edited', {
          clearPreview: false,
          clearCache: true,
        });
        void handleLiveChatMutationForMemory(liveCtx, 'message_edited');
        triggerLiveStateReconcileAsync();
      }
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
        (retrievalCacheMap.size > 0 || pendingRegenCache !== null) &&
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

    const onMessageDeleted = (deletedPayload) => {
      // v1.6.5 §1.2 & v2.0 Batch 1A (V37)：删楼仍须取消在途任务、清理宿主提示键与对应楼层折叠卡，
      // 立即核查隔离来源失效的前尘纪要，并将主缓存转存为短期「待重生成候选快照」
      lastHandledReplySig = '';
      cancelAfterReplyBackgroundTasks();
      handleInlineCardMessageDeleted(deletedPayload);
      if (activeTaskGuard || activeInjection) {
        invalidateAllInFlightAndClearKey('message_deleted', {
          clearPreview: false,
          clearCache: false,
        });
      }
      stashRetrievalCacheForPendingRegen();
      void handleLiveChatMutationForMemory(getHostContext(), 'message_deleted');
      triggerLiveStateReconcileAsync();
    };

    const onMessageSwiped = () => {
      lastHandledReplySig = '';
      cancelAfterReplyBackgroundTasks();
      void handleLiveChatMutationForMemory(getHostContext(), 'message_swiped');
      triggerLiveStateReconcileAsync();
    };

    if (eventTypes.CHAT_COMPLETION_PROMPT_READY) {
      eventSource.on(eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    }
    if (eventTypes.GENERATE_AFTER_COMBINE_PROMPTS) {
      eventSource.on(eventTypes.GENERATE_AFTER_COMBINE_PROMPTS, onTextPromptReady);
    }
    if (eventTypes.GENERATION_STARTED) {
      eventSource.on(eventTypes.GENERATION_STARTED, onGenerationStarted);
    }
    if (eventTypes.MESSAGE_SENT) {
      eventSource.on(eventTypes.MESSAGE_SENT, onMessageSent);
    }
    if (eventTypes.GENERATION_ENDED) {
      eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
    }
    if (eventTypes.MESSAGE_RECEIVED) {
      eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    }
    if (eventTypes.CHARACTER_MESSAGE_RENDERED) {
      eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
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
    if (eventTypes.MESSAGE_UPDATED) {
      eventSource.on(eventTypes.MESSAGE_UPDATED, onMessageUpdated);
    }
    if (eventTypes.MESSAGE_DELETED) {
      eventSource.on(eventTypes.MESSAGE_DELETED, onMessageDeleted);
    }
    if (eventTypes.MESSAGE_SWIPED) {
      eventSource.on(eventTypes.MESSAGE_SWIPED, onMessageSwiped);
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

  // ================= 1. 入口即重置（双提示键同清 + 取消待执行后台异步更新） =================
  const mySeq = ++currentGenSeq;
  interceptorStartedSeq = mySeq;
  stoppedGenSeq = -1;
  activeInjection = null;
  cancelAfterReplyBackgroundTasks();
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

  const memory = configSnapshot.memoryConfig;
  if (memory?.enabled && (memory.liveStateTriggerMode === 'after_reply' ||
      memory.autoMemoryTriggerMode === 'after_reply')) {
    const spaceId = getActiveMemorySpaceId(ctx);
    const tail = getVisibleChatFloors(ctx).at(-1);
    if (spaceId) {
      pendingReply = {
        spaceId,
        floor: tail ? tail.floor : 0,
        textHash: tail ? tail.textHash : '',
        seq: mySeq,
        floorsFp: computeVisibleFloorsFingerprint(ctx),
      };
    }
  }

  if (turnCheck.normalizedType === 'normal') {
    await runBeforeSendDualFrequencyUpdates(configSnapshot, ctx);
    if (mySeq !== currentGenSeq) {
      return;
    }
  }

  // v1.6.4：本轮私密聊天文本列表（用于错误诊断严格脱敏）、用户消息估算 Token 与内联折叠卡挂载目标楼层
  const privateTexts = [
    turnCheck.retrievalContext.latestInput,
    ...turnCheck.retrievalContext.recentMessages.map((m) => m.content),
  ].filter((t) => typeof t === 'string' && t.trim().length > 0);
  const userTokens = estimateTokensConservative(turnCheck.retrievalContext.latestInput);
  const inlineCardMesId =
    turnCheck.normalizedType !== 'continue' &&
    typeof turnCheck.liveUserIndex === 'number' &&
    turnCheck.liveUserIndex >= 0
      ? turnCheck.liveUserIndex
      : null;
  const EMPTY_CARD_ENTRIES = Object.freeze([]);
  const EMPTY_CARD_SKIPPED = Object.freeze([]);
  const EMPTY_CARD_MEMORIES = Object.freeze([]);

  if (turnCheck.normalizedType !== 'regenerate') {
    clearPendingRegenCache();
  }

  /**
   * 仅当存在对应前置用户消息楼层时写入/原地更新聊天内联折叠卡快照
   * @param {{
   *   status: InlineCardSnapshot['status'];
   *   reason: string;
   *   fromCache: boolean;
   *   elapsedMs: number;
   *   injectTokens: number;
   *   directInjectTokens?: number;
   *   nativeTriggerStatus?: 'none' | 'submitted_unconfirmed' | 'fallback_only';
   *   nativeTriggeredCount?: number;
   *   nativeFallbackCount?: number;
   *   auxInputTokens: number;
   *   summaryStatus: InlineCardSnapshot['summaryStatus'];
   *   summaryPreview: string;
   *   includedEntries?: ReadonlyArray<import('./promptBuilder.js').IncludedCardEntry>;
   *   skippedEntries?: ReadonlyArray<import('./promptBuilder.js').SkippedCardEntry>;
   *   constantIncludedCount?: number;
   *   constantTokens?: number;
   *   dynamicTokens?: number;
   *   memoryIncludedCount?: number;
   *   memoryTokens?: number;
   *   constantLargeWarning?: boolean;
   *   auxDegradation?: import('./strategies/baseStrategy.js').AuxDegradationInfo | null;
   *   memories?: ReadonlyArray<import('./promptBuilder.js').IncludedCardEntry>;
   *   yieldedDualBoundBooks?: ReadonlyArray<{ book: string; scopes: ReadonlyArray<string>; label: string }>;
   *   hostBindingVerified?: boolean;
   *   unverifiedPassthroughPausedBooks?: ReadonlyArray<string>;
   *   errorInfo?: StructuredErrorInfo | null;
   * }} payload
   */
  const publishInlineCard = (payload) => {
    if (inlineCardMesId === null) return;
    const cleanCardSummary =
      typeof payload.summaryPreview === 'string' && payload.summaryPreview.trim()
        ? sanitizeDiagnosticText(payload.summaryPreview, {
            maxChars: 1200,
            preserveNewlines: true,
          })
        : '';
    const safeInjectTokens = Math.max(0, Number(payload.injectTokens) || 0);
    const safeDirectTokens =
      payload.directInjectTokens !== undefined
        ? Math.max(0, Number(payload.directInjectTokens) || 0)
        : safeInjectTokens;
    const safeConstTokens = Math.max(0, Number(payload.constantTokens) || 0);
    const safeDynTokens =
      payload.dynamicTokens !== undefined
        ? Math.max(0, Number(payload.dynamicTokens) || 0)
        : Math.max(0, safeDirectTokens - safeConstTokens);
    const safeMemEntries = Array.isArray(payload.memories)
      ? payload.memories
      : EMPTY_CARD_MEMORIES;
    const memoryFeatureEnabled = Boolean(
      configSnapshot.memoryConfig?.enabled ||
        (configSnapshot.memoryConfig?.liveStateTriggerMode &&
          configSnapshot.memoryConfig.liveStateTriggerMode !== 'off') ||
        (configSnapshot.memoryConfig?.autoMemoryTriggerMode &&
          configSnapshot.memoryConfig.autoMemoryTriggerMode !== 'off'),
    );
    upsertInlineCardSnapshot({
      seq: mySeq,
      chatId: sessionAtStart.chatId,
      mesId: inlineCardMesId,
      turnKey: turnCheck.turnKey,
      normalizedType: turnCheck.normalizedType,
      fromCache: Boolean(payload.fromCache),
      status: payload.status,
      reason: payload.reason,
      inputMode,
      injectionMode,
      nativeTriggerStatus:
        payload.nativeTriggerStatus === 'submitted_unconfirmed' ||
        payload.nativeTriggerStatus === 'fallback_only'
          ? payload.nativeTriggerStatus
          : 'none',
      nativeTriggeredCount: Math.max(0, Number(payload.nativeTriggeredCount) || 0),
      nativeFallbackCount: Math.max(0, Number(payload.nativeFallbackCount) || 0),
      directInjectTokens: safeDirectTokens,
      userTokens,
      injectTokens: safeInjectTokens,
      auxInputTokens: Math.max(0, Number(payload.auxInputTokens) || 0),
      elapsedMs: Math.max(0, Math.round(payload.elapsedMs)),
      summaryStatus: payload.summaryStatus,
      summaryPreview: cleanCardSummary,
      includedEntries: payload.includedEntries ?? EMPTY_CARD_ENTRIES,
      skippedEntries: payload.skippedEntries ?? EMPTY_CARD_SKIPPED,
      constantIncludedCount: Math.max(0, Number(payload.constantIncludedCount) || 0),
      constantTokens: safeConstTokens,
      dynamicTokens: safeDynTokens,
      memoryIncludedCount: Math.max(
        0,
        payload.memoryIncludedCount !== undefined
          ? Number(payload.memoryIncludedCount) || 0
          : safeMemEntries.length,
      ),
      memoryTokens: Math.max(0, Number(payload.memoryTokens) || 0),
      constantLargeWarning: Boolean(payload.constantLargeWarning),
      auxDegradation: payload.auxDegradation ?? null,
      yieldedDualBoundBooks: Object.freeze([...(payload.yieldedDualBoundBooks || [])]),
      hostBindingVerified: payload.hostBindingVerified !== false,
      unverifiedPassthroughPausedBooks: Object.freeze([
        ...(payload.unverifiedPassthroughPausedBooks || []),
      ]),
      memories: safeMemEntries,
      memoryFeatureEnabled,
      errorInfo: payload.errorInfo ?? null,
    });
  };

  // v1.6.1 §2.4/§2.5 & v1.7.0 §2.1：固定本轮「全局 + 当前角色专属」有效外挂世界书依赖与主备 follow_main 路由签名
  const accountHandleAtStart = getHostAccountHandle(ctx);
  const resolvedBooksAtStart = resolveEffectiveWorldbooks(configSnapshot, {
    accountScopeKey: accountHandleAtStart,
    charScopeKey: scopeAtStart.charScopeKey,
    isGroup: scopeAtStart.isGroup,
  });
  const selectedBookList = resolvedBooksAtStart.effectiveBooks;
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
  let liveAuxInputTokens = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let deadlineTimer = null;
  /** @type {(() => void) | null} */
  let abortListenerCleanup = null;

  // v1.7.0 §2.2 & §2.3：供超时/失败降级与 Checkpoint ③ 实时复检共享的本轮已加载状态
  /** @type {ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} */
  let loadedConstantEntries = Object.freeze([]);
  /** @type {ReadonlyArray<{ book: string; scopes: ReadonlyArray<string>; label: string }>} */
  let loadedYieldedDualBoundBooks = Object.freeze([]);
  let loadedHostBindingVerified = true;
  /** @type {ReadonlyArray<string>} */
  let loadedUnverifiedPassthroughPausedBooks = Object.freeze([]);
  let loadedActiveDocCount = 0;
  let loadedQuarantinedDocCount = 0;
  let loadedUnconfirmedAccountPaused = false;
  let loadedSkippedRestrictedCount = 0;

  /**
   * 同步复核实时宿主 4 作用域绑定并过滤已双绑或不再被授权的条目（零 await，安全用于发送前与 Checkpoint ③ v1.7.0 §2.2）
   * @param {ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} greenList
   * @param {ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} constList
   */
  const filterByLiveHostBindingsSync = (greenList, constList) => {
    const liveCtx = getHostContext() ?? ctx;
    const liveCfg = getConfig(getHostContext);
    const liveBindings = inspectHostWorldbookBindingsSync(liveCtx);
    /** @type {Map<string, { book: string; scopes: ReadonlyArray<string>; label: string }>} */
    const yieldedMap = new Map();
    for (const item of loadedYieldedDualBoundBooks) {
      yieldedMap.set(item.book, item);
    }

    const recordYield = (/** @type {string} */ bookName) => {
      if (!bookName || yieldedMap.has(bookName)) return;
      const scopes = liveBindings.getScopesForBook(bookName);
      if (scopes.length > 0) {
        yieldedMap.set(
          bookName,
          Object.freeze({
            book: bookName,
            scopes: Object.freeze([...scopes]),
            label: liveBindings.formatScopesForBook(bookName),
          }),
        );
      }
    };

    const filteredGreen = greenList.filter((entry) => {
      if (entry.source === 'lorebook' && entry.bookName && injectionMode !== 'native_trigger') {
        if (liveBindings.allSet.has(entry.bookName)) {
          recordYield(entry.bookName);
          return false;
        }
      }
      return true;
    });

    const filteredConstants = constList.filter((cEntry) => {
      const bName = cEntry.bookName || '';
      if (!bName) return false;
      if (liveBindings.allSet.has(bName)) {
        recordYield(bName);
        return false;
      }
      if (!liveBindings.verified) {
        return false;
      }
      if (!isBookConstantPassthroughEnabled(liveCfg, bName)) {
        return false;
      }
      return true;
    });

    return {
      liveBindings,
      filteredGreen,
      filteredConstants,
      effectiveYielded: Object.freeze(Array.from(yieldedMap.values())),
    };
  };

  /**
   * 绿灯辅助模型失败或超时时：若当前轮次仍有效且存在仍被授权的蓝灯常驻词条，安全保留并直注蓝灯词条，
   * 同时照常汇报绿灯失败诊断与单次 Toast (v1.7.0 §2.3.3 / V30)
   * @param {{
   *   mappedStatus: 'timeout' | 'error' | 'skipped' | 'aux_over_budget';
   *   reason: string;
   *   errorInfo: StructuredErrorInfo;
   *   elapsedMs: number;
   *   httpStatus: number | null;
   *   finishReason: string | null;
   *   provider: string;
   *   model: string;
   *   attemptInfo: string;
   *   auxInputTokens: number;
   * }} failMeta
   * @returns {boolean} 是否已接管并完成蓝灯降级写入与回报
   */
  const tryPreserveConstantPassthroughOnAuxFailure = (failMeta) => {
    const blockedReasons = new Set([
      'aborted',
      'stale_before_network',
      'follow_main_route_changed',
      'revoked_before_send',
      'credentials_revoked',
      'failover_revoked',
      'backup_provider_revoked',
      'extension_disabled',
    ]);
    if (blockedReasons.has(failMeta.reason) || loadedConstantEntries.length === 0) {
      return false;
    }

    const { liveBindings, filteredConstants, effectiveYielded } = filterByLiveHostBindingsSync(
      [],
      loadedConstantEntries,
    );
    if (filteredConstants.length === 0) {
      return false;
    }

    const { types: promptTypes } = getHostPromptEnumsSync();
    const hostSupportsNone = promptTypes?.NONE === -1;
    const fallbackBuilt = buildRetrievedContextPrompt({
      summary: '',
      ranked: Object.freeze([]),
      entries: Object.freeze([]),
      constantEntries: filteredConstants,
      mainInjectBudget: Number(configSnapshot.retrieval?.mainInjectBudget) || 3000,
      injectionMode,
      enableSummary: false,
      hostSupportsNone,
    });

    if (fallbackBuilt.status !== 'ok' || !fallbackBuilt.prompt) {
      return false;
    }

    const wroteOk = writeHostDualPromptsSync({
      prompt: fallbackBuilt.prompt,
      triggerPrompt: '',
      depth: configSnapshot.retrieval?.injectDepth ?? 1,
      roleName: configSnapshot.retrieval?.injectRole === 'user' ? 'user' : 'system',
    });
    if (!wroteOk) {
      activeInjection = null;
      return false;
    }

    const liveChatRef = getHostContext()?.chat ?? ctx.chat;
    const liveChatLen = Array.isArray(liveChatRef) ? liveChatRef.length : 0;
    activeInjection = {
      seq: mySeq,
      prompt: fallbackBuilt.prompt,
      triggerPrompt: '',
      hasDirectPrompt: true,
      scanOnly: false,
      chatId: guard.chatId,
      turnKey: guard.turnKey,
      chatLengthAtInject: liveChatLen,
      normalizedType: guard.normalizedType,
      dependentBooks,
      consumed: false,
    };

    const directInjectTokens = estimateTokensConservative(fallbackBuilt.prompt);
    commitSanitizedDebugStateSync({
      seq: mySeq,
      status: failMeta.mappedStatus,
      reason: failMeta.reason,
      httpStatus: failMeta.httpStatus,
      finishReason: failMeta.finishReason,
      provider: failMeta.provider,
      model: failMeta.model,
      attemptInfo: failMeta.attemptInfo,
      inputMode,
      injectionMode,
      activeDocCount: loadedActiveDocCount,
      quarantinedDocCount: loadedQuarantinedDocCount,
      unconfirmedAccountPaused: loadedUnconfirmedAccountPaused,
      skippedRestrictedCount: loadedSkippedRestrictedCount,
      budgetSkippedCount: fallbackBuilt.droppedByBudgetCount,
      constantIncludedCount: fallbackBuilt.constantIncludedCount,
      constantTokens: fallbackBuilt.constantTokens,
      dynamicTokens: fallbackBuilt.dynamicTokens,
      constantLargeWarning: fallbackBuilt.constantLargeWarning,
      yieldedDualBoundBooks: effectiveYielded,
      hostBindingVerified: liveBindings.verified && loadedHostBindingVerified,
      unverifiedPassthroughPausedBooks: loadedUnverifiedPassthroughPausedBooks,
      estimatedTokens: fallbackBuilt.estimatedTokens,
      matchedTitles: fallbackBuilt.includedTitles,
      summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
      summaryPreview: '',
      errorInfo: failMeta.errorInfo,
      latencyMs: failMeta.elapsedMs,
    });
    publishInlineCard({
      status: failMeta.mappedStatus,
      reason: failMeta.reason,
      fromCache: false,
      elapsedMs: failMeta.elapsedMs,
      injectTokens: directInjectTokens,
      directInjectTokens,
      auxInputTokens: failMeta.auxInputTokens,
      summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
      summaryPreview: '',
      includedEntries: fallbackBuilt.includedEntries,
      skippedEntries: fallbackBuilt.skippedEntries,
      constantIncludedCount: fallbackBuilt.constantIncludedCount,
      constantTokens: fallbackBuilt.constantTokens,
      dynamicTokens: fallbackBuilt.dynamicTokens,
      constantLargeWarning: fallbackBuilt.constantLargeWarning,
      yieldedDualBoundBooks: effectiveYielded,
      hostBindingVerified: liveBindings.verified && loadedHostBindingVerified,
      unverifiedPassthroughPausedBooks: loadedUnverifiedPassthroughPausedBooks,
      errorInfo: failMeta.errorInfo,
    });
    emitFailureToastNotice(
      failMeta.errorInfo,
      inlineCardMesId,
      fallbackBuilt.constantIncludedCount,
    );
    return true;
  };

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
        const elapsedMs = performance.now() - startedAt;
        const errorInfo = buildStructuredErrorInfo({
          reason: 'deadline_exceeded',
          httpStatus: lastHttpStatus,
          finishReason: lastDiagnostics?.finishReason ?? null,
          attemptInfo: lastDiagnostics?.attemptInfo ?? '',
          stage: 'aux_request',
          elapsedMs,
          timeoutMs,
          privateTexts,
        });
        const preserved = tryPreserveConstantPassthroughOnAuxFailure({
          mappedStatus: 'timeout',
          reason: 'deadline_exceeded',
          errorInfo,
          elapsedMs,
          httpStatus: lastHttpStatus,
          finishReason: lastDiagnostics?.finishReason ?? null,
          provider: lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
          model: lastDiagnostics?.model ?? '',
          attemptInfo: lastDiagnostics?.attemptInfo ?? '',
          auxInputTokens: liveAuxInputTokens || Number(lastDiagnostics?.auxInputTokens) || 0,
        });
        if (!preserved) {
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
            activeDocCount: loadedActiveDocCount,
            quarantinedDocCount: loadedQuarantinedDocCount,
            unconfirmedAccountPaused: loadedUnconfirmedAccountPaused,
            skippedRestrictedCount: loadedSkippedRestrictedCount,
            yieldedDualBoundBooks: loadedYieldedDualBoundBooks,
            hostBindingVerified: loadedHostBindingVerified,
            unverifiedPassthroughPausedBooks: loadedUnverifiedPassthroughPausedBooks,
            summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
            summaryPreview: '',
            errorInfo,
            latencyMs: elapsedMs,
          });
          publishInlineCard({
            status: 'timeout',
            reason: 'deadline_exceeded',
            fromCache: false,
            elapsedMs,
            injectTokens: 0,
            auxInputTokens: liveAuxInputTokens || Number(lastDiagnostics?.auxInputTokens) || 0,
            summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
            summaryPreview: '',
            yieldedDualBoundBooks: loadedYieldedDualBoundBooks,
            hostBindingVerified: loadedHostBindingVerified,
            unverifiedPassthroughPausedBooks: loadedUnverifiedPassthroughPausedBooks,
            errorInfo,
          });
          emitLiveStatusToast({
            kind: 'retrieval',
            phase: 'error',
            text: '世界书检索失败',
            reason: 'deadline_exceeded',
          });
          emitFailureToastNotice(errorInfo, inlineCardMesId);
        }
      }
      resolve(undefined);
    }, remaining);
  });

  const pipelinePromise = (async () => {
    emitLiveStatusToast({
      kind: 'retrieval',
      phase: 'running',
      text: '世界书与记忆检索中…',
      reason: 'retrieving',
    });
    // 阶段 A：读取并过滤候选数据源（内部已支持 AbortSignal 即时中止、账户确认、双键作用域隔离、双绑避让与蓝灯直通分离）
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
      const elapsedMs = performance.now() - startedAt;
      const sourceReason = sourceRes.reason || 'source_unavailable';
      const errorInfo = buildStructuredErrorInfo({
        reason: sourceReason,
        stage: 'data_source',
        elapsedMs,
        privateTexts,
      });
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'skipped',
        reason: sourceReason,
        inputMode,
        injectionMode,
        errorInfo,
        latencyMs: elapsedMs,
      });
      publishInlineCard({
        status: 'skipped',
        reason: sourceReason,
        fromCache: false,
        elapsedMs,
        injectTokens: 0,
        auxInputTokens: 0,
        summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
        summaryPreview: '',
        errorInfo,
      });
      emitLiveStatusToast({
        kind: 'retrieval',
        phase: 'error',
        text: '世界书检索失败',
        reason: sourceReason,
      });
      emitFailureToastNotice(errorInfo, inlineCardMesId);
      return;
    }

    const entries = sourceRes.entries;
    const constantEntries = sourceRes.constantEntries ?? Object.freeze([]);
    const recentMemoryEntries = sourceRes.recentMemoryEntries ?? Object.freeze([]);
    const liveStateBlock = sourceRes.liveStateBlock ?? null;
    const memorySpaceSig = sourceRes.memorySpaceSig ?? '';
    const memoryBookName = sourceRes.memoryBookName ?? '';
    const memoryBudgetCap = Number(configSnapshot.memoryConfig?.memoryBudgetCap) || 1500;
    const lorebookBudgetCap = Number(configSnapshot.memoryConfig?.lorebookBudgetCap) || 2500;
    void memoryBookName;

    const skippedRestrictedCount = sourceRes.skippedRestrictedCount ?? 0;
    const activeDocCount = sourceRes.activeDocCount ?? 0;
    const quarantinedDocCount = sourceRes.quarantinedDocCount ?? 0;
    const unconfirmedAccountPaused = Boolean(sourceRes.unconfirmedAccountPaused);
    const yieldedDualBoundBooks = sourceRes.yieldedDualBoundBooks ?? Object.freeze([]);
    const hostBindingVerified = sourceRes.hostBindingVerified !== false;
    const unverifiedPassthroughPausedBooks =
      sourceRes.unverifiedPassthroughPausedBooks ?? Object.freeze([]);

    loadedConstantEntries = constantEntries;
    loadedYieldedDualBoundBooks = yieldedDualBoundBooks;
    loadedHostBindingVerified = hostBindingVerified;
    loadedUnverifiedPassthroughPausedBooks = unverifiedPassthroughPausedBooks;
    loadedActiveDocCount = activeDocCount;
    loadedQuarantinedDocCount = quarantinedDocCount;
    loadedUnconfirmedAccountPaused = unconfirmedAccountPaused;
    loadedSkippedRestrictedCount = skippedRestrictedCount;

    // 零绿灯候选、零蓝灯直通、零近期前尘且零实时状态：提前收口（不发任何辅助请求）
    if (
      entries.length === 0 &&
      constantEntries.length === 0 &&
      recentMemoryEntries.length === 0 &&
      !liveStateBlock?.text
    ) {
      settled = true;
      clearPendingRegenCache();
      const elapsedMs = performance.now() - startedAt;
      const emptyReason =
        yieldedDualBoundBooks.length > 0
          ? 'dual_bound_yielded_to_host'
          : unconfirmedAccountPaused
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
        yieldedDualBoundBooks,
        hostBindingVerified,
        unverifiedPassthroughPausedBooks,
        summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
        summaryPreview: '',
        errorInfo: null,
        latencyMs: elapsedMs,
      });
      // v1.6.5 §1.3：零候选 / 双绑避让 / 账号暂停 / 文档隔离提前退出时同步原地更新该楼层折叠卡，杜绝残留上轮正文
      publishInlineCard({
        status: 'empty',
        reason: emptyReason,
        fromCache: false,
        elapsedMs,
        injectTokens: 0,
        directInjectTokens: 0,
        auxInputTokens: 0,
        summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
        summaryPreview: '',
        includedEntries: EMPTY_CARD_ENTRIES,
        skippedEntries: EMPTY_CARD_SKIPPED,
        yieldedDualBoundBooks,
        hostBindingVerified,
        unverifiedPassthroughPausedBooks,
        errorInfo: null,
      });
      return;
    }

    // v1.7.0 §2.3.3 (V29) & v2.0 Batch 1A/2：零辅助请求快路径（有效按需候选为 0，仅存在蓝灯直通、近期衔接或实时状态表）
    if (
      entries.length === 0 &&
      (constantEntries.length > 0 || recentMemoryEntries.length > 0 || Boolean(liveStateBlock?.text))
    ) {
      const { liveBindings, filteredConstants, effectiveYielded } = filterByLiveHostBindingsSync(
        [],
        constantEntries,
      );
      const { types: promptTypes } = getHostPromptEnumsSync();
      const hostSupportsNone = promptTypes?.NONE === -1;
      const constOnlyBuilt = buildRetrievedContextPrompt({
        summary: '',
        ranked: Object.freeze([]),
        entries: Object.freeze([]),
        constantEntries: filteredConstants,
        recentMemoryEntries,
        liveStateBlock,
        mainInjectBudget: Number(configSnapshot.retrieval?.mainInjectBudget) || 3000,
        lorebookBudgetCap,
        memoryBudgetCap,
        maxRecentSummaries: Number(configSnapshot.memoryConfig?.maxRecentSummaries ?? 3),
        maxOnDemandSummaries: Number(configSnapshot.memoryConfig?.maxOnDemandSummaries ?? 3),
        maxOnDemandEntities: Number(configSnapshot.memoryConfig?.maxOnDemandEntities ?? 4),
        injectionMode,
        enableSummary: false,
        hostSupportsNone,
      });

      // 【检查点 ③】：零 await 写入前最终复核
      if (settled || !isExecutionGuardValid(guard)) {
        return;
      }
      settled = true;
      clearPendingRegenCache();
      const elapsedMs = performance.now() - startedAt;

      if (constOnlyBuilt.status === 'ok' && constOnlyBuilt.prompt) {
        const wroteOk = writeHostDualPromptsSync({
          prompt: constOnlyBuilt.prompt,
          triggerPrompt: '',
          depth: configSnapshot.retrieval?.injectDepth ?? 1,
          roleName: configSnapshot.retrieval?.injectRole === 'user' ? 'user' : 'system',
        });
        if (!wroteOk) {
          const errorInfo = buildStructuredErrorInfo({
            reason: 'host_prompt_write_failed',
            stage: 'host_inject',
            elapsedMs,
            privateTexts,
          });
          activeInjection = null;
          commitSanitizedDebugStateSync({
            seq: mySeq,
            status: 'error',
            reason: 'host_prompt_write_failed',
            inputMode,
            injectionMode,
            activeDocCount,
            quarantinedDocCount,
            unconfirmedAccountPaused,
            skippedRestrictedCount,
            budgetSkippedCount: constOnlyBuilt.droppedByBudgetCount,
            constantIncludedCount: 0,
            constantTokens: 0,
            dynamicTokens: 0,
            memoryIncludedCount: 0,
            memoryTokens: 0,
            constantLargeWarning: false,
            yieldedDualBoundBooks: effectiveYielded,
            hostBindingVerified: liveBindings.verified && hostBindingVerified,
            unverifiedPassthroughPausedBooks,
            summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
            summaryPreview: '',
            errorInfo,
            latencyMs: elapsedMs,
          });
          publishInlineCard({
            status: 'error',
            reason: 'host_prompt_write_failed',
            fromCache: false,
            elapsedMs,
            injectTokens: 0,
            directInjectTokens: 0,
            auxInputTokens: 0,
            summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
            summaryPreview: '',
            skippedEntries: constOnlyBuilt.skippedEntries,
            constantIncludedCount: 0,
            constantTokens: 0,
            dynamicTokens: 0,
            memoryIncludedCount: 0,
            memoryTokens: 0,
            constantLargeWarning: false,
            yieldedDualBoundBooks: effectiveYielded,
            hostBindingVerified: liveBindings.verified && hostBindingVerified,
            unverifiedPassthroughPausedBooks,
            errorInfo,
          });
          emitLiveStatusToast({
            kind: 'retrieval',
            phase: 'error',
            text: '世界书检索失败',
            reason: 'host_prompt_write_failed',
          });
          emitFailureToastNotice(errorInfo, inlineCardMesId);
          return;
        }

        const liveChatRef = getHostContext()?.chat ?? ctx.chat;
        const liveChatLen = Array.isArray(liveChatRef) ? liveChatRef.length : 0;
        activeInjection = {
          seq: mySeq,
          prompt: constOnlyBuilt.prompt,
          triggerPrompt: '',
          hasDirectPrompt: true,
          scanOnly: false,
          chatId: guard.chatId,
          turnKey: guard.turnKey,
          chatLengthAtInject: liveChatLen,
          normalizedType: guard.normalizedType,
          dependentBooks,
          consumed: false,
        };

        const directInjectTokens = estimateTokensConservative(constOnlyBuilt.prompt);
        const fastReason =
          constOnlyBuilt.memoryIncludedCount > 0 && constOnlyBuilt.constantIncludedCount === 0
            ? 'memory_continuity_only'
            : 'constant_passthrough_only';
        commitSanitizedDebugStateSync({
          seq: mySeq,
          status: 'ok',
          reason: fastReason,
          inputMode,
          injectionMode,
          activeDocCount,
          quarantinedDocCount,
          unconfirmedAccountPaused,
          skippedRestrictedCount,
          budgetSkippedCount: constOnlyBuilt.droppedByBudgetCount,
          constantIncludedCount: constOnlyBuilt.constantIncludedCount,
          constantTokens: constOnlyBuilt.constantTokens,
          dynamicTokens: constOnlyBuilt.dynamicTokens,
          memoryIncludedCount: constOnlyBuilt.memoryIncludedCount,
          memoryTokens: constOnlyBuilt.memoryTokens,
          constantLargeWarning: constOnlyBuilt.constantLargeWarning,
          yieldedDualBoundBooks: effectiveYielded,
          hostBindingVerified: liveBindings.verified && hostBindingVerified,
          unverifiedPassthroughPausedBooks,
          estimatedTokens: constOnlyBuilt.estimatedTokens,
          matchedTitles: constOnlyBuilt.includedTitles,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          errorInfo: null,
          latencyMs: elapsedMs,
        });
        publishInlineCard({
          status: 'ok',
          reason: fastReason,
          fromCache: false,
          elapsedMs,
          injectTokens: directInjectTokens,
          directInjectTokens,
          auxInputTokens: 0,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          includedEntries: constOnlyBuilt.includedEntries,
          memories: constOnlyBuilt.memoryEntries,
          skippedEntries: constOnlyBuilt.skippedEntries,
          constantIncludedCount: constOnlyBuilt.constantIncludedCount,
          constantTokens: constOnlyBuilt.constantTokens,
          dynamicTokens: constOnlyBuilt.dynamicTokens,
          memoryIncludedCount: constOnlyBuilt.memoryIncludedCount,
          memoryTokens: constOnlyBuilt.memoryTokens,
          constantLargeWarning: constOnlyBuilt.constantLargeWarning,
          yieldedDualBoundBooks: effectiveYielded,
          hostBindingVerified: liveBindings.verified && hostBindingVerified,
          unverifiedPassthroughPausedBooks,
          errorInfo: null,
        });
        const fastGreenCount = Math.max(
          0,
          constOnlyBuilt.includedCount - constOnlyBuilt.constantIncludedCount,
        );
        emitLiveStatusToast({
          kind: 'retrieval',
          phase: 'success',
          text: `世界书注入成功（蓝灯 ${constOnlyBuilt.constantIncludedCount} · 绿灯 ${fastGreenCount}）`,
          reason: fastReason,
        });
      } else {
        activeInjection = null;
        clearAllHostPromptKeysSync();
        if (
          currentLiveStatusToastState.visible &&
          currentLiveStatusToastState.kind === 'retrieval' &&
          currentLiveStatusToastState.phase === 'running'
        ) {
          dismissLiveStatusToast();
        }
        const fallbackEmptyReason =
          effectiveYielded.length > 0 ? 'dual_bound_yielded_to_host' : 'no_candidate_entries';
        commitSanitizedDebugStateSync({
          seq: mySeq,
          status: 'empty',
          reason: fallbackEmptyReason,
          inputMode,
          injectionMode,
          activeDocCount,
          quarantinedDocCount,
          unconfirmedAccountPaused,
          skippedRestrictedCount,
          yieldedDualBoundBooks: effectiveYielded,
          hostBindingVerified: liveBindings.verified && hostBindingVerified,
          unverifiedPassthroughPausedBooks,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          errorInfo: null,
          latencyMs: elapsedMs,
        });
        publishInlineCard({
          status: 'empty',
          reason: fallbackEmptyReason,
          fromCache: false,
          elapsedMs,
          injectTokens: 0,
          directInjectTokens: 0,
          auxInputTokens: 0,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          includedEntries: EMPTY_CARD_ENTRIES,
          skippedEntries: EMPTY_CARD_SKIPPED,
          yieldedDualBoundBooks: effectiveYielded,
          hostBindingVerified: liveBindings.verified && hostBindingVerified,
          unverifiedPassthroughPausedBooks,
          errorInfo: null,
        });
      }
      return;
    }

    // 阶段 B：计算同轮检索缓存键（含账号、follow_main 完整脱敏路由签名、实际有效书集合、前尘空间签名、enableSummary、有效提示词及作用域双键）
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

    const activePassthroughBooks = selectedBookList.filter((b) =>
      isBookConstantPassthroughEnabled(configSnapshot, b),
    );
    const candidateFingerprint = computeCandidateManifestFingerprint([
      ...constantEntries,
      ...recentMemoryEntries,
      ...entries,
    ]);
    const retrievalConfigFingerprint = getRetrievalConfigFingerprint(configSnapshot, {
      ...followMainRoute,
      effectiveWorldbooks: selectedBookList,
      passthroughBooks: activePassthroughBooks,
      yieldedDualBoundBooks: yieldedDualBoundBooks.map((y) => y.book),
      memorySpaceSig,
    });
    const cacheKey = buildRetrievalCacheKey({
      accountHandle,
      chatId: guard.chatId,
      characterKey: guard.characterKey,
      chatScopeKey: scopeAtStart.chatScopeKey,
      charScopeKey: scopeAtStart.charScopeKey,
      turnKey: guard.turnKey,
      retrievalContext: turnCheck.retrievalContext,
      candidateFingerprint,
      retrievalConfigFingerprint,
    });

    let cachedEntry =
      Boolean(configSnapshot.reuseOnSwipe) && turnCheck.normalizedType !== 'continue'
        ? getValidCachedRetrieval(cacheKey)
        : null;
    if (!cachedEntry && Boolean(configSnapshot.reuseOnSwipe) && turnCheck.normalizedType === 'regenerate') {
      cachedEntry = consumePendingRegenCache(cacheKey);
    } else {
      clearPendingRegenCache();
    }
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
      liveAuxInputTokens = 0;
      resolvedStatus = cachedEntry.status;
      resolvedSummary = enableSummary ? cachedEntry.summary : '';
      resolvedRanked = cachedEntry.ranked;
    } else {
      // 【检查点 ②（外层）】：进入策略与网络请求前复核状态与宿主 4 作用域绑定
      if (settled || !isExecutionGuardValid(guard)) {
        return;
      }

      const greenCandidateBooks = new Set(
        entries
          .filter((e) => e.source === 'lorebook' && e.bookName)
          .map((e) => e.bookName),
      );
      const checkLiveBindingsBeforeAuxSend = () => {
        if (injectionMode === 'native_trigger' || greenCandidateBooks.size === 0) {
          return true;
        }
        const liveB = inspectHostWorldbookBindingsSync(getHostContext() ?? ctx);
        for (const bName of greenCandidateBooks) {
          if (liveB.allSet.has(bName)) {
            return false;
          }
        }
        return true;
      };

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
        checkLiveBindingsBeforeAuxSend,
      );

      let strategyResult = await strategy.retrieve(
        turnCheck.retrievalContext,
        entries,
        Object.freeze({
          maxEntries: Number(configSnapshot.retrieval?.maxEntries) || 8,
          maxMemoryEntries: Number(configSnapshot.memoryConfig?.maxOnDemandSummaries ?? 3),
          maxMemoryEntities: Number(configSnapshot.memoryConfig?.maxOnDemandEntities ?? 4),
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
      if (settled) return;
      if (!isExecutionGuardValid(guard)) {
        // 仅路由发生变化时复用失败提示，绝不接纳旧响应或向新会话发送通知。
        if (!guard.pinnedFollowMainRouteSig ||
            !isExecutionGuardValid({ ...guard, pinnedFollowMainRouteSig: '' })) return;
        strategyResult = { status: 'error', reason: 'follow_main_route_changed' };
      }

      const diag = strategyResult.diagnostics ?? lastDiagnostics;
      if (diag) {
        lastDiagnostics = diag;
        if (typeof diag.auxInputTokens === 'number' && Number.isFinite(diag.auxInputTokens)) {
          liveAuxInputTokens = Math.max(0, Math.round(diag.auxInputTokens));
        }
      }

      if (strategyResult.status === 'skipped' || strategyResult.status === 'error') {
        settled = true;
        const elapsedMs = performance.now() - startedAt;
        const mappedStatus =
          strategyResult.reason === 'aux_over_budget'
            ? 'aux_over_budget'
            : strategyResult.reason === 'timeout'
              ? 'timeout'
              : strategyResult.status === 'skipped'
                ? 'skipped'
                : 'error';
        const errorInfo = buildStructuredErrorInfo({
          reason: strategyResult.reason,
          httpStatus: diag?.httpStatus ?? lastHttpStatus,
          finishReason: diag?.finishReason ?? null,
          attemptInfo: diag?.attemptInfo ?? '',
          rawSnippet: diag?.rawSnippet ?? '',
          stage: 'aux_request',
          elapsedMs,
          timeoutMs,
          privateTexts,
        });

        const preserved = tryPreserveConstantPassthroughOnAuxFailure({
          mappedStatus,
          reason: strategyResult.reason,
          errorInfo,
          elapsedMs,
          httpStatus: diag?.httpStatus ?? lastHttpStatus,
          finishReason: diag?.finishReason ?? null,
          provider: diag?.provider ?? configSnapshot.activeProvider ?? '',
          model: diag?.model ?? '',
          attemptInfo: diag?.attemptInfo ?? '',
          auxInputTokens: liveAuxInputTokens,
        });
        if (preserved) {
          return;
        }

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
          yieldedDualBoundBooks,
          hostBindingVerified,
          unverifiedPassthroughPausedBooks,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          errorInfo,
          latencyMs: elapsedMs,
        });
        publishInlineCard({
          status: mappedStatus,
          reason: strategyResult.reason,
          fromCache: false,
          elapsedMs,
          injectTokens: 0,
          auxInputTokens: liveAuxInputTokens,
          summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
          summaryPreview: '',
          yieldedDualBoundBooks,
          hostBindingVerified,
          unverifiedPassthroughPausedBooks,
          errorInfo,
        });
        if (strategyResult.reason !== 'aborted') {
          emitLiveStatusToast({
            kind: 'retrieval',
            phase: 'error',
            text: '世界书检索失败',
            reason: strategyResult.reason,
          });
          emitFailureToastNotice(errorInfo, inlineCardMesId);
        }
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

    // 阶段 C：写入前同步复核实时宿主 4 作用域绑定 + 本地回表 + 统一主注入预算裁剪（与 Checkpoint ③ 之间绝无 await！）
    const {
      liveBindings: preWriteBindings,
      filteredGreen: liveGreenEntries,
      filteredConstants: liveConstantEntries,
      effectiveYielded: effectiveYieldedBooks,
    } = filterByLiveHostBindingsSync(entries, constantEntries);

    const { types: promptTypes } = getHostPromptEnumsSync();
    const hostSupportsNone = promptTypes?.NONE === -1;
    /** @type {import('./promptBuilder.js').SummaryStatus} */
    const emptyHitSummaryStatus = !enableSummary
      ? 'disabled'
      : resolvedSummary
        ? 'preview_only_empty_hit'
        : 'empty_from_model';
    const built =
      resolvedStatus === 'empty' &&
      liveConstantEntries.length === 0 &&
      recentMemoryEntries.length === 0 &&
      !liveStateBlock?.text
        ? {
            status: /** @type {'empty'} */ ('empty'),
            prompt: '',
            triggerPrompt: '',
            triggerKeys: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
            nativeTriggerStatus: /** @type {'none'} */ ('none'),
            nativeTriggeredCount: 0,
            nativeFallbackCount: 0,
            includedTitles: /** @type {ReadonlyArray<string>} */ (Object.freeze([])),
            includedEntries: EMPTY_CARD_ENTRIES,
            memoryEntries: EMPTY_CARD_MEMORIES,
            skippedEntries: EMPTY_CARD_SKIPPED,
            includedCount: 0,
            constantIncludedCount: 0,
            memoryIncludedCount: 0,
            constantTokens: 0,
            dynamicTokens: 0,
            lorebookDynamicTokens: 0,
            memoryTokens: 0,
            constantLargeWarning: false,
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
            ranked: resolvedStatus === 'ok' ? resolvedRanked : Object.freeze([]),
            entries: liveGreenEntries,
            constantEntries: liveConstantEntries,
            recentMemoryEntries,
            liveStateBlock,
            mainInjectBudget: Number(configSnapshot.retrieval?.mainInjectBudget) || 3000,
            lorebookBudgetCap,
            memoryBudgetCap,
            maxRecentSummaries: Number(configSnapshot.memoryConfig?.maxRecentSummaries ?? 3),
            maxOnDemandSummaries: Number(configSnapshot.memoryConfig?.maxOnDemandSummaries ?? 3),
            maxOnDemandEntities: Number(configSnapshot.memoryConfig?.maxOnDemandEntities ?? 4),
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
    const elapsedMs = performance.now() - startedAt;
    const effectiveHostBindingVerified = preWriteBindings.verified && hostBindingVerified;
    const liveAuxDegradation = fromCache ? null : lastDiagnostics?.auxDegradation ?? null;

    if (built.status === 'ok' && (built.prompt || built.triggerPrompt)) {
      const wroteOk = writeHostDualPromptsSync({
        prompt: built.prompt,
        triggerPrompt: built.triggerPrompt,
        depth: configSnapshot.retrieval?.injectDepth ?? 1,
        roleName: configSnapshot.retrieval?.injectRole === 'user' ? 'user' : 'system',
      });

      // P1-09 (用例 23) & v1.6.5 §1.6 (R16)：宿主 setExtensionPrompt 失败或抛错时绝不宣称成功，
      // 摘要状态同步回落为 write_failed，绝不在未写入宿主时误报 injected
      if (!wroteOk) {
        const writeFailedSummaryStatus =
          built.summaryStatus === 'injected' ? 'write_failed' : built.summaryStatus;
        const errorInfo = buildStructuredErrorInfo({
          reason: 'host_prompt_write_failed',
          httpStatus: fromCache ? null : lastHttpStatus,
          finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
          attemptInfo: fromCache ? `cache_reuse:${cacheReuseTag}` : lastDiagnostics?.attemptInfo ?? '',
          stage: 'host_inject',
          elapsedMs,
          privateTexts,
        });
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
          constantIncludedCount: 0,
          constantTokens: 0,
          dynamicTokens: 0,
          memoryIncludedCount: 0,
          memoryTokens: 0,
          constantLargeWarning: false,
          auxDegradation: liveAuxDegradation,
          yieldedDualBoundBooks: effectiveYieldedBooks,
          hostBindingVerified: effectiveHostBindingVerified,
          unverifiedPassthroughPausedBooks,
          summaryStatus: writeFailedSummaryStatus,
          summaryPreview: built.summaryPreview,
          errorInfo,
          latencyMs: elapsedMs,
        });
        publishInlineCard({
          status: 'error',
          reason: 'host_prompt_write_failed',
          fromCache,
          elapsedMs,
          injectTokens: 0,
          directInjectTokens: 0,
          nativeTriggerStatus: 'none',
          nativeTriggeredCount: 0,
          nativeFallbackCount: 0,
          auxInputTokens: fromCache ? 0 : liveAuxInputTokens,
          summaryStatus: writeFailedSummaryStatus,
          summaryPreview: built.summaryPreview,
          skippedEntries: built.skippedEntries,
          constantIncludedCount: 0,
          constantTokens: 0,
          dynamicTokens: 0,
          memoryIncludedCount: 0,
          memoryTokens: 0,
          constantLargeWarning: false,
          auxDegradation: liveAuxDegradation,
          yieldedDualBoundBooks: effectiveYieldedBooks,
          hostBindingVerified: effectiveHostBindingVerified,
          unverifiedPassthroughPausedBooks,
          errorInfo,
        });
        emitFailureToastNotice(errorInfo, inlineCardMesId);
        emitLiveStatusToast({
          kind: 'retrieval',
          phase: 'error',
          text: '世界书检索失败',
          reason: 'host_prompt_write_failed',
        });
        return;
      }

      const liveChatRef = getHostContext()?.chat ?? ctx.chat;
      const liveChatLen = Array.isArray(liveChatRef) ? liveChatRef.length : 0;
      const hitItemsForInspector = [];
      for (const e of built.includedEntries || []) {
        hitItemsForInspector.push({
          type: e.isConstant ? '蓝灯常驻' : e.sourceType === 'markdown' ? '文档' : '世界书',
          code: String(e.id || ''),
          title: String(e.title || ''),
          source: String(e.sourceName || ''),
        });
      }
      for (const m of built.memoryEntries || []) {
        hitItemsForInspector.push({
          type: m.isRecent ? '前尘·近期纪要' : m.memoryKind === 'entity' ? '前尘·实体卡' : '前尘·按需纪要',
          code: String(m.id || m.code || ''),
          title: String(m.title || ''),
          source: '独立记忆书库',
        });
      }
      if (liveStateBlock?.text) {
        hitItemsForInspector.unshift({
          type: '高频实时状态',
          code: `LIVE-${Number(liveStateBlock.checkedFloor || 0)}F`,
          title: `实时状态表（已核对至第 ${Number(liveStateBlock.checkedFloor || 0)} 楼）`,
          source: '本机实时层',
        });
      }
      recordMainInjectionSnapshot(getActiveMemorySpaceId(getHostContext() || ctx), {
        promptText: built.prompt,
        triggerPromptText: built.triggerPrompt,
        hitItems: hitItemsForInspector,
        liveStateIncluded: Boolean(liveStateBlock?.text),
        estimatedTokens: built.estimatedTokens,
        injectionMode,
      });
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

      const okReason = fromCache ? `cache_hit (${cacheReuseTag})` : 'retrieved_and_injected';
      const directInjectTokens = built.prompt ? estimateTokensConservative(built.prompt) : 0;
      const cardInjectTokens =
        built.nativeTriggerStatus === 'submitted_unconfirmed'
          ? directInjectTokens
          : built.estimatedTokens;
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'ok',
        reason: okReason,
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
        latencyMs: elapsedMs,
        estimatedTokens: built.estimatedTokens,
        skippedRestrictedCount,
        duplicateMergedCount: built.duplicateMergedCount,
        budgetSkippedCount: built.droppedByBudgetCount,
        constantIncludedCount: built.constantIncludedCount,
        constantTokens: built.constantTokens,
        dynamicTokens: built.dynamicTokens,
        memoryIncludedCount: built.memoryIncludedCount,
        memoryTokens: built.memoryTokens,
        constantLargeWarning: built.constantLargeWarning,
        auxDegradation: liveAuxDegradation,
        yieldedDualBoundBooks: effectiveYieldedBooks,
        hostBindingVerified: effectiveHostBindingVerified,
        unverifiedPassthroughPausedBooks,
        matchedTitles: built.includedTitles,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        errorInfo: null,
      });
      publishInlineCard({
        status: fromCache ? 'cache_hit' : 'ok',
        reason: okReason,
        fromCache,
        elapsedMs,
        injectTokens: cardInjectTokens,
        directInjectTokens,
        nativeTriggerStatus: built.nativeTriggerStatus,
        nativeTriggeredCount: built.nativeTriggeredCount,
        nativeFallbackCount: built.nativeFallbackCount,
        auxInputTokens: fromCache ? 0 : liveAuxInputTokens,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        includedEntries: built.includedEntries,
        memories: built.memoryEntries,
        skippedEntries: built.skippedEntries,
        constantIncludedCount: built.constantIncludedCount,
        constantTokens: built.constantTokens,
        dynamicTokens: built.dynamicTokens,
        memoryIncludedCount: built.memoryIncludedCount,
        memoryTokens: built.memoryTokens,
        constantLargeWarning: built.constantLargeWarning,
        auxDegradation: liveAuxDegradation,
        yieldedDualBoundBooks: effectiveYieldedBooks,
        hostBindingVerified: effectiveHostBindingVerified,
        unverifiedPassthroughPausedBooks,
        errorInfo: null,
      });
      const greenInjectedCount = Math.max(
        0,
        built.includedCount - built.constantIncludedCount,
      );
      emitLiveStatusToast({
        kind: 'retrieval',
        phase: 'success',
        text: `世界书注入成功（蓝灯 ${built.constantIncludedCount} · 绿灯 ${greenInjectedCount}）`,
        reason: okReason,
      });
    } else if (built.status === 'budget_skipped') {
      if (
        currentLiveStatusToastState.visible &&
        currentLiveStatusToastState.kind === 'retrieval' &&
        currentLiveStatusToastState.phase === 'running'
      ) {
        dismissLiveStatusToast();
      }
      const budgetReason = fromCache
        ? `budget_skipped_on_cached_result (${cacheReuseTag})`
        : 'main_inject_over_budget';
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'budget_skipped',
        reason: budgetReason,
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
        constantIncludedCount: 0,
        constantTokens: 0,
        dynamicTokens: 0,
        constantLargeWarning: false,
        yieldedDualBoundBooks: effectiveYieldedBooks,
        hostBindingVerified: effectiveHostBindingVerified,
        unverifiedPassthroughPausedBooks,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        errorInfo: null,
        latencyMs: elapsedMs,
      });
      publishInlineCard({
        status: 'budget_skipped',
        reason: budgetReason,
        fromCache,
        elapsedMs,
        injectTokens: 0,
        auxInputTokens: fromCache ? 0 : liveAuxInputTokens,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        includedEntries: built.includedEntries,
        skippedEntries: built.skippedEntries,
        constantIncludedCount: 0,
        constantTokens: 0,
        dynamicTokens: 0,
        constantLargeWarning: false,
        yieldedDualBoundBooks: effectiveYieldedBooks,
        hostBindingVerified: effectiveHostBindingVerified,
        unverifiedPassthroughPausedBooks,
        errorInfo: null,
      });
    } else {
      if (
        currentLiveStatusToastState.visible &&
        currentLiveStatusToastState.kind === 'retrieval' &&
        currentLiveStatusToastState.phase === 'running'
      ) {
        dismissLiveStatusToast();
      }
      const emptyReason = fromCache
        ? `cache_hit_empty (${cacheReuseTag})`
        : effectiveYieldedBooks.length > 0 && liveGreenEntries.length === 0
          ? 'dual_bound_yielded_to_host'
          : 'no_relevant_entries';
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'empty',
        reason: emptyReason,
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
        constantIncludedCount: 0,
        constantTokens: 0,
        dynamicTokens: 0,
        constantLargeWarning: false,
        yieldedDualBoundBooks: effectiveYieldedBooks,
        hostBindingVerified: effectiveHostBindingVerified,
        unverifiedPassthroughPausedBooks,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        errorInfo: null,
        latencyMs: elapsedMs,
      });
      publishInlineCard({
        status: fromCache ? 'cache_hit' : 'empty',
        reason: emptyReason,
        fromCache,
        elapsedMs,
        injectTokens: 0,
        auxInputTokens: fromCache ? 0 : liveAuxInputTokens,
        summaryStatus: built.summaryStatus,
        summaryPreview: built.summaryPreview,
        includedEntries: built.includedEntries,
        skippedEntries: built.skippedEntries,
        constantIncludedCount: 0,
        constantTokens: 0,
        dynamicTokens: 0,
        constantLargeWarning: false,
        yieldedDualBoundBooks: effectiveYieldedBooks,
        hostBindingVerified: effectiveHostBindingVerified,
        unverifiedPassthroughPausedBooks,
        errorInfo: null,
      });
    }
  })();

  // 吸收迟到未捕获拒绝，防止停止生成后悬挂 Promise 泄漏异常
  pipelinePromise.catch(() => {});

  inFlightForegroundCount += 1;
  try {
    await Promise.race([pipelinePromise, deadlinePromise, abortPromise]);
  } catch {
    if (!settled && isExecutionGuardValid(guard, { ignoreAbort: true })) {
      settled = true;
      const elapsedMs = performance.now() - startedAt;
      const errorInfo = buildStructuredErrorInfo({
        reason: 'internal_pipeline_exception',
        httpStatus: lastHttpStatus,
        stage: 'pipeline',
        elapsedMs,
        privateTexts,
      });
      activeInjection = null;
      clearAllHostPromptKeysSync();
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'error',
        reason: 'internal_pipeline_exception',
        httpStatus: lastHttpStatus,
        inputMode,
        injectionMode,
        errorInfo,
        latencyMs: elapsedMs,
      });
      publishInlineCard({
        status: 'error',
        reason: 'internal_pipeline_exception',
        fromCache: false,
        elapsedMs,
        injectTokens: 0,
        auxInputTokens: liveAuxInputTokens,
        summaryStatus: enableSummary ? 'empty_from_model' : 'disabled',
        summaryPreview: '',
        errorInfo,
      });
      emitFailureToastNotice(errorInfo, inlineCardMesId);
      emitLiveStatusToast({
        kind: 'retrieval',
        phase: 'error',
        text: '世界书检索失败',
        reason: 'internal_pipeline_exception',
      });
    }
  } finally {
    inFlightForegroundCount = Math.max(0, inFlightForegroundCount - 1);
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
