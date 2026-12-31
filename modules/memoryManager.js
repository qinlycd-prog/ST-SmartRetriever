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
  registerKnownMemorySpaceBook,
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
  listAvailableLorebooks,
  readHostLorebook,
  readHostLorebookPersistent,
  saveHostLorebookSafe,
} from './hostAdapter.js';
import { requestAuxiliarySelection } from './apiClient.js';
import {
  ERROR_RAW_SNIPPET_MAX_CHARS,
  extractMemorySummaryPayload,
  sanitizeDiagnosticText,
} from './parser.js';
import {
  bumpDataVersion,
  loadMarkdownDocument,
  loadMemoryRecord,
  runSerialDocTask,
  saveMemoryRecord,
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
  reconcileLiveStateWithVisibleFloors,
  removeFinishedQuestsFromLiveState,
  restoreLiveStateRecordFromAnchorPayload,
  saveLiveStateForSpace,
  serializeLiveStateAnchorPayload,
  setLiveStateFactDisabled,
} from './liveStateManager.js';

export const MEMORY_BOOK_PREFIX = 'SR-Mem-';
export const MEMORY_META_ENTRY_COMMENT = '__SR_MEM_META__';
export const MEMORY_STATE_ANCHOR_COMMENT = '[SR-前尘状态锚点]';
export const MEMORY_META_SCHEMA_VERSION = 1;

const SPACE_RECORD_PREFIX = 'space_';

/**
 * 构建手动/自动区间纪要联合提炼提示词（enableFactionCards 开启时追加势力局势卡字段）
 * @param {boolean} enableFactionCards
 * @returns {string}
 */
function buildManualSummarySystemPrompt(enableFactionCards) {
  const factionRule = enableFactionCards
    ? [
        '5. 势力与局势卡（factions，允许空数组 []）：',
        '   - 一势力一卡；若更新已有势力，在 entity_id 填入已有 entityId。',
        '   - 固定字段：name（势力名）、domain（控制地盘/业务领域）、stance（对主角立场）、recent_moves（最新动向）。',
      ].join('\n')
    : '';
  const schemaJson = enableFactionCards
    ? '{"title":"纪要标题","summary":"1-3句精炼纪要正文（非空）","tags":["关键词1"],"characters":[{"entity_id":"","name":"规范姓名","aliases":[],"source_origin":"new_npc","gender_age":"","identity":"","appearance_intro":"","relationship":"","location":"","recent_status":"","key_experiences":[],"tone":"","quotes":[]}],"quests":[{"entity_id":"","name":"任务名称","description":"","deadline_or_trigger":"","status":"进行中","progress":"","evidence_level":"计划"}],"factions":[{"entity_id":"","name":"势力名","aliases":[],"domain":"","stance":"","recent_moves":""}]}'
    : '{"title":"纪要标题","summary":"1-3句精炼纪要正文（非空）","tags":["关键词1"],"characters":[{"entity_id":"","name":"规范姓名","aliases":[],"source_origin":"new_npc","gender_age":"","identity":"","appearance_intro":"","relationship":"","location":"","recent_status":"","key_experiences":[],"tone":"","quotes":[]}],"quests":[{"entity_id":"","name":"任务名称","description":"","deadline_or_trigger":"","status":"进行中","progress":"","evidence_level":"计划"}]}';

  return [
    '你是精准的剧情纪要整理助手（同时负责实体记忆档案联动整理）。请仅根据用户提供的已完成可见对话区间，在同一次回复中联动提炼：区间剧情纪要（summary）、本区间出场角色动态卡提案（characters）与任务/约定卡提案（quests）。',
    '硬性要求：',
    '1. 严格忠实于给定可见对话正文，严禁编造未出现的事实、人物、台词或时间线；保留关键短句承诺与因果转折。',
    '2. 区间纪要（summary）必须非空：只要区间内存在有效可见对话，哪怕是开局设定、场景引入或日常铺垫，也必须用 1–3 句简洁概括客观事实、时间/地点与人物动向，严禁交白卷，严禁返回空正文，严禁以 no_new_facts: true 跳过提炼。',
    '3. 角色动态卡（characters，允许空数组 []）：',
    '   - 严格遵循「出场才建卡」，严禁为本区间未实际出场、仅存在于世界书背景的人物建卡。',
    '   - 若对应角色已在【已有前尘实体清单】中出现（含换别名如“陆小姐/阿岚”），必须在 entity_id 填入其已有 entityId 以增量更新，严禁重复建卡。',
    '   - 区分来源 source_origin：在静态卷宗已有设定的角色填 "lorebook"，本档新出场 NPC 填 "new_npc"。',
    '   - 对 "new_npc"：仅当该角色在本区间有直接发言时，在 quotes 中逐字摘抄 1–2 句最具代表性的原文台词；未直接发言则 quotes 填 []，严禁编造台词！',
    '   - 对 "lorebook"（卷宗已有角色）：严禁转抄原版世界书的静态人设、背景或既有语料，仅记录本档剧情的动态状态变化；若无重大心态转折或本档标志性新台词，tone 留空且 quotes 填 []。',
    '4. 任务与约定卡（quests，允许空数组 []）：',
    '   - 一事一卡；若更新已有任务，在 entity_id 填入已有 entityId。',
    '   - 必须严格区分证据力度 evidence_level（"计划" / "转述" / "推测" / "已承诺" / "已完成"）与状态 status（"进行中" / "已完成" / "已失效"），严禁把未经证实的口头计划、转述或主观推测直接标为 "已承诺" 或 "已完成"。',
    ...(factionRule ? [factionRule] : []),
    `${enableFactionCards ? '6' : '5'}. 必须仅输出一个合法 JSON 对象（严禁输出额外解释），结构如下：`,
    schemaJson,
  ].join('\n');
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
    const cleanRaw = extractCleanVisibleText(msg);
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
 * 将记忆空间状态持久化到本机 storage.js
 * @param {MemorySpaceState} space
 * @param {{ bumpVersion?: boolean }} [opts]
 */
async function persistSpaceState(space, opts = {}) {
  space.updatedAt = new Date().toISOString();
  memorySpaceCache.set(space.spaceId, space);
  if (space.bookName) {
    runtimeKnownMemoryBooks.add(space.bookName);
  }
  await saveMemoryRecord(`${SPACE_RECORD_PREFIX}${space.spaceId}`, space, {
    accountHandle: space.accountScopeKey,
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
  const cached = memorySpaceCache.get(spaceId);
  if (cached) {
    if (!Array.isArray(cached.entities)) {
      cached.entities = [];
    }
    // 复核元数据是否新出现改名/复制/导入冲突
    if (identity.chatMetaSpaceId && identity.chatMetaSpaceId !== spaceId && cached.bindingStatus === 'bound') {
      cached.bindingStatus = 'needs_confirm';
      cached.bindingConflictReason =
        '检测到聊天元数据中的记忆空间标识与当前存档身份不一致，已暂停写入，请确认归属。';
    }
    return cached;
  }

  const stored = await loadMemoryRecord(`${SPACE_RECORD_PREFIX}${spaceId}`, {
    accountHandle: identity.accountScopeKey,
  });
  if (stored && stored.spaceId === spaceId) {
    /** @type {MemorySpaceState} */
    const hydrated = {
      ...createEmptySpaceState(identity),
      ...stored,
      confirmedRanges: mergeFloorRanges(stored.confirmedRanges || []),
      entries: Array.isArray(stored.entries) ? stored.entries : [],
      entities: Array.isArray(stored.entities) ? stored.entities : [],
      pendingBatch: stored.pendingBatch && typeof stored.pendingBatch === 'object' ? stored.pendingBatch : null,
    };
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
  await persistSpaceState(space);
  return { ok: true, space };
}

/**
 * 为当前记忆空间安全分配专属世界书名：遇同名未知书自动追加后缀避让，严禁覆盖未知书 (§2.1 & V32)
 * @param {MemorySpaceState} space
 * @param {any} ctx
 * @returns {Promise<{ ok: true; bookName: string; existingPersistentData: { entries: Record<string, any> } | null } | { ok: false; reason: string; userMessage: string }>}
 */
async function resolveSafeMemoryBookName(space, ctx) {
  const existingNames = new Set(await listAvailableLorebooks({ refresh: false }));
  const initialName =
    space.bookName || buildMemoryBookDisplayName(space.charDisplayShort, space.spaceShortCode, 0);

  // 首先检查当前记录书名是否可用或已归属本 spaceId
  const candidates = [initialName];
  for (let suffix = 1; suffix <= 20; suffix += 1) {
    const alt = buildMemoryBookDisplayName(space.charDisplayShort, space.spaceShortCode, suffix);
    if (!candidates.includes(alt)) {
      candidates.push(alt);
    }
  }

  for (const candidate of candidates) {
    const persistentProbe = await readHostLorebookPersistent(candidate, { ctx });
    if (persistentProbe.ok && persistentProbe.found && persistentProbe.data) {
      const meta = parseMemoryBookMeta(persistentProbe.data);
      if (meta && meta.spaceId === space.spaceId) {
        return { ok: true, bookName: candidate, existingPersistentData: persistentProbe.data };
      }
      // 存在同名未知书或归属其他空间的书：严禁覆盖，自动换后缀避让！
      continue;
    }

    if (existingNames.has(candidate)) {
      // 即使持久化探针返回不存在，只要宿主列表里已存在同名书，再读一次确认非未知书才允许复用
      const fallbackBook = await readHostLorebook(candidate);
      if (fallbackBook) {
        const meta = parseMemoryBookMeta(fallbackBook);
        if (meta && meta.spaceId === space.spaceId) {
          return {
            ok: true,
            bookName: candidate,
            existingPersistentData: persistentProbe.ok ? persistentProbe.data : null,
          };
        }
        continue;
      }
      // 列表中存在但无法核实归属 -> 保守避让！
      continue;
    }

    return { ok: true, bookName: candidate, existingPersistentData: null };
  }

  return {
    ok: false,
    reason: 'book_name_allocation_exhausted',
    userMessage: '无法为当前会话分配无冲突的专属记忆世界书名，请检查现有世界书列表。',
  };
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
 * 后台尽最大努力把本地已撤销/停用/回退的条目同步到世界书（即使失败也不影响本地即时隔离与回退）
 * @param {MemorySpaceState} space
 * @param {string[]} targetEntryIds
 * @param {any} ctx
 * @param {string[]} [rolledBackIds]
 */
async function bestEffortSyncDisabledToBook(space, targetEntryIds, ctx, rolledBackIds = []) {
  const hasDisabled = Array.isArray(targetEntryIds) && targetEntryIds.length > 0;
  const hasRolledBack = Array.isArray(rolledBackIds) && rolledBackIds.length > 0;
  if ((!hasDisabled && !hasRolledBack) || !space.bookName) return;
  try {
    const probe = await readHostLorebookPersistent(space.bookName, { ctx });
    if (!probe.ok || !probe.found || !probe.data) return;
    const meta = parseMemoryBookMeta(probe.data);
    if (!meta || meta.spaceId !== space.spaceId) return;

    const disableIdSet = new Set(targetEntryIds || []);
    const rollbackIdSet = new Set(rolledBackIds || []);
    let dirty = false;
    const nextBook = JSON.parse(JSON.stringify(probe.data));
    /** @type {Array<MemorySummaryRecord | MemoryEntityRecord>} */
    const allRecs = [...(space.entries || []), ...(space.entities || [])];

    for (const rec of allRecs) {
      if (/** @type {any} */ (rec).noNewFacts) continue;
      if (disableIdSet.has(rec.entryId)) {
        const diskEntry = nextBook.entries[String(rec.uid)];
        if (diskEntry && typeof diskEntry === 'object' && diskEntry.disable !== true) {
          diskEntry.disable = true;
          diskEntry.constant = false;
          if (diskEntry.extensions?.st_sr_mem) {
            diskEntry.extensions.st_sr_mem.disableReason = rec.disableReason;
          }
          dirty = true;
        }
      } else if (rollbackIdSet.has(rec.entryId)) {
        upsertMemoryRecordIntoWorldbookEntries(
          nextBook.entries,
          space.spaceId,
          rec,
          /** @type {any} */ (rec).lastBatchId || /** @type {any} */ (rec).batchId || '',
        );
        dirty = true;
      }
    }
    if (dirty) {
      await saveHostLorebookSafe(space.bookName, nextBook, { ctx });
    }
  } catch {
    // 即使写入失败，本地 source_invalidated / user_disabled / 快照回退已生效并阻止旧事实进入请求
  }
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
  if (!space) return { invalidatedCount: 0, rolledBackCount: 0 };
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

  const userPayloadParts = [
    `【目标整理区间】：第 ${startFloor} 楼至第 ${endFloor} 楼（共 ${selectedFloors.length} 条可见消息）。`,
    `【建议标题锚点】：${anchorPrefix}`,
  ];
  if (existingHintLines.length > 0) {
    userPayloadParts.push('', '【已有前尘实体清单（若再次出场或进度变化，请复用对应 entity_id 增量更新）】：', ...existingHintLines);
  }
  userPayloadParts.push(
    '',
    '【已完成可见对话正文（已净化，仅依据以下内容提炼）】：',
    dialogueLines.join('\n\n'),
  );
  const userPayload = userPayloadParts.join('\n');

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
  // 仅发送前串行整理沿用用户短超时；手动与回复后异步单次 30s、总计 45s（v2.0.2）。
  const timeoutMs = isBeforeSend
    ? beforeSendTimeoutMs
    : Math.max(45000, Number(cfg.advanced?.totalTimeoutMs) || 0);
  const deadlineMs = performance.now() + timeoutMs;
  const perAttemptTimeoutMs = isBeforeSend ? undefined : 30000;
  const memoryMaxOutputTokens = Math.max(
    4096,
    Number(cfg.advanced?.maxOutputTokens ?? cfg.api?.maxOutputTokens) || 4096,
  );

  try {
    const res = await requestAuxiliarySelection(cfg, {
      systemPrompt: buildManualSummarySystemPrompt(Boolean(cfg.memoryConfig?.enableFactionCards)),
      userPayload,
      entriesCount: selectedFloors.length,
      candidateIds: [],
      signal: controller.signal,
      deadlineMs,
      perAttemptTimeoutMs,
      structuredExtraction: true,
      maxOutputTokens: memoryMaxOutputTokens,
      parseResponse: extractMemorySummaryPayload,
      ctx,
      getLiveCtx: () => (typeof getContextFn === 'function' ? getContextFn() : getHostContext()),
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

    const finalTitle =
      cleanModelTitle && cleanModelTitle.includes(`${startFloor}`) && cleanModelTitle.includes(`${endFloor}`)
        ? cleanModelTitle
        : cleanModelTitle
          ? `${anchorPrefix} · ${cleanModelTitle}`
          : anchorPrefix;

    const rawTags = Array.isArray(data.tags) ? data.tags : [];
    const cleanTags = Array.from(
      new Set([
        '纪要',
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

    /** @type {Array<Record<string, any>>} */
    const questProposals = [];
    const seenQuestEntityIds = new Set();
    for (const rawQuest of Array.isArray(data.quests) ? data.quests : []) {
      const builtQuest = buildQuestProposal(rawQuest, {
        existingEntities,
        startFloor,
        endFloor,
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
 *   status: 'confirmed' | 'sync_failed' | 'deferred_foreground_busy' | 'manual_conflict_preserved' | 'source_invalidated' | 'error';
 *   reason: string;
 *   userMessage: string;
 *   reconciledWithoutWrite?: boolean;
 *   space?: MemorySpaceState | null;
 *   entry?: MemorySummaryRecord | null;
 *   committedEntities?: MemoryEntityRecord[];
 * }>}
 */
export async function commitMemorySummaryProposal(getContextFn, proposalInput, options = {}) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) {
    return {
      ok: false,
      status: 'error',
      reason: 'space_identity_unavailable',
      userMessage: '当前账号或会话身份未确认，无法落盘前尘记忆。',
    };
  }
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
    (typeof options.editedContent === 'string' && options.editedContent.trim() !== proposalInput.content.trim()) ||
    (typeof options.editedTitle === 'string' && options.editedTitle.trim() !== proposalInput.title.trim());

  const nextHash = computeSummaryContentHash(cleanTitle, cleanContent);

  // 准备同批次勾选的实体卡列表（复用重试时的原 batchEntities 或根据预览勾选构造）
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

  // 步骤 1：复核来源楼层是否仍有效（若删楼/编辑/Swipe/换分支，绝不落盘失效批次！V37）
  const liveFloors = getVisibleChatFloors(ctx);
  const sourceCheck = verifyBatchSourceIntegrity(pending, liveFloors);
  if (!sourceCheck.valid) {
    pending.status = 'source_invalidated';
    pending.disableReason = 'source_invalidated';
    space.pendingBatch = null;
    await persistSpaceState(space);
    return {
      ok: false,
      status: 'source_invalidated',
      reason: sourceCheck.reason,
      userMessage: '原对话楼层已变动（删楼/编辑/Swipe/换分支），该纪要批次已自动作废隔离，不会写入。',
      space,
      entry: pending,
    };
  }

  // 步骤 2：先将多卡片待核对提案落本机持久存储（防止写书中断丢失草稿）
  space.pendingBatch = pending;
  await persistSpaceState(space, { bumpVersion: false });

  // 步骤 3：按 spaceId 串行提交 + 前台优先保护
  return runSerialDocTask(`memspace:${space.spaceId}`, async () => {
    const liveCtx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
    const liveIdentity = getMemorySpaceIdentityContext(liveCtx);
    if (!liveIdentity.canBind || computeDeterministicSpaceId(liveIdentity).spaceId !== space.spaceId) {
      pending.status = 'sync_failed';
      await persistSpaceState(space, { bumpVersion: false });
      return {
        ok: false,
        status: 'sync_failed',
        reason: 'session_switched_before_commit',
        userMessage: '提交前会话或账号已切换，已保留待核对提案，未写入世界书。',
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

    // 再次复核来源楼层完整性
    const recheckSource = verifyBatchSourceIntegrity(pending, getVisibleChatFloors(liveCtx));
    if (!recheckSource.valid) {
      pending.status = 'source_invalidated';
      pending.disableReason = 'source_invalidated';
      space.pendingBatch = null;
      await persistSpaceState(space);
      return {
        ok: false,
        status: 'source_invalidated',
        reason: recheckSource.reason,
        userMessage: '写入前检测到原对话楼层已变动，已撤销并隔离该待提交批次。',
        space,
        entry: pending,
      };
    }

    // 零新增核查批次：仅在无实体卡时直接推进水位
    if (pending.noNewFacts && preparedBatchEntities.length === 0) {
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

    // 分配并核验无冲突专属记忆书名（遇未知同名书自动避让，严禁覆盖！V32）
    const alloc = await resolveSafeMemoryBookName(space, liveCtx);
    if (!alloc.ok) {
      pending.status = 'sync_failed';
      await persistSpaceState(space, { bumpVersion: false });
      return {
        ok: false,
        status: 'sync_failed',
        reason: alloc.reason,
        userMessage: alloc.userMessage,
        space,
        entry: pending,
      };
    }

    const targetBookName = alloc.bookName;
    space.bookName = targetBookName;
    runtimeKnownMemoryBooks.add(targetBookName);
    registerKnownMemorySpaceBook(getContextFn, targetBookName, space.spaceId);

    // 对账当前独立持久化视图（TT 切聊补写对账 & 人工手改冲突保护！V34 / V36 / V46）
    const existingPersistent = alloc.existingPersistentData;
    if (existingPersistent) {
      reconcileUserEditsFromPersistentBook(space, existingPersistent);
      const preCheck = verifyBatchInPersistentBook(existingPersistent, space.spaceId, pending);
      if (preCheck.manualConflict) {
        if (preCheck.persistedContent && preCheck.persistedContent !== pending.content) {
          pending.title = preCheck.persistedTitle || pending.title;
          pending.content = preCheck.persistedContent;
          pending.contentHash = computeSummaryContentHash(pending.title, pending.content);
          pending.userEdited = true;
          pending.manualConflict = true;
        }
        const committedEntities = applyConfirmedBatchToSpace(space, pending, preCheck);
        await persistSpaceState(space);
        return {
          ok: true,
          status: 'manual_conflict_preserved',
          reason: 'manual_edit_preserved',
          userMessage: '对账发现您已在世界书中手工修改了本批次条目，已保留人工版本并完成登记（未覆盖手改内容）。',
          reconciledWithoutWrite: true,
          space,
          entry: pending,
          committedEntities,
        };
      }
      if (preCheck.verified) {
        // 宿主（如 TT 切聊自动补写）已将本批次（含全部实体卡）真实落盘 -> 直接补登记，0 重复写入！
        const committedEntities = applyConfirmedBatchToSpace(space, pending, preCheck);
        await persistSpaceState(space);
        return {
          ok: true,
          status: 'confirmed',
          reason: 'reconciled_already_persisted',
          userMessage: `对账确认该批次（1 条纪要${committedEntities.length > 0 ? ` + ${committedEntities.length} 张实体卡` : ''}）已由宿主持久化至「${targetBookName}」，已直接补登记（0 重复写入、0 额外 AI 调用）。`,
          reconciledWithoutWrite: true,
          space,
          entry: pending,
          committedEntities,
        };
      }
    }

    // 确认缺失 -> 顺手附带固定 1 张实时状态锚点卡（防清缓存/换设备丢失），构造全员绿灯多卡片世界书数据并一次性安全写入
    try {
      const liveStateRec = await loadLiveStateForSpace(space.spaceId, liveCtx);
      if (liveStateRec && Number(liveStateRec.checkedFloor || 0) > 0) {
        /** @type {any} */ (pending).stateAnchorPayload = serializeLiveStateAnchorPayload(liveStateRec);
      }
    } catch {
      // 锚点序列化异常不阻断主记忆批次写入
    }
    const nextBookData = buildMemoryWorldbookPayload(space, existingPersistent, pending);
    const saveRes = await saveHostLorebookSafe(targetBookName, nextBookData, {
      ctx: liveCtx,
      signal: options.signal,
      refreshList: !existingPersistent,
    });

    if (!saveRes.ok) {
      pending.status = 'sync_failed';
      space.pendingBatch = pending;
      await persistSpaceState(space, { bumpVersion: false });
      return {
        ok: false,
        status: 'sync_failed',
        reason: saveRes.reason || 'host_save_failed',
        userMessage: `专属记忆书写入失败（${saveRes.httpStatus ? `HTTP ${saveRes.httpStatus}` : saveRes.reason || 'save_error'}），进度未推进，请点击「仅重试同步」（0 额外 AI 调用）。`,
        space,
        entry: pending,
      };
    }

    // 步骤 5：独立持久化视图真实核验（防 HTTP 500 假成功 / 缓存脏读！V33 / V46）
    const verifyRead = await readHostLorebookPersistent(targetBookName, {
      ctx: liveCtx,
      signal: options.signal,
    });
    if (!verifyRead.ok || !verifyRead.found || !verifyRead.data) {
      pending.status = 'sync_failed';
      space.pendingBatch = pending;
      await persistSpaceState(space, { bumpVersion: false });
      return {
        ok: false,
        status: 'sync_failed',
        reason: verifyRead.ok ? 'persistent_verify_not_found' : verifyRead.reason,
        userMessage: '保存接口已返回，但独立持久化核验未确认落盘（可能为宿主缓存假成功），进度未推进。请稍后点「仅重试同步」。',
        space,
        entry: pending,
      };
    }

    const postCheck = verifyBatchInPersistentBook(verifyRead.data, space.spaceId, pending);
    if (!postCheck.verified) {
      pending.status = 'sync_failed';
      space.pendingBatch = pending;
      await persistSpaceState(space, { bumpVersion: false });
      return {
        ok: false,
        status: 'sync_failed',
        reason: `persistent_verify_mismatch:${postCheck.reason}`,
        userMessage: '独立持久化核验未匹配本次批次与全部卡片版本，进度未推进、未开放召回。请点击「仅重试同步」。',
        space,
        entry: pending,
      };
    }

    // 真实核验通过 -> 正式确认全批次、推进非连续区间与连续水位、打通任务归档移出高频列表、开放联合召回！
    const committedEntities = applyConfirmedBatchToSpace(space, pending, postCheck);
    const finishedQuestIds = committedEntities
      .filter((e) => e.kind === 'quest' && (e.questStatus === 'completed' || e.questStatus === 'failed'))
      .map((e) => e.entityId);
    if (finishedQuestIds.length > 0) {
      try {
        await removeFinishedQuestsFromLiveState(space.spaceId, finishedQuestIds, liveCtx);
      } catch {
        // ignore
      }
    }
    await persistSpaceState(space);

    return {
      ok: true,
      status: 'confirmed',
      reason: 'persisted_and_verified',
      userMessage: `已安全落盘并经独立核验（1 条纪要${committedEntities.length > 0 ? ` + ${committedEntities.length} 张实体卡` : ''}，「${targetBookName}」，连续水位：第 ${space.lastSummarizedFloor} 楼）。`,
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
  const space = await getOrLoadCurrentMemorySpace(ctx);
  if (!space) return { ok: false, reason: 'space_unavailable', space: null };
  if (!Array.isArray(space.entities)) space.entities = [];

  /** @type {MemorySummaryRecord | MemoryEntityRecord | undefined} */
  const target =
    space.entries.find((e) => e.entryId === entryId) ||
    space.entities.find((e) => e.entryId === entryId || e.entityId === entryId);
  if (!target) return { ok: false, reason: 'entry_not_found', space };
  if (target.disableReason === 'source_invalidated' && !disabled) {
    return { ok: false, reason: 'cannot_enable_invalidated_entry', space };
  }

  target.disableReason = disabled ? 'user_disabled' : '';
  target.updatedAt = new Date().toISOString();
  recomputeSpaceRangesAndWatermark(space);
  // 立即先落本地状态（即使世界书写入失败，下一次发送前也立即拦截旧事实！）
  await persistSpaceState(space, { bumpVersion: true });
  if (/** @type {any} */ (target).entityId) {
    try {
      await setLiveStateFactDisabled(space.spaceId, /** @type {any} */ (target).entityId, disabled, ctx);
    } catch {
      // ignore
    }
  }

  // 尽最大努力同步 disable 状态到专属世界书
  if (!/** @type {any} */ (target).noNewFacts && space.bookName) {
    try {
      const probe = await readHostLorebookPersistent(space.bookName, { ctx });
      if (probe.ok && probe.found && probe.data) {
        const meta = parseMemoryBookMeta(probe.data);
        if (meta && meta.spaceId === space.spaceId) {
          const nextBook = buildMemoryWorldbookPayload(space, probe.data, target);
          await saveHostLorebookSafe(space.bookName, nextBook, { ctx });
        }
      }
    } catch {
      // 本地拦截已生效，世界书同步失败不回退本地禁用状态
    }
  }
  return { ok: true, reason: disabled ? 'user_disabled' : 'enabled', space };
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
  if (!Array.isArray(space.entities)) space.entities = [];

  // 1. 检测用户是否将专属记忆书手动原生绑定给了宿主（冲突时暂停插件重复注入，V32）
  const hostBindings = options.hostBindings || inspectHostWorldbookBindingsSync(ctx);
  if (space.bookName && hostBindings?.allSet?.has(space.bookName)) {
    const label =
      typeof hostBindings.formatScopesForBook === 'function'
        ? hostBindings.formatScopesForBook(space.bookName)
        : '宿主原生绑定';
    return {
      spaceId: space.spaceId,
      bookName: space.bookName,
      nativeBindConflict: true,
      nativeBindConflictLabel: label,
      memorySpaceSig: `${space.spaceId}:conflict`,
      recentDirectEntries: Object.freeze([]),
      onDemandEntries: Object.freeze([]),
    };
  }

  // 2. 撤销与回退优先：立即按实时可见楼层校验来源完整性（删楼/编辑/Swipe/换分支即时隔离或快照回退！V37 / V47）
  const { invalidatedIds, rolledBackIds, changed: integrityChanged } =
    reconcileSpaceSourceIntegritySync(space, ctx);

  // 3. 同步对账独立持久化书中的手改与人工禁用状态（若书已存在且持久化可读）
  let diskChanged = false;
  let diskBook = null;
  const hasAnyConfirmed =
    space.entries.some((e) => e.status === 'confirmed' && !e.noNewFacts) ||
    space.entities.some((e) => e.status === 'confirmed');
  if (space.bookName && hasAnyConfirmed) {
    try {
      const probe = await readHostLorebookPersistent(space.bookName, {
        ctx,
        signal: options.signal,
      });
      if (probe.ok && probe.found && probe.data) {
        diskBook = probe.data;
        diskChanged = reconcileUserEditsFromPersistentBook(space, diskBook);
      }
    } catch {
      // 持久化探针暂时不可用时继续以本地已核验记录为准（但绝不信任未确认的 pendingBatch）
    }
  }

  if (integrityChanged || diskChanged) {
    await persistSpaceState(space, { bumpVersion: false });
    if (invalidatedIds.length > 0 || rolledBackIds.length > 0) {
      void bestEffortSyncDisabledToBook(space, invalidatedIds, ctx, rolledBackIds);
    }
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
      space.bookName
    ) {
      const probe = await readHostLorebookPersistent(space.bookName, { ctx });
      const bookData =
        probe?.ok && probe.found && probe.data
          ? probe.data
          : await readHostLorebook(space.bookName);
      const anchorPayload = extractStateAnchorPayloadFromBook(bookData);
      if (anchorPayload && anchorPayload.spaceId === space.spaceId && space.bindingStatus === 'bound') {
        const restored = restoreLiveStateRecordFromAnchorPayload(space.spaceId, anchorPayload);
        await saveLiveStateForSpace(restored, ctx);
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
  if (space) {
    const { changed, invalidatedIds, rolledBackIds } = reconcileSpaceSourceIntegritySync(space, ctx);
    if (changed) {
      await persistSpaceState(space, { bumpVersion: false });
      void bestEffortSyncDisabledToBook(space, invalidatedIds, ctx, rolledBackIds);
    }
  }

  const hostBindings = inspectHostWorldbookBindingsSync(ctx);
  const nativeBindConflict = Boolean(space?.bookName && hostBindings.allSet.has(space.bookName));
  const nativeBindConflictLabel = nativeBindConflict
    ? hostBindings.formatScopesForBook(space.bookName)
    : '';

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

  const endFloor = candidateFloors[candidateFloors.length - 1].floor;
  const activeProf = getActiveProfile(cfg, space.accountScopeKey);
  emitMemoryConsolidationLifecycle({
    phase: 'start',
    triggerSource,
    reason: `automem_start (${startFloor}-${endFloor})`,
    targetRange: [startFloor, endFloor],
    elapsedMs: 0,
    diagnostics: { provider: activeProf.provider, model: activeProf.model || 'auto' },
  });

  const extRes = await extractManualSummaryProposal(getContextFn, {
    startFloor,
    endFloor,
    onlyFillGaps: true,
    signal: options.signal,
    triggerSource,
  });
  if (!extRes.ok || !extRes.proposal) {
    const reason = extRes.reason || 'auto_extract_failed';
    const finishReason = extRes.finishReason ?? null;
    emitMemoryConsolidationLifecycle({
      phase: 'error',
      triggerSource,
      reason,
      targetRange: [startFloor, endFloor],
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
      targetRange: [startFloor, endFloor],
      finishReason,
      userMessage: extRes.userMessage || '',
    };
  }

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

  const finalReason = commitRes.reason || (commitRes.ok ? 'auto_consolidated' : 'auto_commit_failed');
  emitMemoryConsolidationLifecycle({
    phase: commitRes.ok ? 'success' : 'error',
    triggerSource,
    reason: finalReason,
    targetRange: [startFloor, endFloor],
    elapsedMs: performance.now() - startedAt,
    diagnostics: { provider: activeProf.provider, model: activeProf.model || 'auto' },
  });

  return {
    ok: commitRes.ok,
    triggered: true,
    reason: finalReason,
    status: commitRes.status,
    targetRange: [startFloor, endFloor],
  };
}
