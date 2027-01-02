// @ts-check
/**
 * ST-SmartRetriever v2.0 Batch 1A 前尘记忆底座与手动区间纪要管理器 (memoryManager.js)
 *
 * 严格模块边界：
 * - 负责记忆空间唯一身份 (spaceId)、专属世界书隔离、安全落盘与独立持久化核验、
 *   仅重试同步与 TT 补写对账、非连续已确认区间与连续水位、手改优先、用户停用与来源撤销隔离
 * - 严禁直接操作前台扩展提示键 (setExtensionPrompt)，仅向 dataSources / flowController / UI 提供干净数据与控制接口
 * - 严守日志与安全红线，全链路严格脱敏，严禁泄露 API Key / 私钥 / 私密聊天正文
 */

import {
  getActiveProfile,
  getConfig,
  hasValidAuxiliaryCredentials,
  hashStringFNV1a,
  resolveEffectiveWorldbooks,
} from './config.js';
import {
  extractCleanVisibleText,
  getHostContext,
  getMemorySpaceIdentityContext,
  hasToolMarkers,
  inspectHostWorldbookBindingsSync,
  isAssistantMessage,
  isExtensionDisabledInHost,
  isHiddenOrSystemMessage,
  isUserMessage,
  readHostLorebook,
} from './hostAdapter.js';
import { requestAuxiliarySelection } from './apiClient.js';
import {
  ERROR_RAW_SNIPPET_MAX_CHARS,
  extractMemorySummaryPayload,
  extractThoughtAndJson,
  sanitizeDiagnosticText,
} from './parser.js';
import {
  bumpDataVersion,
  deleteMemoryBookRecord,
  deleteMemoryBookRecordWithTombstone,
  deleteMemoryRecord,
  listMemoryBookBackupSnapshots,
  listMemoryBookRecords,
  loadMemoryBookRecord,
  loadMarkdownDocument,
  loadMemoryRecord,
  runSerialDocTask,
  saveMemoryBookRecord,
} from './storage.js';
import {
  buildCharacterProposal,
  buildFactionProposal,
  buildQuestProposal,
  getQuestEvidenceLabel,
  getQuestStatusLabel,
} from './memoryEntities.js';
import {
  formatLiveStateForPrompt,
  loadLiveStateForSpace,
  markArchiveRecordsMergedIntoAm,
  normalizeLiveStateRecord,
  reconcileLiveStateWithVisibleFloors,
  removeFinishedQuestsFromLiveState,
  restoreLiveStateRecordFromAnchorPayload,
  saveLiveStateForSpace,
  serializeLiveStateAnchorPayload,
  setLiveStateFactDisabled,
} from './liveStateManager.js';
import { recordExtractionCallSnapshot } from './debugInspector.js';
import {
  PROMPT_SUITE_META,
  assemblePromptMessages,
  getDefaultSummaryBlocks,
} from './promptAssembler.js';

export const MEMORY_BOOK_PREFIX = 'SR-Mem-';
export const MEMORY_META_ENTRY_COMMENT = '__SR_MEM_META__';
export const MEMORY_STATE_ANCHOR_COMMENT = '[SR-前尘状态锚点]';
export const MEMORY_META_SCHEMA_VERSION = 1;

const SPACE_RECORD_PREFIX = 'space_';

export const SUMMARY_PROMPT_PLACEHOLDERS = PROMPT_SUITE_META.summary.placeholders;

export const DEFAULT_SUMMARY_SYSTEM_PROMPT_TEMPLATE = getDefaultSummaryBlocks()
  .filter((b) => b.role === 'system')
  .map((b) => b.content)
  .join('\n\n');

/**
 * 构建前尘提炼与实体卡联动提示词的语义变量字典（供 M1 分段装配器替换）
 * @param {boolean} enableFactionCards
 * @param {Record<string, any>} [cfg]
 * @param {{
 *   currentDateTime?: string;
 *   targetRangeMeta?: string;
 *   currentArchive?: string;
 *   shelvedQuests?: string;
 *   unmergedArchiveRecords?: string;
 *   cleanMessages?: string;
 * }} [runtimeVars]
 * @returns {Record<string, string>}
 */
function buildSummaryPromptVars(enableFactionCards, cfg = {}, runtimeVars = {}) {
  const maxMain = Math.max(1, Math.min(20, Math.floor(Number(cfg?.memoryConfig?.questMaxMain ?? 3) || 3)));
  const rawMaxSide = cfg?.memoryConfig?.questMaxSide;
  const maxSide = Number.isFinite(Number(rawMaxSide))
    ? Math.max(0, Math.min(50, Math.floor(Number(rawMaxSide))))
    : 6;
  const questSideLimitRule =
    maxSide === 0
      ? '活跃支线数量不限制，但仍应合并同类琐碎项'
      : `活跃支线软上限 ${maxSide} 条（超限时优先合并相近支线或将长期无进展的转入 action:"shelve" 搁置）`;

  const factionRule = enableFactionCards
    ? [
        '4. 势力与局势卡（factions，允许空数组 []）：',
        '   - 一势力一卡；若更新已有势力，在 entity_id 填入已有 entityId。',
        '   - 标准 5 字段：name（势力名）、domain（管辖领域/业务范围）、core_figures（核心人物）、stance（对主角立场）、recent_moves（最新动向）、key_events（关键事件）。',
      ].join('\n')
    : '';
  const charSchema =
    '{"entity_id":"","name":"规范姓名","aliases":[],"source_origin":"new_npc","gender":"","age":"","identity":"","appearance":"","intro":"","relationship":"","location":"","recent_status":"","key_experiences":[],"tone":"","quotes":[]}';
  const questSchema =
    '{"entity_id":"","code":"","type":"side","action":"update","name":"任务名称","description":"","nature":"","deadline":"长期","status":"进行中","progress":"","evidence_level":"计划"}';
  const schemaJson = enableFactionCards
    ? `{"title":"","time_span":"起止剧情时间","overview":"10-20字极简概括","summary":"客观完整的阶段剧情详述（仅总结不评价，非空）","tags":["关键词1"],"characters":[${charSchema}],"quests":[${questSchema}],"factions":[{"entity_id":"","name":"势力名","aliases":[],"domain":"","core_figures":"","stance":"","recent_moves":"","key_events":""}]}`
    : `{"title":"","time_span":"起止剧情时间","overview":"10-20字极简概括","summary":"客观完整的阶段剧情详述（仅总结不评价，非空）","tags":["关键词1"],"characters":[${charSchema}],"quests":[${questSchema}]}`;

  return {
    questMaxMain: String(maxMain),
    questMaxSide: maxSide === 0 ? '不限' : String(maxSide),
    questSideLimitRule,
    currentDateTime: String(runtimeVars?.currentDateTime || ''),
    factionRule,
    schemaJson,
    targetRangeMeta: String(runtimeVars?.targetRangeMeta || ''),
    currentArchive: String(runtimeVars?.currentArchive || ''),
    shelvedQuests: String(runtimeVars?.shelvedQuests || ''),
    unmergedArchiveRecords: String(runtimeVars?.unmergedArchiveRecords || ''),
    cleanMessages: String(runtimeVars?.cleanMessages || ''),
  };
}

/**
 * 构建手动/自动区间纪要联合提炼提示词（v2.0.12 M1/M4：由模块化分段装配器组装并渲染语义占位符）
 * @param {boolean} enableFactionCards
 * @param {Record<string, any>} [cfg]
 * @param {{ currentDateTime?: string }} [runtimeVars]
 * @returns {string}
 */
export function buildManualSummarySystemPrompt(enableFactionCards, cfg = {}, runtimeVars = {}) {
  const assembled = assemblePromptMessages(
    'summary',
    cfg,
    buildSummaryPromptVars(enableFactionCards, cfg, runtimeVars),
    { requiredContextToken: '' },
  );
  return assembled.systemPrompt;
}

/**
 * @typedef {'user_disabled' | 'source_invalidated' | 'archived' | ''} MemoryDisableReason
 */

/**
 * @typedef {Object} FloorSnapshotItem
 * @property {number} floor
 * @property {'user' | 'assistant'} role
 * @property {number} swipeId
 * @property {string} textHash
 */

/**
 * @typedef {Object} MemoryEntitySnapshot
 * @property {string} batchId
 * @property {number} startFloor
 * @property {number} endFloor
 * @property {string} sourceFingerprint
 * @property {FloorSnapshotItem[]} sourceFloorsSnapshot
 * @property {number} revision
 * @property {string} title
 * @property {string} content
 * @property {string[]} tags
 * @property {string} name
 * @property {string[]} aliases
 * @property {'lorebook' | 'new_npc'} [sourceOrigin]
 * @property {'active' | 'completed' | 'failed'} [questStatus]
 * @property {'plan' | 'hearsay' | 'speculation' | 'committed' | 'completed'} [evidenceLevel]
 * @property {Record<string, any>} fields
 * @property {string} contentHash
 * @property {boolean} userEdited
 * @property {string} savedAt
 */

/**
 * @typedef {Object} MemoryEntityRecord
 * @property {string} entryId
 * @property {string} entityId
 * @property {'character' | 'quest'} kind
 * @property {number} uid
 * @property {string} title
 * @property {string} content
 * @property {string[]} tags
 * @property {string} name
 * @property {string[]} aliases
 * @property {'lorebook' | 'new_npc'} [sourceOrigin]
 * @property {'active' | 'completed' | 'failed'} [questStatus]
 * @property {'plan' | 'hearsay' | 'speculation' | 'committed' | 'completed'} [evidenceLevel]
 * @property {Record<string, any>} fields
 * @property {boolean} [hasUnverifiedQuotes]
 * @property {string} createdBatchId
 * @property {string} lastBatchId
 * @property {number} lastEndFloor
 * @property {number} revision
 * @property {string} contentHash
 * @property {string} lastPluginContentHash
 * @property {'confirmed' | 'pending_commit' | 'sync_failed' | 'deferred_foreground_busy' | 'source_invalidated'} status
 * @property {MemoryDisableReason} disableReason
 * @property {boolean} userEdited
 * @property {boolean} manualConflict
 * @property {MemoryEntitySnapshot[]} snapshots
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Object} MemorySummaryRecord
 * @property {string} entryId
 * @property {string} batchId
 * @property {number} uid
 * @property {'summary'} kind
 * @property {string} title
 * @property {string} content
 * @property {string[]} tags
 * @property {number} startFloor
 * @property {number} endFloor
 * @property {number} revision
 * @property {string} contentHash
 * @property {string} lastPluginContentHash
 * @property {string} sourceFingerprint
 * @property {FloorSnapshotItem[]} sourceFloorsSnapshot
 * @property {'confirmed' | 'pending_commit' | 'sync_failed' | 'deferred_foreground_busy' | 'source_invalidated'} status
 * @property {MemoryDisableReason} disableReason
 * @property {boolean} userEdited
 * @property {boolean} manualConflict
 * @property {boolean} noNewFacts
 * @property {Array<Record<string, any>>} [entityProposals]
 * @property {Array<Record<string, any>>} [batchEntities]
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Object} MemorySpaceState
 * @property {number} schemaVersion
 * @property {string} spaceId
 * @property {string} spaceShortCode
 * @property {string} accountScopeKey
 * @property {string} charScopeKey
 * @property {string} charDisplayShort
 * @property {string} fullChatId
 * @property {string} branchId
 * @property {string} bookName
 * @property {'bound' | 'needs_confirm'} bindingStatus
 * @property {string} bindingConflictReason
 * @property {Array<[number, number]>} confirmedRanges
 * @property {number} lastSummarizedFloor
 * @property {number} nextUid
 * @property {number} nextSeq
 * @property {MemorySummaryRecord[]} entries
 * @property {MemoryEntityRecord[]} entities
 * @property {MemorySummaryRecord | null} pendingBatch
 * @property {string} updatedAt
 */

/** @type {Map<string, MemorySpaceState>} */
const memorySpaceCache = new Map();

/** @type {Map<string, number>} 记录每个 spaceId 的删书世代号，用于令排队中的旧提案失效 */
const deletedSpaceGenerations = new Map();

/** @type {Set<string>} */
const runtimeKnownMemoryBooks = new Set();

/** @type {Set<(spaceId: string) => void>} */
const memoryStateListeners = new Set();

/**
 * @typedef {Object} MemoryConsolidationLifecycleEvent
 * @property {'start' | 'success' | 'skipped' | 'error'} phase
 * @property {string} triggerSource
 * @property {string} reason
 * @property {[number, number]} [targetRange]
 * @property {number} elapsedMs
 * @property {any} [diagnostics]
 */

/** @type {Set<(ev: MemoryConsolidationLifecycleEvent) => void>} */
const memoryConsolidationObservers = new Set();

/**
 * 注册低频前尘记忆整理生命周期观测器（供脱敏时序日志与顶部非阻断进度浮条订阅 v2.0.1 §1.2.2 & §2.3）
 * @param {(ev: MemoryConsolidationLifecycleEvent) => void} observer
 * @returns {() => void}
 */
export function registerMemoryConsolidationObserver(observer) {
  if (typeof observer === 'function') {
    memoryConsolidationObservers.add(observer);
  }
  return () => memoryConsolidationObservers.delete(observer);
}

/**
 * @param {MemoryConsolidationLifecycleEvent} ev
 */
function emitMemoryConsolidationLifecycle(ev) {
  for (const fn of memoryConsolidationObservers) {
    try {
      fn(ev);
    } catch {
      // 隔离单个观测器异常
    }
  }
}

/** @type {() => boolean} */
let foregroundBusyChecker = () => false;

/**
 * 注册前台繁忙检测回调（由 flowController 注入，实现前台优先延后后台写入，且不反向依赖 flowController）
 * @param {() => boolean} checker
 */
export function registerForegroundBusyChecker(checker) {
  foregroundBusyChecker = typeof checker === 'function' ? checker : () => false;
}

/**
 * 订阅前尘记忆空间状态变更（供设置面板实时刷新）
 * @param {(spaceId: string) => void} listener
 * @returns {() => void}
 */
export function subscribeMemoryState(listener) {
  memoryStateListeners.add(listener);
  return () => memoryStateListeners.delete(listener);
}

/**
 * @param {string} spaceId
 */
function notifyMemoryStateListeners(spaceId) {
  for (const fn of memoryStateListeners) {
    try {
      fn(spaceId);
    } catch {
      // 隔离单个 UI 监听异常
    }
  }
}

/**
 * 清理内存缓存（用于切账号或离线测试重载模拟）
 */
export function clearMemorySpaceRuntimeCache() {
  memorySpaceCache.clear();
  runtimeKnownMemoryBooks.clear();
}

/**
 * 基于完整身份四元组计算不可变稳定 spaceId（双盐 FNV-1a，彻底避免同名截断冲突，§2.1）
 * @param {{ accountScopeKey: string; charScopeKey: string; fullChatId: string; branchId: string }} identity
 * @returns {{ spaceId: string; shortCode: string }}
 */
export function computeDeterministicSpaceId(identity) {
  const canonical = [
    String(identity.accountScopeKey || '').trim(),
    String(identity.charScopeKey || '').trim(),
    String(identity.fullChatId || '').trim(),
    String(identity.branchId || '').trim(),
  ].join('\u0000');
  const h1 = hashStringFNV1a(`sr_mem_v2_a::${canonical}`).padStart(8, '0').slice(0, 8);
  const h2 = hashStringFNV1a(`sr_mem_v2_b::${canonical}`).padStart(8, '0').slice(0, 8);
  const spaceId = `sp_${h1}${h2}`;
  return { spaceId, shortCode: h1 };
}

/**
 * 面板与双频任务共享的即时归属检查。持久化记录的绑定状态仍需由调用方核对。
 * @param {any} ctx
 */
export function getActiveMemorySpaceId(ctx) {
  if (!ctx || isExtensionDisabledInHost(ctx)) return '';
  const cfg = getConfig(() => ctx);
  if (!cfg.enabled || !cfg.memoryConfig?.enabled) return '';
  const identity = getMemorySpaceIdentityContext(ctx);
  if (!identity.canBind || identity.isGroup) return '';
  const { spaceId } = computeDeterministicSpaceId(identity);
  return identity.chatMetaSpaceId && identity.chatMetaSpaceId !== spaceId ? '' : spaceId;
}

/**
 * 构建仅用于人类辨认的专属记忆世界书展示名（绝不承担归属身份）
 * @param {string} charDisplayShort
 * @param {string} shortCode
 * @param {number} [collisionSuffix]
 * @returns {string}
 */
export function buildMemoryBookDisplayName(charDisplayShort, shortCode, collisionSuffix = 0) {
  const safeChar = String(charDisplayShort || 'Chat')
    .replace(/[\r\n\t/\\:*?"<>|]+/g, '')
    .trim() || 'Chat';
  const base = `${MEMORY_BOOK_PREFIX}${safeChar}-${shortCode}`;
  return collisionSuffix > 0 ? `${base}-${collisionSuffix + 1}` : base;
}

/**
 * 从世界书数据中解析内部前尘归属元数据锚点（__SR_MEM_META__）
 * @param {any} bookData
 * @returns {Record<string, any> | null}
 */
export function parseMemoryBookMeta(bookData) {
  if (!bookData || typeof bookData !== 'object' || !bookData.entries || typeof bookData.entries !== 'object') {
    return null;
  }
  const entriesObj = bookData.entries;
  const values = Object.values(entriesObj);
  for (const item of values) {
    if (!item || typeof item !== 'object') continue;
    if (item.comment === MEMORY_META_ENTRY_COMMENT && typeof item.content === 'string') {
      try {
        const parsed = JSON.parse(item.content);
        if (parsed && typeof parsed === 'object' && parsed.srMemoryMeta === MEMORY_META_SCHEMA_VERSION) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 判断某本世界书是否为插件专属前尘记忆书（用于在普通外挂列表与实际候选加载处同步双处排除，§2.1）
 * - 支持书名前缀、配置登记表、运行时登记表以及内部 __SR_MEM_META__ 元数据（改名后仍可识别排除！）
 *
 * @param {string} bookName
 * @param {any} [bookData]
 * @param {Record<string, any>} [cfg]
 * @returns {boolean}
 */
export function isDedicatedMemoryBook(bookName, bookData = null, cfg = null) {
  const cleanName = typeof bookName === 'string' ? bookName.trim() : '';
  if (cleanName) {
    if (cleanName.startsWith(MEMORY_BOOK_PREFIX)) {
      return true;
    }
    if (runtimeKnownMemoryBooks.has(cleanName)) {
      return true;
    }
    if (cfg?.memoryConfig?.knownSpaceBooks && typeof cfg.memoryConfig.knownSpaceBooks[cleanName] === 'string') {
      return true;
    }
  }
  if (bookData && parseMemoryBookMeta(bookData)) {
    return true;
  }
  return false;
}

/**
 * 剥离可能残留在消息文本内的插件自身注入块（防止循环污染记忆提炼，V40）
 * @param {string} text
 * @returns {string}
 */
function stripPluginInjectedBlocks(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/<retrieved_context>[\s\S]*?<\/retrieved_context>/gi, '')
    .replace(/<!--\s*st-sr-triggers:[\s\S]*?-->/gi, '')
    .trim();
}

/**
 * 提取当前聊天中所有已完成且可见的授权楼层（1-indexed；一楼 = 一条有效可见消息，§2.3.1 & V40）
 * - 严格排除隐藏消息、系统消息、工具调用、推理块（<think> / extra.reasoning）、未授权附件与插件注入块
 * - 绝不跳过区间内有意义的短句（如“我答应”“钥匙给你”）
 *
 * @param {any} ctx
 * @returns {Array<{
 *   floor: number;
 *   rawIndex: number;
 *   role: 'user' | 'assistant';
 *   text: string;
 *   swipeId: number;
 *   textHash: string;
 * }>}
 */
export function getVisibleChatFloors(ctx = getHostContext()) {
  const chat = ctx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) {
    return [];
  }
  /** @type {Array<{ floor: number; rawIndex: number; role: 'user' | 'assistant'; text: string; swipeId: number; textHash: string }>} */
  const floors = [];
  for (let i = 0; i < chat.length; i += 1) {
    const msg = chat[i];
    if (!msg || typeof msg !== 'object') continue;
    if (isHiddenOrSystemMessage(msg)) continue;
    if (hasToolMarkers(msg)) continue;
    const isUser = isUserMessage(msg);
    const isAssistant = !isUser && isAssistantMessage(msg);
    if (!isUser && !isAssistant) continue;
    const cleanRaw = extractCleanVisibleText(msg, ctx);
    if (cleanRaw === null) continue;
    const cleanText = stripPluginInjectedBlocks(cleanRaw);
    if (!cleanText) continue;
    const swipeId = Number.isInteger(msg.swipe_id) ? Number(msg.swipe_id) : 0;
    const role = isUser ? 'user' : 'assistant';
    floors.push({
      floor: floors.length + 1,
      rawIndex: i,
      role,
      text: cleanText,
      swipeId,
      textHash: hashStringFNV1a(`${role}\u0000${swipeId}\u0000${cleanText}`),
    });
  }
  return floors;
}

/**
 * 计算指定楼层区间的来源指纹与逐楼层快照（用于删楼/编辑/Swipe/换分支即时撤销检测，V37）
 * @param {ReturnType<typeof getVisibleChatFloors>} visibleFloors
 * @param {number} startFloor
 * @param {number} endFloor
 * @returns {{ snapshot: FloorSnapshotItem[]; fingerprint: string }}
 */
export function computeFloorRangeSourceFingerprint(visibleFloors, startFloor, endFloor) {
  /** @type {FloorSnapshotItem[]} */
  const snapshot = [];
  for (const item of visibleFloors) {
    if (item.floor >= startFloor && item.floor <= endFloor) {
      snapshot.push({
        floor: item.floor,
        role: item.role,
        swipeId: item.swipeId,
        textHash: item.textHash,
      });
    }
  }
  const fingerprint = hashStringFNV1a(
    JSON.stringify({
      startFloor,
      endFloor,
      floors: snapshot.map((s) => `${s.floor}:${s.role}:${s.swipeId}:${s.textHash}`),
    }),
  );
  return { snapshot, fingerprint };
}

/**
 * 校验单条纪要批次的来源楼层在当前实时聊天中是否仍完全有效（未删楼、未编辑、未 Swipe、未切换分支）
 * @param {Pick<MemorySummaryRecord, 'startFloor' | 'endFloor' | 'sourceFloorsSnapshot' | 'sourceFingerprint'>} batch
 * @param {ReturnType<typeof getVisibleChatFloors>} liveVisibleFloors
 * @returns {{ valid: boolean; reason: string }}
 */
export function verifyBatchSourceIntegrity(batch, liveVisibleFloors) {
  if (!batch || !Array.isArray(batch.sourceFloorsSnapshot) || batch.sourceFloorsSnapshot.length === 0) {
    return { valid: false, reason: 'missing_source_snapshot' };
  }
  const byFloor = new Map(liveVisibleFloors.map((f) => [f.floor, f]));
  for (const expected of batch.sourceFloorsSnapshot) {
    const live = byFloor.get(expected.floor);
    if (!live) {
      return { valid: false, reason: 'source_floor_deleted' };
    }
    if (live.role !== expected.role) {
      return { valid: false, reason: 'source_role_changed' };
    }
    if (live.swipeId !== expected.swipeId) {
      return { valid: false, reason: 'source_swiped' };
    }
    if (live.textHash !== expected.textHash) {
      return { valid: false, reason: 'source_text_edited' };
    }
  }
  const recomputed = computeFloorRangeSourceFingerprint(
    liveVisibleFloors,
    batch.startFloor,
    batch.endFloor,
  );
  if (batch.sourceFingerprint && recomputed.fingerprint !== batch.sourceFingerprint) {
    return { valid: false, reason: 'source_fingerprint_changed' };
  }
  return { valid: true, reason: 'ok' };
}

/**
 * 合并已确认楼层区间列表（自动排序并合并重叠/相邻区间，§2.2.2 & V35）
 * @param {ReadonlyArray<[number, number]>} ranges
 * @returns {Array<[number, number]>}
 */
export function mergeFloorRanges(ranges) {
  /** @type {Array<[number, number]>} */
  const clean = [];
  for (const r of ranges || []) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const s = Math.max(1, Math.floor(Number(r[0]) || 0));
    const e = Math.max(1, Math.floor(Number(r[1]) || 0));
    if (s <= e) {
      clean.push([s, e]);
    }
  }
  if (clean.length === 0) return [];
  clean.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  /** @type {Array<[number, number]>} */
  const merged = [clean[0]];
  for (let i = 1; i < clean.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = clean[i];
    if (curr[0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push([curr[0], curr[1]]);
    }
  }
  return merged;
}

/**
 * 从已确认区间集合中扣除一个失效区间（来源楼层变更撤销时使用）
 * @param {ReadonlyArray<[number, number]>} ranges
 * @param {number} removeStart
 * @param {number} removeEnd
 * @returns {Array<[number, number]>}
 */
export function subtractFloorRange(ranges, removeStart, removeEnd) {
  const merged = mergeFloorRanges(ranges);
  /** @type {Array<[number, number]>} */
  const out = [];
  for (const [s, e] of merged) {
    if (e < removeStart || s > removeEnd) {
      out.push([s, e]);
      continue;
    }
    if (s < removeStart) {
      out.push([s, removeStart - 1]);
    }
    if (e > removeEnd) {
      out.push([removeEnd + 1, e]);
    }
  }
  return mergeFloorRanges(out);
}

/**
 * 计算从授权起点（默认第 1 楼）起连续覆盖的末尾楼层水位 (lastSummarizedFloor, §2.2.2 & V35)
 * 例：[[21, 30]] -> 0；[[1, 10], [21, 30]] -> 10；[[1, 30]] -> 30
 *
 * @param {ReadonlyArray<[number, number]>} confirmedRanges
 * @param {number} [authStartFloor]
 * @returns {number}
 */
export function computeContinuousWatermark(confirmedRanges, authStartFloor = 1) {
  const merged = mergeFloorRanges(confirmedRanges);
  if (merged.length === 0) return 0;
  const start = Math.max(1, Math.floor(Number(authStartFloor) || 1));
  for (const [s, e] of merged) {
    if (s <= start && e >= start) {
      return e;
    }
    if (s > start) {
      break;
    }
  }
  return 0;
}

/**
 * 计算用户选定区间内尚未覆盖的空缺子区间（重叠选区默认只补空缺，§2.2.2 & V35）
 * @param {number} startFloor
 * @param {number} endFloor
 * @param {ReadonlyArray<[number, number]>} confirmedRanges
 * @returns {Array<[number, number]>}
 */
export function computeUncoveredSubRanges(startFloor, endFloor, confirmedRanges) {
  const s = Math.max(1, Math.floor(Number(startFloor) || 1));
  const e = Math.max(1, Math.floor(Number(endFloor) || 1));
  if (s > e) return [];
  let gaps = /** @type {Array<[number, number]>} */ ([[s, e]]);
  for (const [cs, ce] of mergeFloorRanges(confirmedRanges)) {
    gaps = subtractFloorRange(gaps, cs, ce);
    if (gaps.length === 0) break;
  }
  return gaps;
}

/**
 * 智能建议下一个未整理楼层区间（用于设置面板默认预填，§2.3.2）
 * @param {number} totalVisibleFloors
 * @param {ReadonlyArray<[number, number]>} confirmedRanges
 * @param {number} [chunkSize]
 * @returns {{ startFloor: number; endFloor: number } | null}
 */
export function suggestNextFloorRange(totalVisibleFloors, confirmedRanges, chunkSize = 10) {
  const total = Math.max(0, Math.floor(Number(totalVisibleFloors) || 0));
  if (total <= 0) return null;
  const gaps = computeUncoveredSubRanges(1, total, confirmedRanges);
  if (gaps.length === 0) return null;
  const [gStart, gEnd] = gaps[0];
  const step = Math.max(1, Math.floor(Number(chunkSize) || 10));
  return {
    startFloor: gStart,
    endFloor: Math.min(gEnd, gStart + step - 1),
  };
}

/**
 * 格式化已确认区间列表供 UI 展示（如 "1–10层, 21–30层"）
 * @param {ReadonlyArray<[number, number]>} ranges
 * @returns {string}
 */
export function formatConfirmedRangesLabel(ranges) {
  const merged = mergeFloorRanges(ranges);
  if (merged.length === 0) return '（尚无已确认区间）';
  return merged.map(([s, e]) => (s === e ? `${s}层` : `${s}–${e}层`)).join('、');
}

/**
 * 计算纪要内容哈希（用于手改检测与独立持久化核验）
 * @param {string} title
 * @param {string} content
 * @returns {string}
 */
function computeSummaryContentHash(title, content) {
  return hashStringFNV1a(`${String(title || '').trim()}\u0000${String(content || '').trim()}`);
}

/**
 * 根据当前空间有效 confirmed 条目重算 confirmedRanges 与 lastSummarizedFloor
 * @param {MemorySpaceState} space
 */
function recomputeSpaceRangesAndWatermark(space) {
  /** @type {Array<[number, number]>} */
  const activeRanges = [];
  for (const entry of space.entries) {
    if (entry.status !== 'confirmed') continue;
    if (entry.disableReason === 'source_invalidated') continue;
    // 注：用户主动禁用（user_disabled）或零新增核查批次仍视为该区间已核查，不会反复重提旧内容；
    // 来源变动失效（source_invalidated）才撤销区间覆盖。
    activeRanges.push([entry.startFloor, entry.endFloor]);
  }
  space.confirmedRanges = mergeFloorRanges(activeRanges);
  space.lastSummarizedFloor = computeContinuousWatermark(space.confirmedRanges, 1);
}

/**
 * 构造默认记忆空间对象
 * @param {ReturnType<typeof getMemorySpaceIdentityContext>} identity
 * @returns {MemorySpaceState}
 */
function createEmptySpaceState(identity) {
  const { spaceId, shortCode } = computeDeterministicSpaceId(identity);
  const now = new Date().toISOString();
  const hasMetaMismatch = Boolean(identity.chatMetaSpaceId && identity.chatMetaSpaceId !== spaceId);
  return {
    schemaVersion: MEMORY_META_SCHEMA_VERSION,
    spaceId,
    spaceShortCode: shortCode,
    accountScopeKey: identity.accountScopeKey,
    charScopeKey: identity.charScopeKey,
    charDisplayShort: identity.charDisplayShort,
    fullChatId: identity.fullChatId,
    branchId: identity.branchId,
    bookName: buildMemoryBookDisplayName(identity.charDisplayShort, shortCode, 0),
    bindingStatus: hasMetaMismatch ? 'needs_confirm' : 'bound',
    bindingConflictReason: hasMetaMismatch
      ? '检测到聊天元数据中的记忆空间标识与当前存档身份不一致（可能经改名/复制/导入），已暂停自动写入，请确认归属。'
      : '',
    confirmedRanges: [],
    lastSummarizedFloor: 0,
    nextUid: 1,
    nextSeq: 1,
    entries: [],
    entities: [],
    pendingBatch: null,
    updatedAt: now,
  };
}

/**
 * 轻量只读收集当前会话有效静态卷宗（外挂世界书 + 独立 Markdown 文档）标题与关键词，
 * 仅用于「卷宗已有 vs 新 NPC」来源判定与静态转抄防重（绝不修改原设世界书与文档）
 * @param {any} ctx
 * @param {Record<string, any>} cfg
 * @returns {Promise<Array<{ title: string; keys: string[]; content: string }>>}
 */
async function collectActiveStaticLoreIndexForMemory(ctx, cfg) {
  /** @type {Array<{ title: string; keys: string[]; content: string }>} */
  const items = [];
  try {
    const identity = getMemorySpaceIdentityContext(ctx);
    const resolvedBooks = resolveEffectiveWorldbooks(cfg, {
      accountScopeKey: identity.accountScopeKey,
      charScopeKey: identity.charScopeKey,
      isGroup: false,
    });
    const selectedBooks = resolvedBooks?.effectiveBooks || [];
    const hostBindings = inspectHostWorldbookBindingsSync(ctx);
    const candidateBooks = Array.from(
      new Set([...(selectedBooks || []), ...Array.from(hostBindings?.allSet || [])]),
    ).filter((b) => b && !isDedicatedMemoryBook(b, null, cfg));

    for (const bookName of candidateBooks.slice(0, 12)) {
      const bookData = await readHostLorebook(bookName);
      if (!bookData || typeof bookData !== 'object' || isDedicatedMemoryBook(bookName, bookData, cfg)) {
        continue;
      }
      const rawEntries = Array.isArray(bookData.entries)
        ? bookData.entries
        : bookData.entries && typeof bookData.entries === 'object'
          ? Object.values(bookData.entries)
          : [];
      for (const entry of rawEntries) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.disable === true || entry.disabled === true) continue;
        const title = typeof entry.comment === 'string' ? entry.comment.trim() : '';
        const keys = [
          ...(Array.isArray(entry.key) ? entry.key : []),
          ...(Array.isArray(entry.keysecondary) ? entry.keysecondary : []),
        ]
          .filter((k) => typeof k === 'string' && k.trim())
          .map((k) => k.trim());
        const content = typeof entry.content === 'string' ? entry.content.trim() : '';
        if (title || keys.length > 0) {
          items.push({ title, keys, content });
        }
      }
    }
  } catch {
    // 静态世界书读取失败时降级为空匹配，不影响纪要提炼
  }

  try {
    const mdMetas = Array.isArray(cfg?.dataSources?.markdownDocsMeta)
      ? cfg.dataSources.markdownDocsMeta
      : [];
    for (const meta of mdMetas) {
      if (!meta || meta.enabled !== true || meta.needsRebind === true) continue;
      if (meta.name) {
        items.push({ title: String(meta.name).trim(), keys: [], content: '' });
      }
      if (meta.docId) {
        const storedDoc = await loadMarkdownDocument(meta.docId, {
          accountHandle: meta.accountScopeKey || '',
        });
        const chunks = Array.isArray(storedDoc?.chunks) ? storedDoc.chunks : [];
        for (const ch of chunks) {
          if (ch && (ch.title || ch.content)) {
            items.push({
              title: typeof ch.title === 'string' ? ch.title.trim() : String(meta.name || ''),
              keys: [],
              content: typeof ch.content === 'string' ? ch.content.trim() : '',
            });
          }
        }
      }
    }
  } catch {
    // 忽略本地文档只读异常
  }

  return items;
}

/**
 * 从纪要/任务编码中解析最大序号，供旧档迁移时单调回推 nextAmIndex / nextMqIndex / nextSqIndex（R5 防废档）
 * @param {string} raw
 * @param {'AM' | 'MQ' | 'SQ'} prefix
 * @returns {number}
 */
function parseMemoryCodeNumber(raw, prefix) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (prefix === 'AM') {
    const m = s.match(/AM[_.-]?(\d+)/i);
    return m ? Number.parseInt(m[1], 10) || 0 : 0;
  }
  if (prefix === 'SQ') {
    const m = s.match(/SQ[_.-]?(\d+)/i);
    return m ? Number.parseInt(m[1], 10) || 0 : 0;
  }
  const romanMap = {
    'Ⅰ': 1, 'Ⅱ': 2, 'Ⅲ': 3, 'Ⅳ': 4, 'Ⅴ': 5, 'Ⅵ': 6, 'Ⅶ': 7, 'Ⅷ': 8, 'Ⅸ': 9, 'Ⅹ': 10,
    'Ⅺ': 11, 'Ⅻ': 12, I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10,
    XI: 11, XII: 12,
  };
  const m = s.match(/MQ[_.-]?([0-9]+|[IVXⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]+)/i);
  if (!m) return 0;
  const tok = m[1].toUpperCase();
  if (/^\d+$/.test(tok)) return Number.parseInt(tok, 10) || 0;
  return romanMap[m[1]] || romanMap[tok] || 0;
}

/**
 * 幂等归一化并向前迁移记忆书记录（R5 防废档护栏）：
 * - 只增不毁：补齐旧档（v2.0.7–v2.0.12）缺失字段与 schemaVersion，过滤坏数组项绝不抛 TypeError
 * - 未知字段透传：保留未来版本扩展属性，不粗暴丢弃
 * - 计数器单调不归零：从既有 AM / MQ / SQ / entries 自动推导最小安全序号
 * @param {any} raw
 * @param {ReturnType<typeof getMemorySpaceIdentityContext> | null} [identity]
 * @returns {MemorySpaceState}
 */
export function normalizeMemoryBookRecord(raw, identity = null) {
  const base = identity
    ? createEmptySpaceState(identity)
    : /** @type {MemorySpaceState} */ ({
        schemaVersion: MEMORY_META_SCHEMA_VERSION,
        spaceId: String(raw?.spaceId || '').trim(),
        spaceShortCode: String(raw?.spaceShortCode || '').trim(),
        accountScopeKey: String(raw?.accountScopeKey || '').trim(),
        charScopeKey: String(raw?.charScopeKey || '').trim(),
        charDisplayShort: String(raw?.charDisplayShort || '').trim(),
        fullChatId: String(raw?.fullChatId || '').trim(),
        branchId: String(raw?.branchId || '').trim(),
        bookName: String(raw?.bookName || '').trim(),
        bindingStatus: 'bound',
        bindingConflictReason: '',
        confirmedRanges: [],
        lastSummarizedFloor: 0,
        nextUid: 1,
        nextSeq: 1,
        entries: [],
        entities: [],
        pendingBatch: null,
        updatedAt: new Date().toISOString(),
      });

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }

  const entries = Array.isArray(raw.entries)
    ? raw.entries.filter((e) => e && typeof e === 'object' && !Array.isArray(e))
    : [];
  const entities = Array.isArray(raw.entities)
    ? raw.entities.filter((e) => e && typeof e === 'object' && !Array.isArray(e))
    : [];

  let maxAm = 0;
  let maxUid = 0;
  for (const e of entries) {
    maxAm = Math.max(maxAm, parseMemoryCodeNumber(e.amCode || e.title || '', 'AM'));
    maxUid = Math.max(maxUid, Math.floor(Number(e.uid) || 0));
  }
  let maxMq = 0;
  let maxSq = 0;
  for (const ent of entities) {
    maxUid = Math.max(maxUid, Math.floor(Number(ent.uid) || 0));
    if (ent.kind === 'quest') {
      const codeText = String(ent.questCode || ent.code || ent.name || ent.title || '');
      maxMq = Math.max(maxMq, parseMemoryCodeNumber(codeText, 'MQ'));
      maxSq = Math.max(maxSq, parseMemoryCodeNumber(codeText, 'SQ'));
    }
  }

  const parsedSchemaVer =
    Number.isInteger(Number(raw.schemaVersion)) && Number(raw.schemaVersion) >= 1
      ? Number(raw.schemaVersion)
      : MEMORY_META_SCHEMA_VERSION;

  /** @type {any} */
  const hydrated = {
    ...base,
    ...raw,
    schemaVersion: parsedSchemaVer,
    spaceId: String(raw.spaceId || base.spaceId || '').trim(),
    confirmedRanges: mergeFloorRanges(raw.confirmedRanges || []),
    entries,
    entities,
    pendingBatch: raw.pendingBatch && typeof raw.pendingBatch === 'object' && !Array.isArray(raw.pendingBatch)
      ? raw.pendingBatch
      : null,
    nextUid: Math.max(1, Math.floor(Number(raw.nextUid) || 1), maxUid + 1),
    nextSeq: Math.max(1, Math.floor(Number(raw.nextSeq) || 1), entries.length + 1),
    nextAmIndex: Math.max(1, Math.floor(Number(raw.nextAmIndex) || 1), maxAm + 1, entries.length + 1),
    nextMqIndex: Math.max(1, Math.floor(Number(raw.nextMqIndex) || 1), maxMq + 1),
    nextSqIndex: Math.max(1, Math.floor(Number(raw.nextSqIndex) || 1), maxSq + 1),
    updatedAt: String(raw.updatedAt || base.updatedAt),
  };
  return hydrated;
}

/**
 * 将记忆空间状态持久化到本机 storage.js（含 R5 结构完整性与单调计数器写保护）
 * @param {MemorySpaceState} space
 * @param {{ bumpVersion?: boolean; allowOverwriteReset?: boolean }} [opts]
 */
async function persistSpaceState(space, opts = {}) {
  if (!space || typeof space !== 'object' || !String(space.spaceId || '').trim()) {
    throw new Error('invalid_memory_space_payload');
  }
  if (!Array.isArray(space.entries) || !Array.isArray(space.entities)) {
    throw new Error('corrupted_memory_space_arrays');
  }
  const prevCached = memorySpaceCache.get(space.spaceId);
  const normalized = normalizeMemoryBookRecord(space);
  if (!opts.allowOverwriteReset && prevCached && prevCached !== space) {
    const prevAny = /** @type {any} */ (prevCached);
    const nextAny = /** @type {any} */ (normalized);
    nextAny.nextSeq = Math.max(Number(nextAny.nextSeq || 1), Number(prevAny.nextSeq || 1));
    nextAny.nextUid = Math.max(Number(nextAny.nextUid || 1), Number(prevAny.nextUid || 1));
    nextAny.nextAmIndex = Math.max(Number(nextAny.nextAmIndex || 1), Number(prevAny.nextAmIndex || 1));
    nextAny.nextMqIndex = Math.max(Number(nextAny.nextMqIndex || 1), Number(prevAny.nextMqIndex || 1));
    nextAny.nextSqIndex = Math.max(Number(nextAny.nextSqIndex || 1), Number(prevAny.nextSqIndex || 1));
  }
  Object.assign(space, normalized);
  space.updatedAt = new Date().toISOString();
  memorySpaceCache.set(space.spaceId, space);
  if (space.bookName) {
    runtimeKnownMemoryBooks.add(space.bookName);
  }
  // v2.0.3：前尘记忆书只写入插件独立 IndexedDB 记忆书库（写入后立即回读核验），绝不触碰宿主世界书
  await saveMemoryBookRecord(space.spaceId, space, {
    bumpVersion: opts.bumpVersion !== false,
  });
  notifyMemoryStateListeners(space.spaceId);
}

/**
 * 读取或初始化当前会话的唯一记忆空间状态（绝不覆写未知书、不主动写入宿主）
 * @param {any} [ctx]
 * @returns {Promise<MemorySpaceState | null>}
 */
export async function getOrLoadCurrentMemorySpace(ctx = getHostContext()) {
  const identity = getMemorySpaceIdentityContext(ctx);
  if (!identity.canBind) {
    return null;
  }
  const { spaceId } = computeDeterministicSpaceId(identity);
  const hasMetaMismatch = Boolean(identity.chatMetaSpaceId && identity.chatMetaSpaceId !== spaceId);
  const cached = memorySpaceCache.get(spaceId);
  if (cached) {
    if (!Array.isArray(cached.entities)) {
      cached.entities = [];
    }
    // 复核元数据是否新出现改名/复制/导入冲突（实时身份冲突始终优先于缓存/持久化状态）
    if (hasMetaMismatch) {
      cached.bindingStatus = 'needs_confirm';
      cached.bindingConflictReason =
        '检测到聊天元数据中的记忆空间标识与当前存档身份不一致，已暂停读写，请确认归属。';
    }
    return cached;
  }

  const tombstoneKey = `__meta_tombstone__:${spaceId}`;
  let stored = null;
  try {
    stored = await loadMemoryBookRecord(spaceId);
  } catch {
    stored = null;
  }
  if (!stored) {
    // 若该空间已确认迁移过或被用户显式删除，则绝不再从旧版 memory_records 复活已删卡片（R06）
    const tombstone = await loadMemoryBookRecord(tombstoneKey).catch(() => null);
    if (!tombstone) {
      // 一次性兼容迁移：旧版空间态仍存于通用 memory_records；迁入独立 IndexedDB 记忆书库并核验后写入迁移标记
      const legacyStored = await loadMemoryRecord(`${SPACE_RECORD_PREFIX}${spaceId}`, {
        accountHandle: identity.accountScopeKey,
      }).catch(() => null);
      if (legacyStored && legacyStored.spaceId === spaceId) {
        stored = { ...legacyStored };
        try {
          await saveMemoryBookRecord(spaceId, stored, { bumpVersion: false });
          await saveMemoryBookRecord(
            tombstoneKey,
            {
              spaceId: tombstoneKey,
              _isMetaRecord: true,
              kind: 'legacy_migrated',
              targetSpaceId: spaceId,
              bookName: '__SR_META_TOMBSTONE__',
              updatedAt: new Date().toISOString(),
            },
            { bumpVersion: false },
          );
        } catch {
          // 迁移写入失败不写墓碑，仍可继续使用已读出的旧记录，下轮再试
        }
      }
    }
  }
  if (stored && stored.spaceId === spaceId) {
    /** @type {MemorySpaceState} */
    const hydrated = normalizeMemoryBookRecord(stored, identity);
    if (hasMetaMismatch) {
      hydrated.bindingStatus = 'needs_confirm';
      hydrated.bindingConflictReason =
        '检测到聊天元数据中的记忆空间标识与当前存档身份不一致，已暂停读写，请确认归属。';
    }
    recomputeSpaceRangesAndWatermark(hydrated);
    memorySpaceCache.set(spaceId, hydrated);
    if (hydrated.bookName) {
      runtimeKnownMemoryBooks.add(hydrated.bookName);
    }
    return hydrated;
  }

  const fresh = createEmptySpaceState(identity);
  memorySpaceCache.set(spaceId, fresh);
  runtimeKnownMemoryBooks.add(fresh.bookName);
  return fresh;
}

/**
 * 用户显式确认当前会话的记忆空间归属（解除改名/复制/导入后的 needs_confirm 暂停态）
 * @param {() => any} getContextFn
 * @returns {Promise<{ ok: boolean; space: MemorySpaceState | null }>}
 */
export async function confirmCurrentMemorySpaceBinding(getContextFn) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) return { ok: false, space: null };
  space.bindingStatus = 'bound';
  space.bindingConflictReason = '';
  if (ctx?.chatMetadata && typeof ctx.chatMetadata === 'object') {
    ctx.chatMetadata.st_sr_memory_space_id = space.spaceId;
    if (typeof ctx.saveMetadata === 'function') {
      try {
        await ctx.saveMetadata();
      } catch {
        // 忽略宿主元数据持久化异常
      }
    }
  }
  await persistSpaceState(space);
  return { ok: true, space };
}

/**
 * 将单条纪要或实体卡写入世界书条目字典（全员绿灯 constant: false）
 * @param {Record<string, any>} nextEntries
 * @param {string} spaceId
 * @param {Record<string, any>} rec
 * @param {string} batchIdOverride
 */
function upsertMemoryRecordIntoWorldbookEntries(nextEntries, spaceId, rec, batchIdOverride = '') {
  if (!rec || rec.noNewFacts) return;
  const entryKey = String(rec.uid);
  const existingTarget = nextEntries[entryKey];
  const isDisabled =
    rec.disableReason === 'user_disabled' ||
    rec.disableReason === 'source_invalidated' ||
    rec.disableReason === 'archived';
  const kind =
    rec.kind === 'character' || rec.kind === 'quest' || rec.kind === 'faction'
      ? rec.kind
      : 'summary';
  const effectiveBatchId = batchIdOverride || rec.batchId || rec.lastBatchId || '';

  nextEntries[entryKey] = {
    ...(existingTarget && typeof existingTarget === 'object' ? existingTarget : {}),
    uid: rec.uid,
    key:
      Array.isArray(rec.tags) && rec.tags.length > 0
        ? [...rec.tags]
        : kind === 'character'
          ? ['人物', rec.name || rec.title]
          : kind === 'quest'
            ? ['任务', rec.name || rec.title]
            : kind === 'faction'
              ? ['势力', rec.name || rec.title]
              : ['纪要', `${rec.startFloor}-${rec.endFloor}层`],
    keysecondary: [],
    comment: rec.title,
    content: rec.content,
    constant: false, // 严格红线：专属记忆书全员绿灯！
    selective: false,
    order: kind === 'summary' ? 100 : kind === 'quest' ? 95 : kind === 'faction' ? 96 : 98,
    position: 0,
    disable: isDisabled,
    extensions: {
      ...(existingTarget?.extensions && typeof existingTarget.extensions === 'object'
        ? existingTarget.extensions
        : {}),
      st_sr_mem: {
        spaceId,
        batchId: effectiveBatchId,
        entryId: rec.entryId,
        ...(rec.entityId ? { entityId: rec.entityId } : {}),
        kind,
        ...(kind === 'character' && rec.sourceOrigin ? { sourceOrigin: rec.sourceOrigin } : {}),
        ...(kind === 'quest' && rec.questStatus ? { questStatus: rec.questStatus } : {}),
        ...(kind === 'quest' && rec.evidenceLevel ? { evidenceLevel: rec.evidenceLevel } : {}),
        ...(typeof rec.startFloor === 'number' ? { startFloor: rec.startFloor } : {}),
        ...(typeof rec.endFloor === 'number' ? { endFloor: rec.endFloor } : {}),
        revision: rec.revision || 1,
        contentHash: rec.contentHash,
        disableReason: rec.disableReason || '',
      },
    },
  };
}

/**
 * 在专属记忆书中查找或分配固定状态锚点条目 UID（始终仅保留 1 张覆盖式锚点卡，绝不堆积）
 * @param {Record<string, any>} entries
 * @returns {number}
 */
function resolveStateAnchorUid(entries) {
  let maxUid = 0;
  for (const [k, v] of Object.entries(entries || {})) {
    if (!v || typeof v !== 'object') continue;
    const uid = Number(v.uid ?? k) || 0;
    if (uid > maxUid) maxUid = uid;
    if (
      v.extensions?.st_sr_mem?.kind === 'state_anchor' ||
      v.comment === MEMORY_STATE_ANCHOR_COMMENT
    ) {
      return uid > 0 ? uid : 1;
    }
  }
  return maxUid + 1;
}

/**
 * 从专属记忆书中提取固定状态锚点卡载荷（用于清缓存或跨设备恢复实时状态表）
 * @param {{ entries?: Record<string, any> } | null} bookData
 * @returns {Record<string, any> | null}
 */
export function extractStateAnchorPayloadFromBook(bookData) {
  if (!bookData || !bookData.entries || typeof bookData.entries !== 'object') {
    return null;
  }
  for (const entry of Object.values(bookData.entries)) {
    if (!entry || typeof entry !== 'object') continue;
    if (
      entry.extensions?.st_sr_mem?.kind === 'state_anchor' ||
      entry.comment === MEMORY_STATE_ANCHOR_COMMENT
    ) {
      if (typeof entry.content !== 'string' || !entry.content.trim()) return null;
      try {
        const parsed = JSON.parse(entry.content);
        if (parsed && typeof parsed === 'object' && parsed.srStateAnchor === 1) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 构建带 __SR_MEM_META__ 锚点与最新全员绿灯条目的专属记忆世界书数据结构（支持单条更新、多卡片原子批次与固定状态锚点覆盖）
 * @param {MemorySpaceState} space
 * @param {{ entries: Record<string, any> } | null} existingBook
 * @param {MemorySummaryRecord | MemoryEntityRecord} targetRecord
 * @returns {{ entries: Record<string, any> }}
 */
function buildMemoryWorldbookPayload(space, existingBook, targetRecord) {
  /** @type {Record<string, any>} */
  const nextEntries =
    existingBook && existingBook.entries && typeof existingBook.entries === 'object'
      ? JSON.parse(JSON.stringify(existingBook.entries))
      : {};

  const batchEntities =
    targetRecord && Array.isArray(/** @type {any} */ (targetRecord).batchEntities)
      ? /** @type {any[]} */ (/** @type {any} */ (targetRecord).batchEntities)
      : [];
  const batchId =
    /** @type {any} */ (targetRecord).batchId || /** @type {any} */ (targetRecord).lastBatchId || '';

  // 写入主目标条目（纪要或单条实体）以及同批次全部实体卡（全员绿灯 constant: false）
  if (!/** @type {any} */ (targetRecord).noNewFacts) {
    upsertMemoryRecordIntoWorldbookEntries(nextEntries, space.spaceId, targetRecord, batchId);
  }
  for (const ent of batchEntities) {
    upsertMemoryRecordIntoWorldbookEntries(nextEntries, space.spaceId, ent, batchId);
  }

  // 覆盖写入固定 1 张状态锚点卡（仅当传入 stateAnchorPayload 时更新，始终仅 1 张绝不堆积，disable: true 避免进入普通检索）
  const anchorJson =
    typeof /** @type {any} */ (targetRecord).stateAnchorPayload === 'string'
      ? /** @type {any} */ (targetRecord).stateAnchorPayload
      : '';
  if (anchorJson) {
    const anchorUid = resolveStateAnchorUid(nextEntries);
    nextEntries[String(anchorUid)] = {
      uid: anchorUid,
      key: [],
      keysecondary: [],
      comment: MEMORY_STATE_ANCHOR_COMMENT,
      content: anchorJson,
      constant: false,
      selective: false,
      order: 1,
      position: 0,
      disable: true,
      extensions: {
        st_sr_mem: {
          spaceId: space.spaceId,
          batchId,
          kind: 'state_anchor',
          entityId: 'state_anchor_singleton',
          revision: 1,
        },
      },
    };
    if (space.nextUid <= anchorUid) {
      space.nextUid = anchorUid + 1;
    }
  }

  // 构建 __SR_MEM_META__ 内部归属与版本核验锚点（disable: true, constant: false，绝不进入主提示词）
  /** @type {Record<string, any>} */
  const entriesMap = {};
  for (const rec of space.entries || []) {
    if (rec.noNewFacts) continue;
    entriesMap[rec.entryId] = {
      uid: rec.uid,
      kind: 'summary',
      batchId: rec.batchId,
      revision: rec.revision,
      contentHash: rec.contentHash,
      startFloor: rec.startFloor,
      endFloor: rec.endFloor,
      disableReason: rec.disableReason,
    };
  }
  for (const ent of space.entities || []) {
    entriesMap[ent.entryId] = {
      uid: ent.uid,
      kind: ent.kind,
      entityId: ent.entityId,
      batchId: ent.lastBatchId,
      revision: ent.revision,
      contentHash: ent.contentHash,
      disableReason: ent.disableReason,
    };
  }
  if (!/** @type {any} */ (targetRecord).noNewFacts) {
    entriesMap[targetRecord.entryId] = {
      uid: targetRecord.uid,
      kind: targetRecord.kind || 'summary',
      ...(/** @type {any} */ (targetRecord).entityId
        ? { entityId: /** @type {any} */ (targetRecord).entityId }
        : {}),
      batchId,
      revision: targetRecord.revision,
      contentHash: targetRecord.contentHash,
      ...(typeof /** @type {any} */ (targetRecord).startFloor === 'number'
        ? { startFloor: /** @type {any} */ (targetRecord).startFloor }
        : {}),
      ...(typeof /** @type {any} */ (targetRecord).endFloor === 'number'
        ? { endFloor: /** @type {any} */ (targetRecord).endFloor }
        : {}),
      disableReason: targetRecord.disableReason,
    };
  }
  for (const ent of batchEntities) {
    entriesMap[ent.entryId] = {
      uid: ent.uid,
      kind: ent.kind,
      entityId: ent.entityId,
      batchId,
      revision: ent.revision,
      contentHash: ent.contentHash,
      disableReason: ent.disableReason || '',
    };
  }

  const metaObj = {
    srMemoryMeta: MEMORY_META_SCHEMA_VERSION,
    spaceId: space.spaceId,
    accountScopeKey: space.accountScopeKey,
    charScopeKey: space.charScopeKey,
    fullChatId: space.fullChatId,
    branchId: space.branchId,
    lastBatchId: batchId,
    lastBatchRevision: targetRecord.revision || 1,
    updatedAt: new Date().toISOString(),
    entriesMap,
  };

  nextEntries['0'] = {
    uid: 0,
    key: [],
    keysecondary: [],
    comment: MEMORY_META_ENTRY_COMMENT,
    content: JSON.stringify(metaObj),
    constant: false,
    selective: false,
    order: 0,
    position: 0,
    disable: true,
  };

  return { entries: nextEntries };
}

/**
 * 核验持久化世界书中的单条记录（供多卡片原子批次统一复用）
 * @param {{ entries: Record<string, any> }} persistedBook
 * @param {Record<string, any>} meta
 * @param {Record<string, any>} expectedItem
 * @param {string} batchId
 */
function verifySingleItemInPersistentBook(persistedBook, meta, expectedItem, batchId) {
  const entryObj = persistedBook.entries[String(expectedItem.uid)];
  if (!entryObj || typeof entryObj !== 'object') {
    return {
      verified: false,
      manualConflict: false,
      persistedTitle: '',
      persistedContent: '',
      persistedDisabled: false,
      reason: 'entry_missing_on_disk',
    };
  }

  const persistedTitle = typeof entryObj.comment === 'string' ? entryObj.comment.trim() : '';
  const persistedContent = typeof entryObj.content === 'string' ? entryObj.content.trim() : '';
  const persistedHash = computeSummaryContentHash(persistedTitle, persistedContent);
  const persistedDisabled = entryObj.disable === true || entryObj.disabled === true;
  const metaEntry = meta.entriesMap?.[expectedItem.entryId];
  const extMeta = entryObj.extensions?.st_sr_mem;
  const batchMatched = metaEntry?.batchId === batchId || extMeta?.batchId === batchId;

  // 若持久化内容已被用户手工修改（与本批次目标哈希及旧插件哈希均不同），识别为人工版本冲突（绝不覆盖！）
  if (
    persistedContent &&
    persistedHash !== expectedItem.contentHash &&
    (!expectedItem.lastPluginContentHash || persistedHash !== expectedItem.lastPluginContentHash) &&
    (!expectedItem.prevPersistedHash || persistedHash !== expectedItem.prevPersistedHash)
  ) {
    return {
      verified: batchMatched,
      manualConflict: true,
      persistedTitle: persistedTitle || expectedItem.title,
      persistedContent,
      persistedDisabled,
      reason: 'manual_edit_conflict',
    };
  }

  if (entryObj.constant === true) {
    return {
      verified: false,
      manualConflict: false,
      persistedTitle,
      persistedContent,
      persistedDisabled,
      reason: 'entry_constant_violation',
    };
  }

  if (batchMatched && persistedHash === expectedItem.contentHash) {
    return {
      verified: true,
      manualConflict: false,
      persistedTitle,
      persistedContent,
      persistedDisabled,
      reason: 'verified',
    };
  }

  return {
    verified: false,
    manualConflict: false,
    persistedTitle,
    persistedContent,
    persistedDisabled,
    reason: 'batch_or_hash_not_found',
  };
}

/**
 * 在独立持久化视图中核验指定批次（含纪要 + 同批次全部实体卡）是否真实落盘，并检测用户手改与手动禁用 (V33 / V34 / V36 / V46)
 * @param {{ entries: Record<string, any> } | null} persistedBook
 * @param {string} spaceId
 * @param {MemorySummaryRecord} batch
 * @returns {{
 *   verified: boolean;
 *   ownershipMismatch: boolean;
 *   manualConflict: boolean;
 *   persistedTitle: string;
 *   persistedContent: string;
 *   persistedDisabled: boolean;
 *   entityChecks: Record<string, { verified: boolean; manualConflict: boolean; persistedTitle: string; persistedContent: string; persistedDisabled: boolean; reason: string }>;
 *   reason: string;
 * }}
 */
function verifyBatchInPersistentBook(persistedBook, spaceId, batch) {
  /** @type {Record<string, any>} */
  const entityChecks = {};
  if (!persistedBook || !persistedBook.entries || typeof persistedBook.entries !== 'object') {
    return {
      verified: false,
      ownershipMismatch: false,
      manualConflict: false,
      persistedTitle: '',
      persistedContent: '',
      persistedDisabled: false,
      entityChecks,
      reason: 'book_not_persisted',
    };
  }
  const meta = parseMemoryBookMeta(persistedBook);
  if (!meta) {
    return {
      verified: false,
      ownershipMismatch: true,
      manualConflict: false,
      persistedTitle: '',
      persistedContent: '',
      persistedDisabled: false,
      entityChecks,
      reason: 'missing_space_meta',
    };
  }
  if (meta.spaceId !== spaceId) {
    return {
      verified: false,
      ownershipMismatch: true,
      manualConflict: false,
      persistedTitle: '',
      persistedContent: '',
      persistedDisabled: false,
      entityChecks,
      reason: 'space_id_mismatch',
    };
  }

  const summaryCheck = verifySingleItemInPersistentBook(persistedBook, meta, batch, batch.batchId);
  let anyManualConflict = summaryCheck.manualConflict;
  let allVerified = summaryCheck.verified || summaryCheck.manualConflict;
  let firstFailReason = summaryCheck.verified || summaryCheck.manualConflict ? 'verified' : summaryCheck.reason;

  const batchEntities = Array.isArray(batch.batchEntities) ? batch.batchEntities : [];
  for (const ent of batchEntities) {
    const eCheck = verifySingleItemInPersistentBook(persistedBook, meta, ent, batch.batchId);
    entityChecks[ent.entryId] = eCheck;
    if (eCheck.manualConflict) {
      anyManualConflict = true;
    }
    if (!eCheck.verified && !eCheck.manualConflict) {
      allVerified = false;
      if (firstFailReason === 'verified') {
        firstFailReason = `entity_${ent.entryId}:${eCheck.reason}`;
      }
    }
  }

  return {
    verified: allVerified && !anyManualConflict,
    ownershipMismatch: false,
    manualConflict: anyManualConflict,
    persistedTitle: summaryCheck.persistedTitle,
    persistedContent: summaryCheck.persistedContent,
    persistedDisabled: summaryCheck.persistedDisabled,
    entityChecks,
    reason: anyManualConflict ? 'manual_edit_conflict' : firstFailReason,
  };
}

/**
 * 将独立持久化书中的用户手工修改与手动禁用状态同步回本地空间记录（涵盖纪要与实体卡，绝不覆盖用户手改、绝不复活用户禁用，V36 / V44）
 * @param {MemorySpaceState} space
 * @param {{ entries: Record<string, any> } | null} persistedBook
 * @returns {boolean} 是否发生状态变更
 */
function reconcileUserEditsFromPersistentBook(space, persistedBook) {
  if (!persistedBook || !persistedBook.entries || typeof persistedBook.entries !== 'object') {
    return false;
  }
  const meta = parseMemoryBookMeta(persistedBook);
  if (!meta || meta.spaceId !== space.spaceId) {
    return false;
  }

  let changed = false;
  /** @type {Array<MemorySummaryRecord | MemoryEntityRecord>} */
  const allRecords = [...(space.entries || []), ...(space.entities || [])];
  for (const rec of allRecords) {
    if (/** @type {any} */ (rec).noNewFacts || rec.status !== 'confirmed') continue;
    const diskEntry = persistedBook.entries[String(rec.uid)];
    if (!diskEntry || typeof diskEntry !== 'object') {
      // 若用户在世界书中手动删除了该条目 -> 视为 user_disabled，绝不复活！
      if (rec.disableReason !== 'user_disabled' && rec.disableReason !== 'source_invalidated') {
        rec.disableReason = 'user_disabled';
        changed = true;
      }
      continue;
    }

    const diskDisabled = diskEntry.disable === true || diskEntry.disabled === true;
    if (diskDisabled && rec.disableReason === '') {
      // 用户在世界书 UI 中手动关闭了该条目 -> 独立记录 user_disabled，后续重载/回退绝不复活
      rec.disableReason = 'user_disabled';
      changed = true;
    }

    const diskTitle = typeof diskEntry.comment === 'string' ? diskEntry.comment.trim() : '';
    const diskContent = typeof diskEntry.content === 'string' ? diskEntry.content.trim() : '';
    if (diskContent) {
      const diskHash = computeSummaryContentHash(diskTitle || rec.title, diskContent);
      const diskPluginHash =
        typeof diskEntry.extensions?.st_sr_mem?.contentHash === 'string'
          ? diskEntry.extensions.st_sr_mem.contentHash
          : '';
      // 若磁盘正文哈希仍等于插件写入时登记的 st_sr_mem.contentHash，说明仅为尚未同步落盘的旧插件版本（如刚执行本地快照回退），绝非用户手改！
      const isStalePluginVersion = Boolean(diskPluginHash && diskHash === diskPluginHash);
      if (diskHash !== rec.contentHash && !isStalePluginVersion) {
        // 检测到用户手改了正文或标题：以用户手改版本为准，标记 userEdited = true，绝不覆盖！
        rec.title = diskTitle || rec.title;
        rec.content = diskContent;
        rec.contentHash = diskHash;
        rec.userEdited = true;
        changed = true;
      }
    }
  }

  if (changed) {
    recomputeSpaceRangesAndWatermark(space);
  }
  return changed;
}

/**
 * 同步校验当前空间内所有纪要与实体卡与实时聊天楼层的完整性（删楼 / 编辑 / Swipe / 换分支即时撤销隔离与快照回退，V37 / V47）
 * - 纪要来源失效 -> 立即标记 source_invalidated 并移除区间覆盖
 * - 实体卡仅由失效批次首次创建 -> 立即标记 source_invalidated 并隔离（保护 user_disabled 不被覆盖）
 * - 实体卡由更早有效批次创建、仅被失效批次增量更新 -> 立即回退至最近有效快照（严格保护 user_disabled 不复活、手改版本不静默覆盖）
 *
 * @param {MemorySpaceState} space
 * @param {any} ctx
 * @returns {{ invalidatedIds: string[]; rolledBackIds: string[]; changed: boolean }}
 */
export function reconcileSpaceSourceIntegritySync(space, ctx = getHostContext()) {
  if (!space) return { invalidatedIds: [], rolledBackIds: [], changed: false };
  if (!Array.isArray(space.entities)) space.entities = [];
  const liveFloors = getVisibleChatFloors(ctx);
  /** @type {string[]} */
  const invalidatedIds = [];
  /** @type {string[]} */
  const rolledBackIds = [];
  /** @type {Set<string>} */
  const invalidatedBatchIds = new Set();
  let changed = false;

  for (const rec of space.entries) {
    if (rec.status === 'source_invalidated' || rec.disableReason === 'source_invalidated') {
      invalidatedBatchIds.add(rec.batchId);
      continue;
    }
    if (rec.status !== 'confirmed') continue;
    const check = verifyBatchSourceIntegrity(rec, liveFloors);
    if (!check.valid) {
      rec.disableReason = rec.disableReason === 'user_disabled' ? 'user_disabled' : 'source_invalidated';
      rec.status = 'source_invalidated';
      rec.updatedAt = new Date().toISOString();
      invalidatedIds.push(rec.entryId);
      invalidatedBatchIds.add(rec.batchId);
      changed = true;
    }
  }

  // 实体卡快照链联动隔离与回退 (§2.3.3 & V47)
  for (const ent of space.entities) {
    if (ent.status !== 'confirmed') continue;
    const snaps = Array.isArray(ent.snapshots) ? ent.snapshots : [];
    if (snaps.length === 0) continue;

    /** @type {MemoryEntitySnapshot[]} */
    const validSnaps = [];
    /** @type {MemoryEntitySnapshot[]} */
    const invalidSnaps = [];
    for (const snap of snaps) {
      const batchKnownInvalid = invalidatedBatchIds.has(snap.batchId);
      const sCheck = batchKnownInvalid
        ? { valid: false }
        : verifyBatchSourceIntegrity(snap, liveFloors);
      if (sCheck.valid) {
        validSnaps.push(snap);
      } else {
        invalidSnaps.push(snap);
      }
    }

    if (invalidSnaps.length === 0) continue;

    if (validSnaps.length === 0) {
      // 仅由失效批次首次创建：立即隔离，不复活 user_disabled
      ent.status = 'source_invalidated';
      if (ent.disableReason !== 'user_disabled') {
        ent.disableReason = 'source_invalidated';
      }
      ent.snapshots = [];
      ent.updatedAt = new Date().toISOString();
      invalidatedIds.push(ent.entryId);
      changed = true;
    } else {
      // 由更早有效批次创建、被失效批次增量更新：回退至最近有效历史快照！
      const rollbackSnap = validSnaps[validSnaps.length - 1];
      const latestInvalidSnap = invalidSnaps[invalidSnaps.length - 1];
      const hasIndependentPostBatchManualEdit =
        ent.userEdited &&
        ent.contentHash !== latestInvalidSnap.contentHash &&
        ent.contentHash !== rollbackSnap.contentHash;

      ent.snapshots = validSnaps;
      ent.lastBatchId = rollbackSnap.batchId;
      ent.lastEndFloor = rollbackSnap.endFloor;
      ent.revision = rollbackSnap.revision;
      if (!hasIndependentPostBatchManualEdit) {
        ent.title = rollbackSnap.title;
        ent.content = rollbackSnap.content;
        ent.tags = [...(rollbackSnap.tags || [])];
        ent.name = rollbackSnap.name;
        ent.aliases = [...(rollbackSnap.aliases || [])];
        if (rollbackSnap.sourceOrigin) ent.sourceOrigin = rollbackSnap.sourceOrigin;
        if (rollbackSnap.questStatus) ent.questStatus = rollbackSnap.questStatus;
        if (rollbackSnap.evidenceLevel) ent.evidenceLevel = rollbackSnap.evidenceLevel;
        ent.fields = rollbackSnap.fields ? JSON.parse(JSON.stringify(rollbackSnap.fields)) : {};
        ent.contentHash = rollbackSnap.contentHash;
        ent.lastPluginContentHash = rollbackSnap.contentHash;
        ent.userEdited = Boolean(rollbackSnap.userEdited);
      }
      // 严守 user_disabled 绝不因回退而复活！
      ent.updatedAt = new Date().toISOString();
      rolledBackIds.push(ent.entryId);
      changed = true;
    }
  }

  if (space.pendingBatch && space.pendingBatch.disableReason !== 'source_invalidated') {
    const pCheck = verifyBatchSourceIntegrity(space.pendingBatch, liveFloors);
    if (!pCheck.valid) {
      space.pendingBatch.disableReason = 'source_invalidated';
      space.pendingBatch.status = 'source_invalidated';
      space.pendingBatch.updatedAt = new Date().toISOString();
      invalidatedIds.push(space.pendingBatch.entryId);
      for (const bEnt of space.pendingBatch.batchEntities || []) {
        bEnt.disableReason = 'source_invalidated';
        invalidatedIds.push(bEnt.entryId);
      }
      changed = true;
    }
  }

  if (changed) {
    recomputeSpaceRangesAndWatermark(space);
  }
  return { invalidatedIds, rolledBackIds, changed };
}

/**
 * v2.0.3：前尘记忆书已完全迁入插件独立 IndexedDB，停用/回退随 persistSpaceState 即时回读核验，
 * 不再向宿主世界书写入任何同步内容（保留空实现以兼容旧调用点）。
 */
async function bestEffortSyncDisabledToBook(_space, _targetEntryIds, _ctx, _rolledBackIds = []) {
  // 独立记忆书库模式：无宿主世界书写入
}

/**
 * 响应聊天楼层删改/Swipe/切聊事件：立即复核并撤销/回退受影响的已确认纪要与实体卡 (V37 / V47)
 * @param {any} [ctx]
 * @param {string} [_reason]
 * @returns {Promise<{ invalidatedCount: number; rolledBackCount: number }>}
 */
export async function handleLiveChatMutationForMemory(ctx = getHostContext(), _reason = 'chat_mutated') {
  const cfg = getConfig(() => ctx);
  const hasKnownBooks =
    cfg?.memoryConfig?.knownSpaceBooks &&
    Object.keys(cfg.memoryConfig.knownSpaceBooks).length > 0;
  if (!cfg?.memoryConfig?.enabled && !hasKnownBooks && memorySpaceCache.size === 0) {
    return { invalidatedCount: 0, rolledBackCount: 0 };
  }
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space || space.bindingStatus !== 'bound') {
    return { invalidatedCount: 0, rolledBackCount: 0 };
  }
  const { invalidatedIds, rolledBackIds, changed } = reconcileSpaceSourceIntegritySync(space, ctx);
  if (changed) {
    await persistSpaceState(space, { bumpVersion: true });
    void bestEffortSyncDisabledToBook(space, invalidatedIds, ctx, rolledBackIds);
  }
  return { invalidatedCount: invalidatedIds.length, rolledBackCount: rolledBackIds.length };
}

/**
 * 手动区间纪要提炼（步骤 1：仅生成预览草稿，不写入世界书，§2.3.1 & V40）
 * - 严格仅抽取授权可见楼层正文（0 隐藏/推理/工具/注入块）
 * - 重叠选区默认仅补空缺（onlyFillGaps = true）
 *
 * @param {() => any} getContextFn
 * @param {{
 *   startFloor: number;
 *   endFloor: number;
 *   onlyFillGaps?: boolean;
 *   signal?: AbortSignal;
 *   triggerSource?: string;
 * }} params
 * @returns {Promise<(
 *   | { ok: true; proposal: MemorySummaryRecord; characterProposals: Array<Record<string, any>>; questProposals: Array<Record<string, any>>; space: MemorySpaceState; targetRange: [number, number] }
 *   | { ok: false; reason: string; userMessage: string; errorSnippet?: string }
 * )>}
 */
export async function extractManualSummaryProposal(getContextFn, params) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const cfg = getConfig(getContextFn);
  const triggerSource =
    typeof params?.triggerSource === 'string' && params.triggerSource
      ? params.triggerSource
      : 'manual';
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) {
    return {
      ok: false,
      reason: 'space_identity_unavailable',
      userMessage: '当前账号或会话身份尚未确认，无法提炼前尘记忆。请先进入角色对话。',
    };
  }
  if (space.bindingStatus === 'needs_confirm') {
    return {
      ok: false,
      reason: 'space_binding_needs_confirm',
      userMessage: space.bindingConflictReason || '当前记忆空间归属待确认，请先确认归属后再整理。',
    };
  }

  // 先同步核验现有记录来源完整性
  reconcileSpaceSourceIntegritySync(space, ctx);

  const visibleFloors = getVisibleChatFloors(ctx);
  if (visibleFloors.length === 0) {
    return {
      ok: false,
      reason: 'no_visible_floors',
      userMessage: '当前聊天没有可用于整理纪要的有效可见对话，无法提炼。',
    };
  }

  const rawStart = Math.max(1, Math.floor(Number(params.startFloor) || 1));
  const rawEnd = Math.max(rawStart, Math.floor(Number(params.endFloor) || visibleFloors.length));
  if (rawStart > visibleFloors.length) {
    return {
      ok: false,
      reason: 'empty_selected_floors',
      userMessage: `所选 ${rawStart}–${rawEnd} 楼区间内有效可见消息为 0 条（当前共 ${visibleFloors.length} 条可见消息），无法提炼。`,
    };
  }
  const reqStart = rawStart;
  const reqEnd = Math.min(visibleFloors.length, rawEnd);

  /** @type {[number, number]} */
  let targetRange = [reqStart, reqEnd];
  if (params.onlyFillGaps !== false) {
    const gaps = computeUncoveredSubRanges(reqStart, reqEnd, space.confirmedRanges);
    if (gaps.length === 0) {
      return {
        ok: false,
        reason: 'range_already_confirmed',
        userMessage: `所选 ${reqStart}–${reqEnd} 层已全部确认覆盖，无需重复整理。`,
      };
    }
    targetRange = gaps[0];
  }

  const [startFloor, endFloor] = targetRange;
  const selectedFloors = visibleFloors.filter((f) => f.floor >= startFloor && f.floor <= endFloor);
  if (selectedFloors.length === 0) {
    return {
      ok: false,
      reason: 'empty_selected_floors',
      userMessage: '所选楼层区间内有效可见消息为 0 条，无法提炼。',
    };
  }

  const privateTexts = selectedFloors.map((f) => f.text);

  const buildErrorSnippet = (
    /** @type {string} */ reasonCode,
    /** @type {Record<string, any> | undefined} */ diag,
    /** @type {string} */ rawTextSample = '',
  ) => {
    const d = diag || {};
    const header = `[reason=${reasonCode || 'unknown'} | provider=${d.provider || '-'} | model=${d.model || '-'} | status=${d.httpStatus ?? '-'} | finish=${d.finishReason || '-'}]`;
    const bodySource =
      (typeof rawTextSample === 'string' && rawTextSample.trim()) ||
      (typeof d.rawSnippet === 'string' && d.rawSnippet.trim()) ||
      '';
    const combined = bodySource ? `${header}\n${bodySource}` : `${header}${d.attemptInfo ? ` | ${d.attemptInfo}` : ''}`;
    return sanitizeDiagnosticText(combined, {
      maxChars: ERROR_RAW_SNIPPET_MAX_CHARS,
      preserveNewlines: true,
      privateTexts,
    });
  };

  // 只读收集当前会话静态卷宗标题/关键词（仅用于判定 卷宗已有 vs 新NPC，绝不将静态人设原样塞入提示词）
  const staticLoreItems = await collectActiveStaticLoreIndexForMemory(ctx, cfg);
  const activeCharName =
    (typeof ctx?.characters?.[ctx?.characterId]?.name === 'string' && ctx.characters[ctx.characterId].name.trim()) ||
    (typeof ctx?.name2 === 'string' && ctx.name2.trim()) ||
    '';

  const existingEntities = (space.entities || []).filter((e) => e && e.status === 'confirmed');
  const existingHintLines = existingEntities.slice(0, 30).map((e) => {
    if (e.kind === 'character') {
      const aliasStr = e.aliases?.length ? `（别名：${e.aliases.join('/')}）` : '';
      return `- [${e.entityId}] 人物：${e.name}${aliasStr} | 来源：${e.sourceOrigin === 'lorebook' ? '卷宗已有' : '新NPC'}`;
    }
    return `- [${e.entityId}] 任务：${e.name} | 状态：${getQuestStatusLabel(e.questStatus || 'active')} | 证据：${getQuestEvidenceLabel(e.evidenceLevel || 'plan')}`;
  });

  const { snapshot: sourceFloorsSnapshot, fingerprint: sourceFingerprint } =
    computeFloorRangeSourceFingerprint(visibleFloors, startFloor, endFloor);

  const dialogueLines = selectedFloors.map(
    (f) => `[第${f.floor}楼 ${f.role === 'user' ? 'User' : 'Assistant'}]:\n${f.text}`,
  );
  const seqNum = space.nextSeq || 1;
  const anchorPrefix = `纪要 #${seqNum} · ${startFloor}–${endFloor}层`;

  const liveStateRec = await loadLiveStateForSpace(space.spaceId, ctx).catch(() => null);
  const currentStoryTime = String(liveStateRec?.currentState?.timeAndPlace?.currentDateTime || '').trim();

  // 收集本区间未归并的近期存档 AR 底料（供辅助 AI 归并生成 AM 与提取台词/经历，严禁直灌主 AI，v2.0.10 S3）
  const unmergedArList = Array.isArray(liveStateRec?.archiveRecords)
    ? liveStateRec.archiveRecords.filter((ar) => {
        if (!ar || !ar.arCode || ar.mergedIntoAm) return false;
        const fls = Array.isArray(ar.sourceFloors) ? ar.sourceFloors : [];
        if (fls.length === 0) return true;
        return fls.some((f) => Number(f) >= startFloor && Number(f) <= endFloor);
      })
    : [];
  const linkedArIds = unmergedArList.map((ar) => ar.arCode);
  const linkedArRange =
    linkedArIds.length === 0
      ? ''
      : linkedArIds.length === 1
        ? linkedArIds[0]
        : `${linkedArIds[0]} ~ ${linkedArIds[linkedArIds.length - 1]}`;

  // 收集搁置中任务轻量索引（书库 + 实时层合并去重）
  const shelvedIndexLines = [];
  const seenShelvedCodes = new Set();
  for (const ent of existingEntities) {
    if (ent.kind === 'quest' && ent.questStatus === 'shelved') {
      const code = String(ent.questCode || ent.fields?.questCode || ent.title || '').trim();
      if (code && seenShelvedCodes.has(code)) continue;
      if (code) seenShelvedCodes.add(code);
      shelvedIndexLines.push(
        `- ${ent.title || ent.name}（${ent.fields?.nature || '未分类'} | ${String(ent.fields?.progress || '已搁置').slice(0, 40)}）`,
      );
    }
  }
  for (const sq of Array.isArray(liveStateRec?.currentState?.shelvedQuests)
    ? liveStateRec.currentState.shelvedQuests
    : []) {
    const code = String(sq.questCode || sq.title || '').trim();
    if (code && seenShelvedCodes.has(code)) continue;
    if (code) seenShelvedCodes.add(code);
    shelvedIndexLines.push(
      `- ${sq.title || sq.name}（${sq.nature || '未分类'} | ${String(sq.progress || '已搁置').slice(0, 40)}）`,
    );
  }

  const targetRangeMetaBlock = [
    `【目标整理区间】：第 ${startFloor} 楼至第 ${endFloor} 楼（共 ${selectedFloors.length} 条可见消息）。`,
    `【建议标题锚点】：${anchorPrefix}`,
    ...(currentStoryTime ? [`【当前剧情时间】：${currentStoryTime}`] : []),
  ].join('\n');
  const currentArchiveBlock =
    existingHintLines.length > 0
      ? `【已有前尘实体清单（若再次出场或进度变化，请复用对应 entity_id 增量更新）】：\n${existingHintLines.join('\n')}`
      : '';
  const shelvedQuestsBlock =
    shelvedIndexLines.length > 0
      ? `【搁置中任务轻量索引（若新剧情延续其中线索，必须用 action:"reactivate" 恢复原编号，严禁 create 重复建单）】：\n${shelvedIndexLines.slice(0, 20).join('\n')}`
      : '';
  const unmergedArBlock =
    unmergedArList.length > 0
      ? `【本区间未整理近期存档 (AR) 底料（共 ${unmergedArList.length} 档：${linkedArRange}）】：\n${unmergedArList
          .map(
            (ar) =>
              `- [${ar.arCode}] (${ar.timeSpan || '时间未明'}) ${ar.summary}${ar.keyDialogue ? ` | 重要对话：${ar.keyDialogue}` : ''}`,
          )
          .join('\n')}`
      : '';
  const cleanMessagesBlock = `【已完成可见对话正文（已净化，仅依据以下内容提炼）】：\n${dialogueLines.join('\n\n')}`;

  const fallbackUserPayload = [
    targetRangeMetaBlock,
    currentArchiveBlock,
    shelvedQuestsBlock,
    unmergedArBlock,
    cleanMessagesBlock,
  ]
    .filter(Boolean)
    .join('\n\n');

  const assembledSummaryPrompt = assemblePromptMessages(
    'summary',
    cfg,
    buildSummaryPromptVars(Boolean(cfg.memoryConfig?.enableFactionCards), cfg, {
      currentDateTime: currentStoryTime,
      targetRangeMeta: targetRangeMetaBlock,
      currentArchive: currentArchiveBlock,
      shelvedQuests: shelvedQuestsBlock,
      unmergedArchiveRecords: unmergedArBlock,
      cleanMessages: cleanMessagesBlock,
    }),
    {
      requiredContextToken: '{{cleanMessages}}',
      fallbackUserPayload,
    },
  );
  const userPayload = assembledSummaryPrompt.userPayload;

  const controller = new AbortController();
  const externalSignal = params.signal;
  const onExternalAbort = () => {
    try {
      controller.abort(externalSignal?.reason || new DOMException('Aborted', 'AbortError'));
    } catch {
      // ignore
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      return { ok: false, reason: 'aborted', userMessage: '纪要提炼已取消。' };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const isBeforeSend = triggerSource === 'before_send';
  const beforeSendTimeoutMs = Math.max(
    3000,
    Math.min(15000, Number(cfg.memoryConfig?.beforeSendTimeoutMs) || 7000),
  );
  // v2.0.3：before_send 保持短超时；after_reply 单次 60s（不自动重试）；manual 仅 300s 防假死兜底（不自动重试）。
  const isManualExtract = triggerSource === 'manual';
  const timeoutMs = isBeforeSend
    ? beforeSendTimeoutMs
    : isManualExtract
      ? 300000
      : 60000;
  const deadlineMs = performance.now() + timeoutMs;
  const perAttemptTimeoutMs = isBeforeSend
    ? undefined
    : isManualExtract
      ? 300000
      : 60000;
  const maxRetriesOverride = isBeforeSend ? undefined : 0;
  const memoryMaxOutputTokens = Math.max(
    4096,
    Number(cfg.advanced?.maxOutputTokens ?? cfg.api?.maxOutputTokens) || 4096,
  );

  const lockedSession = captureMemoryImportSessionSnapshot(ctx);
  const startDeleteGen = deletedSpaceGenerations.get(space.spaceId) || 0;
  const getLiveCtxSafe = () => (typeof getContextFn === 'function' ? getContextFn() : getHostContext());
  const isStillSameSession = () => {
    if (controller.signal.aborted) return false;
    if ((deletedSpaceGenerations.get(space.spaceId) || 0) !== startDeleteGen) return false;
    const live = getLiveCtxSafe();
    if (!isImportSessionSnapshotMatching(lockedSession, live)) return false;
    if (getActiveMemorySpaceId(live) !== space.spaceId) return false;
    const liveFloors = getVisibleChatFloors(live);
    const liveFp = computeFloorRangeSourceFingerprint(liveFloors, startFloor, endFloor);
    return Boolean(liveFp.fingerprint && liveFp.fingerprint === sourceFingerprint);
  };

  try {
    const extractStartedAt = performance.now();
    const effectiveExtractSystemPrompt = assembledSummaryPrompt.systemPrompt;
    let capturedRawResponse = '';
    let capturedThought = '';
    const res = await requestAuxiliarySelection(cfg, {
      systemPrompt: effectiveExtractSystemPrompt,
      userPayload,
      messages: assembledSummaryPrompt.messages,
      entriesCount: selectedFloors.length,
      candidateIds: [],
      signal: controller.signal,
      deadlineMs,
      perAttemptTimeoutMs,
      maxRetries: maxRetriesOverride,
      structuredExtraction: true,
      maxOutputTokens: memoryMaxOutputTokens,
      parseResponse: (rawText) => {
        capturedRawResponse = String(rawText ?? '');
        capturedThought = extractThoughtAndJson(capturedRawResponse).thought;
        return extractMemorySummaryPayload(rawText);
      },
      ctx,
      getLiveCtx: getLiveCtxSafe,
      beforeNetworkSend: () => isStillSameSession(),
    });

    if (!isStillSameSession()) {
      return {
        ok: false,
        reason: controller.signal.aborted ? 'aborted' : 'session_changed_during_extract',
        userMessage: controller.signal.aborted
          ? '已取消提炼。'
          : '提炼已中止：检测到会话或楼层已变化，未生成草稿。',
      };
    }

    const extractElapsedMs = performance.now() - extractStartedAt;
    recordExtractionCallSnapshot(space.spaceId, {
      triggerSource,
      rangeLabel: `${startFloor}–${endFloor}F`,
      systemPrompt: effectiveExtractSystemPrompt,
      userPayload,
      messages: assembledSummaryPrompt.messages,
      thought: capturedThought,
      rawResponse: capturedRawResponse,
      elapsedMs: extractElapsedMs,
      parseOk: Boolean(res.ok),
      parseReason: res.ok ? 'ok' : String(res.reason || 'aux_extract_failed'),
      provider: res.diagnostics?.provider || '',
      model: res.diagnostics?.model || '',
      summaryBrief: res.ok
        ? `第 ${startFloor}–${endFloor} 楼提炼完成${linkedArRange ? `（含 ${linkedArRange}）` : ''}`
        : `提炼失败：${res.reason || 'error'}`,
    });

    if (!res.ok) {
      const reasonCode = res.reason || 'aux_extract_failed';
      const finishReason = res.diagnostics?.finishReason ?? null;
      let userMessage =
        res.userMessage ||
        `辅助模型提炼纪要失败（${sanitizeDiagnosticText(reasonCode, { maxChars: 80 })}），请检查辅助渠道配置后重试。`;
      if (finishReason === 'MAX_TOKENS') {
        userMessage = '辅助模型输出达到长度上限被截断（MAX_TOKENS）';
      } else if (reasonCode === 'model_returned_no_new_facts') {
        userMessage =
          '纪要提炼失败：辅助模型返回了空的 no_new_facts 结果（所选区间存在有效可见对话，不允许交白卷），请重试或更换辅助模型。';
      } else if (reasonCode === 'empty_summary_output' || reasonCode === 'empty_response') {
        userMessage =
          '纪要提炼失败：辅助模型返回正文为空，已拒绝生成空草稿。请重试或展开下方脱敏异常片段排查。';
      } else if (reasonCode === 'invalid_json') {
        userMessage =
          '纪要提炼失败：辅助模型返回格式异常且无法提取有效纪要正文，请重试或展开下方脱敏异常片段排查。';
      }
      return {
        ok: false,
        reason: reasonCode,
        userMessage,
        errorSnippet: buildErrorSnippet(reasonCode, res.diagnostics),
        finishReason,
      };
    }

    const data = res.data || {};
    const rawBodyCandidate =
      (typeof data.summary === 'string' && data.summary) ||
      (typeof data.content === 'string' && data.content) ||
      (typeof data.text === 'string' && data.text) ||
      (typeof data.body === 'string' && data.body) ||
      '';

    // 脱敏清洗可能意外回显的凭证特征（保留用户剧情正文，仅清洗密钥/私钥/JWT/Cookie）
    const cleanModelTitle = sanitizeDiagnosticText(data.title || '', {
      maxChars: 80,
      preserveNewlines: false,
    });
    const cleanSummary = sanitizeDiagnosticText(rawBodyCandidate, {
      maxChars: 2400,
      preserveNewlines: true,
    });

    // 严禁空正文假成功：解析与清洗后若正文仍为空，必须判定提炼失败并附脱敏异常片段（<= 500 字）
    if (!cleanSummary || !cleanSummary.trim()) {
      const reasonCode = data.no_new_facts ? 'model_returned_no_new_facts' : 'empty_summary_output';
      return {
        ok: false,
        reason: reasonCode,
        userMessage:
          '纪要提炼失败：解析后纪要正文为空，已拒绝生成空草稿。请重试或展开下方脱敏异常片段排查。',
        errorSnippet: buildErrorSnippet(reasonCode, res.diagnostics, JSON.stringify(data)),
        finishReason: res.diagnostics?.finishReason ?? null,
      };
    }

    const nextAmNum = Math.max(
      1,
      Math.floor(Number(/** @type {any} */ (space).nextAmIndex) || (space.entries?.length || 0) + 1),
    );
    const amCode = `AM-${nextAmNum}`;
    const cleanOverview = sanitizeDiagnosticText(
      data.overview || cleanModelTitle || cleanSummary.slice(0, 24),
      { maxChars: 60, preserveNewlines: false },
    );
    const cleanTimeSpan = sanitizeDiagnosticText(
      data.timeSpan ||
        (unmergedArList.length > 0
          ? [unmergedArList[0].timeSpan, unmergedArList[unmergedArList.length - 1].timeSpan]
              .filter(Boolean)
              .join(' → ')
          : currentStoryTime) ||
        '',
      { maxChars: 120, preserveNewlines: false },
    );
    const finalTitle = amCode;

    const rawTags = Array.isArray(data.tags) ? data.tags : [];
    const cleanTags = Array.from(
      new Set([
        '纪要',
        amCode,
        `${startFloor}-${endFloor}层`,
        ...rawTags
          .map((/** @type {any} */ t) => sanitizeDiagnosticText(String(t || ''), { maxChars: 30 }))
          .filter(Boolean),
      ]),
    ).slice(0, 8);

    // 联动处理角色动态卡提案与任务/约定卡提案（出场校验、原话本地证据校验、卷宗已有防转抄、entityId 去重）
    /** @type {Array<Record<string, any>>} */
    const characterProposals = [];
    const seenCharEntityIds = new Set();
    for (const rawChar of Array.isArray(data.characters) ? data.characters : []) {
      const builtChar = buildCharacterProposal(rawChar, {
        existingEntities,
        selectedFloors,
        staticLoreItems,
        activeCharName,
        startFloor,
        endFloor,
      });
      if (!builtChar || seenCharEntityIds.has(builtChar.entityId)) continue;
      seenCharEntityIds.add(builtChar.entityId);
      characterProposals.push(builtChar);
    }

    const questCounters = {
      nextMqIndex: Math.max(
        1,
        Math.floor(Number(/** @type {any} */ (space).nextMqIndex) || Number(liveStateRec?.nextMqIndex) || 1),
      ),
      nextSqIndex: Math.max(
        1,
        Math.floor(Number(/** @type {any} */ (space).nextSqIndex) || Number(liveStateRec?.nextSqIndex) || 1),
      ),
    };

    /** @type {Array<Record<string, any>>} */
    const questProposals = [];
    const seenQuestEntityIds = new Set();
    for (const rawQuest of Array.isArray(data.quests) ? data.quests : []) {
      const builtQuest = buildQuestProposal(rawQuest, {
        existingEntities,
        startFloor,
        endFloor,
        questCounters,
      });
      if (!builtQuest || seenQuestEntityIds.has(builtQuest.entityId)) continue;
      seenQuestEntityIds.add(builtQuest.entityId);
      questProposals.push(builtQuest);
    }

    /** @type {Array<Record<string, any>>} */
    const factionProposals = [];
    const seenFactionEntityIds = new Set();
    if (Boolean(cfg.memoryConfig?.enableFactionCards)) {
      for (const rawFaction of Array.isArray(data.factions) ? data.factions : []) {
        const builtFaction = buildFactionProposal(rawFaction, {
          existingEntities,
          startFloor,
          endFloor,
        });
        if (!builtFaction || seenFactionEntityIds.has(builtFaction.entityId)) continue;
        seenFactionEntityIds.add(builtFaction.entityId);
        factionProposals.push(builtFaction);
      }
    }

    if (!isStillSameSession()) {
      return {
        ok: false,
        reason: controller.signal.aborted ? 'aborted' : 'session_changed_during_extract',
        userMessage: controller.signal.aborted
          ? '已取消提炼。'
          : '提炼已中止：检测到会话或楼层已变化，未生成草稿。',
      };
    }

    const now = new Date().toISOString();
    const rand = Math.random().toString(36).slice(2, 8);
    const batchId = `mb_${Date.now()}_${rand}`;
    const entryId = `me_${space.spaceShortCode}_${seqNum}_${rand.slice(0, 4)}`;
    const contentHash = computeSummaryContentHash(finalTitle, cleanSummary);

    /** @type {MemorySummaryRecord} */
    const proposal = {
      entryId,
      batchId,
      uid: space.nextUid || 1,
      kind: 'summary',
      title: finalTitle,
      content: cleanSummary,
      tags: cleanTags,
      startFloor,
      endFloor,
      revision: 1,
      contentHash,
      lastPluginContentHash: contentHash,
      sourceFingerprint,
      sourceFloorsSnapshot,
      status: 'pending_commit',
      disableReason: '',
      userEdited: false,
      manualConflict: false,
      noNewFacts: false,
      entityProposals: [...characterProposals, ...questProposals, ...factionProposals],
      createdAt: now,
      updatedAt: now,
      /** @type {any} */
      amCode,
      /** @type {any} */
      timeSpan: cleanTimeSpan,
      /** @type {any} */
      overview: cleanOverview,
      /** @type {any} */
      linkedArIds,
      /** @type {any} */
      linkedArRange,
      /** @type {any} */
      questCounters,
      /** @type {any} */
      spaceId: space.spaceId,
      /** @type {any} */
      sourceSessionSnapshot: lockedSession,
      /** @type {any} */
      spaceDeleteGen: startDeleteGen,
    };

    return {
      ok: true,
      proposal,
      characterProposals,
      questProposals,
      factionProposals,
      space,
      targetRange,
    };
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 将已通过独立持久化核验或对账的多卡片批次正式提交至本地 space 状态（同步追加实体快照链）
 * @param {MemorySpaceState} space
 * @param {MemorySummaryRecord} pending
 * @param {ReturnType<typeof verifyBatchInPersistentBook> | null} verifyInfo
 */
function applyConfirmedBatchToSpace(space, pending, verifyInfo = null) {
  if (!Array.isArray(space.entities)) space.entities = [];
  const now = new Date().toISOString();

  // 1. 提交区间纪要
  pending.status = 'confirmed';
  if (verifyInfo?.persistedDisabled) {
    pending.disableReason = 'user_disabled';
  }
  const summaryToStore = { ...pending };
  delete summaryToStore.entityProposals;
  delete summaryToStore.batchEntities;
  delete /** @type {any} */ (summaryToStore).stateAnchorPayload;

  const existingSumIdx = space.entries.findIndex((e) => e.entryId === pending.entryId);
  if (existingSumIdx >= 0) {
    space.entries[existingSumIdx] = summaryToStore;
  } else {
    space.entries.push(summaryToStore);
  }

  let maxUid = Math.max(space.nextUid - 1, pending.uid || 0);
  /** @type {MemoryEntityRecord[]} */
  const committedEntities = [];

  // 2. 提交同批次全部实体卡并追加快照链（供后续来源楼层变动时联动回退/隔离，V47）
  const batchEntities = Array.isArray(pending.batchEntities) ? pending.batchEntities : [];
  for (const bEnt of batchEntities) {
    const eCheck = verifyInfo?.entityChecks?.[bEnt.entryId];
    let finalTitle = bEnt.title;
    let finalContent = bEnt.content;
    let finalHash = bEnt.contentHash;
    let finalUserEdited = Boolean(bEnt.userEdited);
    let finalManualConflict = Boolean(bEnt.manualConflict);
    let finalDisableReason = /** @type {MemoryDisableReason} */ (bEnt.disableReason || '');

    if (eCheck?.manualConflict && eCheck.persistedContent) {
      finalTitle = eCheck.persistedTitle || finalTitle;
      finalContent = eCheck.persistedContent;
      finalHash = computeSummaryContentHash(finalTitle, finalContent);
      finalUserEdited = true;
      finalManualConflict = true;
    }
    if (eCheck?.persistedDisabled) {
      finalDisableReason = 'user_disabled';
    }

    const existingIdx = space.entities.findIndex(
      (e) => e.entityId === bEnt.entityId || e.entryId === bEnt.entryId,
    );
    const prev = existingIdx >= 0 ? space.entities[existingIdx] : null;
    if (prev && prev.disableReason === 'user_disabled') {
      // 严守：用户已手动停用的实体卡绝不复活！
      finalDisableReason = 'user_disabled';
    }

    /** @type {MemoryEntitySnapshot} */
    const snap = {
      batchId: pending.batchId,
      startFloor: pending.startFloor,
      endFloor: pending.endFloor,
      sourceFingerprint: pending.sourceFingerprint,
      sourceFloorsSnapshot: JSON.parse(JSON.stringify(pending.sourceFloorsSnapshot || [])),
      revision: bEnt.revision || 1,
      title: finalTitle,
      content: finalContent,
      tags: [...(bEnt.tags || [])],
      name: bEnt.name,
      aliases: [...(bEnt.aliases || [])],
      ...(bEnt.sourceOrigin ? { sourceOrigin: bEnt.sourceOrigin } : {}),
      ...(bEnt.questStatus ? { questStatus: bEnt.questStatus } : {}),
      ...(bEnt.evidenceLevel ? { evidenceLevel: bEnt.evidenceLevel } : {}),
      fields: bEnt.fields ? JSON.parse(JSON.stringify(bEnt.fields)) : {},
      contentHash: finalHash,
      userEdited: finalUserEdited,
      savedAt: now,
    };

    const prevSnaps = Array.isArray(prev?.snapshots)
      ? prev.snapshots.filter((s) => s.batchId !== pending.batchId)
      : [];
    const nextSnaps = [...prevSnaps, snap].slice(-12);

    /** @type {MemoryEntityRecord} */
    const record = {
      entryId: prev?.entryId || bEnt.entryId,
      entityId: bEnt.entityId,
      kind: bEnt.kind,
      uid: prev?.uid || bEnt.uid,
      title: finalTitle,
      content: finalContent,
      tags: [...(bEnt.tags || [])],
      name: bEnt.name,
      aliases: [...(bEnt.aliases || [])],
      ...(bEnt.sourceOrigin ? { sourceOrigin: bEnt.sourceOrigin } : {}),
      ...(bEnt.questStatus ? { questStatus: bEnt.questStatus } : {}),
      ...(bEnt.evidenceLevel ? { evidenceLevel: bEnt.evidenceLevel } : {}),
      fields: bEnt.fields ? JSON.parse(JSON.stringify(bEnt.fields)) : {},
      hasUnverifiedQuotes: Boolean(bEnt.hasUnverifiedQuotes),
      createdBatchId: prev?.createdBatchId || pending.batchId,
      lastBatchId: pending.batchId,
      lastEndFloor: Math.max(prev?.lastEndFloor || 0, pending.endFloor),
      revision: bEnt.revision || (prev ? (prev.revision || 1) + 1 : 1),
      contentHash: finalHash,
      lastPluginContentHash: finalHash,
      status: 'confirmed',
      disableReason: finalDisableReason,
      userEdited: finalUserEdited,
      manualConflict: finalManualConflict,
      snapshots: nextSnaps,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      space.entities[existingIdx] = record;
    } else {
      space.entities.push(record);
    }
    maxUid = Math.max(maxUid, record.uid);
    committedEntities.push(record);
  }

  space.nextUid = Math.max(space.nextUid || 1, maxUid + 1);
  space.nextSeq = Math.max(space.nextSeq || 1, (space.nextSeq || 1) + 1);
  space.pendingBatch = null;
  recomputeSpaceRangesAndWatermark(space);
  return committedEntities;
}

/**
 * 最小安全提交协议（§2.2.1 & §2.3.2 & V33 / V34 / V36 / V46）：
 * 1) 先把带稳定 batchId 的多卡片待核对提案（纪要 + 选中人物/任务卡）落本机持久存储
 * 2) 按 spaceId 串行排队 + 前台优先（前台生成中自动延后未提交写入）
 * 3) 写入前复核身份、来源指纹与独立持久化书（保护手改版本 & 避让未知同名书）
 * 4) 调用安全写入 saveHostLorebookSafe 一次性原子化写入本批次全部条目（不踩踏 ST 另书延迟保存计时器）
 * 5) 必须经独立持久化视图 readHostLorebookPersistent 核验全批次 spaceId / batchId / contentHash 真实落盘后，才推进区间水位与开放召回
 *
 * @param {() => any} getContextFn
 * @param {MemorySummaryRecord} proposalInput
 * @param {{
 *   editedTitle?: string;
 *   editedContent?: string;
 *   entitySelections?: Array<{ entityId: string; selected: boolean; editedTitle?: string; editedContent?: string }>;
 *   isRetrySync?: boolean;
 *   signal?: AbortSignal;
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean;
 *   status: 'confirmed' | 'sync_failed' | 'deferred_foreground_busy' | 'manual_conflict_preserved' | 'source_invalidated' | 'aborted' | 'error';
 *   reason: string;
 *   userMessage: string;
 *   reconciledWithoutWrite?: boolean;
 *   space?: MemorySpaceState | null;
 *   entry?: MemorySummaryRecord | null;
 *   committedEntities?: MemoryEntityRecord[];
 * }>}
 */
export async function commitMemorySummaryProposal(getContextFn, proposalInput, options = {}) {
  if (options.signal?.aborted) {
    return {
      ok: false,
      status: 'aborted',
      reason: 'aborted',
      userMessage: '提炼或提交已取消，未写入记忆书。',
    };
  }
  const initialCtx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const initialIdentity = getMemorySpaceIdentityContext(initialCtx);
  if (!initialIdentity?.canBind) {
    return {
      ok: false,
      status: 'error',
      reason: 'space_identity_unavailable',
      userMessage: '当前账号或会话身份未确认，无法落盘前尘记忆。',
    };
  }
  const { spaceId: targetSpaceId } = computeDeterministicSpaceId(initialIdentity);

  // P0-1：跨聊提案强制校验（即便 A/B 复制了完全相同的楼层历史，也绝不跨聊写入）
  const propSpaceId = String(/** @type {any} */ (proposalInput)?.spaceId || '').trim();
  const propSessionSnap = /** @type {any} */ (proposalInput)?.sourceSessionSnapshot || null;
  if (
    (propSpaceId && propSpaceId !== targetSpaceId) ||
    (propSessionSnap && !isImportSessionSnapshotMatching(propSessionSnap, initialCtx))
  ) {
    return {
      ok: false,
      status: 'error',
      reason: 'session_switched_before_commit',
      userMessage: '提交已中止：草稿所属会话与当前会话不一致，未写入记忆书。',
    };
  }

  // 记录提炼/入队前的删书世代号：若删书发生在提炼开始后或排队期间，旧提案必须立即失效（P0-3 / F03）
  const currentDeleteGen = deletedSpaceGenerations.get(targetSpaceId) || 0;
  const propDeleteGen = /** @type {any} */ (proposalInput)?.spaceDeleteGen;
  const startDeleteGen =
    typeof propDeleteGen === 'number' && Number.isFinite(propDeleteGen)
      ? propDeleteGen
      : currentDeleteGen;
  if (currentDeleteGen !== startDeleteGen) {
    return {
      ok: false,
      status: 'error',
      reason: 'book_deleted_during_commit',
      userMessage: '提交已中止：该记忆书在提炼后已被删除，旧草稿不可重建原书。',
    };
  }

  // 将「读取最新书本记录 → 校验归属/中止/删书世代 → 合并增量变更 → 持久化回读 → 更新缓存」整体纳入按 spaceId 串行队列（P0-3 / R05 / R07）
  return runSerialDocTask(`memspace:${targetSpaceId}`, async () => {
    if (options.signal?.aborted) {
      return {
        ok: false,
        status: 'aborted',
        reason: 'aborted',
        userMessage: '提炼或提交已取消，未写入记忆书。',
      };
    }

    if ((deletedSpaceGenerations.get(targetSpaceId) || 0) !== startDeleteGen) {
      return {
        ok: false,
        status: 'error',
        reason: 'book_deleted_during_commit',
        userMessage: '提交已中止：该记忆书在并发操作中已被删除，未重新写入。',
      };
    }

    const liveCtx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
    const liveIdentity = getMemorySpaceIdentityContext(liveCtx);
    if (!liveIdentity?.canBind || computeDeterministicSpaceId(liveIdentity).spaceId !== targetSpaceId) {
      return {
        ok: false,
        status: 'sync_failed',
        reason: 'session_switched_before_commit',
        userMessage: '提交前会话或账号已切换，未写入记忆书。',
      };
    }
    if (propSessionSnap && !isImportSessionSnapshotMatching(propSessionSnap, liveCtx)) {
      return {
        ok: false,
        status: 'sync_failed',
        reason: 'session_switched_before_commit',
        userMessage: '提交前会话或账号已切换，未写入记忆书。',
      };
    }

    // 队列内实时读盘，绝不使用排队前的旧缓存快照覆盖并发手改/停用/删卡（P0-3 R05）
    const diskBook = await loadMemoryBookRecord(targetSpaceId);
    const existedOnDisk = Boolean(diskBook && diskBook.spaceId === targetSpaceId);
    const hasMetaMismatch = Boolean(
      liveIdentity.chatMetaSpaceId && liveIdentity.chatMetaSpaceId !== targetSpaceId,
    );
    /** @type {MemorySpaceState} */
    const space = existedOnDisk
      ? {
          ...createEmptySpaceState(liveIdentity),
          ...diskBook,
          confirmedRanges: mergeFloorRanges(diskBook.confirmedRanges || []),
          entries: Array.isArray(diskBook.entries) ? diskBook.entries : [],
          entities: Array.isArray(diskBook.entities) ? diskBook.entities : [],
          pendingBatch:
            diskBook.pendingBatch && typeof diskBook.pendingBatch === 'object'
              ? diskBook.pendingBatch
              : null,
        }
      : createEmptySpaceState(liveIdentity);
    if (hasMetaMismatch) {
      space.bindingStatus = 'needs_confirm';
      space.bindingConflictReason =
        '检测到聊天元数据中的记忆空间标识与当前存档身份不一致，已暂停读写，请确认归属。';
    }
    recomputeSpaceRangesAndWatermark(space);

    if (space.bindingStatus === 'needs_confirm') {
      return {
        ok: false,
        status: 'error',
        reason: 'space_binding_needs_confirm',
        userMessage: space.bindingConflictReason || '记忆空间归属待确认，已暂停写入。',
      };
    }
    if (!Array.isArray(space.entities)) space.entities = [];

    // 合并用户在预览文本框中的手工修改（手改优先）
    const cleanTitle = sanitizeDiagnosticText(
      typeof options.editedTitle === 'string' && options.editedTitle.trim()
        ? options.editedTitle.trim()
        : proposalInput.title,
      { maxChars: 120, preserveNewlines: false },
    );
    const cleanContent = proposalInput.noNewFacts
      ? ''
      : sanitizeDiagnosticText(
          typeof options.editedContent === 'string' ? options.editedContent : proposalInput.content,
          { maxChars: 3000, preserveNewlines: true },
        );

    if (!proposalInput.noNewFacts && !cleanContent.trim()) {
      return {
        ok: false,
        status: 'error',
        reason: 'empty_summary_content',
        userMessage: '纪要正文不能为空，请补充内容后再点击「确认落盘」。',
      };
    }

    const editedByUser =
      Boolean(proposalInput.userEdited) ||
      (typeof options.editedContent === 'string' &&
        options.editedContent.trim() !== proposalInput.content.trim()) ||
      (typeof options.editedTitle === 'string' &&
        options.editedTitle.trim() !== proposalInput.title.trim());

    const nextHash = computeSummaryContentHash(cleanTitle, cleanContent);

    // 准备同批次勾选的实体卡列表（基于队列内最新 space.entities / nextUid）
    /** @type {Array<Record<string, any>>} */
    let preparedBatchEntities = [];
    if (options.isRetrySync && Array.isArray(proposalInput.batchEntities)) {
      preparedBatchEntities = proposalInput.batchEntities;
    } else {
      const rawProposals = Array.isArray(proposalInput.entityProposals)
        ? proposalInput.entityProposals
        : [];
      const selMap = new Map();
      if (Array.isArray(options.entitySelections)) {
        for (const s of options.entitySelections) {
          if (s && s.entityId) selMap.set(s.entityId, s);
        }
      }
      let nextAllocUid = Math.max(space.nextUid || 1, (proposalInput.uid || 0) + 1);
      for (const ep of rawProposals) {
        if (!ep || !ep.entityId) continue;
        const selOverride = selMap.get(ep.entityId);
        const isSelected = selOverride ? Boolean(selOverride.selected) : ep.selected !== false;
        if (!isSelected) continue;

        const existingEnt = space.entities.find((e) => e.entityId === ep.entityId) || null;
        const preserveManualLocked =
          Boolean(existingEnt?.userEdited) &&
          !(
            typeof selOverride?.editedContent === 'string' &&
            selOverride.editedContent.trim() !== String(existingEnt?.content || '').trim()
          );

        const entTitleRaw = preserveManualLocked
          ? existingEnt.title
          : typeof selOverride?.editedTitle === 'string' && selOverride.editedTitle.trim()
            ? selOverride.editedTitle.trim()
            : ep.title;
        const entContentRaw = preserveManualLocked
          ? existingEnt.content
          : typeof selOverride?.editedContent === 'string'
            ? selOverride.editedContent
            : ep.content;

        const entTitle = sanitizeDiagnosticText(entTitleRaw || ep.title, {
          maxChars: 120,
          preserveNewlines: false,
        });
        const entContent = sanitizeDiagnosticText(entContentRaw || '', {
          maxChars: 3000,
          preserveNewlines: true,
        });
        if (!entContent.trim()) continue;

        const entUserEdited =
          Boolean(existingEnt?.userEdited) ||
          Boolean(ep.userEdited) ||
          (typeof selOverride?.editedContent === 'string' &&
            selOverride.editedContent.trim() !== String(ep.content || '').trim()) ||
          (typeof selOverride?.editedTitle === 'string' &&
            selOverride.editedTitle.trim() !== String(ep.title || '').trim());

        const entUid = existingEnt?.uid || nextAllocUid++;
        const entEntryId =
          existingEnt?.entryId ||
          `me_${ep.kind === 'quest' ? 'q' : 'c'}_${space.spaceShortCode}_${ep.entityId.slice(-6)}`;
        const entHash = computeSummaryContentHash(entTitle, entContent);

        preparedBatchEntities.push({
          entryId: entEntryId,
          entityId: ep.entityId,
          kind: ep.kind,
          uid: entUid,
          title: entTitle,
          content: entContent,
          tags: Array.isArray(ep.tags) ? [...ep.tags] : [],
          name: ep.name,
          aliases: Array.isArray(ep.aliases) ? [...ep.aliases] : [],
          ...(ep.sourceOrigin ? { sourceOrigin: ep.sourceOrigin } : {}),
          ...(ep.questStatus ? { questStatus: ep.questStatus } : {}),
          ...(ep.evidenceLevel ? { evidenceLevel: ep.evidenceLevel } : {}),
          fields: ep.fields ? JSON.parse(JSON.stringify(ep.fields)) : {},
          hasUnverifiedQuotes: Boolean(ep.hasUnverifiedQuotes && !entUserEdited),
          revision: existingEnt ? (existingEnt.revision || 1) + 1 : 1,
          contentHash: entHash,
          lastPluginContentHash: entHash,
          prevPersistedHash: existingEnt?.contentHash || '',
          disableReason: existingEnt?.disableReason === 'user_disabled' ? 'user_disabled' : '',
          userEdited: entUserEdited,
          manualConflict: false,
        });
      }
    }

    /** @type {MemorySummaryRecord} */
    const pending = {
      ...proposalInput,
      title: cleanTitle || proposalInput.title,
      content: cleanContent,
      contentHash: nextHash,
      lastPluginContentHash: nextHash,
      userEdited: editedByUser,
      batchEntities: preparedBatchEntities,
      status: 'pending_commit',
      updatedAt: new Date().toISOString(),
    };

    // 复核来源楼层完整性
    const recheckSource = verifyBatchSourceIntegrity(pending, getVisibleChatFloors(liveCtx));
    if (!recheckSource.valid) {
      pending.status = 'source_invalidated';
      pending.disableReason = 'source_invalidated';
      if (existedOnDisk) {
        space.pendingBatch = null;
        await persistSpaceState(space);
      }
      return {
        ok: false,
        status: 'source_invalidated',
        reason: recheckSource.reason,
        userMessage: '原对话楼层已变动（删楼/编辑/Swipe/换分支），该纪要批次已自动作废隔离，不会写入。',
        space,
        entry: pending,
      };
    }

    if (options.signal?.aborted) {
      return {
        ok: false,
        status: 'aborted',
        reason: 'aborted',
        userMessage: '提炼或提交已取消，未写入记忆书。',
        space,
        entry: pending,
      };
    }

    // 前台生成优先：若前台正在检索/生成，自动延后未提交写入（保留待核对提案）
    if (foregroundBusyChecker()) {
      pending.status = 'deferred_foreground_busy';
      space.pendingBatch = pending;
      await persistSpaceState(space, { bumpVersion: false });
      return {
        ok: false,
        status: 'deferred_foreground_busy',
        reason: 'foreground_generation_busy',
        userMessage: '前台对话正在生成，前尘写入已自动延后并保留草稿；本轮结束后可点击「仅重试同步」落盘。',
        space,
        entry: pending,
      };
    }

    // 零新增核查批次：仅在无实体卡时直接推进水位
    if (pending.noNewFacts && preparedBatchEntities.length === 0) {
      if (options.signal?.aborted) {
        return {
          ok: false,
          status: 'aborted',
          reason: 'aborted',
          userMessage: '提炼或提交已取消，未写入记忆书。',
          space,
          entry: pending,
        };
      }
      const committedEntities = applyConfirmedBatchToSpace(space, pending, null);
      await persistSpaceState(space);
      return {
        ok: true,
        status: 'confirmed',
        reason: 'zero_addition_verified',
        userMessage: `已记录 ${pending.startFloor}–${pending.endFloor} 层核查无新增（连续水位更新至第 ${space.lastSummarizedFloor} 楼）。`,
        reconciledWithoutWrite: true,
        space,
        entry: pending,
        committedEntities,
      };
    }

    // v2.0.3 独立记忆书库：固定展示编码书名 + 直接持久化至插件 IndexedDB（零宿主世界书探测/写入）
    const targetBookName =
      space.bookName ||
      buildMemoryBookDisplayName(space.charDisplayShort || 'Chat', space.spaceShortCode || '00000000', 0);
    space.bookName = targetBookName;
    runtimeKnownMemoryBooks.add(targetBookName);

    // 附带 1 张覆盖式实时状态锚点（仅保存在记忆书根级，绝不复制到每张纪要条目中，R11）
    try {
      const liveStateRec = await loadLiveStateForSpace(space.spaceId, liveCtx);
      if (liveStateRec && Number(liveStateRec.checkedFloor || 0) > 0) {
        const anchorPayload = serializeLiveStateAnchorPayload(liveStateRec);
        /** @type {any} */ (space).stateAnchorPayload = anchorPayload;
      }
    } catch {
      // 锚点序列化异常不阻断主记忆批次写入
    }

    // 异步读取状态锚点后、最终写入书库前，再次严格核对中止信号、删书世代与会话/来源一致性（R07 / P0-3）
    if (options.signal?.aborted) {
      return {
        ok: false,
        status: 'aborted',
        reason: 'aborted',
        userMessage: '提炼或提交已取消，未写入记忆书。',
        space,
        entry: pending,
      };
    }
    if ((deletedSpaceGenerations.get(targetSpaceId) || 0) !== startDeleteGen) {
      return {
        ok: false,
        status: 'error',
        reason: 'book_deleted_during_commit',
        userMessage: '提交已中止：该记忆书在并发操作中已被删除，未重新写入。',
      };
    }
    const finalLiveCtx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
    const finalIdentity = getMemorySpaceIdentityContext(finalLiveCtx);
    if (!finalIdentity.canBind || computeDeterministicSpaceId(finalIdentity).spaceId !== space.spaceId) {
      if (existedOnDisk) {
        pending.status = 'sync_failed';
        space.pendingBatch = pending;
        await persistSpaceState(space, { bumpVersion: false });
      }
      return {
        ok: false,
        status: 'sync_failed',
        reason: 'session_switched_before_commit',
        userMessage: '最终写入前会话或账号已切换，未写入记忆书。',
        space,
        entry: pending,
      };
    }
    const finalSourceCheck = verifyBatchSourceIntegrity(pending, getVisibleChatFloors(finalLiveCtx));
    if (!finalSourceCheck.valid) {
      pending.status = 'source_invalidated';
      pending.disableReason = 'source_invalidated';
      if (existedOnDisk) {
        space.pendingBatch = null;
        await persistSpaceState(space);
      }
      return {
        ok: false,
        status: 'source_invalidated',
        reason: finalSourceCheck.reason,
        userMessage: '最终写入前检测到原对话楼层已变动，已撤销并隔离该待提交批次。',
        space,
        entry: pending,
      };
    }

    // 先在内存快照后应用批次，再由 saveMemoryBookRecord 写入 IndexedDB 并立即回读核验
    const prevBookSnapshot = JSON.parse(JSON.stringify(space));
    let committedEntities = [];
    try {
      const pAny = /** @type {any} */ (pending);
      if (pAny.amCode) {
        const amNum = parseInt(String(pAny.amCode).replace(/^AM-/i, ''), 10) || 0;
        if (amNum > 0) {
          /** @type {any} */ (space).nextAmIndex = Math.max(
            Number(/** @type {any} */ (space).nextAmIndex || 1),
            amNum + 1,
          );
        }
      }
      if (pAny.questCounters && typeof pAny.questCounters === 'object') {
        /** @type {any} */ (space).nextMqIndex = Math.max(
          Number(/** @type {any} */ (space).nextMqIndex || 1),
          Number(pAny.questCounters.nextMqIndex || 1),
        );
        /** @type {any} */ (space).nextSqIndex = Math.max(
          Number(/** @type {any} */ (space).nextSqIndex || 1),
          Number(pAny.questCounters.nextSqIndex || 1),
        );
      }
      committedEntities = applyConfirmedBatchToSpace(space, pending, null);
      await persistSpaceState(space);
    } catch (persistErr) {
      // 失败回滚内存态，保留原待核对草稿供「仅重试同步」（0 额外模型调用）
      for (const key of Object.keys(space)) delete space[key];
      Object.assign(space, JSON.parse(JSON.stringify(prevBookSnapshot)));
      space.pendingBatch = { ...pending, status: 'sync_failed' };
      memorySpaceCache.set(space.spaceId, space);
      try {
        await persistSpaceState(space, { bumpVersion: false });
      } catch {
        // 即使回写草稿也失败，内存中仍保留 pendingBatch 供重试
      }
      return {
        ok: false,
        status: 'sync_failed',
        reason: 'memory_book_indexeddb_verify_failed',
        userMessage:
          '插件独立记忆书库写入或 IndexedDB 回读核验失败，进度未推进并已保留待核对草稿；请点「仅重试同步」（0 额外 AI 调用）。',
        space,
        entry: pending,
      };
    }

    // 将本批次归并进 AM 的近期存档 AR 标记为已归并（v2.0.10 S3）
    const committedArIds = Array.isArray(/** @type {any} */ (pending).linkedArIds)
      ? /** @type {any} */ (pending).linkedArIds
      : [];
    const committedAmCode = String(/** @type {any} */ (pending).amCode || pending.title || '').trim();
    if (committedArIds.length > 0 && committedAmCode) {
      try {
        await markArchiveRecordsMergedIntoAm(space.spaceId, committedArIds, committedAmCode, liveCtx);
      } catch {
        // ignore
      }
    }

    const finishedQuestIds = committedEntities
      .filter(
        (e) =>
          e.kind === 'quest' &&
          (e.questStatus === 'completed' || e.questStatus === 'failed' || e.questStatus === 'shelved'),
      )
      .map((e) => e.entityId);
    if (finishedQuestIds.length > 0) {
      try {
        await removeFinishedQuestsFromLiveState(space.spaceId, finishedQuestIds, liveCtx);
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      status: 'confirmed',
      reason: 'memory_book_persisted_and_verified',
      userMessage: `已安全落盘至插件独立记忆书库并经 IndexedDB 回读核验（1 条纪要${committedEntities.length > 0 ? ` + ${committedEntities.length} 张实体卡` : ''}，「${targetBookName}」，连续水位：第 ${space.lastSummarizedFloor} 楼）。`,
      reconciledWithoutWrite: false,
      space,
      entry: pending,
      committedEntities,
    };
  });
}

/**
 * 「仅重试同步」待核对提案（严格 0 辅助 AI 调用，先对账独立持久化视图再决定补登记/重写/保留人工冲突，V33 / V34 / V46）
 * - 若原对话楼层在待核对期间已变动，即使宿主迟到补写成功，也保持隔离绝不激活或推进水位！
 *
 * @param {() => any} getContextFn
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function retrySyncPendingMemoryBatch(getContextFn, options = {}) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space || !space.pendingBatch) {
    return {
      ok: false,
      status: /** @type {const} */ ('error'),
      reason: 'no_pending_batch',
      userMessage: '当前没有待重试同步的纪要批次。',
      space,
      entry: null,
    };
  }

  const pending = space.pendingBatch;
  // 先核验来源楼层完整性：若来源已失效，即便宿主迟到补写落盘也必须隔离！
  const liveFloors = getVisibleChatFloors(ctx);
  const srcCheck = verifyBatchSourceIntegrity(pending, liveFloors);
  if (!srcCheck.valid) {
    pending.status = 'source_invalidated';
    pending.disableReason = 'source_invalidated';
    const existingIdx = space.entries.findIndex((e) => e.entryId === pending.entryId);
    if (existingIdx >= 0) space.entries[existingIdx] = pending;
    else space.entries.push(pending);
    const disableIds = [pending.entryId];
    for (const bEnt of pending.batchEntities || []) {
      disableIds.push(bEnt.entryId);
    }
    space.pendingBatch = null;
    recomputeSpaceRangesAndWatermark(space);
    await persistSpaceState(space);
    // 尽最大努力把可能迟到补写到世界书的条目置为 disable: true
    await bestEffortSyncDisabledToBook(space, disableIds, ctx);
    return {
      ok: false,
      status: /** @type {const} */ ('source_invalidated'),
      reason: srcCheck.reason,
      userMessage: '检测到原对话楼层已失效，迟到批次已保持隔离、不生效、不推进水位。',
      space,
      entry: pending,
    };
  }

  return commitMemorySummaryProposal(getContextFn, pending, {
    isRetrySync: true,
    signal: options.signal,
  });
}

/**
 * 用户主动放弃当前待核对/失败草稿
 * @param {() => any} getContextFn
 * @returns {Promise<{ ok: boolean; space: MemorySpaceState | null }>}
 */
export async function discardPendingMemoryBatch(getContextFn) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) return { ok: false, space: null };
  space.pendingBatch = null;
  await persistSpaceState(space);
  return { ok: true, space };
}

/**
 * 用户手动停用或重新启用单条已确认纪要或实体卡（独立记录 user_disabled，绝不被重载或回退复活，V36 / V44）
 * @param {() => any} getContextFn
 * @param {string} entryId
 * @param {boolean} disabled
 * @returns {Promise<{ ok: boolean; reason: string; space: MemorySpaceState | null }>}
 */
export async function setMemoryEntryUserDisabled(getContextFn, entryId, disabled) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const identity = getMemorySpaceIdentityContext(ctx);
  if (!identity?.canBind) return { ok: false, reason: 'space_unavailable', space: null };
  const { spaceId } = computeDeterministicSpaceId(identity);
  const res = await setManagedMemoryBookEntryDisabled(spaceId, entryId, disabled);
  if (!res.ok) {
    return {
      ok: false,
      reason: res.reason || 'memory_book_write_failed',
      space: /** @type {MemorySpaceState | null} */ (memorySpaceCache.get(spaceId) || null),
    };
  }
  return {
    ok: true,
    reason: disabled ? 'user_disabled' : 'enabled',
    space: /** @type {MemorySpaceState | null} */ (res.book || memorySpaceCache.get(spaceId) || null),
  };
}

/**
 * 为前台检索管线加载当前会话有效的前尘记忆条目（纪要 + 角色动态卡 + 任务与约定卡，§2.4 & V32/V36/V37/V38/V48）
 * - 自动执行来源楼层即时撤销与实体快照回退复核（即使世界书停用尚未落盘，失效事实绝不进入候选）
 * - 自动核查专属记忆书是否被用户手动原生绑定到宿主（冲突时暂停插件重复注入）
 * - 自动同步世界书中的人工手改与人工禁用（手改优先、user_disabled 绝不复活）
 * - 按 recentWindowFloors 拆分：
 *   - recentDirectEntries：endFloor <= currentFloor - recentWindowFloors 的最近 <= 3 条纪要（直发并移出辅助目录防重）
 *   - onDemandEntries：跨界/更早历史纪要 + 全部有效角色动态卡 + 进行中/已归档任务卡（全链路保留 source: 'memory' 与 memoryKind）
 *
 * @param {any} ctx
 * @param {Record<string, any>} config
 * @param {{
 *   hostBindings?: ReturnType<typeof inspectHostWorldbookBindingsSync>;
 *   signal?: AbortSignal;
 *   previewChars?: number;
 * }} [options]
 * @returns {Promise<{
 *   spaceId: string;
 *   bookName: string;
 *   nativeBindConflict: boolean;
 *   nativeBindConflictLabel: string;
 *   memorySpaceSig: string;
 *   recentDirectEntries: ReadonlyArray<Record<string, any>>;
 *   onDemandEntries: ReadonlyArray<Record<string, any>>;
 * }>}
 */
export async function loadActiveMemoryForRetrieval(ctx, config, options = {}) {
  const emptyRes = {
    spaceId: '',
    bookName: '',
    nativeBindConflict: false,
    nativeBindConflictLabel: '',
    memorySpaceSig: '',
    recentDirectEntries: Object.freeze([]),
    onDemandEntries: Object.freeze([]),
  };

  if (!config?.memoryConfig?.enabled) {
    return emptyRes;
  }

  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) {
    return emptyRes;
  }
  if (space.bindingStatus !== 'bound') {
    return {
      ...emptyRes,
      spaceId: space.spaceId,
      bookName: space.bookName || '',
      bindingStatus: space.bindingStatus,
      memorySpaceSig: `${space.spaceId}:needs_confirm`,
      liveStateBlock: null,
    };
  }
  if (!Array.isArray(space.entities)) space.entities = [];

  // v2.0.3：前尘记忆书完全由插件独立 IndexedDB 托管，不再巡检宿主世界书绑定/不再对账宿主书。
  // 2. 撤销与回退优先：立即按实时可见楼层校验来源完整性（删楼/编辑/Swipe/换分支即时隔离或快照回退！V37 / V47）
  const { invalidatedIds, rolledBackIds, changed: integrityChanged } =
    reconcileSpaceSourceIntegritySync(space, ctx);

  if (integrityChanged) {
    await persistSpaceState(space, { bumpVersion: false });
  }

  // 4. 仅收集已独立核验确认（status === 'confirmed'）、非空且未被停用/撤销的纪要与实体卡
  const activeRecords = space.entries
    .filter(
      (rec) =>
        rec.status === 'confirmed' &&
        !rec.noNewFacts &&
        !rec.disableReason &&
        typeof rec.content === 'string' &&
        rec.content.trim().length > 0,
    )
    .sort((a, b) => (a.endFloor !== b.endFloor ? a.endFloor - b.endFloor : a.startFloor - b.startFloor));

  const enableFactionCards = Boolean(config?.memoryConfig?.enableFactionCards);
  const activeEntities = space.entities
    .filter(
      (ent) =>
        ent.status === 'confirmed' &&
        !ent.disableReason &&
        !(ent.kind === 'faction' && !enableFactionCards) &&
        !(ent.kind === 'quest' && ent.questStatus && ent.questStatus !== 'active') &&
        typeof ent.content === 'string' &&
        ent.content.trim().length > 0,
    )
    .sort((a, b) => {
      // 目录排布优先级：进行中任务 > 近期角色 > 归档任务
      const rankOf = (/** @type {MemoryEntityRecord} */ x) =>
        x.kind === 'quest' && x.questStatus === 'active'
          ? 3
          : x.kind === 'character'
            ? 2
            : 1;
      const diff = rankOf(b) - rankOf(a);
      if (diff !== 0) return diff;
      return (b.lastEndFloor || 0) - (a.lastEndFloor || 0);
    });

  // 4.5 同步校验并格式化高频实时状态表（0 额外模型调用瞬时回退 + 跨层 user_disabled 隔离 + 空库从锚点卡自愈恢复）
  const disabledEntityIds = new Set(
    space.entities
      .filter((ent) => ent.disableReason === 'user_disabled' && ent.entityId)
      .map((ent) => ent.entityId),
  );
  let liveStateBlock = null;
  try {
    const preLive = await loadLiveStateForSpace(space.spaceId, ctx);
    if (
      Number(preLive?.checkedFloor || 0) === 0 &&
      !preLive?.currentState?.timeAndPlace?.scene &&
      typeof /** @type {any} */ (space).stateAnchorPayload === 'string' &&
      /** @type {any} */ (space).stateAnchorPayload.trim()
    ) {
      try {
        const anchorPayload = JSON.parse(/** @type {any} */ (space).stateAnchorPayload);
        if (anchorPayload && anchorPayload.spaceId === space.spaceId && space.bindingStatus === 'bound') {
          const restored = restoreLiveStateRecordFromAnchorPayload(space.spaceId, anchorPayload);
          await saveLiveStateForSpace(restored, ctx);
        }
      } catch {
        // 锚点内容损坏时忽略，继续以空高频状态运行
      }
    }
    const liveRecon = await reconcileLiveStateWithVisibleFloors(space.spaceId, ctx, {
      disabledEntityIds,
    });
    const formattedLive = formatLiveStateForPrompt(liveRecon.rec, { disabledEntityIds });
    if (formattedLive.hasContent) {
      liveStateBlock = {
        checkedFloor: formattedLive.checkedFloor,
        text: formattedLive.text,
        previewText: formattedLive.previewText,
        estimatedTokens: formattedLive.estimatedTokens,
      };
    }
  } catch {
    liveStateBlock = null;
  }

  if (activeRecords.length === 0 && activeEntities.length === 0 && !liveStateBlock) {
    return {
      spaceId: space.spaceId,
      bookName: space.bookName,
      nativeBindConflict: false,
      nativeBindConflictLabel: '',
      memorySpaceSig: `${space.spaceId}:empty`,
      recentDirectEntries: Object.freeze([]),
      onDemandEntries: Object.freeze([]),
      liveStateBlock: null,
    };
  }

  // 5. 近期衔接分流 (§2.4.2 & V38 / V48)：
  //    - 仅取 endFloor <= currentFloor - recentWindowFloors 的最近 <= 3 条纪要直发并移出辅助目录
  //    - 跨越窗口边界的纪要、更早历史纪要以及全部有效角色卡/任务卡/势力卡进入按需候选目录
  const liveFloors = getVisibleChatFloors(ctx);
  const currentFloor = liveFloors.length;
  const recentWindowFloors = Math.max(0, Number(config.memoryConfig?.recentWindowFloors ?? 10));
  const maxRecent = Math.min(3, Math.max(0, Number(config.memoryConfig?.maxRecentSummaries ?? 3)));
  const windowCutoff = currentFloor - recentWindowFloors;

  const eligibleForRecent = activeRecords.filter((rec) => rec.endFloor <= windowCutoff);
  const recentPicked =
    maxRecent > 0 ? eligibleForRecent.slice(Math.max(0, eligibleForRecent.length - maxRecent)) : [];
  const recentIdSet = new Set(recentPicked.map((r) => r.entryId));
  const onDemandSummaries = activeRecords.filter((rec) => !recentIdSet.has(rec.entryId));

  const previewChars = Math.max(20, Number(options.previewChars) || 80);

  /**
   * @param {MemorySummaryRecord} rec
   * @param {'recent_continuity' | 'on_demand'} memoryMode
   */
  const toStandardSummaryEntry = (rec, memoryMode) => {
    const cleanContent = rec.content.trim();
    const compactPreview = Array.from(cleanContent.replace(/\s+/g, ' '))
      .slice(0, previewChars)
      .join('');
    return Object.freeze({
      sourceKey: `mem:${space.spaceId}:${rec.entryId}`,
      version: `${rec.revision}_${rec.contentHash}`,
      title: rec.title,
      content: cleanContent,
      tags: Object.freeze(Array.isArray(rec.tags) ? [...rec.tags] : []),
      source: /** @type {const} */ ('memory'),
      scope: /** @type {const} */ ('chat'),
      bookName: space.bookName,
      primaryKey: '',
      nativeTriggerEligible: false,
      nativeTriggerBlockReason: 'memory_direct_only',
      preview: compactPreview,
      meta: Object.freeze({
        floorRange: /** @type {[number, number]} */ ([rec.startFloor, rec.endFloor]),
        memoryKind: /** @type {const} */ ('summary'),
        memoryMode,
        spaceId: space.spaceId,
        entryId: rec.entryId,
        batchId: rec.batchId,
      }),
    });
  };

  /**
   * @param {MemoryEntityRecord} ent
   */
  const toStandardEntityEntry = (ent) => {
    const cleanContent = ent.content.trim();
    const compactPreview = Array.from(cleanContent.replace(/\s+/g, ' '))
      .slice(0, previewChars)
      .join('');
    const baseTags = Array.isArray(ent.tags) ? [...ent.tags] : [];
    return Object.freeze({
      sourceKey: `mem:${space.spaceId}:${ent.entryId}`,
      version: `${ent.revision}_${ent.contentHash}`,
      title: ent.title,
      content: cleanContent,
      tags: Object.freeze(baseTags),
      source: /** @type {const} */ ('memory'),
      scope: /** @type {const} */ ('chat'),
      bookName: space.bookName,
      primaryKey: '',
      nativeTriggerEligible: false,
      nativeTriggerBlockReason: 'memory_direct_only',
      preview: compactPreview,
      meta: Object.freeze({
        floorRange: /** @type {[number, number]} */ ([ent.lastEndFloor || 0, ent.lastEndFloor || 0]),
        lastEndFloor: ent.lastEndFloor || 0,
        memoryKind: ent.kind,
        memoryMode: /** @type {const} */ ('on_demand'),
        entityId: ent.entityId,
        ...(ent.kind === 'character' && ent.sourceOrigin ? { sourceOrigin: ent.sourceOrigin } : {}),
        ...(ent.kind === 'quest' && ent.questStatus ? { questStatus: ent.questStatus } : {}),
        ...(ent.kind === 'quest' && ent.evidenceLevel ? { evidenceLevel: ent.evidenceLevel } : {}),
        spaceId: space.spaceId,
        entryId: ent.entryId,
        batchId: ent.lastBatchId,
      }),
    });
  };

  const recentDirectEntries = Object.freeze(
    recentPicked.map((r) => toStandardSummaryEntry(r, 'recent_continuity')),
  );
  const onDemandEntries = Object.freeze([
    ...onDemandSummaries.map((r) => toStandardSummaryEntry(r, 'on_demand')),
    ...activeEntities.map((e) => toStandardEntityEntry(e)),
  ]);

  const memorySpaceSig = hashStringFNV1a(
    JSON.stringify({
      spaceId: space.spaceId,
      currentFloor,
      windowCutoff,
      liveState: liveStateBlock ? `${liveStateBlock.checkedFloor}:${liveStateBlock.text}` : '',
      recent: recentPicked.map((r) => `${r.entryId}@${r.contentHash}`),
      onDemand: onDemandSummaries.map((r) => `${r.entryId}@${r.contentHash}`),
      entities: activeEntities.map(
        (e) => `${e.entryId}@${e.contentHash}:${e.questStatus || ''}:${e.disableReason || ''}`,
      ),
    }),
  );

  return {
    spaceId: space.spaceId,
    bookName: space.bookName,
    nativeBindConflict: false,
    nativeBindConflictLabel: '',
    memorySpaceSig,
    recentDirectEntries,
    onDemandEntries,
    liveStateBlock,
  };
}

/**
 * 供设置面板读取当前会话的前尘记忆完整状态摘要（只读视图）
 * @param {any} [ctx]
 */
export async function inspectCurrentMemorySpaceForUI(ctx = getHostContext()) {
  const identity = getMemorySpaceIdentityContext(ctx);
  const visibleFloors = getVisibleChatFloors(ctx);
  if (!identity.canBind) {
    return {
      available: false,
      reason: !identity.accountConfirmed
        ? '当前账号身份未确认，已暂停前尘记忆功能。'
        : '请先打开一个角色对话后使用前尘记忆管理。',
      identity,
      totalVisibleFloors: visibleFloors.length,
      space: null,
      suggestedRange: null,
      nativeBindConflict: false,
      nativeBindConflictLabel: '',
    };
  }

  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (space && space.bindingStatus === 'bound') {
    const { changed, invalidatedIds, rolledBackIds } = reconcileSpaceSourceIntegritySync(space, ctx);
    if (changed) {
      await persistSpaceState(space, { bumpVersion: false });
      void bestEffortSyncDisabledToBook(space, invalidatedIds, ctx, rolledBackIds);
    }
  }

  // 独立托管记忆书库与宿主世界书列表完全隔离，不再存在宿主原生绑定冲突。
  const nativeBindConflict = false;
  const nativeBindConflictLabel = '';

  const suggestedRange = space
    ? suggestNextFloorRange(visibleFloors.length, space.confirmedRanges, 10)
    : null;

  return {
    available: true,
    reason: '',
    identity,
    totalVisibleFloors: visibleFloors.length,
    space,
    suggestedRange,
    nativeBindConflict,
    nativeBindConflictLabel,
  };
}

/**
 * 低频长久自动整理入口（v2.0 Batch 2 §2.4.1）：
 * - 按「自连续水位起累计已完成可见楼层 >= autoSummarizeEveryNTurns（默认 6）」与「区间累计有效可见字符 >= autoSummarizeMinChars（默认 600）」联合判断
 * - 短句保护铁律：字数阈值仅决定何时启动后台自动整理，绝不在整理区间内跳过任何短句（如「我答应」「钥匙给你」）
 * - after_reply 模式下默认跳过最新 1 轮防 Swipe 浪费；复用 saveHostLorebookSafe、前台优先延后与独立持久化核验
 *
 * @param {() => any} getContextFn
 * @param {{ signal?: AbortSignal; skipNewestTurns?: number; triggerSource?: string; isForegroundBusy?: () => boolean }} [options]
 * @returns {Promise<{ ok: boolean; triggered: boolean; reason: string; targetRange?: [number, number]; status?: string }>}
 */
export async function maybeRunAutoMemoryConsolidation(getContextFn, options = {}) {
  const startedAt = performance.now();
  const triggerSource =
    typeof options.triggerSource === 'string' && options.triggerSource ? options.triggerSource : 'auto';
  if (typeof options.isForegroundBusy === 'function' && options.isForegroundBusy()) {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'deferred_foreground_busy',
      elapsedMs: 0,
    });
    return { ok: false, triggered: false, reason: 'deferred_foreground_busy' };
  }
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  if (!ctx) return { ok: false, triggered: false, reason: 'missing_context' };

  const cfg = getConfig(() => ctx);
  if (!cfg.memoryConfig?.enabled) {
    return { ok: false, triggered: false, reason: 'memory_disabled' };
  }

  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) return { ok: false, triggered: false, reason: 'space_unavailable' };
  if (space.bindingStatus === 'needs_confirm') {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'binding_needs_confirm',
      elapsedMs: performance.now() - startedAt,
    });
    return { ok: false, triggered: false, reason: 'binding_needs_confirm' };
  }
  if (space.pendingBatch) {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'pending_batch_exists',
      elapsedMs: performance.now() - startedAt,
    });
    return { ok: false, triggered: false, reason: 'pending_batch_exists' };
  }

  const visibleFloors = getVisibleChatFloors(ctx);
  const skipNewest = Math.max(0, Number(options.skipNewestTurns ?? 0));
  const eligibleEnd = visibleFloors.length - skipNewest;
  const startFloor = Math.max(1, (space.lastSummarizedFloor || 0) + 1);
  if (eligibleEnd < startFloor) {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'no_new_eligible_floors',
      elapsedMs: performance.now() - startedAt,
    });
    return { ok: false, triggered: false, reason: 'no_new_eligible_floors' };
  }

  const everyNTurns = Math.max(3, Math.min(20, Number(cfg.memoryConfig?.autoSummarizeEveryNTurns ?? 6)));
  const minChars = Math.max(100, Math.min(5000, Number(cfg.memoryConfig?.autoSummarizeMinChars ?? 600)));

  const candidateFloors = visibleFloors.filter((f) => f.floor >= startFloor && f.floor <= eligibleEnd);
  if (candidateFloors.length < everyNTurns) {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'below_turn_threshold',
      elapsedMs: performance.now() - startedAt,
    });
    return { ok: false, triggered: false, reason: 'below_turn_threshold' };
  }

  let totalChars = 0;
  for (const f of candidateFloors) {
    totalChars += Array.from(f.text || '').length;
  }
  if (totalChars < minChars) {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'below_char_threshold',
      elapsedMs: performance.now() - startedAt,
    });
    return { ok: false, triggered: false, reason: 'below_char_threshold' };
  }

  const credCheck = hasValidAuxiliaryCredentials(cfg, ctx);
  if (!credCheck.ready) {
    emitMemoryConsolidationLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: credCheck.reason || 'missing_auxiliary_credentials',
      elapsedMs: performance.now() - startedAt,
      diagnostics: { provider: credCheck.provider, model: '' },
    });
    return {
      ok: false,
      triggered: false,
      reason: credCheck.reason || 'missing_auxiliary_credentials',
    };
  }

  const activeProf = getActiveProfile(cfg, space.accountScopeKey);
  const batchLimit = Math.max(
    4,
    Math.min(8, Number(cfg.memoryConfig?.autoMemoryBatchMaxFloors ?? 6) || 6),
  );
  /** @type {Array<{ targetRange: [number, number]; ok: boolean; reason: string; status?: string }>} */
  const batches = [];
  let cursor = startFloor;
  let lastCommitStatus = '';
  let lastReason = 'auto_consolidated';
  let lastOk = true;
  let guardSteps = 0;
  const maxBatchSteps = Math.max(16, Math.ceil((eligibleEnd - startFloor + 1) / 1) + 4);
  while (cursor <= eligibleEnd && guardSteps < maxBatchSteps) {
    guardSteps += 1;
    if (options.signal?.aborted) {
      lastOk = false;
      lastReason = 'aborted';
      break;
    }
    const currentSpace = await getOrLoadCurrentMemorySpace(ctx);
    const currentStart = Math.max(1, Number(currentSpace?.lastSummarizedFloor || 0) + 1);
    const scanStart = Math.max(cursor, currentStart);
    if (scanStart > eligibleEnd) break;
    const gaps = computeUncoveredSubRanges(scanStart, eligibleEnd, currentSpace?.confirmedRanges || []);
    if (gaps.length === 0) {
      cursor = eligibleEnd + 1;
      break;
    }
    const [gapStart, gapEnd] = gaps[0];
    const batchStart = gapStart;
    const batchEnd = Math.min(gapEnd, batchStart + batchLimit - 1);
    const batchStartedAt = performance.now();
    emitMemoryConsolidationLifecycle({
      phase: 'start',
      triggerSource,
      reason: `automem_start (${batchStart}-${batchEnd})`,
      targetRange: [batchStart, batchEnd],
      elapsedMs: 0,
      diagnostics: { provider: activeProf.provider, model: activeProf.model || 'auto' },
    });

    const extRes = await extractManualSummaryProposal(getContextFn, {
      startFloor: batchStart,
      endFloor: batchEnd,
      onlyFillGaps: true,
      signal: options.signal,
      triggerSource,
    });
    if (!extRes.ok || !extRes.proposal) {
      if (extRes.reason === 'range_already_confirmed') {
        cursor = batchEnd + 1;
        continue;
      }
      const reason = extRes.reason || 'auto_extract_failed';
      const finishReason = extRes.finishReason ?? null;
      batches.push({ targetRange: [batchStart, batchEnd], ok: false, reason });
      emitMemoryConsolidationLifecycle({
        phase: reason === 'aborted' ? 'skipped' : 'error',
        triggerSource,
        reason,
        targetRange: [batchStart, batchEnd],
        elapsedMs: performance.now() - startedAt,
        diagnostics: {
          provider: activeProf.provider,
          model: activeProf.model || 'auto',
          finishReason,
          userMessage: extRes.userMessage || '',
        },
      });
      return {
        ok: false,
        triggered: true,
        reason,
        targetRange: [batchStart, batchEnd],
        batches,
        finishReason,
        userMessage: extRes.userMessage || '',
      };
    }

    const actualStart = Math.max(batchStart, Number(extRes.proposal.startFloor) || batchStart);
    const actualEnd = Math.max(actualStart, Number(extRes.proposal.endFloor) || batchEnd);
    const entitySelections = Array.isArray(extRes.proposal.entityProposals)
      ? extRes.proposal.entityProposals.map((ep) => ({
          entityId: ep.entityId,
          selected: true,
        }))
      : [];

    const commitRes = await commitMemorySummaryProposal(getContextFn, extRes.proposal, {
      signal: options.signal,
      entitySelections,
    });
    lastCommitStatus = commitRes.status || '';
    lastReason = commitRes.reason || (commitRes.ok ? 'auto_consolidated' : 'auto_commit_failed');
    lastOk = Boolean(commitRes.ok);
    batches.push({
      targetRange: [actualStart, actualEnd],
      ok: lastOk,
      reason: lastReason,
      status: lastCommitStatus,
    });
    emitMemoryConsolidationLifecycle({
      phase: lastOk ? 'success' : 'error',
      triggerSource,
      reason: lastReason,
      targetRange: [actualStart, actualEnd],
      elapsedMs: performance.now() - batchStartedAt,
      diagnostics: { provider: activeProf.provider, model: activeProf.model || 'auto' },
    });
    if (!lastOk) {
      return {
        ok: false,
        triggered: true,
        reason: lastReason,
        status: lastCommitStatus,
        targetRange: [actualStart, actualEnd],
        batches,
      };
    }
    const watermarkNext = Number(commitRes.space?.lastSummarizedFloor || 0) + 1;
    cursor = Math.max(actualEnd + 1, watermarkNext);
  }

  const reportedStart = batches.length > 0 ? batches[0].targetRange[0] : startFloor;
  const reportedEnd =
    batches.length > 0
      ? batches[batches.length - 1].targetRange[1]
      : Math.max(startFloor, Math.min(eligibleEnd, cursor - 1));
  return {
    ok: lastOk,
    triggered: batches.length > 0,
    reason: lastReason,
    status: lastCommitStatus,
    targetRange: [reportedStart, reportedEnd],
    batches,
  };
}

// ============================================================================
// v2.0.3 插件独立托管记忆书库：跨对话列表、单卡手改/停用/删除、整本删除、JSON 备份导入导出
// ============================================================================

/**
 * @param {Record<string, any>} book
 * @returns {{ summary: number; character: number; quest: number; faction: number; total: number }}
 */
function countManagedMemoryBookCards(book) {
  const summaries = (Array.isArray(book?.entries) ? book.entries : []).filter(
    (e) => e && !e.noNewFacts,
  );
  const entities = Array.isArray(book?.entities) ? book.entities : [];
  const character = entities.filter((e) => e && e.kind === 'character').length;
  const quest = entities.filter((e) => e && e.kind === 'quest').length;
  const faction = entities.filter((e) => e && e.kind === 'faction').length;
  return {
    summary: summaries.length,
    character,
    quest,
    faction,
    total: summaries.length + entities.length,
  };
}

/**
 * 列出插件托管的全部 SR-Mem-* 记忆书（跨角色、跨对话；只读，不触碰宿主世界书）
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listManagedMemoryBooks() {
  const records = await listMemoryBookRecords();
  return records
    .filter(
      (book) =>
        book &&
        typeof book.spaceId === 'string' &&
        book.spaceId.trim() &&
        typeof book.bookName === 'string' &&
        book.bookName.startsWith(MEMORY_BOOK_PREFIX),
    )
    .map((book) => ({
      ...book,
      entries: Array.isArray(book.entries) ? book.entries : [],
      entities: Array.isArray(book.entities) ? book.entities : [],
      confirmedRanges: Array.isArray(book.confirmedRanges) ? book.confirmedRanges : [],
      counts: countManagedMemoryBookCards(book),
      updatedAt: typeof book.updatedAt === 'string' && book.updatedAt ? book.updatedAt : book.savedAt || '',
    }));
}

/**
 * 直接手改插件记忆书中的单张卡片标题/正文，自动标记 userEdited 并递增 revision/contentHash
 * @param {string} spaceId
 * @param {string} entryId
 * @param {{ title?: string; content?: string }} updates
 * @returns {Promise<{ ok: boolean; reason?: string; userMessage?: string; book?: Record<string, any>; entry?: Record<string, any> }>}
 */
export async function updateManagedMemoryBookEntry(spaceId, entryId, updates) {
  const cleanSpaceId = String(spaceId || '').trim();
  if (!cleanSpaceId) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
  return runSerialDocTask(`memspace:${cleanSpaceId}`, async () => {
    const book = await loadMemoryBookRecord(cleanSpaceId);
    if (!book) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
    if (!Array.isArray(book.entries)) book.entries = [];
    if (!Array.isArray(book.entities)) book.entities = [];
    const target =
      book.entries.find((/** @type {any} */ e) => e && e.entryId === entryId) ||
      book.entities.find((/** @type {any} */ e) => e && (e.entryId === entryId || e.entityId === entryId));
    if (!target) return { ok: false, reason: 'entry_not_found', userMessage: '未找到目标卡片。' };

    const nextTitle =
      typeof updates?.title === 'string' && updates.title.trim()
        ? sanitizeDiagnosticText(updates.title.trim(), { maxChars: 120, preserveNewlines: false })
        : target.title;
    const nextContent =
      typeof updates?.content === 'string' ? updates.content : target.content;
    const cleanContent = sanitizeDiagnosticText(String(nextContent || ''), {
      maxChars: 6000,
      preserveNewlines: true,
    });
    if (!cleanContent.trim()) {
      return { ok: false, reason: 'empty_content', userMessage: '卡片正文不能为空。' };
    }
    target.title = nextTitle;
    target.content = cleanContent;
    if (typeof updates?.questStatus === 'string' && updates.questStatus.trim()) {
      target.questStatus = updates.questStatus.trim();
      if (target.fields && typeof target.fields === 'object') {
        target.fields.questStatus = target.questStatus;
      }
    }
    if (typeof updates?.overview === 'string') {
      target.overview = sanitizeDiagnosticText(updates.overview.trim(), {
        maxChars: 120,
        preserveNewlines: false,
      });
    }
    if (typeof updates?.timeSpan === 'string') {
      target.timeSpan = sanitizeDiagnosticText(updates.timeSpan.trim(), {
        maxChars: 120,
        preserveNewlines: false,
      });
    }
    if (typeof updates?.linkedArRange === 'string') {
      target.linkedArRange = sanitizeDiagnosticText(updates.linkedArRange.trim(), {
        maxChars: 80,
        preserveNewlines: false,
      });
    }
    if (updates?.fields && typeof updates.fields === 'object' && !Array.isArray(updates.fields)) {
      const nextFields = { ...(target.fields && typeof target.fields === 'object' ? target.fields : {}) };
      for (const [fk, fv] of Object.entries(updates.fields)) {
        if (typeof fv === 'string') {
          nextFields[fk] = sanitizeDiagnosticText(fv.trim(), { maxChars: 1200, preserveNewlines: true });
        } else if (Array.isArray(fv) || typeof fv === 'number' || typeof fv === 'boolean') {
          nextFields[fk] = fv;
        }
      }
      target.fields = nextFields;
    }
    target.userEdited = true;
    target.contentHash = computeSummaryContentHash(target.title, target.content);
    target.lastPluginContentHash = target.contentHash;
    target.revision = (Number(target.revision) || 1) + 1;
    target.updatedAt = new Date().toISOString();
    book.updatedAt = new Date().toISOString();
    try {
      const saved = await saveMemoryBookRecord(book.spaceId, book, { bumpVersion: true });
      memorySpaceCache.set(book.spaceId, saved);
      notifyMemoryStateListeners(book.spaceId);
      return {
        ok: true,
        book: saved,
        entry:
          saved.entries?.find((e) => e.entryId === entryId) ||
          saved.entities?.find((e) => e.entryId === entryId || e.entityId === entryId),
      };
    } catch {
      return { ok: false, reason: 'memory_book_write_failed', userMessage: '手改记忆卡片写入 IndexedDB 核验失败，请重试。' };
    }
  });
}

/**
 * 辅助 AI 定向精准还原：按已命中阶段纪要 AM 的「对应存档」指针读取对应 AR（含重要对话），
 * 仅用于辅助侧细节核对，绝不将 AR 直灌主 AI 提示词（v2.0.10 S3-2）。
 * @param {string} spaceId
 * @param {Record<string, any>} memoEntry
 * @param {any} [ctx]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function resolveLinkedArchiveRecordsForMemo(spaceId, memoEntry, ctx = getHostContext()) {
  if (!spaceId || !memoEntry || typeof memoEntry !== 'object') return [];
  const liveRec = await loadLiveStateForSpace(spaceId, ctx).catch(() => null);
  const allAr = Array.isArray(liveRec?.archiveRecords) ? liveRec.archiveRecords : [];
  if (allAr.length === 0) return [];

  const linkedIds = Array.isArray(memoEntry.linkedArIds) ? memoEntry.linkedArIds.filter(Boolean) : [];
  if (linkedIds.length > 0) {
    const idSet = new Set(linkedIds);
    return allAr.filter((ar) => ar && idSet.has(ar.arCode));
  }

  // 兜底：按 linkedArRange（如 "AR-1 ~ AR-5"）解析起止编号定向读取
  const rangeStr = String(memoEntry.linkedArRange || '').trim();
  const rangeMatch = rangeStr.match(/AR-(\d+)\s*[~～-]\s*AR-(\d+)/i);
  if (rangeMatch) {
    const lo = parseInt(rangeMatch[1], 10);
    const hi = parseInt(rangeMatch[2], 10);
    return allAr.filter((ar) => {
      const n = parseInt(String(ar?.arCode || '').replace(/^AR-/i, ''), 10) || 0;
      return n >= lo && n <= hi;
    });
  }
  const singleMatch = rangeStr.match(/AR-(\d+)/i);
  if (singleMatch) {
    const code = `AR-${parseInt(singleMatch[1], 10)}`;
    return allAr.filter((ar) => ar && ar.arCode === code);
  }
  return [];
}

/**
 * 切换托管记忆书单卡的 user_disabled（停用/恢复），独立于剧情回退
 * @param {string} spaceId
 * @param {string} entryId
 * @param {boolean} disabled
 * @returns {Promise<{ ok: boolean; reason?: string; userMessage?: string; book?: Record<string, any> }>}
 */
export async function setManagedMemoryBookEntryDisabled(spaceId, entryId, disabled) {
  const cleanSpaceId = String(spaceId || '').trim();
  if (!cleanSpaceId) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
  return runSerialDocTask(`memspace:${cleanSpaceId}`, async () => {
    const book = await loadMemoryBookRecord(cleanSpaceId);
    if (!book) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
    if (!Array.isArray(book.entries)) book.entries = [];
    if (!Array.isArray(book.entities)) book.entities = [];
    const target =
      book.entries.find((/** @type {any} */ e) => e && e.entryId === entryId) ||
      book.entities.find((/** @type {any} */ e) => e && (e.entryId === entryId || e.entityId === entryId));
    if (!target) return { ok: false, reason: 'entry_not_found', userMessage: '未找到目标卡片。' };
    if (target.disableReason === 'source_invalidated' && !disabled) {
      return { ok: false, reason: 'cannot_enable_invalidated_entry', userMessage: '来源已失效的卡片不能直接恢复。' };
    }
    target.disableReason = disabled ? 'user_disabled' : '';
    target.updatedAt = new Date().toISOString();
    book.updatedAt = new Date().toISOString();
    recomputeSpaceRangesAndWatermark(book);
    try {
      const saved = await saveMemoryBookRecord(book.spaceId, book, { bumpVersion: true });
      memorySpaceCache.set(book.spaceId, saved);
      if (/** @type {any} */ (target).entityId) {
        try {
          await setLiveStateFactDisabled(book.spaceId, /** @type {any} */ (target).entityId, disabled, getHostContext());
        } catch {
          // 记忆书停用已生效，liveState 可选同步失败不回滚
        }
      }
      notifyMemoryStateListeners(book.spaceId);
      return { ok: true, book: saved };
    } catch {
      return { ok: false, reason: 'memory_book_write_failed', userMessage: '停用状态写入 IndexedDB 核验失败，请重试。' };
    }
  });
}

/**
 * 删除托管记忆书中的单张卡片（纪要被删后重算 confirmedRanges / 水位，防重复落盘）
 * @param {string} spaceId
 * @param {string} entryId
 * @returns {Promise<{ ok: boolean; reason?: string; userMessage?: string; book?: Record<string, any> }>}
 */
export async function deleteManagedMemoryBookEntry(spaceId, entryId) {
  const cleanSpaceId = String(spaceId || '').trim();
  if (!cleanSpaceId) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
  return runSerialDocTask(`memspace:${cleanSpaceId}`, async () => {
    const book = await loadMemoryBookRecord(cleanSpaceId);
    if (!book) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
    if (!Array.isArray(book.entries)) book.entries = [];
    if (!Array.isArray(book.entities)) book.entities = [];
    const beforeEntries = book.entries.length;
    const beforeEntities = book.entities.length;
    book.entries = book.entries.filter((/** @type {any} */ e) => e && e.entryId !== entryId);
    book.entities = book.entities.filter((/** @type {any} */ e) => e && e.entryId !== entryId && e.entityId !== entryId);
    if (book.entries.length === beforeEntries && book.entities.length === beforeEntities) {
      return { ok: false, reason: 'entry_not_found', userMessage: '未找到目标卡片。' };
    }
    book.updatedAt = new Date().toISOString();
    recomputeSpaceRangesAndWatermark(book);
    try {
      const saved = await saveMemoryBookRecord(book.spaceId, book, { bumpVersion: true });
      memorySpaceCache.set(book.spaceId, saved);
      notifyMemoryStateListeners(book.spaceId);
      return { ok: true, book: saved };
    } catch {
      return { ok: false, reason: 'memory_book_write_failed', userMessage: '删除卡片写入 IndexedDB 核验失败，请重试。' };
    }
  });
}

/**
 * 批量物理清理托管记忆书中所有 source_invalidated 已失效隔离条目（v2.0.11 P1）
 * 严格走 memspace:<spaceId> 串行队列并仅写独立 IndexedDB，完成后重算 confirmedRanges 与水位。
 * @param {string} spaceId
 * @returns {Promise<{ ok: boolean; removedCount?: number; reason?: string; userMessage?: string; book?: Record<string, any> }>}
 */
export async function purgeInvalidatedMemoryBookEntries(spaceId) {
  const cleanSpaceId = String(spaceId || '').trim();
  if (!cleanSpaceId) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
  return runSerialDocTask(`memspace:${cleanSpaceId}`, async () => {
    const book = await loadMemoryBookRecord(cleanSpaceId);
    if (!book) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
    if (!Array.isArray(book.entries)) book.entries = [];
    if (!Array.isArray(book.entities)) book.entities = [];
    const isInvalidatedRec = (/** @type {any} */ rec) =>
      Boolean(rec && (rec.disableReason === 'source_invalidated' || rec.status === 'source_invalidated'));
    const beforeTotal = book.entries.length + book.entities.length;
    book.entries = book.entries.filter((/** @type {any} */ e) => !isInvalidatedRec(e));
    book.entities = book.entities.filter((/** @type {any} */ e) => !isInvalidatedRec(e));
    const removedCount = beforeTotal - (book.entries.length + book.entities.length);
    if (removedCount <= 0) {
      return { ok: true, removedCount: 0, book, userMessage: '当前没有已失效隔离的条目。' };
    }
    book.updatedAt = new Date().toISOString();
    recomputeSpaceRangesAndWatermark(book);
    try {
      const saved = await saveMemoryBookRecord(book.spaceId, book, { bumpVersion: true });
      memorySpaceCache.set(book.spaceId, saved);
      notifyMemoryStateListeners(book.spaceId);
      return { ok: true, removedCount, book: saved };
    } catch {
      return { ok: false, reason: 'memory_book_write_failed', userMessage: '批量清理写入 IndexedDB 核验失败，请重试。' };
    }
  });
}

/**
 * 删除整本插件托管记忆书（仅 IndexedDB，绝不触碰宿主世界书），并写入持久化删除墓碑防旧库复活（R06）
 * @param {string} spaceId
 * @returns {Promise<{ ok: boolean; reason?: string; userMessage?: string; bookName?: string }>}
 */
export async function deleteManagedMemoryBook(spaceId) {
  const cleanSpaceId = String(spaceId || '').trim();
  if (!cleanSpaceId) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
  return runSerialDocTask(`memspace:${cleanSpaceId}`, async () => {
    const record = await loadMemoryBookRecord(cleanSpaceId);
    if (!record) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
    try {
      const tombstoneKey = `__meta_tombstone__:${cleanSpaceId}`;
      await deleteMemoryBookRecordWithTombstone(
        cleanSpaceId,
        {
          spaceId: tombstoneKey,
          _isMetaRecord: true,
          kind: 'deleted',
          targetSpaceId: cleanSpaceId,
          bookName: '__SR_META_TOMBSTONE__',
          updatedAt: new Date().toISOString(),
        },
        { bumpVersion: true },
      );
      deletedSpaceGenerations.set(cleanSpaceId, (deletedSpaceGenerations.get(cleanSpaceId) || 0) + 1);
      memorySpaceCache.delete(cleanSpaceId);
      notifyMemoryStateListeners(cleanSpaceId);
      return { ok: true, bookName: record.bookName || '' };
    } catch {
      return { ok: false, reason: 'memory_book_delete_failed', userMessage: '删除记忆书失败，原记忆书仍保留。' };
    }
  });
}

/**
 * 将托管记忆书构造成兼容 SillyTavern Worldbook 的标准 .json 结构；根扩展字段 st_sr_meta 保留完整原书记录用于无损导回。
 * @param {Record<string, any>} book
 * @returns {Record<string, any>}
 */
function buildMemoryBookWorldbookExport(book) {
  /** @type {Record<string, any>} */
  const entries = {};
  const records = [
    ...(Array.isArray(book.entries) ? book.entries : []),
    ...(Array.isArray(book.entities) ? book.entities : []),
  ];
  for (const rec of records) {
    if (!rec || rec.noNewFacts) continue;
    upsertMemoryRecordIntoWorldbookEntries(
      entries,
      book.spaceId,
      rec,
      rec.batchId || rec.lastBatchId || '',
    );
  }
  if (typeof book.stateAnchorPayload === 'string' && book.stateAnchorPayload.trim()) {
    try {
      JSON.parse(book.stateAnchorPayload);
      const anchorUid = resolveStateAnchorUid(entries);
      entries[String(anchorUid)] = {
        uid: anchorUid,
        key: [],
        keysecondary: [],
        comment: MEMORY_STATE_ANCHOR_COMMENT,
        content: book.stateAnchorPayload,
        constant: false,
        selective: false,
        order: 1,
        position: 0,
        disable: true,
        extensions: {
          st_sr_mem: {
            spaceId: book.spaceId,
            kind: 'state_anchor',
            entityId: 'state_anchor_singleton',
          },
        },
      };
    } catch {
      // 损坏的锚点不导出
    }
  }
  return {
    name: book.bookName,
    entries,
    extensions: {
      st_sr_meta: {
        format: 'st-smart-retriever-memory-book',
        schemaVersion: 1,
        spaceId: book.spaceId,
        bookName: book.bookName,
        exportedAt: new Date().toISOString(),
        book: JSON.parse(JSON.stringify(book)),
      },
    },
  };
}

/**
 * 导出单本记忆书为兼容 SillyTavern Worldbook 的 JSON（含 st_sr_meta 无损原书）
 * @param {string} spaceId
 * @returns {Promise<{ ok: boolean; reason?: string; userMessage?: string; json?: string; filename?: string; data?: Record<string, any> }>}
 */
export async function exportMemoryBookJson(spaceId) {
  const book = await loadMemoryBookRecord(spaceId);
  if (!book) return { ok: false, reason: 'book_not_found', userMessage: '未找到该记忆书。' };
  const data = buildMemoryBookWorldbookExport(book);
  const safeName = String(book.bookName || spaceId).replace(/[^A-Za-z0-9_\-.]+/g, '_');
  return { ok: true, json: JSON.stringify(data, null, 2), filename: `${safeName}.json`, data };
}

/**
 * 导出全部托管记忆书（单 JSON 包，含全部兼容世界书条目及 st_sr_meta 无损原书）
 * @returns {Promise<{ ok: boolean; json: string; filename: string; data: Record<string, any>; count: number }>}
 */
export async function exportAllMemoryBooksJson() {
  const books = await listManagedMemoryBooks();
  const data = {
    format: 'st-smart-retriever-memory-books',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    count: books.length,
    books: books.map((book) => buildMemoryBookWorldbookExport(book)),
  };
  return {
    ok: true,
    json: JSON.stringify(data, null, 2),
    filename: `ST-SmartRetriever-memory-books-${new Date().toISOString().slice(0, 10)}.json`,
    data,
    count: books.length,
  };
}

/**
 * 捕获当前宿主会话身份快照，用于导入选文件/异步读取/二次确认前后的切聊检测（R01）
 * @param {any} [ctx]
 * @returns {{ canBind: boolean; accountScopeKey: string; charScopeKey: string; fullChatId: string; branchId: string; spaceId: string }}
 */
export function captureMemoryImportSessionSnapshot(ctx = getHostContext()) {
  const identity = getMemorySpaceIdentityContext(ctx);
  if (!identity?.canBind) {
    return {
      canBind: false,
      accountScopeKey: String(identity?.accountScopeKey || ''),
      charScopeKey: String(identity?.charScopeKey || ''),
      fullChatId: String(identity?.fullChatId || ''),
      branchId: String(identity?.branchId || ''),
      spaceId: '',
    };
  }
  const { spaceId } = computeDeterministicSpaceId(identity);
  return {
    canBind: true,
    accountScopeKey: identity.accountScopeKey,
    charScopeKey: identity.charScopeKey,
    fullChatId: identity.fullChatId,
    branchId: identity.branchId,
    spaceId,
  };
}

/**
 * 核对当前宿主会话是否仍与锁定快照完全一致（R01）
 * @param {ReturnType<typeof captureMemoryImportSessionSnapshot> | null | undefined} expected
 * @param {any} [ctx]
 * @returns {boolean}
 */
export function isImportSessionSnapshotMatching(expected, ctx = getHostContext()) {
  if (!expected || typeof expected !== 'object') return true;
  const live = captureMemoryImportSessionSnapshot(ctx);
  if (Boolean(expected.canBind) !== Boolean(live.canBind)) return false;
  return (
    live.accountScopeKey === expected.accountScopeKey &&
    live.charScopeKey === expected.charScopeKey &&
    live.fullChatId === expected.fullChatId &&
    live.branchId === expected.branchId &&
    live.spaceId === expected.spaceId
  );
}

/**
 * 按记忆卡种类严格校验单条纪要卡或实体卡的必需身份、来源与状态字段（v2.0.6 R01）
 * @param {any} item
 * @param {'summary' | 'entity'} [expectedList]
 * @returns {boolean}
 */
function isValidImportedCard(item, expectedList = 'summary') {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  if (typeof item.content !== 'string' || !item.content.trim()) return false;
  if (item.status !== undefined && item.status !== '' && item.status !== 'confirmed') {
    return false;
  }
  if (expectedList === 'entity') {
    const hasId =
      (typeof item.entityId === 'string' && item.entityId.trim().length > 0) ||
      (typeof item.entryId === 'string' && item.entryId.trim().length > 0);
    const validKind =
      item.kind === 'character' || item.kind === 'quest' || item.kind === 'faction';
    return hasId && validKind;
  }
  // 纪要卡必须具备合法 entryId、正整数楼层范围 [startFloor, endFloor] 且非非法 kind
  const hasEntryId = typeof item.entryId === 'string' && item.entryId.trim().length > 0;
  const startFloor = Number(item.startFloor);
  const endFloor = Number(item.endFloor);
  const validFloors =
    Number.isInteger(startFloor) &&
    Number.isInteger(endFloor) &&
    startFloor >= 1 &&
    endFloor >= startFloor;
  const validKind = !item.kind || item.kind === 'summary';
  return hasEntryId && validFloors && validKind;
}

/**
 * 统计一本记忆书中的有效卡片数量（纪要 + 实体卡）
 * @param {any} book
 * @returns {number}
 */
function countMemoryBookCards(book) {
  const entries = Array.isArray(book?.entries)
    ? book.entries.filter((e) => isValidImportedCard(e, 'summary')).length
    : 0;
  const entities = Array.isArray(book?.entities)
    ? book.entities.filter((e) => isValidImportedCard(e, 'entity')).length
    : 0;
  return entries + entities;
}

/**
 * 从单本世界书 JSON、全量备份包或批次数组中提取待恢复记忆书原记录
 * @param {any} parsed
 * @returns {any[]}
 */
function extractMemoryBookBackupCandidates(parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) => extractMemoryBookBackupCandidates(item));
  }
  if (Array.isArray(parsed.books)) {
    return parsed.books
      .map((item) => item?.extensions?.st_sr_meta?.book ?? (item?.spaceId && Array.isArray(item?.entries) ? item : null))
      .filter(Boolean);
  }
  const fromMeta = parsed?.extensions?.st_sr_meta?.book;
  if (fromMeta && typeof fromMeta === 'object') return [fromMeta];
  if (
    typeof parsed.spaceId === 'string' &&
    typeof parsed.bookName === 'string' &&
    Array.isArray(parsed.entries)
  ) {
    return [parsed];
  }
  return [];
}

/**
 * 判断解析对象是否为插件导出的全量备份包（含 books 数组，允许跳过其中的 0 卡空书）
 * @param {any} parsed
 * @returns {boolean}
 */
function isFullMemoryBookBundlePayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (Array.isArray(parsed)) {
    return parsed.length === 1 && isFullMemoryBookBundlePayload(parsed[0]);
  }
  return Array.isArray(parsed.books);
}

/**
 * 导入恢复记忆书 JSON（标准世界书 st_sr_meta 备份 / 全量备份包）
 * - R01 加固（v2.0.6）：锁定会话快照、批次单本校验、原位置同 spaceId 批内冲突检测、
 *   按卡种严格结构校验、全量包宽容跳过 0 卡空书、冲突二次确认、覆盖前副本留存后实时复核会话。
 * @param {string | Record<string, any> | Array<any>} rawInput
 * @param {{
 *   target?: 'original' | 'current';
 *   ctx?: any;
 *   expectedSession?: ReturnType<typeof captureMemoryImportSessionSnapshot> | null;
 *   confirmOverwrite?: boolean;
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean;
 *   count?: number;
 *   skippedEmptyCount?: number;
 *   imported?: Array<{ spaceId: string; bookName: string; backupKey?: string }>;
 *   requiresConfirm?: boolean;
 *   conflicts?: Array<{ spaceId: string; bookName: string; existingCardCount: number; incomingCardCount: number }>;
 *   duplicateSpaceIds?: string[];
 *   reason?: string;
 *   userMessage?: string;
 * }>}
 */
export async function importMemoryBooksFromJson(rawInput, options = {}) {
  const target = options.target === 'current' ? 'current' : 'original';
  const getRealtimeCtx = () => getHostContext() ?? options.ctx;
  const initialCtx = options.ctx ?? getHostContext();
  if (options.expectedSession && !isImportSessionSnapshotMatching(options.expectedSession, getRealtimeCtx())) {
    return {
      ok: false,
      reason: 'session_changed_during_import',
      userMessage: '导入已中止：读取备份期间检测到已切换角色或会话，原存档未被修改。',
    };
  }

  let parsed = rawInput;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      return { ok: false, reason: 'invalid_json', userMessage: '导入失败：不是合法的 JSON 文件。' };
    }
  }
  const isFullBundle = isFullMemoryBookBundlePayload(parsed);
  const candidates = extractMemoryBookBackupCandidates(parsed);
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: 'invalid_memory_book_backup',
      userMessage: '导入失败：未找到有效的 st_sr_meta 记忆书备份数据。',
    };
  }
  if (target === 'current' && candidates.length !== 1) {
    return {
      ok: false,
      reason: 'current_target_requires_single_book',
      userMessage: '恢复为当前会话时整个批次只允许 1 本有效记忆书备份。',
    };
  }

  let currentIdentity = null;
  let currentSpaceId = '';
  if (target === 'current') {
    currentIdentity = getMemorySpaceIdentityContext(initialCtx);
    if (!currentIdentity?.canBind) {
      return {
        ok: false,
        reason: 'current_session_unavailable',
        userMessage: '当前没有可绑定的角色会话，无法恢复到当前会话。',
      };
    }
    currentSpaceId = computeDeterministicSpaceId(currentIdentity).spaceId;
    if (options.expectedSession && options.expectedSession.spaceId !== currentSpaceId) {
      return {
        ok: false,
        reason: 'session_changed_during_import',
        userMessage: '导入已中止：目标会话已变化，原存档未被修改。',
      };
    }
  }

  /** @type {Array<{ book: Record<string, any>; existing: Record<string, any> | null; existingCardCount: number; incomingCardCount: number }>} */
  const prepared = [];
  let skippedEmptyCount = 0;
  let skippedInvalidatedCount = 0;

  /**
   * 区分「合法 source_invalidated 失效卡」与「结构损坏卡」（v2.0.7 F01）
   * @param {any} item
   * @param {'summary' | 'entity'} expectedList
   * @returns {boolean}
   */
  const isLegallyInvalidatedCard = (item, expectedList) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (item.status !== 'source_invalidated' && item.disableReason !== 'source_invalidated') {
      return false;
    }
    if (typeof item.content !== 'string' || !item.content.trim()) return false;
    if (expectedList === 'entity') {
      const hasId =
        (typeof item.entityId === 'string' && item.entityId.trim().length > 0) ||
        (typeof item.entryId === 'string' && item.entryId.trim().length > 0);
      return hasId && (item.kind === 'character' || item.kind === 'quest' || item.kind === 'faction');
    }
    const hasEntryId = typeof item.entryId === 'string' && item.entryId.trim().length > 0;
    const sFloor = Number(item.startFloor);
    const eFloor = Number(item.endFloor);
    return (
      hasEntryId &&
      Number.isInteger(sFloor) &&
      Number.isInteger(eFloor) &&
      sFloor >= 1 &&
      eFloor >= sFloor &&
      (!item.kind || item.kind === 'summary')
    );
  };

  for (const rawBook of candidates) {
    if (!rawBook || typeof rawBook !== 'object' || Array.isArray(rawBook)) {
      return { ok: false, reason: 'invalid_memory_book_backup', userMessage: '导入失败：记忆书备份结构损坏。' };
    }
    if (typeof rawBook.spaceId !== 'string' || !rawBook.spaceId.trim()) {
      return { ok: false, reason: 'invalid_memory_book_backup', userMessage: '导入失败：备份缺少合法的 spaceId。' };
    }
    if (!Array.isArray(rawBook.entries)) {
      return { ok: false, reason: 'invalid_memory_book_backup', userMessage: '导入失败：备份缺少 entries 数组。' };
    }

    const rawEntriesCount = rawBook.entries.length;
    const rawEntitiesArr = Array.isArray(rawBook.entities) ? rawBook.entities : [];
    const rawEntitiesCount = rawEntitiesArr.length;
    const isTrulyEmptyBook = rawEntriesCount === 0 && rawEntitiesCount === 0;
    const validEntries = rawBook.entries.filter((e) => isValidImportedCard(e, 'summary'));
    const validEntities = rawEntitiesArr.filter((e) => isValidImportedCard(e, 'entity'));
    const incomingCardCount = validEntries.length + validEntities.length;

    if (isTrulyEmptyBook) {
      // 全量备份包宽容跳过 0 卡空书，继续恢复其余有效书；单本导入严禁空书覆盖（v2.0.6 R01）
      if (isFullBundle && target === 'original') {
        skippedEmptyCount += 1;
        continue;
      }
      return {
        ok: false,
        reason: 'empty_or_invalid_memory_book_backup',
        userMessage: '导入失败：备份不包含任何有效记忆条目，已拦截以避免清空原存档。',
      };
    }

    if (incomingCardCount <= 0) {
      const allEntriesLegallyInvalidated = rawBook.entries.every((e) =>
        isLegallyInvalidatedCard(e, 'summary'),
      );
      const allEntitiesLegallyInvalidated = rawEntitiesArr.every((e) =>
        isLegallyInvalidatedCard(e, 'entity'),
      );
      // v2.0.7 F01：全量备份包遇「合法 source_invalidated 全失效书」时跳过并汇报，不阻断同包其余有效书恢复
      if (isFullBundle && target === 'original' && allEntriesLegallyInvalidated && allEntitiesLegallyInvalidated) {
        skippedInvalidatedCount += 1;
        continue;
      }
      return {
        ok: false,
        reason: 'invalid_memory_book_backup',
        userMessage: '导入失败：备份条目缺少必需的身份、楼层范围或状态字段，无法安全恢复。',
      };
    }

    const book = JSON.parse(JSON.stringify(rawBook));
    book.entries = validEntries.map((e) => ({
      ...JSON.parse(JSON.stringify(e)),
      status: e.status || 'confirmed',
    }));
    book.entities = validEntities.map((e) => ({
      ...JSON.parse(JSON.stringify(e)),
      status: e.status || 'confirmed',
    }));
    if (!Array.isArray(book.confirmedRanges)) book.confirmedRanges = [];
    if (typeof book.bookName !== 'string' || !book.bookName.trim()) {
      book.bookName = buildMemoryBookDisplayName(
        book.charDisplayShort || 'Chat',
        book.spaceShortCode || book.spaceId.replace(/^sp_/, '').slice(0, 8),
        0,
      );
    }
    if (target === 'current' && currentIdentity) {
      const prevAnchor = book.stateAnchorPayload;
      const identity = currentIdentity;
      book.spaceId = currentSpaceId;
      book.spaceShortCode = computeDeterministicSpaceId(identity).shortCode;
      book.accountScopeKey = identity.accountScopeKey;
      book.charScopeKey = identity.charScopeKey;
      book.charDisplayShort = identity.charDisplayShort;
      book.fullChatId = identity.fullChatId;
      book.branchId = identity.branchId;
      book.bookName = buildMemoryBookDisplayName(identity.charDisplayShort, book.spaceShortCode, 0);
      book.pendingBatch = null;
      if (typeof prevAnchor === 'string' && prevAnchor.trim()) {
        try {
          const anchor = JSON.parse(prevAnchor);
          anchor.spaceId = currentSpaceId;
          book.stateAnchorPayload = JSON.stringify(anchor);
        } catch {
          // ignore malformed anchor
        }
      }
    }
    recomputeSpaceRangesAndWatermark(book);
    delete book._memoryBookWriteToken;
    const existing = await loadMemoryBookRecord(book.spaceId);
    const existingCardCount = existing ? countMemoryBookCards(existing) : 0;
    prepared.push({ book, existing, existingCardCount, incomingCardCount });
  }

  if (prepared.length === 0) {
    return {
      ok: false,
      skippedEmptyCount,
      reason: 'empty_or_invalid_memory_book_backup',
      userMessage: '导入失败：备份中不包含任何有效记忆书。',
    };
  }

  // 原位置批量导入批内同 spaceId 冲突检测，严禁静默顺序覆盖（v2.0.6 R01）
  /** @type {Map<string, number>} */
  const seenSpaceCounts = new Map();
  for (const item of prepared) {
    seenSpaceCounts.set(item.book.spaceId, (seenSpaceCounts.get(item.book.spaceId) || 0) + 1);
  }
  const duplicateSpaceIds = Array.from(seenSpaceCounts.entries())
    .filter(([, cnt]) => cnt > 1)
    .map(([sid]) => sid);
  if (duplicateSpaceIds.length > 0) {
    return {
      ok: false,
      duplicateSpaceIds,
      reason: 'duplicate_space_id_in_batch',
      userMessage: `导入已中止：同一批次包含多份指向相同 spaceId（${duplicateSpaceIds.join('、')}）的备份，请单选目标版本导入以避免顺序覆盖。`,
    };
  }

  // 写入前再次核对实时宿主会话一致性，防止异步检查期间切聊
  if (options.expectedSession && !isImportSessionSnapshotMatching(options.expectedSession, getRealtimeCtx())) {
    return {
      ok: false,
      reason: 'session_changed_during_import',
      userMessage: '导入已中止：写入前检测到会话已切换，原存档未被修改。',
    };
  }

  const conflicts = prepared
    .filter((item) => item.existing && item.existingCardCount > 0)
    .map((item) => ({
      spaceId: item.book.spaceId,
      bookName: String(item.existing?.bookName || item.book.bookName || item.book.spaceId),
      existingCardCount: item.existingCardCount,
      incomingCardCount: item.incomingCardCount,
    }));

  if (conflicts.length > 0 && options.confirmOverwrite !== true) {
    const first = conflicts[0];
    return {
      ok: false,
      requiresConfirm: true,
      conflicts,
      skippedEmptyCount,
      reason: 'overwrite_confirmation_required',
      userMessage:
        conflicts.length === 1
          ? `目标记忆书「${first.bookName}」已有 ${first.existingCardCount} 张卡片，导入备份含 ${first.incomingCardCount} 张卡片，请先确认覆盖。`
          : `本次导入将覆盖 ${conflicts.length} 本已有记忆书（含「${first.bookName}」等），请先确认覆盖。`,
    };
  }

  /** @type {Array<{ spaceId: string; bookName: string; backupKey?: string }>} */
  const imported = [];
  for (const item of prepared) {
    if (options.expectedSession && !isImportSessionSnapshotMatching(options.expectedSession, getRealtimeCtx())) {
      return {
        ok: false,
        reason: 'session_changed_during_import',
        userMessage: '导入已中止：写入过程中检测到会话已切换。',
      };
    }
    let backupKey = '';
    if (item.existing && item.existingCardCount > 0) {
      backupKey = `__meta_backup__:${item.book.spaceId}:${Date.now()}`;
      try {
        await saveMemoryBookRecord(
          backupKey,
          {
            spaceId: backupKey,
            _isMetaRecord: true,
            kind: 'pre_overwrite_backup',
            targetSpaceId: item.book.spaceId,
            bookName: '__SR_META_BACKUP__',
            backedUpAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            book: item.existing,
          },
          { bumpVersion: false },
        );
      } catch {
        return {
          ok: false,
          reason: 'pre_overwrite_backup_failed',
          userMessage: '覆盖前保留原存档备份失败，已中止覆盖以保护原数据。',
        };
      }
      // P2-10：覆盖前副本保存完毕后，落盘目标书前必须再次实时核对当前宿主会话（绝不用旧 ctx 引用）
      if (options.expectedSession && !isImportSessionSnapshotMatching(options.expectedSession, getRealtimeCtx())) {
        return {
          ok: false,
          reason: 'session_changed_during_import',
          userMessage: '导入已中止：留存覆盖前备份期间检测到已切换角色或会话，目标存档未被覆盖。',
        };
      }
    }

    item.book.updatedAt = new Date().toISOString();
    try {
      const saved = await saveMemoryBookRecord(item.book.spaceId, item.book, { bumpVersion: true });
      memorySpaceCache.set(item.book.spaceId, saved);
      notifyMemoryStateListeners(item.book.spaceId);
      imported.push({
        spaceId: saved.spaceId,
        bookName: saved.bookName,
        ...(backupKey ? { backupKey } : {}),
      });
    } catch {
      return {
        ok: false,
        reason: 'memory_book_import_write_failed',
        userMessage: '导入的记忆书写入 IndexedDB 核验失败。',
      };
    }
  }
  if (imported.length === 0) {
    return { ok: false, reason: 'invalid_memory_book_backup', userMessage: '导入失败：记忆书备份结构不完整。' };
  }
  const skipParts = [];
  if (skippedEmptyCount > 0) skipParts.push(`${skippedEmptyCount} 本空书`);
  if (skippedInvalidatedCount > 0) skipParts.push(`${skippedInvalidatedCount} 本全失效书`);
  const skipNote = skipParts.length > 0 ? `（已跳过 ${skipParts.join('、')}）` : '';
  return {
    ok: true,
    count: imported.length,
    skippedEmptyCount,
    skippedInvalidatedCount,
    imported,
    userMessage: `已导入恢复 ${imported.length} 本记忆书${skipNote}。`,
  };
}

/**
 * 列出覆盖前自动留存的本地可恢复副本（供「记忆书库」一键回滚入口展示，v2.0.6 R01）
 * @returns {Promise<Array<{ backupKey: string; targetSpaceId: string; bookName: string; backedUpAt: string; cardCount: number }>>}
 */
export async function listPreOverwriteBackupSnapshots() {
  const raw = await listMemoryBookBackupSnapshots();
  return raw.map((rec) => ({
    backupKey: String(rec.spaceId || ''),
    targetSpaceId: String(rec.targetSpaceId || rec.book?.spaceId || ''),
    bookName: String(rec.book?.bookName || rec.targetSpaceId || ''),
    backedUpAt: String(rec.backedUpAt || rec.updatedAt || ''),
    cardCount: countMemoryBookCards(rec.book),
  }));
}

/**
 * 一键恢复指定的覆盖前本地备份副本到原 spaceId（v2.0.6 R01）
 * @param {string} backupKey
 * @returns {Promise<{ ok: boolean; spaceId?: string; bookName?: string; reason?: string; userMessage?: string }>}
 */
export async function restorePreOverwriteBackupSnapshot(backupKey) {
  const cleanKey = String(backupKey || '').trim();
  if (!cleanKey) {
    return { ok: false, reason: 'backup_not_found', userMessage: '未找到覆盖前备份副本。' };
  }
  const snapshot = await loadMemoryBookRecord(cleanKey);
  if (!snapshot || !snapshot._isMetaRecord || snapshot.kind !== 'pre_overwrite_backup' || !snapshot.book) {
    return { ok: false, reason: 'backup_not_found', userMessage: '未找到有效的覆盖前备份副本。' };
  }
  const targetSpaceId = String(snapshot.targetSpaceId || snapshot.book.spaceId || '').trim();
  if (!targetSpaceId) {
    return { ok: false, reason: 'invalid_backup_snapshot', userMessage: '备份副本缺少目标 spaceId。' };
  }
  return runSerialDocTask(`memspace:${targetSpaceId}`, async () => {
    const book = JSON.parse(JSON.stringify(snapshot.book));
    delete book._memoryBookWriteToken;
    book.spaceId = targetSpaceId;
    book.updatedAt = new Date().toISOString();
    try {
      const saved = await saveMemoryBookRecord(targetSpaceId, book, { bumpVersion: true });
      memorySpaceCache.set(targetSpaceId, saved);
      notifyMemoryStateListeners(targetSpaceId);
      return {
        ok: true,
        spaceId: saved.spaceId,
        bookName: saved.bookName,
        userMessage: `已从覆盖前副本恢复记忆书「${saved.bookName}」。`,
      };
    } catch {
      return {
        ok: false,
        reason: 'backup_restore_write_failed',
        userMessage: '恢复覆盖前副本写入 IndexedDB 核验失败。',
      };
    }
  });
}

// ==================== R5 #4：本会话档案一键备份 / 还原（memoryBook + liveState/AR） ====================

export const SESSION_ARCHIVE_FORMAT = 'st-smart-retriever-session-archive';
export const SESSION_ARCHIVE_SCHEMA_VERSION = 1;

const SENSITIVE_ARCHIVE_KEY_RE =
  /^(?:api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|client_secret|authorization|cookie|password|proxyPassword)$/i;

/**
 * 递归剥离任何潜在密钥/令牌字段，确保导出的本局档案 0 API Key 泄露（R5）
 * @param {any} value
 * @returns {any}
 */
function stripSensitiveKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveKeysDeep(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (SENSITIVE_ARCHIVE_KEY_RE.test(k)) continue;
    if (k === '_memoryBookWriteToken') continue;
    out[k] = stripSensitiveKeysDeep(v);
  }
  return out;
}

/**
 * 导出当前会话完整档案包（包含 memoryBookRecord 全部 AM/实体卡/计数器/confirmedRanges 与 liveState 含 AR 近期存档，严禁包含任何 API Key）
 * @param {any} [ctx]
 * @returns {Promise<{
 *   ok: boolean;
 *   reason?: string;
 *   userMessage: string;
 *   filename?: string;
 *   jsonText?: string;
 *   stats?: { spaceId: string; bookName: string; summaryCount: number; entityCount: number; arCount: number };
 * }>}
 */
export async function exportCurrentSessionArchiveBundle(ctx = getHostContext()) {
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space || !space.spaceId) {
    return {
      ok: false,
      reason: 'no_active_space',
      userMessage: '当前未打开可绑定的单人会话，无法导出本局档案。',
    };
  }
  const normalizedBook = normalizeMemoryBookRecord(space);
  const liveRec = await loadLiveStateForSpace(space.spaceId, ctx);
  const normalizedLive = normalizeLiveStateRecord(liveRec, space.spaceId);

  const safeBook = stripSensitiveKeysDeep(JSON.parse(JSON.stringify(normalizedBook)));
  const safeLive = stripSensitiveKeysDeep(JSON.parse(JSON.stringify(normalizedLive)));

  const bundle = {
    format: SESSION_ARCHIVE_FORMAT,
    schemaVersion: SESSION_ARCHIVE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    spaceId: space.spaceId,
    bookName: String(space.bookName || ''),
    charDisplayShort: String(space.charDisplayShort || ''),
    memoryBook: safeBook,
    liveState: safeLive,
  };

  const safeSlug = String(space.charDisplayShort || space.spaceShortCode || 'session')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .slice(0, 32) || 'session';
  const datePart = new Date().toISOString().slice(0, 10);
  const filename = `ST-SmartRetriever-archive-${safeSlug}-${datePart}.json`;
  const summaryCount = Array.isArray(safeBook.entries) ? safeBook.entries.length : 0;
  const entityCount = Array.isArray(safeBook.entities) ? safeBook.entities.length : 0;
  const arCount = Array.isArray(safeLive.archiveRecords) ? safeLive.archiveRecords.length : 0;

  return {
    ok: true,
    filename,
    jsonText: JSON.stringify(bundle, null, 2),
    stats: {
      spaceId: space.spaceId,
      bookName: String(space.bookName || ''),
      summaryCount,
      entityCount,
      arCount,
    },
    userMessage: `已打包本局档案（${summaryCount} 条纪要 · ${entityCount} 张实体卡 · ${arCount} 条 AR 存档，0 密钥）。`,
  };
}

/**
 * 校验并解析本局档案备份 JSON（纯函数，供还原前预览与二次确认，R5）
 * @param {string} rawJson
 * @returns {{
 *   ok: boolean;
 *   reason?: string;
 *   userMessage: string;
 *   parsed?: {
 *     schemaVersion: number;
 *     exportedAt: string;
 *     sourceBookName: string;
 *     summaryCount: number;
 *     entityCount: number;
 *     arCount: number;
 *     memoryBook: Record<string, any>;
 *     liveState: Record<string, any> | null;
 *   };
 * }}
 */
export function validateSessionArchiveBundleJson(rawJson) {
  let obj = null;
  try {
    obj = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    return { ok: false, reason: 'invalid_json', userMessage: '还原失败：文件不是合法的 JSON 格式。' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, reason: 'invalid_root', userMessage: '还原失败：备份根结构无效。' };
  }
  if (obj.format !== SESSION_ARCHIVE_FORMAT) {
    return {
      ok: false,
      reason: 'invalid_format',
      userMessage: '还原失败：文件格式不匹配（需要「备份本局档案」导出的 .json 文件）。',
    };
  }
  const schemaVersion = Number(obj.schemaVersion);
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    return {
      ok: false,
      reason: 'invalid_schema_version',
      userMessage: '还原失败：缺少有效的 schemaVersion 字段。',
    };
  }
  const rawBook = obj.memoryBook;
  if (
    !rawBook ||
    typeof rawBook !== 'object' ||
    Array.isArray(rawBook) ||
    !Array.isArray(rawBook.entries) ||
    !Array.isArray(rawBook.entities)
  ) {
    return {
      ok: false,
      reason: 'invalid_memory_book',
      userMessage: '还原失败：备份中缺少完整的 memoryBook（entries / entities）结构。',
    };
  }
  const rawLive =
    obj.liveState && typeof obj.liveState === 'object' && !Array.isArray(obj.liveState)
      ? obj.liveState
      : null;

  return {
    ok: true,
    userMessage: '校验通过',
    parsed: {
      schemaVersion,
      exportedAt: String(obj.exportedAt || ''),
      sourceBookName: String(obj.bookName || rawBook.bookName || '本局档案'),
      summaryCount: rawBook.entries.length,
      entityCount: rawBook.entities.length,
      arCount: Array.isArray(rawLive?.archiveRecords) ? rawLive.archiveRecords.length : 0,
      memoryBook: stripSensitiveKeysDeep(rawBook),
      liveState: rawLive ? stripSensitiveKeysDeep(rawLive) : null,
    },
  };
}

/**
 * 原子还原「本局档案」到当前会话独立 IndexedDB（严格走 memspace:<spaceId> 串行队列，R5 #4）
 * @param {() => any} getContextFn
 * @param {string} rawJson
 * @returns {Promise<{
 *   ok: boolean;
 *   reason?: string;
 *   userMessage: string;
 *   stats?: { spaceId: string; summaryCount: number; entityCount: number; arCount: number };
 * }>}
 */
export async function importCurrentSessionArchiveBundle(getContextFn, rawJson) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const identity = getMemorySpaceIdentityContext(ctx);
  if (!identity.canBind) {
    return {
      ok: false,
      reason: 'no_active_space',
      userMessage: '还原失败：当前未打开可绑定的单人会话。',
    };
  }
  const checked = validateSessionArchiveBundleJson(rawJson);
  if (!checked.ok || !checked.parsed) {
    return { ok: false, reason: checked.reason, userMessage: checked.userMessage };
  }

  const { spaceId, shortCode } = computeDeterministicSpaceId(identity);
  return runSerialDocTask(`memspace:${spaceId}`, async () => {
    const incomingBook = JSON.parse(JSON.stringify(checked.parsed.memoryBook));
    delete incomingBook._memoryBookWriteToken;
    incomingBook.spaceId = spaceId;
    incomingBook.spaceShortCode = shortCode;
    incomingBook.accountScopeKey = identity.accountScopeKey;
    incomingBook.charScopeKey = identity.charScopeKey;
    incomingBook.charDisplayShort = identity.charDisplayShort || incomingBook.charDisplayShort || 'Chat';
    incomingBook.fullChatId = identity.fullChatId;
    incomingBook.branchId = identity.branchId;
    incomingBook.bookName =
      incomingBook.bookName || buildMemoryBookDisplayName(identity.charDisplayShort, shortCode, 0);
    incomingBook.bindingStatus = 'bound';
    incomingBook.bindingConflictReason = '';

    const normalizedBook = normalizeMemoryBookRecord(incomingBook, identity);
    recomputeSpaceRangesAndWatermark(normalizedBook);
    normalizedBook.updatedAt = new Date().toISOString();

    try {
      const savedBook = await saveMemoryBookRecord(spaceId, normalizedBook, { bumpVersion: true });
      const hydratedBook = normalizeMemoryBookRecord(savedBook, identity);
      memorySpaceCache.set(spaceId, hydratedBook);
      if (hydratedBook.bookName) {
        runtimeKnownMemoryBooks.add(hydratedBook.bookName);
      }

      let restoredArCount = 0;
      if (checked.parsed.liveState) {
        const incomingLive = JSON.parse(JSON.stringify(checked.parsed.liveState));
        incomingLive.spaceId = spaceId;
        const normalizedLive = normalizeLiveStateRecord(incomingLive, spaceId);
        await saveLiveStateForSpace(normalizedLive, ctx, { allowOverwriteReset: true });
        restoredArCount = Array.isArray(normalizedLive.archiveRecords)
          ? normalizedLive.archiveRecords.length
          : 0;
      }

      notifyMemoryStateListeners(spaceId);
      const summaryCount = hydratedBook.entries.length;
      const entityCount = hydratedBook.entities.length;
      return {
        ok: true,
        stats: { spaceId, summaryCount, entityCount, arCount: restoredArCount },
        userMessage: `已无损还原当前会话档案（${summaryCount} 条纪要 · ${entityCount} 张实体卡 · ${restoredArCount} 条 AR 存档）。`,
      };
    } catch {
      return {
        ok: false,
        reason: 'archive_restore_write_failed',
        userMessage: '还原写入独立 IndexedDB 失败，请重试。',
      };
    }
  });
}
