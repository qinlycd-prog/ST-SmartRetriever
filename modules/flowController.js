// @ts-check
/**
 * ST-SmartRetriever 核心流程控制器 (flowController.js)
 *
 * 【核心权限约束 (§2)】：
 * 只有本模块有权调用 setExtensionPrompt 写入/清空宿主提示键，以及更新脱敏调试面板状态。
 *
 * 【时序与隔离闭环 (§3.2)】：
 * 1. 入口即重置：每次进入拦截器立即递增 genSeq、取消上一在途任务、将提示键同步清空为 ''。
 * 2. 三节点严格复核：
 *    ① 读取数据源完成后
 *    ② 发起辅助 API 网络请求前
 *    ③ 本地回表与预算计数完成后、写入宿主前（与 setExtensionPrompt 之间无任何 await）
 *    任何失效任务直接静默丢弃，严禁写入宿主、更新缓存或覆盖调试面板。
 * 3. 事件与组装后清理：
 *    - 禁用扩展、停止生成、切换聊天、切换角色时立即清空提示键并取消在途请求；
 *    - 提示词组装完成事件（非 dryRun）触发后立即释放提示键，杜绝后续 dry run 预览残留旧块。
 */

import { DEFAULT_TOTAL_TIMEOUT_MS } from './constants.js';
import {
  EXT_PROMPT_KEY,
  getActiveProfile,
  getConfig,
  getConfigVersion,
  getRetrievalConfigFingerprint,
  hashStringFNV1a,
  subscribeConfig,
} from './config.js';
import { getDataVersion, subscribeDataInvalidation } from './storage.js';
import {
  getHostContext,
  getHostPromptEnumsSync,
  getSessionIdentity,
  inspectAndExtractTurn,
  isExtensionDisabledInHost,
  isFollowMainQuietCallActive,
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
/** @type {number | null} */
let activeInjectedSeq = null;
let internalSubsBound = false;
let hostEventsBound = false;
/** @type {Array<() => void>} */
const lifecycleUnsubscribers = [];

/**
 * 内存级检索结果缓存 (§4.3)
 * 仅保存 summary + 有序 (sourceKey, version) 列表，绝不缓存最终拼装文本或临时短 ID。
 * @type {{
 *   cacheKey: string;
 *   status: 'ok' | 'empty';
 *   summary: string;
 *   ranked: ReadonlyArray<{ sourceKey: string; version: string }>;
 *   warnings: ReadonlyArray<string>;
 * } | null}
 */
let retrievalCache = null;

/**
 * 仅存内存的脱敏调试状态（随切聊自动清理标题与摘要预览，绝不落盘）
 * @type {{
 *   seq: number;
 *   status: 'idle' | 'ok' | 'cache_hit' | 'empty' | 'skipped' | 'budget_skipped' | 'aux_over_budget' | 'timeout' | 'error';
 *   reason: string;
 *   httpStatus: number | null;
 *   latencyMs: number;
 *   estimatedTokens: number;
 *   matchedTitles: ReadonlyArray<string>;
 *   summaryPreview: string;
 *   promptKeyActive: boolean;
 *   totalAuxRequests: number;
 *   recentLogs: ReadonlyArray<{
 *     seq: number;
 *     status: string;
 *     reason: string;
 *     httpStatus: number | null;
 *     latencyMs: number;
 *     timestamp: string;
 *   }>;
 * }}
 */
let memoryDebugState = createInitialDebugState();

/** @type {Set<(state: typeof memoryDebugState) => void>} */
const debugListeners = new Set();

function createInitialDebugState() {
  return {
    seq: 0,
    status: /** @type {'idle'} */ ('idle'),
    reason: 'ready',
    httpStatus: null,
    finishReason: null,
    rawPreview: '',
    provider: '',
    model: '',
    attemptInfo: '',
    latencyMs: 0,
    elapsedMs: 0,
    estimatedTokens: 0,
    skippedRestrictedCount: 0,
    matchedTitles: Object.freeze([]),
    summaryPreview: '',
    promptKeyActive: false,
    totalAuxRequests: 0,
    recentLogs: Object.freeze([]),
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
 * 唯一宿主提示词写入出口（同步执行，强制 IN_CHAT、显式 role、scan = false）
 * @param {string} value
 * @param {number} [depth]
 * @param {'system' | 'user'} [roleName]
 */
function writeHostExtensionPromptSync(value, depth = 1, roleName = 'system') {
  const ctx = getHostContext();
  if (!ctx || typeof ctx.setExtensionPrompt !== 'function') {
    return;
  }
  const { types, roles } = getHostPromptEnumsSync();
  const safeValue = typeof value === 'string' ? value : '';
  const safeDepth = Number.isFinite(Number(depth)) ? Math.max(0, Math.round(Number(depth))) : 1;
  const roleEnum = roleName === 'user' ? roles.USER : roles.SYSTEM;

  try {
    // scan 强制设为 false，防止注入块二次触发宿主原生世界书扫描
    ctx.setExtensionPrompt(EXT_PROMPT_KEY, safeValue, types.IN_CHAT, safeDepth, false, roleEnum);
  } catch {
    // 宿主异常兜底，不阻断主模型生成
  }

  const isActive = safeValue.length > 0;
  if (memoryDebugState.promptKeyActive !== isActive) {
    memoryDebugState = {
      ...memoryDebugState,
      promptKeyActive: isActive,
    };
    notifyDebugListeners();
  }
}

/**
 * 记录一条完全脱敏的运行状态（严禁传入 API Key、私钥或用户聊天正文）
 * @param {{
 *   seq: number;
 *   status: typeof memoryDebugState.status;
 *   reason: string;
 *   httpStatus?: number | null;
 *   finishReason?: string | null;
 *   rawPreview?: string;
 *   provider?: string;
 *   model?: string;
 *   attemptInfo?: string;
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
  const rawPreview = typeof update.rawPreview === 'string' ? update.rawPreview : '';
  const provider = typeof update.provider === 'string' ? update.provider : '';
  const model = typeof update.model === 'string' ? update.model : '';
  const attemptInfo = typeof update.attemptInfo === 'string' ? update.attemptInfo : '';
  const elapsedMs = Math.max(0, Math.round(update.latencyMs));

  const logEntry = Object.freeze({
    seq: update.seq,
    status: update.status,
    reason: update.reason,
    httpStatus: update.httpStatus ?? null,
    finishReason,
    rawPreview,
    provider,
    model,
    attemptInfo,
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
    rawPreview,
    provider,
    model,
    attemptInfo,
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
 * 记录「测试连接失败」的脱敏诊断摘要（v1.5 §2.6 #3，严禁包含任何密钥或聊天正文）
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
    rawPreview: diag?.rawPreview ?? '',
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
 * 取消当前在途任务（不改动调试面板已展示的新会话内容）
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
 * 外部生命周期事件触发的立即失效与清键（切聊 / 切角色 / 停止生成 / 禁用扩展）
 * @param {string} reason
 * @param {{ clearPreview?: boolean; clearCache?: boolean }} [opts]
 */
export function invalidateAllInFlightAndClearKey(reason, opts = {}) {
  currentGenSeq += 1;
  activeInjectedSeq = null;
  cancelActiveInFlightTask(reason);
  writeHostExtensionPromptSync('');

  if (opts.clearCache) {
    retrievalCache = null;
  }
  if (opts.clearPreview) {
    // 切换会话/角色时清理内存中的标题与浓缩摘要预览 (§4.2)
    memoryDebugState = {
      ...memoryDebugState,
      matchedTitles: Object.freeze([]),
      summaryPreview: '',
      rawPreview: '',
      finishReason: null,
      attemptInfo: '',
      estimatedTokens: 0,
      promptKeyActive: false,
    };
    notifyDebugListeners();
  }
}

/**
 * 宿主完成本次真实生成的提示词组装后，立即释放本扩展专用提示键 (§3.2.3)
 * 防止后续不执行拦截器的 dry run（如 Prompt Manager / 请求预览）误带上一轮残留块。
 * @param {string} _triggerEvent
 */
export function releaseConsumedPromptKey(_triggerEvent) {
  activeInjectedSeq = null;
  writeHostExtensionPromptSync('');
}

/**
 * @typedef {Object} ExecutionGuard
 * @property {number} seq
 * @property {string} chatId
 * @property {string} characterKey
 * @property {string} turnKey
 * @property {'normal' | 'swipe' | 'regenerate'} normalizedType
 * @property {number} configVersion
 * @property {number} dataVersion
 * @property {number} deadlineMs
 * @property {AbortController} controller
 */

/**
 * 多点状态复核核心断言 (§3.2.2)
 * 同时核对：genSeq、总开关、宿主启用状态、会话 ID、角色标识、当前轮次、数据与配置版本、取消状态及截止时间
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

  if (!verifyLiveTurnStillCurrent(ctx, guard.turnKey, guard.normalizedType)) {
    return false;
  }

  return true;
}

/**
 * 计算 §4.3 检索结果缓存唯一键
 * @param {{
 *   chatId: string;
 *   characterKey: string;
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
    turnKey: input.turnKey,
    recentMessages: input.retrievalContext.recentMessages,
    latestInput: input.retrievalContext.latestInput,
    candidates: input.candidateFingerprint,
    cfg: input.retrievalConfigFingerprint,
  });
  return hashStringFNV1a(raw);
}

// 初始化策略实例表
const strategyB = createFuzzySearchStrategyB();
const strategyC = createVectorHybridStrategyC();

/**
 * 根据策略标识创建本轮绑定了检查点 ② 的策略执行器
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
      // 【检查点 ②】：真正发起辅助 API 网络请求前再次复核全部状态！失效则 0 请求直接终止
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
    // 配置变更监听：总开关关闭时立即取消在途请求并清空提示键
    const unsubCfg = subscribeConfig((cfg, meta) => {
      if (!cfg.enabled) {
        invalidateAllInFlightAndClearKey('extension_disabled', { clearPreview: false });
      } else if (meta.reason === 'api_key_cleared') {
        retrievalCache = null;
      }
    });
    lifecycleUnsubscribers.push(unsubCfg);

    // 数据源变更监听：清空检索缓存并通知预留的策略 B/C 失效对应索引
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
      // dryRun 不消费、不运行拦截器；仅在真实生成组装完成后立即释放提示键
      if (payload && payload.dryRun === true) {
        return;
      }
      releaseConsumedPromptKey('chat_completion_prompt_ready');
    };

    const onTextPromptReady = (/** @type {any} */ payload) => {
      if (payload && payload.dryRun === true) {
        return;
      }
      releaseConsumedPromptKey('generate_after_combine_prompts');
    };

    const onGenerationEnded = () => {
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
  // 若正处于本扩展「跟随主 API」透传调用 generateQuietPrompt 的内部上下文，立即放行，绝不破坏当前主生成任务！
  if (isFollowMainQuietCallActive()) {
    return;
  }

  // 确保宿主事件钩子已绑定（兼容延迟就绪场景）
  bindFlowLifecycleHandlers();

  const startedAt = performance.now();

  // ================= 1. 入口即重置 (§3.2.1) =================
  const mySeq = ++currentGenSeq;
  activeInjectedSeq = null;
  cancelActiveInFlightTask('superseded_by_new_interceptor_call');
  writeHostExtensionPromptSync('');

  const ctx = getHostContext();
  if (!ctx || isExtensionDisabledInHost(ctx)) {
    return;
  }

  const configSnapshot = JSON.parse(JSON.stringify(getConfig(getHostContext)));
  if (!configSnapshot.enabled) {
    commitSanitizedDebugStateSync({
      seq: mySeq,
      status: 'skipped',
      reason: 'extension_disabled',
      latencyMs: performance.now() - startedAt,
    });
    return;
  }

  const configVerAtStart = getConfigVersion();
  const dataVerAtStart = getDataVersion();
  const sessionAtStart = getSessionIdentity(ctx);

  // ================= 2. 生成类型、工具续轮与本轮干净上下文提取 (§3.1 & §4.2) =================
  const turnCheck = inspectAndExtractTurn(
    rawChat,
    type,
    ctx,
    configSnapshot.retrieval?.historyFloors ?? 3,
  );

  if (!turnCheck.allowed) {
    // 工具续轮、quiet/continue/impersonate、群聊或无法确认干净用户输入时：0 请求、0 注入
    if (mySeq === currentGenSeq) {
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'skipped',
        reason: turnCheck.reason,
        latencyMs: performance.now() - startedAt,
      });
    }
    return;
  }

  // ================= 3. 构建独立取消控制器与总等待上限竞争 (v1.5 默认 20000ms) =================
  const timeoutMs = Math.max(
    2000,
    Number(
      configSnapshot.advanced?.totalTimeoutMs ??
        configSnapshot.api?.totalTimeoutMs ??
        (Number(configSnapshot.api?.timeoutSec) ? Number(configSnapshot.api.timeoutSec) * 1000 : DEFAULT_TOTAL_TIMEOUT_MS),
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

  const deadlinePromise = new Promise((resolve) => {
    const remaining = Math.max(0, deadlineMs - performance.now());
    deadlineTimer = setTimeout(() => {
      if (settled) {
        resolve(undefined);
        return;
      }
      // 判断到期瞬间该任务是否因“超时本身”结束（而非早已被切聊/停止/禁用推翻）
      const wasStillCurrentTurn = isExecutionGuardValid(guard, {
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
        writeHostExtensionPromptSync('');
        commitSanitizedDebugStateSync({
          seq: mySeq,
          status: 'timeout',
          reason: 'deadline_exceeded',
          httpStatus: lastHttpStatus,
          finishReason: lastDiagnostics?.finishReason ?? null,
          rawPreview: lastDiagnostics?.rawPreview ?? '',
          provider: lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
          model: lastDiagnostics?.model ?? '',
          attemptInfo: lastDiagnostics?.attemptInfo ?? '',
          latencyMs: performance.now() - startedAt,
        });
      }
      resolve(undefined);
    }, remaining);
  });

  const pipelinePromise = (async () => {
    // 阶段 A：读取并过滤候选数据源
    const sourceRes = await loadCandidateEntries(
      configSnapshot,
      { normalizedType: turnCheck.normalizedType, ctx },
      { signal: controller.signal },
    );

    // 【检查点 ①】：读取数据源完成后复核状态 (§3.2.2)
    if (settled || !isExecutionGuardValid(guard)) {
      return;
    }

    if (!sourceRes.ok) {
      settled = true;
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'skipped',
        reason: sourceRes.reason || 'source_unavailable',
        latencyMs: performance.now() - startedAt,
      });
      return;
    }

    const entries = sourceRes.entries;
    const skippedRestrictedCount = sourceRes.skippedRestrictedCount ?? 0;
    if (entries.length === 0) {
      settled = true;
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'empty',
        reason: 'no_candidate_entries',
        skippedRestrictedCount,
        latencyMs: performance.now() - startedAt,
      });
      return;
    }

    // 阶段 B：计算同轮检索缓存键并检查 Swipe / Regenerate 可复用性 (§4.3)
    const candidateFingerprint = computeCandidateManifestFingerprint(entries);
    const retrievalConfigFingerprint = getRetrievalConfigFingerprint(configSnapshot);
    const cacheKey = buildRetrievalCacheKey({
      chatId: guard.chatId,
      characterKey: guard.characterKey,
      turnKey: guard.turnKey,
      retrievalContext: turnCheck.retrievalContext,
      candidateFingerprint,
      retrievalConfigFingerprint,
    });

    const canReuseCache =
      Boolean(configSnapshot.reuseOnSwipe) &&
      (turnCheck.normalizedType === 'swipe' || turnCheck.normalizedType === 'regenerate') &&
      retrievalCache !== null &&
      retrievalCache.cacheKey === cacheKey;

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

      const activeProfile = getActiveProfile(configSnapshot);
      const auxContextLimit = Number(configSnapshot.advanced?.auxContextLimit ?? configSnapshot.api?.auxContextLimit) || 0;
      const auxOutputReserve = Number(activeProfile.maxOutputTokens || configSnapshot.api?.auxOutputReserve) || 0;
      const auxTokenBudget = Math.max(0, auxContextLimit - auxOutputReserve);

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
        }),
        Object.freeze({
          signal: controller.signal,
          deadlineMs,
          auxTokenBudget,
        }),
      );

      // 网络返回后立即检查任务是否已被切聊/停止/禁用/超时废止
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
          rawPreview: diag?.rawPreview ?? '',
          provider: diag?.provider ?? configSnapshot.activeProvider ?? '',
          model: diag?.model ?? '',
          attemptInfo: diag?.attemptInfo ?? '',
          skippedRestrictedCount,
          latencyMs: performance.now() - startedAt,
        });
        return;
      }

      resolvedStatus = strategyResult.status;
      resolvedSummary = strategyResult.status === 'ok' ? strategyResult.summary : '';
      resolvedRanked = strategyResult.status === 'ok' ? strategyResult.ranked : Object.freeze([]);

      // 写入内存检索结果缓存（仅存 summary + 有序 (sourceKey, version) 列表）
      retrievalCache = {
        cacheKey,
        status: resolvedStatus,
        summary: resolvedSummary,
        ranked: resolvedRanked,
        warnings: strategyResult.warnings ?? Object.freeze([]),
      };
    }

    // 阶段 C：本地回表与主注入 Token 预算裁剪（同步纯函数）
    const built =
      resolvedStatus === 'empty'
        ? {
            status: /** @type {'empty'} */ ('empty'),
            prompt: '',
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
          });

    // 【检查点 ③】：本地回表与预算计数完成后、写入宿主前最终复核！
    // 此检查与 writeHostExtensionPromptSync 之间绝无任何 await！
    if (settled || !isExecutionGuardValid(guard)) {
      return;
    }
    settled = true;

    if (built.status === 'ok' && built.prompt) {
      writeHostExtensionPromptSync(
        built.prompt,
        configSnapshot.retrieval?.injectDepth ?? 1,
        configSnapshot.retrieval?.injectRole === 'user' ? 'user' : 'system',
      );
      activeInjectedSeq = mySeq;

      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'ok',
        reason: fromCache ? 'reused_same_turn_cache' : 'retrieved_and_injected',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        rawPreview: '',
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
        latencyMs: performance.now() - startedAt,
        estimatedTokens: built.estimatedTokens,
        skippedRestrictedCount,
        matchedTitles: built.includedTitles,
        summaryPreview: built.summaryIncluded ? resolvedSummary : '',
      });
    } else if (built.status === 'budget_skipped') {
      writeHostExtensionPromptSync('');
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'budget_skipped',
        reason: fromCache ? 'budget_skipped_on_cached_result' : 'main_inject_over_budget',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
        skippedRestrictedCount,
        latencyMs: performance.now() - startedAt,
      });
    } else {
      // empty: 无有效内容时不注入任何标签 (§4.6)
      writeHostExtensionPromptSync('');
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: fromCache ? 'cache_hit' : 'empty',
        reason: fromCache ? 'reused_empty_cache' : 'no_relevant_entries',
        httpStatus: fromCache ? null : lastHttpStatus,
        finishReason: fromCache ? null : lastDiagnostics?.finishReason ?? null,
        rawPreview: fromCache ? '' : lastDiagnostics?.rawPreview ?? '',
        provider: fromCache ? '' : lastDiagnostics?.provider ?? configSnapshot.activeProvider ?? '',
        model: fromCache ? '' : lastDiagnostics?.model ?? '',
        attemptInfo: fromCache ? 'cache_reuse' : lastDiagnostics?.attemptInfo ?? '',
        skippedRestrictedCount,
        latencyMs: performance.now() - startedAt,
      });
    }
  })();

  try {
    await Promise.race([pipelinePromise, deadlinePromise]);
  } catch {
    // 静默容错兜底：任何未预期异常绝不向外抛出阻断主模型生成
    if (!settled && isExecutionGuardValid(guard, { ignoreAbort: true })) {
      settled = true;
      writeHostExtensionPromptSync('');
      commitSanitizedDebugStateSync({
        seq: mySeq,
        status: 'error',
        reason: 'internal_pipeline_exception',
        httpStatus: lastHttpStatus,
        latencyMs: performance.now() - startedAt,
      });
    }
  } finally {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
  }
}
