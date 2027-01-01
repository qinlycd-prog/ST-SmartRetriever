// @ts-check
/**
 * ST-SmartRetriever v2.0 Batch 2 高频覆盖层：实时状态表、20 楼环形快照与多跳持有链 (liveStateManager.js)
 *
 * 硬性边界：
 * 1. 绝不直接调用 setExtensionPrompt（仅由 flowController + promptBuilder 统一写入）
 * 2. 绝不每轮写入宿主世界书（仅保存于本机 storage.js 按 spaceId 隔离的轻量记录；低频落盘时顺手覆盖 1 张锚点卡）
 * 3. 多跳状态严格两步求值：先按当前有效分支剧情顺序算出最新事实，再应用 user_disabled / 删除（绝不复活过期旧值）
 * 4. 零控制台日志调用、零敏感密钥/私密正文泄露
 */

import { getActiveProfile, getConfig, hasValidAuxiliaryCredentials } from './config.js';
import { getHostAccountHandle, getHostContext } from './hostAdapter.js';
import { loadMemoryRecord, saveMemoryRecord } from './storage.js';
import { requestAuxiliarySelection } from './apiClient.js';
import { extractLiveStatePayload, sanitizeDiagnosticText } from './parser.js';
import { estimateTokensConservative } from './promptBuilder.js';
import {
  allocateNextQuestCode,
  computeStableEntityId,
  extractQuestCodeFromTitle,
  findSimilarShelvedQuest,
  formatQuestTitleWithCode,
  normalizeEntityNameKey,
  normalizeQuestCode,
  normalizeQuestStatus,
} from './memoryEntities.js';
import { getActiveMemorySpaceId, getVisibleChatFloors } from './memoryManager.js';
import { recordLiveStateCallSnapshot } from './debugInspector.js';

export const LIVE_STATE_RECORD_PREFIX = 'livestate_';
export const MAX_LIVE_STATE_SNAPSHOTS = 20;

export const LIVE_STATE_PROMPT_PLACEHOLDERS = Object.freeze([
  { token: '{{questMaxMain}}', desc: '活跃主线软上限（默认 3）' },
  { token: '{{questMaxSide}}', desc: '活跃支线软上限（默认 6，0 显示“不限”）' },
  { token: '{{questSideLimitRule}}', desc: '活跃支线规则完整描述' },
  { token: '{{archiveRecordRule}}', desc: '每轮 AR 存档开关对应的规则说明' },
]);

export const DEFAULT_LIVE_STATE_SYSTEM_PROMPT_TEMPLATE = [
  '你是精准的剧情实时状态表更新助手。请仅根据【上一份实时状态表】与【最新已完成可见对话】，输出更新后的紧凑实时状态表 JSON。',
  '硬性要求：',
  '1. 跨预设防污染与忠实正文：忽略任何外部预设附带的思维链、选项、吐槽、自带任务编号（如 MQ.I_、SQ.1_）或外部 Log 块，仅依据真实剧情正文与对话提取；严禁编造未出现的事实、物品或台词。',
  '2. 关键物品（keyItems）：仅记录关键剧情物品/凭证/重要财产；字段含 name、holder、status、origin（来历：何时何地如何获得）、features（特征：外观与介绍）、usage（用途：实际作用或剧情影响）；若发生持有权转交，在 factEvents 记录 {"item_name":"物品名","attr":"holder","value":"新持有人"}。',
  '3. 任务系统规则（activeQuests，活跃主线上限 {{questMaxMain}} 条；{{questSideLimitRule}}）：',
  '   - 仅影响主角命运或大局的长期核心目标才归 type:"main"（主线默认 1–2 条、宁缺毋滥），日常事务、单次社交或局部麻烦一律归 type:"side"。',
  '   - 动作协议 action：更新进度/完成用 "update"，转搁置用 "shelve"，恢复搁置任务用 "reactivate"，新建用 "create"（新建时 code 留空，由代码自动编号；更新/搁置/复活必须填原 code）。',
  '   - 防重硬约束：新建任何任务前必须先核对【上一份实时状态表】与【搁置中任务轻量索引】；只要新剧情属于某条搁置任务的延续或同一线索，严禁 "create"，必须使用 "reactivate" 恢复原编号并续写进度！',
  '   - 4 个标准字段：description（任务目标与背景）、nature（2–8 字领域短标签如「军务 / 整编」，严禁写「主线任务/支线任务」）、deadline（明确时限，无明确时限统一写「长期」）、progress（当前最新进度）；status 取 "进行中" / "搁置中" / "已完成"。',
  '{{archiveRecordRule}}',
  '5. 仅输出一个合法纯 JSON 对象（严禁额外解释），格式如下：',
  '{"timeAndPlace":{"currentDateTime":"","timeElapsed":"","region":"","scene":""},"protagonist":{"nameAndRole":"","age":"","condition":"","recentStatus":""},"keyItems":[{"itemId":"","name":"","holder":"","status":"","origin":"","features":"","usage":""}],"activeQuests":[{"entityId":"","code":"","type":"side","action":"update","title":"","description":"","nature":"","deadline":"长期","status":"进行中","progress":""}],"situationFocus":"","factEvents":[{"item_name":"","attr":"holder","value":""}],"archiveRecord":{"timeSpan":"","summary":"","keyDialogue":""}}',
].join('\n');

/**
 * 安全渲染提示词动态占位符（回调替换防止 $ 符号转义副作用）
 * @param {string} template
 * @param {Record<string, string | number>} vars
 * @returns {string}
 */
function renderPromptTemplate(template, vars) {
  return String(template || '').replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

/**
 * 动态构建高频实时状态表更新提示词（v2.0.11 P4：支持自定义覆盖模板与占位符安全渲染，未自定义时自动跟随内置默认）
 * @param {Record<string, any>} [cfg]
 * @returns {string}
 */
export function buildLiveStateSystemPrompt(cfg = {}) {
  const maxMain = Math.max(1, Math.min(20, Math.floor(Number(cfg?.memoryConfig?.questMaxMain ?? 3) || 3)));
  const rawMaxSide = cfg?.memoryConfig?.questMaxSide;
  const maxSide = Number.isFinite(Number(rawMaxSide)) ? Math.max(0, Math.min(50, Math.floor(Number(rawMaxSide)))) : 6;
  const arEveryN = Number.isFinite(Number(cfg?.memoryConfig?.archiveRecordEveryNTurns))
    ? Math.max(0, Math.min(20, Math.floor(Number(cfg.memoryConfig.archiveRecordEveryNTurns))))
    : 1;
  const questSideLimitRule =
    maxSide === 0
      ? '不限制活跃支线数量，但仍应避免琐碎重复'
      : `活跃支线软上限 ${maxSide} 条（超限时优先合并相近支线或将长期无进展的转入 action:"shelve" 搁置）`;
  const archiveRecordRule =
    arEveryN > 0
      ? '4. 顺风车每轮存档（archiveRecord）：同次输出本轮细粒度存档（仅总结不评价，纯水寒暄无推进可留空 summary）：timeSpan（本轮起止剧情时间）、summary（客观浓缩本轮事件/新增物品/人物态度变化）、keyDialogue（仅摘录推进剧情、体现立场/承诺/伏笔的 1–2 句原话并标明说话人；无关键台词必须留空 ""，严禁抄写普通寒暄）。'
      : '4. 当前已关闭每轮存档，archiveRecord 填 null。';

  const customRaw = typeof cfg?.memoryConfig?.customLiveStatePrompt === 'string'
    ? cfg.memoryConfig.customLiveStatePrompt.trim()
    : '';
  const template = customRaw || DEFAULT_LIVE_STATE_SYSTEM_PROMPT_TEMPLATE;
  return renderPromptTemplate(template, {
    questMaxMain: String(maxMain),
    questMaxSide: maxSide === 0 ? '不限' : String(maxSide),
    questSideLimitRule,
    archiveRecordRule,
  });
}

/** @type {Map<string, any>} */
const liveStateRuntimeCache = new Map();

/** @type {Set<() => void>} */
const liveStateListeners = new Set();

/**
 * @typedef {Object} LiveStateLifecycleEvent
 * @property {'start' | 'success' | 'skipped' | 'error' | 'timeout'} phase
 * @property {string} triggerSource
 * @property {string} reason
 * @property {number} checkedFloor
 * @property {number} elapsedMs
 * @property {any} [diagnostics]
 * @property {string} [userMessage]
 */

/** @type {Set<(ev: LiveStateLifecycleEvent) => void>} */
const liveStateLifecycleObservers = new Set();

/**
 * 注册高频实时状态更新生命周期观测器（供脱敏时序日志与顶部非阻断进度浮条订阅 v2.0.1 §1.2.2 & §2.3）
 * @param {(ev: LiveStateLifecycleEvent) => void} observer
 * @returns {() => void}
 */
export function registerLiveStateObserver(observer) {
  if (typeof observer === 'function') {
    liveStateLifecycleObservers.add(observer);
  }
  return () => liveStateLifecycleObservers.delete(observer);
}

/**
 * @param {LiveStateLifecycleEvent} ev
 */
function emitLiveStateLifecycle(ev) {
  for (const fn of liveStateLifecycleObservers) {
    try {
      fn(ev);
    } catch {
      // 忽略单个观测器异常
    }
  }
}

/**
 * 订阅实时状态表变更（用于工作台预览同步）
 * @param {() => void} listener
 * @returns {() => void}
 */
export function subscribeLiveState(listener) {
  liveStateListeners.add(listener);
  return () => liveStateListeners.delete(listener);
}

function notifyLiveStateChanged() {
  for (const fn of liveStateListeners) {
    try {
      fn();
    } catch {
      // 忽略单个监听异常
    }
  }
}

/**
 * 清理内存态实时状态缓存（仅用于测试隔离）
 */
export function clearLiveStateRuntimeCache() {
  liveStateRuntimeCache.clear();
}

/**
 * 计算稳定物品 ID（item_<hash>）
 * @param {string} name
 * @returns {string}
 */
export function computeStableItemId(name) {
  const norm = normalizeEntityNameKey(name) || String(name || '').trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i += 1) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `item_${h.toString(16).padStart(8, '0')}`;
}

/**
 * 创建空 5 区块实时状态表
 * @returns {Record<string, any>}
 */
export function createEmptyLiveStateData() {
  return {
    timeAndPlace: {
      currentDateTime: '',
      timeElapsed: '',
      region: '',
      scene: '',
    },
    protagonist: {
      nameAndRole: '',
      age: '',
      condition: '',
      recentStatus: '',
    },
    keyItems: [],
    activeQuests: [],
    situationFocus: '',
    checkedFloor: 0,
    replyFingerprint: '',
    updatedAt: '',
  };
}

/**
 * 创建空实时状态空间记录
 * @param {string} spaceId
 * @returns {Record<string, any>}
 */
function createEmptyLiveStateRecord(spaceId) {
  return {
    schemaVersion: 1,
    spaceId,
    checkedFloor: 0,
    lastReplyFingerprint: '',
    disabledFactIds: [],
    userEditedOverrides: {},
    currentState: createEmptyLiveStateData(),
    snapshots: [],
    factEvents: [],
    nextEventSeq: 1,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 加载指定记忆空间的实时状态记录（若本地记录缺失且传入 anchorPayload，则自动从锚点卡无损恢复）
 * @param {string} spaceId
 * @param {any} [ctx]
 * @param {{ anchorPayload?: Record<string, any> | null }} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function loadLiveStateForSpace(spaceId, ctx = getHostContext(), opts = {}) {
  const cleanId = String(spaceId || '').trim();
  if (!cleanId) return createEmptyLiveStateRecord('');

  if (liveStateRuntimeCache.has(cleanId)) {
    return liveStateRuntimeCache.get(cleanId);
  }

  const accountHandle = getHostAccountHandle(ctx);
  const loaded = await loadMemoryRecord(`${LIVE_STATE_RECORD_PREFIX}${cleanId}`, { accountHandle });
  if (loaded && typeof loaded === 'object' && loaded.spaceId === cleanId) {
    if (!Array.isArray(loaded.snapshots)) loaded.snapshots = [];
    if (!Array.isArray(loaded.factEvents)) loaded.factEvents = [];
    if (!Array.isArray(loaded.disabledFactIds)) loaded.disabledFactIds = [];
    if (!loaded.userEditedOverrides || typeof loaded.userEditedOverrides !== 'object') {
      loaded.userEditedOverrides = {};
    }
    if (!loaded.currentState || typeof loaded.currentState !== 'object') {
      loaded.currentState = createEmptyLiveStateData();
    }
    liveStateRuntimeCache.set(cleanId, loaded);
    return loaded;
  }

  if (opts.anchorPayload?.srStateAnchor === 1 && opts.anchorPayload.spaceId === cleanId) {
    const restored = restoreLiveStateRecordFromAnchorPayload(cleanId, opts.anchorPayload);
    await persistLiveStateRecord(restored, ctx);
    return restored;
  }

  const fresh = createEmptyLiveStateRecord(cleanId);
  liveStateRuntimeCache.set(cleanId, fresh);
  return fresh;
}

export async function saveLiveStateForSpace(rec, ctx = getHostContext()) {
  return persistLiveStateRecord(rec, ctx);
}

/**
 * 持久化实时状态记录至本机 storage.js（绝不写宿主世界书）
 * @param {Record<string, any>} rec
 * @param {any} [ctx]
 */
export async function persistLiveStateRecord(rec, ctx = getHostContext()) {
  if (!rec || !rec.spaceId) return;
  rec.updatedAt = new Date().toISOString();
  liveStateRuntimeCache.set(rec.spaceId, rec);
  const accountHandle = getHostAccountHandle(ctx);
  try {
    await saveMemoryRecord(`${LIVE_STATE_RECORD_PREFIX}${rec.spaceId}`, rec, {
      accountHandle,
      bumpVersion: false,
    });
  } catch (error) {
    // 修改使用共享记录。失败时让下次读取回到最后一份持久快照。
    if (liveStateRuntimeCache.get(rec.spaceId) === rec) liveStateRuntimeCache.delete(rec.spaceId);
    throw error;
  }
  notifyLiveStateChanged();
}

/**
 * 多跳状态两步求值核心（v2.0 Batch 2 §2.3）：
 * 1) 先仅过滤 sourceInvalidated 与超出 maxValidFloor 的事件，按楼层顺序算出最新有效剧情事件；
 * 2) 再检查该最新事件或目标实体/持有者是否被 user_disabled —— 若已禁用则返回 '未知'（绝不复活更早楼层的过期旧值）。
 *
 * @param {Record<string, any>} rec
 * @param {string} targetId
 * @param {string} attr
 * @param {{ maxValidFloor?: number; disabledEntityIds?: Set<string> }} [opts]
 * @returns {{
 *   hasEvent: boolean;
 *   value: string;
 *   disabled: boolean;
 *   needsReverify: boolean;
 *   floor: number;
 *   eventId: string;
 * }}
 */
export function resolveMultiHopFactValue(rec, targetId, attr, opts = {}) {
  const events = Array.isArray(rec?.factEvents) ? rec.factEvents : [];
  const maxFloor =
    typeof opts.maxValidFloor === 'number' ? opts.maxValidFloor : Number.POSITIVE_INFINITY;
  const disabledSet = new Set([
    ...(Array.isArray(rec?.disabledFactIds) ? rec.disabledFactIds : []),
    ...(opts.disabledEntityIds ? Array.from(opts.disabledEntityIds) : []),
  ]);

  const matching = events
    .filter(
      (ev) =>
        ev &&
        ev.targetId === targetId &&
        ev.attr === attr &&
        !ev.sourceInvalidated && !ev.needsReverify &&
        Number(ev.floor) <= maxFloor,
    )
    .sort((a, b) => Number(a.floor) - Number(b.floor) || Number(a.seq || 0) - Number(b.seq || 0));

  if (matching.length === 0) {
    // 检查是否存在因根事件被删而待重核的链条
    const reverifyHit = events.some(
      (ev) => ev && ev.targetId === targetId && ev.attr === attr && ev.needsReverify,
    );
    return {
      hasEvent: false,
      value: '未知',
      disabled: false,
      needsReverify: reverifyHit,
      floor: 0,
      eventId: '',
    };
  }

  const latest = matching[matching.length - 1];
  const latestHolderKey =
    latest.value && attr === 'holder' ? computeStableEntityId('character', String(latest.value)) : '';
  const isDisabled =
    disabledSet.has(targetId) ||
    disabledSet.has(latest.eventId) ||
    (latestHolderKey && disabledSet.has(latestHolderKey)) ||
    disabledSet.has(`holder:${normalizeEntityNameKey(String(latest.value || ''))}`);

  if (isDisabled) {
    // 硬铁律：最新有效持有者/事件已被人工禁用 -> 必须返回「未知」，绝不复活旧值！
    return {
      hasEvent: true,
      value: '未知',
      disabled: true,
      needsReverify: false,
      floor: Number(latest.floor) || 0,
      eventId: String(latest.eventId || ''),
    };
  }

  return {
    hasEvent: true,
    value: String(latest.value ?? ''),
    disabled: false,
    needsReverify: false,
    floor: Number(latest.floor) || 0,
    eventId: String(latest.eventId || ''),
  };
}

/**
 * 依据当前 factEvents、disabledFactIds 与 userEditedOverrides 重算 currentState 中的物品与任务有效视图
 * @param {Record<string, any>} rec
 * @param {{ maxValidFloor?: number; disabledEntityIds?: Set<string> }} [opts]
 */
export function recomputeLiveStateEffectiveView(rec, opts = {}) {
  if (!rec || !rec.currentState) return;
  const state = rec.currentState;
  const disabledSet = new Set([
    ...(Array.isArray(rec.disabledFactIds) ? rec.disabledFactIds : []),
    ...(opts.disabledEntityIds ? Array.from(opts.disabledEntityIds) : []),
  ]);
  const overrides = rec.userEditedOverrides || {};

  // 同步关键物品的多跳持有人与禁用态
  const items = Array.isArray(state.keyItems) ? state.keyItems : [];
  const nextItems = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemId = String(item.itemId || computeStableItemId(item.name || '')).trim();
    const itemDisabled = disabledSet.has(itemId);
    const hop = resolveMultiHopFactValue(rec, itemId, 'holder', {
      maxValidFloor: opts.maxValidFloor,
      disabledEntityIds: opts.disabledEntityIds,
    });
    const ov = overrides[itemId] && typeof overrides[itemId] === 'object' ? overrides[itemId] : null;
    // 手改保留在 overrides，但不能越过停用或待重核标记。
    const holderDisabled = itemDisabled || hop.disabled;
    const effectiveHolder = holderDisabled || hop.needsReverify
      ? '未知'
      : String(ov?.holder || (hop.hasEvent ? hop.value : item.holder) || '未知');
    nextItems.push({
      ...item,
      itemId,
      name: ov?.name ? String(ov.name) : String(item.name || ''),
      holder: effectiveHolder,
      status: ov?.status ? String(ov.status) : String(item.status || ''),
      lastChangedFloor: hop.hasEvent ? hop.floor : Number(item.lastChangedFloor || state.checkedFloor || 0),
      userDisabled: holderDisabled,
      needsReverify: hop.needsReverify,
      userEdited: Boolean(ov),
    });
  }
  state.keyItems = nextItems;

  // 同步进行中任务的多跳状态与禁用态
  const quests = Array.isArray(state.activeQuests) ? state.activeQuests : [];
  const nextQuests = [];
  for (const q of quests) {
    if (!q || typeof q !== 'object') continue;
    const entityId = String(q.entityId || computeStableEntityId('quest', q.title || q.name || '')).trim();
    const qDisabled = disabledSet.has(entityId);
    const ov = overrides[entityId] && typeof overrides[entityId] === 'object' ? overrides[entityId] : null;
    nextQuests.push({
      ...q,
      entityId,
      title: ov?.title ? String(ov.title) : String(q.title || q.name || ''),
      deadline: ov?.deadline ? String(ov.deadline) : String(q.deadline || ''),
      evidenceLevel: ov?.evidenceLevel ? String(ov.evidenceLevel) : String(q.evidenceLevel || '计划'),
      progress: ov?.progress ? String(ov.progress) : String(q.progress || ''),
      userDisabled: qDisabled,
      userEdited: Boolean(ov),
    });
  }
  state.activeQuests = nextQuests;
}

/**
 * 写入单个关键多跳事实事件并同步重算当前有效视图
 * @param {Record<string, any>} rec
 * @param {{
 *   targetId: string;
 *   attr: string;
 *   value: string;
 *   floor: number;
 *   replyFingerprint: string;
 *   batchId?: string;
 *   targetName?: string;
 * }} evInput
 */
export function recordLiveFactEvent(rec, evInput) {
  if (!rec || !evInput?.targetId || !evInput?.attr) return null;
  if (!Array.isArray(rec.factEvents)) rec.factEvents = [];
  const seq = Number(rec.nextEventSeq || rec.factEvents.length + 1);
  rec.nextEventSeq = seq + 1;
  const eventId = `fev_${evInput.floor}_${seq}`;
  const ev = {
    eventId,
    targetId: String(evInput.targetId),
    targetName: String(evInput.targetName || ''),
    attr: String(evInput.attr),
    value: String(evInput.value ?? ''),
    floor: Number(evInput.floor) || 0,
    replyFingerprint: String(evInput.replyFingerprint || ''),
    batchId: String(evInput.batchId || ''),
    seq,
    sourceInvalidated: false,
    needsReverify: false,
    createdAt: new Date().toISOString(),
  };
  rec.factEvents.push(ev);

  // 若是关键物品持有人流转且物品尚不在 keyItems 中，自动补入
  if (ev.attr === 'holder' && ev.targetName) {
    if (!Array.isArray(rec.currentState.keyItems)) rec.currentState.keyItems = [];
    const exists = rec.currentState.keyItems.some((it) => it && it.itemId === ev.targetId);
    if (!exists) {
      rec.currentState.keyItems.push({
        itemId: ev.targetId,
        name: ev.targetName,
        holder: ev.value,
        status: '持有中',
        lastChangedFloor: ev.floor,
      });
    }
  }
  recomputeLiveStateEffectiveView(rec, { maxValidFloor: ev.floor });
  return ev;
}

/**
 * 推入 20 楼轻量环形快照（超 MAX_LIVE_STATE_SNAPSHOTS 自动淘汰最早）
 * @param {Record<string, any>} rec
 * @param {number} floor
 * @param {string} replyFingerprint
 */
function pushRingSnapshot(rec, floor, replyFingerprint) {
  if (!Array.isArray(rec.snapshots)) rec.snapshots = [];
  const snap = {
    floor,
    replyFingerprint,
    state: JSON.parse(JSON.stringify(rec.currentState)),
    savedAt: new Date().toISOString(),
  };
  // 同一楼层覆盖，避免同楼重复堆叠
  const existingIdx = rec.snapshots.findIndex((s) => Number(s?.floor) === floor);
  if (existingIdx >= 0) {
    rec.snapshots[existingIdx] = snap;
  } else {
    rec.snapshots.push(snap);
  }
  rec.snapshots.sort((a, b) => Number(a.floor) - Number(b.floor));
  while (rec.snapshots.length > MAX_LIVE_STATE_SNAPSHOTS) {
    rec.snapshots.shift();
  }
}

/**
 * 删楼 / Swipe / 切分支 / 编辑时的零模型调用瞬时回退（v2.0 Batch 2 §2.1 & §2.3）：
 * 1) 校验当前已核对楼层与各快照/事件指纹是否仍与 live visibleFloors 一致
 * 2) 标记所有失效或超出楼层的 factEvents 为 sourceInvalidated
 * 3) 若最早/根事件被删除（例如第 8 楼最初交接被删），标记同链后续事件待重核并隔离
 * 4) 从 20 楼环形快照中直接恢复最近有效楼层快照（0 次额外辅助模型调用）
 *
 * @param {string} spaceId
 * @param {any} [ctx]
 * @param {{ disabledEntityIds?: Set<string> }} [opts]
 * @returns {Promise<{ rolledBack: boolean; restoredFloor: number; rec: Record<string, any> }>}
 */
export async function reconcileLiveStateWithVisibleFloors(spaceId, ctx = getHostContext(), opts = {}) {
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  const visibleFloors = getVisibleChatFloors(ctx);
  const maxFloor = visibleFloors.length;
  const floorFpMap = new Map();
  for (const vf of visibleFloors) {
    floorFpMap.set(vf.floor, `${vf.swipeId}:${vf.textHash}`);
  }

  let changed = false;

  // 1. 校验 factEvents 来源指纹与楼层是否存在
  const events = Array.isArray(rec.factEvents) ? rec.factEvents : [];
  for (const ev of events) {
    if (!ev || ev.sourceInvalidated) continue;
    const liveFp = floorFpMap.get(Number(ev.floor));
    if (
      Number(ev.floor) > maxFloor ||
      !liveFp ||
      (ev.replyFingerprint && liveFp !== ev.replyFingerprint)
    ) {
      ev.sourceInvalidated = true;
      changed = true;
    }
  }

  // 检查是否发生“最初交接根事件被删除/失效但同链有后续事件”的情况 -> 标记下游链待重核并隔离
  /** @type {Map<string, any[]>} */
  const eventsByChain = new Map();
  for (const ev of events) {
    if (!ev) continue;
    const ck = `${ev.targetId}::${ev.attr}`;
    if (!eventsByChain.has(ck)) eventsByChain.set(ck, []);
    eventsByChain.get(ck).push(ev);
  }
  for (const [, chain] of eventsByChain.entries()) {
    chain.sort((a, b) => Number(a.floor) - Number(b.floor) || Number(a.seq || 0) - Number(b.seq || 0));
    const root = chain[0];
    if (root && root.sourceInvalidated && chain.some((x) => !x.sourceInvalidated)) {
      // 若根事件被删（楼层缺失或指纹不再匹配），下游推断标记待重核并隔离
      for (let i = 1; i < chain.length; i += 1) {
        if (!chain[i].sourceInvalidated) {
          chain[i].sourceInvalidated = true;
          chain[i].needsReverify = true;
          changed = true;
        }
      }
    }
  }

  // 2. 检查当前快照是否失效（超出楼层或指纹变化）
  const curFloor = Number(rec.checkedFloor || rec.currentState?.checkedFloor || 0);
  const curLiveFp = curFloor > 0 ? floorFpMap.get(curFloor) : '';
  const curNeedsRollback =
    curFloor > maxFloor ||
    (curFloor > 0 && (!curLiveFp || (rec.lastReplyFingerprint && curLiveFp !== rec.lastReplyFingerprint)));

  if (curNeedsRollback) {
    changed = true;
    // 剔除失效环形快照，寻找最新有效楼层快照
    rec.snapshots = (rec.snapshots || []).filter((snap) => {
      if (!snap || Number(snap.floor) > maxFloor) return false;
      const fp = floorFpMap.get(Number(snap.floor));
      return Boolean(fp && (!snap.replyFingerprint || snap.replyFingerprint === fp));
    });

    if (rec.snapshots.length > 0) {
      const latestSnap = rec.snapshots[rec.snapshots.length - 1];
      rec.currentState = JSON.parse(JSON.stringify(latestSnap.state));
      rec.checkedFloor = Number(latestSnap.floor) || 0;
      rec.lastReplyFingerprint = String(latestSnap.replyFingerprint || '');
    } else {
      rec.currentState = createEmptyLiveStateData();
      rec.checkedFloor = 0;
      rec.lastReplyFingerprint = '';
    }
  }

  // 回滚超出当前可见楼层的近期存档 AR（支持删楼/重生成回滚，v2.0.10 S3）
  if (Array.isArray(rec.archiveRecords) && rec.archiveRecords.length > 0) {
    const beforeAr = rec.archiveRecords.length;
    rec.archiveRecords = rec.archiveRecords.filter((ar) => {
      if (!ar || typeof ar !== 'object') return false;
      const floors = Array.isArray(ar.sourceFloors) ? ar.sourceFloors : [];
      if (floors.length === 0) return true;
      return floors.every((fl) => Number(fl) <= maxFloor);
    });
    if (rec.archiveRecords.length !== beforeAr) {
      changed = true;
    }
  }

  recomputeLiveStateEffectiveView(rec, {
    maxValidFloor: maxFloor,
    disabledEntityIds: opts.disabledEntityIds,
  });

  if (changed) {
    await persistLiveStateRecord(rec, ctx);
  }

  return {
    rolledBack: curNeedsRollback,
    restoredFloor: Number(rec.checkedFloor || 0),
    rec,
  };
}

/**
 * 独立专职 Flash 更新实时状态表（绝不混入世界书召回请求，失败时保留上一有效快照）
 * @param {() => any} getContextFn
 * @param {string} spaceId
 * @param {{ signal?: AbortSignal; disabledEntityIds?: Set<string>; triggerSource?: string }} [opts]
 * @returns {Promise<{
 *   ok: boolean;
 *   skipped?: boolean;
 *   reason: string;
 *   checkedFloor: number;
 *   elapsedMs: number;
 *   diagnostics?: any;
 * }>}
 */
export async function updateLiveStateForTurn(getContextFn, spaceId, opts = {}) {
  const startedAt = performance.now();
  const triggerSource = typeof opts.triggerSource === 'string' && opts.triggerSource ? opts.triggerSource : 'auto';
  const ctx = typeof getContextFn === 'function' ? getContextFn() : getHostContext();
  if (!ctx || !spaceId) {
    emitLiveStateLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'missing_context',
      checkedFloor: 0,
      elapsedMs: 0,
    });
    return { ok: false, reason: 'missing_context', checkedFloor: 0, elapsedMs: 0 };
  }

  const getLiveCtx = typeof getContextFn === 'function' ? getContextFn : getHostContext;
  if (opts.signal?.aborted || getActiveMemorySpaceId(ctx) !== spaceId) {
    emitLiveStateLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'aborted',
      checkedFloor: 0,
      elapsedMs: 0,
    });
    return { ok: false, reason: 'aborted', checkedFloor: 0, elapsedMs: 0 };
  }

  // 先做一致性对齐，确保基于有效分支状态增量覆盖
  const reconciled = await reconcileLiveStateWithVisibleFloors(spaceId, ctx, {
    disabledEntityIds: opts.disabledEntityIds,
  });
  const rec = reconciled.rec;

  const visibleFloors = getVisibleChatFloors(ctx);
  if (visibleFloors.length === 0) {
    const elapsedMs = performance.now() - startedAt;
    emitLiveStateLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'no_visible_floors',
      checkedFloor: 0,
      elapsedMs,
    });
    return { ok: false, skipped: true, reason: 'no_visible_floors', checkedFloor: 0, elapsedMs };
  }

  const latestFloor = visibleFloors[visibleFloors.length - 1];
  const latestFp = `${latestFloor.swipeId}:${latestFloor.textHash}`;
  if (
    Number(rec.checkedFloor) === latestFloor.floor &&
    rec.lastReplyFingerprint === latestFp
  ) {
    const elapsedMs = performance.now() - startedAt;
    emitLiveStateLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: 'already_up_to_date',
      checkedFloor: latestFloor.floor,
      elapsedMs,
    });
    return {
      ok: true,
      skipped: true,
      reason: 'already_up_to_date',
      checkedFloor: latestFloor.floor,
      elapsedMs,
    };
  }

  const cfg = getConfig(() => ctx);
  const credCheck = hasValidAuxiliaryCredentials(cfg, ctx);
  if (!credCheck.ready) {
    const elapsedMs = performance.now() - startedAt;
    emitLiveStateLifecycle({
      phase: 'skipped',
      triggerSource,
      reason: credCheck.reason || 'missing_auxiliary_credentials',
      checkedFloor: Number(rec.checkedFloor || 0),
      elapsedMs,
      diagnostics: { provider: credCheck.provider, model: '' },
    });
    return {
      ok: false,
      skipped: true,
      reason: credCheck.reason || 'missing_auxiliary_credentials',
      checkedFloor: Number(rec.checkedFloor || 0),
      elapsedMs,
    };
  }

  // 仅喂入最近已完成可见轮次（最多最近 2 条以覆盖 1 问 1 答）与精简上一份实时状态表
  const recentTurnFloors = visibleFloors.slice(-2);
  const turnText = recentTurnFloors
    .map((f) => `[第${f.floor}楼 ${f.role === 'user' ? '用户' : '角色'}]: ${f.text}`)
    .join('\n');

  const compactPrevState = {
    timeAndPlace: rec.currentState.timeAndPlace,
    protagonist: rec.currentState.protagonist,
    keyItems: (rec.currentState.keyItems || []).filter((it) => !it.userDisabled && !it.needsReverify).map((it) => ({
      itemId: it.itemId,
      name: it.name,
      holder: it.holder,
      status: it.status,
      origin: it.origin || '',
      features: it.features || '',
      usage: it.usage || '',
    })),
    activeQuests: (rec.currentState.activeQuests || []).filter((q) => !q.userDisabled).map((q) => ({
      entityId: q.entityId,
      code: q.questCode || extractQuestCodeFromTitle(q.title || '').code || '',
      type: q.questType || 'side',
      title: q.title,
      description: q.description || '',
      nature: q.nature || '',
      deadline: q.deadline || '长期',
      progress: q.progress || '',
    })),
    situationFocus: rec.currentState.situationFocus || '',
  };

  // 搁置中任务轻量索引（仅传给辅助 AI，严禁直灌主 AI，v2.0.10 S2）
  const prevShelvedQuests = Array.isArray(rec.currentState.shelvedQuests)
    ? rec.currentState.shelvedQuests.filter((q) => q && !q.userDisabled)
    : [];
  const shelvedIndexLines = prevShelvedQuests.slice(0, 20).map((q) => {
    const code = normalizeQuestCode(q.questCode || extractQuestCodeFromTitle(q.title || '').code);
    const cleanName = extractQuestCodeFromTitle(q.title || q.name || '').cleanName || q.title || '';
    const titleStr = formatQuestTitleWithCode(code, cleanName);
    return `- ${titleStr}（${q.nature || '未分类'} | ${String(q.progress || '已搁置').slice(0, 40)}）`;
  });

  // 宿主事件可能迟到。每次外发和应用响应前重读实际会话与本次更新依赖的可见楼层。
  const stillCurrent = () => {
    const current = getLiveCtx();
    if (opts.signal?.aborted || getActiveMemorySpaceId(current) !== spaceId) return false;
    const now = getVisibleChatFloors(current).slice(-2);
    return now.length === recentTurnFloors.length && now.every((f, i) => {
      const prev = recentTurnFloors[i];
      return f.floor === prev.floor && f.role === prev.role &&
        f.swipeId === prev.swipeId && f.textHash === prev.textHash;
    });
  };

  const userPromptParts = [
    `【上一份实时状态表（已核对至第 ${rec.checkedFloor || 0} 楼）】：`,
    JSON.stringify(compactPrevState),
  ];
  if (shelvedIndexLines.length > 0) {
    userPromptParts.push(
      '',
      '【搁置中任务轻量索引（若新剧情延续其中线索，必须使用 action:"reactivate" 恢复原编号，严禁 create 重复建单）】：',
      ...shelvedIndexLines,
    );
  }
  userPromptParts.push(
    '',
    `【最新已完成可见轮次（截至第 ${latestFloor.floor} 楼）】：`,
    turnText,
  );
  const userPrompt = userPromptParts.join('\n');

  const isBeforeSend = triggerSource === 'before_send';
  const beforeSendTimeoutMs = Math.max(
    3000,
    Math.min(15000, Number(cfg.memoryConfig?.beforeSendTimeoutMs) || 7000),
  );
  // 仅发送前串行更新受短超时约束；回复后异步与手动更新不阻塞发消息，
  // 单次尝试放宽至 30s、总超时放宽至 45s（v2.0.2）。
  const totalTimeoutMs = isBeforeSend
    ? beforeSendTimeoutMs
    : Math.max(45000, Number(cfg.advanced?.totalTimeoutMs) || 0);
  const perAttemptTimeoutMs = isBeforeSend ? undefined : 30000;
  const deadlineMs = performance.now() + totalTimeoutMs;
  const activeProf = getActiveProfile(cfg, getHostAccountHandle(ctx));

  emitLiveStateLifecycle({
    phase: 'start',
    triggerSource,
    reason: `livestate_start (${triggerSource})`,
    checkedFloor: latestFloor.floor,
    elapsedMs: 0,
    diagnostics: { provider: activeProf.provider, model: activeProf.model || 'auto' },
  });

  const effectiveLiveSystemPrompt = buildLiveStateSystemPrompt(cfg);
  let capturedRawResponse = '';
  const auxRes = await requestAuxiliarySelection(cfg, {
    systemPrompt: effectiveLiveSystemPrompt,
    userPayload: userPrompt,
    entriesCount: recentTurnFloors.length,
    candidateIds: [],
    signal: opts.signal,
    deadlineMs,
    perAttemptTimeoutMs,
    structuredExtraction: true,
    maxOutputTokens: Math.max(2048, Number(cfg.advanced?.maxOutputTokens) || 2048),
    parseResponse: (rawText) => {
      capturedRawResponse = String(rawText ?? '');
      return extractLiveStatePayload(rawText);
    },
    ctx,
    getLiveCtx,
    beforeNetworkSend: stillCurrent,
  });

  if (!stillCurrent()) {
    const elapsedMs = performance.now() - startedAt;
    const isTimeout =
      auxRes?.reason === 'timeout' ||
      auxRes?.reason === 'attempt_timeout' ||
      auxRes?.reason === 'deadline_exceeded';
    emitLiveStateLifecycle({
      phase: isTimeout ? 'timeout' : 'skipped',
      triggerSource,
      reason: isTimeout ? 'timeout' : 'aborted',
      checkedFloor: Number(rec.checkedFloor || 0),
      elapsedMs,
      diagnostics: auxRes?.diagnostics,
    });
    return {
      ok: false,
      reason: isTimeout ? 'timeout' : 'aborted',
      checkedFloor: Number(rec.checkedFloor || 0),
      elapsedMs,
      diagnostics: auxRes?.diagnostics,
    };
  }

  recordLiveStateCallSnapshot(spaceId, {
    triggerSource,
    systemPrompt: effectiveLiveSystemPrompt,
    userPayload: userPrompt,
    rawResponse: capturedRawResponse,
    elapsedMs: performance.now() - startedAt,
    parseOk: Boolean(auxRes.ok && auxRes.data),
    parseReason: auxRes.ok ? 'ok' : String(auxRes.reason || 'aux_request_failed'),
    provider: auxRes.diagnostics?.provider || activeProf.provider || '',
    model: auxRes.diagnostics?.model || activeProf.model || '',
  });

  if (!auxRes.ok || !auxRes.data) {
    // 严格保留上一份有效快照，绝不清空或污染现有状态！
    const elapsedMs = performance.now() - startedAt;
    const reason = auxRes.reason || 'aux_request_failed';
    const finishReason = auxRes.diagnostics?.finishReason ?? null;
    const isMaxTokensTruncated = finishReason === 'MAX_TOKENS';
    const truncationMessage = '辅助模型输出达到长度上限被截断（MAX_TOKENS）';
    const isTimeout =
      reason === 'timeout' || reason === 'attempt_timeout' || reason === 'deadline_exceeded';
    emitLiveStateLifecycle({
      phase: isTimeout ? 'timeout' : 'error',
      triggerSource,
      reason,
      checkedFloor: Number(rec.checkedFloor || 0),
      elapsedMs,
      diagnostics: auxRes.diagnostics,
      userMessage: isMaxTokensTruncated ? truncationMessage : undefined,
    });
    return {
      ok: false,
      reason,
      checkedFloor: Number(rec.checkedFloor || 0),
      elapsedMs,
      diagnostics: auxRes.diagnostics,
      userMessage: isMaxTokensTruncated ? truncationMessage : undefined,
    };
  }

  const data = auxRes.data;
  const prevItemsById = new Map(
    (rec.currentState.keyItems || []).map((it) => [it.itemId, it]),
  );

  const nextItems = [];
  for (const rawItem of data.keyItems) {
    const itemName = String(rawItem.name || rawItem.item_name || '').trim();
    if (!itemName) continue;
    const itemId = String(rawItem.itemId || rawItem.item_id || computeStableItemId(itemName)).trim();
    const holder = String(rawItem.holder || rawItem.owner || '未知').trim();
    const prevItem = prevItemsById.get(itemId);
    if (!prevItem || prevItem.holder !== holder) {
      recordLiveFactEvent(rec, {
        targetId: itemId,
        targetName: itemName,
        attr: 'holder',
        value: holder,
        floor: latestFloor.floor,
        replyFingerprint: latestFp,
      });
    }
    nextItems.push({
      itemId,
      name: itemName,
      holder,
      status: String(rawItem.status || '持有中').trim(),
      origin: String(rawItem.origin || prevItem?.origin || '').trim(),
      features: String(rawItem.features || prevItem?.features || '').trim(),
      usage: String(rawItem.usage || prevItem?.usage || '').trim(),
      lastChangedFloor: latestFloor.floor,
    });
  }

  // 显式 factEvents 补充
  for (const rawEv of data.factEvents || []) {
    const itemName = String(rawEv.item_name || rawEv.name || '').trim();
    const targetId = String(
      rawEv.targetId || rawEv.itemId || rawEv.entityId || (itemName ? computeStableItemId(itemName) : ''),
    ).trim();
    const attr = String(rawEv.attr || 'holder').trim();
    const val = String(rawEv.value ?? '').trim();
    if (targetId && val) {
      const alreadyRecorded = (rec.factEvents || []).some(
        (e) => !e.sourceInvalidated && e.floor === latestFloor.floor && e.targetId === targetId && e.attr === attr && e.value === val,
      );
      if (!alreadyRecorded) {
        recordLiveFactEvent(rec, {
          targetId,
          targetName: itemName,
          attr,
          value: val,
          floor: latestFloor.floor,
          replyFingerprint: latestFp,
        });
      }
    }
  }

  // 任务编码自增、归一化匹配与搁置中任务原号复活（v2.0.10 S2）
  const questCounters = {
    nextMqIndex: Math.max(1, Number(rec.nextMqIndex) || 1),
    nextSqIndex: Math.max(1, Number(rec.nextSqIndex) || 1),
  };
  const allPrevQuests = [
    ...(Array.isArray(rec.currentState.activeQuests) ? rec.currentState.activeQuests : []),
    ...prevShelvedQuests,
  ];

  const nextActiveQuests = [];
  const nextShelvedMap = new Map(
    prevShelvedQuests.map((sq) => [sq.entityId, { ...sq, status: 'shelved' }]),
  );

  for (const rawQ of data.activeQuests) {
    const rawTitle = String(rawQ.title || rawQ.name || '').trim();
    const parsedT = extractQuestCodeFromTitle(rawTitle);
    const explicitCode = normalizeQuestCode(rawQ.code || rawQ.questCode || parsedT.code || '');
    const cleanName = parsedT.cleanName || rawTitle;
    if (!cleanName && !explicitCode) continue;

    const action = String(rawQ.action || '').trim().toLowerCase();
    const rawNature = String(rawQ.nature || rawQ.category || '')
      .replace(/^(?:主线任务|支线任务|主线|支线)\s*[·/:：-]?\s*/g, '')
      .trim();

    let matched =
      (explicitCode &&
        allPrevQuests.find((p) => {
          const pc = normalizeQuestCode(p.questCode || extractQuestCodeFromTitle(p.title || '').code);
          return pc && pc === explicitCode;
        })) ||
      allPrevQuests.find((p) => rawQ.entityId && p.entityId === rawQ.entityId) ||
      null;

    // 防呆查重：若未匹配已有任务，检查是否与搁置中任务高度重合 → 强制原号复活
    if (!matched) {
      matched = findSimilarShelvedQuest(cleanName, rawNature, prevShelvedQuests);
    }

    const rawStatus =
      action === 'shelve'
        ? 'shelved'
        : action === 'reactivate'
          ? 'active'
          : normalizeQuestStatus(rawQ.status || 'active');

    if (rawStatus === 'completed') {
      if (matched) nextShelvedMap.delete(matched.entityId);
      continue;
    }

    const rawType = String(rawQ.type || rawQ.questType || '').trim().toLowerCase();
    /** @type {'main' | 'side'} */
    const questType =
      matched?.questType === 'main' ||
      explicitCode.startsWith('MQ-') ||
      parsedT.type === 'main' ||
      rawType === 'main' ||
      rawType === 'mq' ||
      rawType === '主线'
        ? 'main'
        : 'side';

    let questCode =
      normalizeQuestCode(
        matched?.questCode || extractQuestCodeFromTitle(matched?.title || '').code,
      ) || '';
    if (!questCode) {
      questCode = allocateNextQuestCode(questCounters, questType);
    }

    const finalCleanName =
      cleanName || extractQuestCodeFromTitle(matched?.title || '').cleanName || questCode;
    const entityId =
      matched?.entityId ||
      String(rawQ.entityId || rawQ.entity_id || computeStableEntityId('quest', `${questCode}_${finalCleanName}`)).trim();
    const rawDeadline = String(rawQ.deadline || rawQ.deadline_or_trigger || matched?.deadline || '').trim();
    const deadline =
      !rawDeadline || /^(?:未明确|无|暂无|无明确时限|不限)$/i.test(rawDeadline) ? '长期' : rawDeadline;

    const questObj = {
      entityId,
      questCode,
      questType,
      title: formatQuestTitleWithCode(questCode, finalCleanName),
      name: finalCleanName,
      description: String(rawQ.description || rawQ.desc || matched?.description || '').trim(),
      nature: rawNature || matched?.nature || '事务 / 进展',
      deadline,
      progress: String(rawQ.progress || matched?.progress || '').trim(),
      status: rawStatus,
      evidenceLevel: String(rawQ.evidenceLevel || rawQ.evidence_level || matched?.evidenceLevel || '进行中').trim(),
    };

    if (rawStatus === 'shelved') {
      nextShelvedMap.set(entityId, questObj);
    } else {
      nextShelvedMap.delete(entityId);
      nextActiveQuests.push(questObj);
    }
  }

  rec.nextMqIndex = questCounters.nextMqIndex;
  rec.nextSqIndex = questCounters.nextSqIndex;

  const prevCurrentDateTime = String(rec.currentState?.timeAndPlace?.currentDateTime || '').trim();
  const prevPreviousDateTime = String(rec.currentState?.timeAndPlace?.previousDateTime || '').trim();
  const nextTimeAndPlace = {
    ...(data.timeAndPlace && typeof data.timeAndPlace === 'object' ? data.timeAndPlace : {}),
    previousDateTime: prevCurrentDateTime || prevPreviousDateTime,
  };

  // 顺风车每轮细粒度存档 AR（0 额外请求，严格遵守可配频率，绝不直灌主 AI，v2.0.10 S3）
  const arEveryN = Number.isFinite(Number(cfg.memoryConfig?.archiveRecordEveryNTurns))
    ? Math.max(0, Math.min(20, Math.floor(Number(cfg.memoryConfig.archiveRecordEveryNTurns))))
    : 1;
  if (!Array.isArray(rec.archiveRecords)) rec.archiveRecords = [];
  if (arEveryN > 0 && data.archiveRecord && data.archiveRecord.summary) {
    const turnsSince = Number(rec.turnsSinceLastAr || 0) + 1;
    if (turnsSince >= arEveryN) {
      const nextArNum = Math.max(1, Math.floor(Number(rec.nextArIndex) || 1));
      const arCode = `AR-${nextArNum}`;
      const timeSpan =
        data.archiveRecord.timeSpan ||
        [prevCurrentDateTime, nextTimeAndPlace.currentDateTime].filter(Boolean).join(' → ') ||
        nextTimeAndPlace.currentDateTime ||
        '';
      rec.archiveRecords.push({
        arCode,
        sourceFloors: recentTurnFloors.map((f) => f.floor),
        timeSpan,
        summary: data.archiveRecord.summary,
        keyDialogue: data.archiveRecord.keyDialogue || '',
        mergedIntoAm: '',
        createdAt: new Date().toISOString(),
      });
      rec.nextArIndex = nextArNum + 1;
      rec.turnsSinceLastAr = 0;
    } else {
      rec.turnsSinceLastAr = turnsSince;
    }
  }

  rec.currentState = {
    timeAndPlace: nextTimeAndPlace,
    protagonist: data.protagonist,
    keyItems: nextItems,
    activeQuests: nextActiveQuests,
    shelvedQuests: Array.from(nextShelvedMap.values()),
    situationFocus: data.situationFocus,
    checkedFloor: latestFloor.floor,
    replyFingerprint: latestFp,
    updatedAt: new Date().toISOString(),
  };
  rec.checkedFloor = latestFloor.floor;
  rec.lastReplyFingerprint = latestFp;

  recomputeLiveStateEffectiveView(rec, {
    maxValidFloor: latestFloor.floor,
    disabledEntityIds: opts.disabledEntityIds,
  });
  pushRingSnapshot(rec, latestFloor.floor, latestFp);
  await persistLiveStateRecord(rec, ctx);

  const elapsedMs = performance.now() - startedAt;
  emitLiveStateLifecycle({
    phase: 'success',
    triggerSource,
    reason: 'updated',
    checkedFloor: latestFloor.floor,
    elapsedMs,
    diagnostics: auxRes.diagnostics,
  });

  return {
    ok: true,
    reason: 'updated',
    checkedFloor: latestFloor.floor,
    elapsedMs,
    diagnostics: auxRes.diagnostics,
  };
}

/**
 * 切换单条物品/任务/事件的人工禁用（user_disabled，与剧情回退严格分离）
 * @param {string} spaceId
 * @param {string} targetId
 * @param {boolean} disabled
 * @param {any} [ctx]
 * @returns {Promise<Record<string, any>>}
 */
export async function setLiveStateFactDisabled(spaceId, targetId, disabled, ctx = getHostContext()) {
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  const set = new Set(Array.isArray(rec.disabledFactIds) ? rec.disabledFactIds : []);
  if (disabled) {
    set.add(targetId);
  } else {
    set.delete(targetId);
  }
  rec.disabledFactIds = Array.from(set);
  recomputeLiveStateEffectiveView(rec);
  await persistLiveStateRecord(rec, ctx);
  return rec;
}

/**
 * 手动编辑实时状态表中单条关键物品或进行中任务（写入 userEditedOverrides）
 * @param {string} spaceId
 * @param {string} targetId
 * @param {Record<string, any>} patch
 * @param {any} [ctx]
 */
export async function updateLiveStateOverrideManual(spaceId, targetId, patch, ctx = getHostContext()) {
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  if (!rec.userEditedOverrides || typeof rec.userEditedOverrides !== 'object') {
    rec.userEditedOverrides = {};
  }
  rec.userEditedOverrides[targetId] = {
    ...(rec.userEditedOverrides[targetId] || {}),
    ...patch,
  };
  recomputeLiveStateEffectiveView(rec);
  await persistLiveStateRecord(rec, ctx);
  return rec;
}

/**
 * 单格就地手改实时状态表字段（全局 5 项 / 主角实时状态，不触发 LLM 请求，v2.0.9 T4）
 * @param {string} spaceId
 * @param {'timeAndPlace' | 'root' | 'protagonist'} sectionKey
 * @param {string} fieldKey
 * @param {string} rawValue
 * @param {any} [ctx]
 * @returns {Promise<Record<string, any>>}
 */
export async function updateLiveStateFieldManual(
  spaceId,
  sectionKey,
  fieldKey,
  rawValue,
  ctx = getHostContext(),
) {
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  if (!rec.currentState || typeof rec.currentState !== 'object') {
    rec.currentState = createEmptyLiveStateData();
  }
  const cleanVal = sanitizeDiagnosticText(String(rawValue || '').trim(), {
    maxChars: 240,
    preserveNewlines: false,
  });

  if (sectionKey === 'timeAndPlace') {
    if (!rec.currentState.timeAndPlace || typeof rec.currentState.timeAndPlace !== 'object') {
      rec.currentState.timeAndPlace = createEmptyLiveStateData().timeAndPlace;
    }
    if (fieldKey === 'location') {
      const parts = cleanVal
        .split(/\s*[·・]\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length >= 2) {
        rec.currentState.timeAndPlace.region = parts[0];
        rec.currentState.timeAndPlace.scene = parts.slice(1).join(' · ');
      } else {
        rec.currentState.timeAndPlace.region = parts[0] || '';
        rec.currentState.timeAndPlace.scene = '';
      }
    } else if (
      fieldKey === 'currentDateTime' ||
      fieldKey === 'previousDateTime' ||
      fieldKey === 'timeElapsed' ||
      fieldKey === 'region' ||
      fieldKey === 'scene'
    ) {
      rec.currentState.timeAndPlace[fieldKey] = cleanVal;
    }
  } else if (sectionKey === 'root' && fieldKey === 'situationFocus') {
    rec.currentState.situationFocus = cleanVal;
  } else if (sectionKey === 'protagonist') {
    if (!rec.currentState.protagonist || typeof rec.currentState.protagonist !== 'object') {
      rec.currentState.protagonist = createEmptyLiveStateData().protagonist;
    }
    if (
      fieldKey === 'nameAndRole' ||
      fieldKey === 'age' ||
      fieldKey === 'condition' ||
      fieldKey === 'recentStatus'
    ) {
      rec.currentState.protagonist[fieldKey] = cleanVal;
    }
  }

  if (!rec.userEditedLiveFields || typeof rec.userEditedLiveFields !== 'object') {
    rec.userEditedLiveFields = {};
  }
  rec.userEditedLiveFields[`${sectionKey}.${fieldKey}`] = {
    value: cleanVal,
    updatedAt: new Date().toISOString(),
  };
  rec.updatedAt = new Date().toISOString();
  await persistLiveStateRecord(rec, ctx);
  return rec;
}

/**
 * 单格就地手改近期存档 AR（绝不触发 LLM 请求，v2.0.10 S3）
 * @param {string} spaceId
 * @param {string} arCode
 * @param {{ timeSpan?: string; summary?: string; keyDialogue?: string }} patch
 * @param {any} [ctx]
 */
export async function updateArchiveRecordManual(spaceId, arCode, patch, ctx = getHostContext()) {
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  if (!Array.isArray(rec.archiveRecords)) rec.archiveRecords = [];
  const target = rec.archiveRecords.find((ar) => ar && ar.arCode === arCode);
  if (!target) return rec;
  if (typeof patch.timeSpan === 'string') {
    target.timeSpan = sanitizeDiagnosticText(patch.timeSpan.trim(), { maxChars: 120, preserveNewlines: false });
  }
  if (typeof patch.summary === 'string') {
    target.summary = sanitizeDiagnosticText(patch.summary.trim(), { maxChars: 400, preserveNewlines: true });
  }
  if (typeof patch.keyDialogue === 'string') {
    target.keyDialogue = sanitizeDiagnosticText(patch.keyDialogue.trim(), { maxChars: 300, preserveNewlines: true });
  }
  target.userEdited = true;
  rec.updatedAt = new Date().toISOString();
  await persistLiveStateRecord(rec, ctx);
  return rec;
}

/**
 * 将已归并进阶段纪要 AM 的 AR 存档标记为已归并（v2.0.10 S3）
 * @param {string} spaceId
 * @param {string[]} arCodes
 * @param {string} amCode
 * @param {any} [ctx]
 */
export async function markArchiveRecordsMergedIntoAm(spaceId, arCodes, amCode, ctx = getHostContext()) {
  if (!spaceId || !Array.isArray(arCodes) || arCodes.length === 0 || !amCode) return;
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  if (!Array.isArray(rec.archiveRecords) || rec.archiveRecords.length === 0) return;
  const codeSet = new Set(arCodes);
  let changed = false;
  for (const ar of rec.archiveRecords) {
    if (ar && codeSet.has(ar.arCode) && ar.mergedIntoAm !== amCode) {
      ar.mergedIntoAm = amCode;
      changed = true;
    }
  }
  if (changed) {
    rec.updatedAt = new Date().toISOString();
    await persistLiveStateRecord(rec, ctx);
  }
}

/**
 * 单格就地手改物品字段（holder / status / origin / features / usage，v2.0.10 S4）
 * @param {string} spaceId
 * @param {string} itemId
 * @param {'holder' | 'status' | 'origin' | 'features' | 'usage'} fieldKey
 * @param {string} rawValue
 * @param {any} [ctx]
 */
export async function updateLiveItemFieldManual(spaceId, itemId, fieldKey, rawValue, ctx = getHostContext()) {
  const cleanVal = sanitizeDiagnosticText(String(rawValue || '').trim(), {
    maxChars: 240,
    preserveNewlines: false,
  });
  if (fieldKey === 'holder') {
    return updateLiveStateOverrideManual(spaceId, itemId, { holder: cleanVal }, ctx);
  }
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  const target = (rec.currentState?.keyItems || []).find((it) => it && it.itemId === itemId);
  if (!target) return rec;
  target[fieldKey] = cleanVal;
  target.userEdited = true;
  rec.updatedAt = new Date().toISOString();
  await persistLiveStateRecord(rec, ctx);
  return rec;
}

/**
 * 单格就地手改或切换实时层任务状态（active / shelved / completed，v2.0.10 S2）
 * @param {string} spaceId
 * @param {string} entityId
 * @param {{ description?: string; nature?: string; deadline?: string; progress?: string; status?: 'active' | 'shelved' | 'completed' }} patch
 * @param {any} [ctx]
 */
export async function updateLiveQuestManual(spaceId, entityId, patch, ctx = getHostContext()) {
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  if (!rec.currentState || typeof rec.currentState !== 'object') return rec;
  const activeList = Array.isArray(rec.currentState.activeQuests) ? rec.currentState.activeQuests : [];
  const shelvedList = Array.isArray(rec.currentState.shelvedQuests) ? rec.currentState.shelvedQuests : [];
  let idxActive = activeList.findIndex((q) => q && q.entityId === entityId);
  let idxShelved = shelvedList.findIndex((q) => q && q.entityId === entityId);
  let target = idxActive >= 0 ? activeList[idxActive] : idxShelved >= 0 ? shelvedList[idxShelved] : null;
  if (!target) return rec;

  const clean = (/** @type {any} */ v, max = 240) =>
    sanitizeDiagnosticText(String(v || '').trim(), { maxChars: max, preserveNewlines: false });
  if (typeof patch.description === 'string') target.description = clean(patch.description, 240);
  if (typeof patch.nature === 'string') target.nature = clean(patch.nature, 40) || '事务 / 进展';
  if (typeof patch.deadline === 'string') target.deadline = clean(patch.deadline, 80) || '长期';
  if (typeof patch.progress === 'string') target.progress = clean(patch.progress, 240);
  target.userEdited = true;

  if (patch.status) {
    const nextSt = normalizeQuestStatus(patch.status);
    target.status = nextSt;
    if (nextSt === 'shelved') {
      if (idxActive >= 0) activeList.splice(idxActive, 1);
      if (idxShelved < 0) shelvedList.push(target);
    } else if (nextSt === 'active') {
      if (idxShelved >= 0) shelvedList.splice(idxShelved, 1);
      if (idxActive < 0) activeList.push(target);
    } else if (nextSt === 'completed') {
      if (idxActive >= 0) activeList.splice(idxActive, 1);
      if (idxShelved >= 0) shelvedList.splice(idxShelved, 1);
    }
    rec.currentState.activeQuests = activeList;
    rec.currentState.shelvedQuests = shelvedList;
  }

  rec.updatedAt = new Date().toISOString();
  await persistLiveStateRecord(rec, ctx);
  return rec;
}

/**
 * 归档或移出高频 activeQuests 中已完结/已失效的任务（低频整理打通 v2.0 Batch 2 §2.4.3）
 * @param {string} spaceId
 * @param {string[]} finishedQuestIds
 * @param {any} [ctx]
 */
export async function removeFinishedQuestsFromLiveState(spaceId, finishedQuestIds, ctx = getHostContext()) {
  if (!spaceId || !Array.isArray(finishedQuestIds) || finishedQuestIds.length === 0) return;
  const rec = await loadLiveStateForSpace(spaceId, ctx);
  const finishSet = new Set(finishedQuestIds);
  const beforeLen = (rec.currentState?.activeQuests || []).length;
  rec.currentState.activeQuests = (rec.currentState?.activeQuests || []).filter(
    (q) => q && !finishSet.has(q.entityId),
  );
  if (rec.currentState.activeQuests.length !== beforeLen) {
    pushRingSnapshot(rec, Number(rec.checkedFloor || 0), String(rec.lastReplyFingerprint || ''));
    await persistLiveStateRecord(rec, ctx);
  }
}

/**
 * 序列化固定状态锚点卡载荷（随低频安全落盘覆盖写入专属记忆书，防清缓存或换设备丢失）
 * @param {Record<string, any>} rec
 * @returns {string}
 */
export function serializeLiveStateAnchorPayload(rec) {
  const payload = {
    srStateAnchor: 1,
    spaceId: rec.spaceId,
    checkedFloor: Number(rec.checkedFloor || 0),
    lastReplyFingerprint: String(rec.lastReplyFingerprint || ''),
    disabledFactIds: Array.isArray(rec.disabledFactIds) ? rec.disabledFactIds : [],
    userEditedOverrides: rec.userEditedOverrides || {},
    currentState: rec.currentState || createEmptyLiveStateData(),
    factEvents: (Array.isArray(rec.factEvents) ? rec.factEvents : []).slice(-40),
    nextEventSeq: Number(rec.nextEventSeq || 1),
    savedAt: new Date().toISOString(),
  };
  return JSON.stringify(payload);
}

/**
 * 从记忆书锚点卡载荷无损恢复本机实时状态表
 * @param {string} spaceId
 * @param {Record<string, any>} anchorPayload
 * @returns {Record<string, any>}
 */
export function restoreLiveStateRecordFromAnchorPayload(spaceId, anchorPayload) {
  const rec = createEmptyLiveStateRecord(spaceId);
  if (anchorPayload?.srStateAnchor !== 1 || anchorPayload.spaceId !== spaceId) return rec;
  rec.checkedFloor = Number(anchorPayload.checkedFloor || 0);
  rec.lastReplyFingerprint = String(anchorPayload.lastReplyFingerprint || '');
  rec.disabledFactIds = Array.isArray(anchorPayload.disabledFactIds)
    ? [...anchorPayload.disabledFactIds]
    : [];
  rec.userEditedOverrides =
    anchorPayload.userEditedOverrides && typeof anchorPayload.userEditedOverrides === 'object'
      ? JSON.parse(JSON.stringify(anchorPayload.userEditedOverrides))
      : {};
  rec.currentState =
    anchorPayload.currentState && typeof anchorPayload.currentState === 'object'
      ? JSON.parse(JSON.stringify(anchorPayload.currentState))
      : createEmptyLiveStateData();
  rec.factEvents = Array.isArray(anchorPayload.factEvents)
    ? JSON.parse(JSON.stringify(anchorPayload.factEvents))
    : [];
  rec.nextEventSeq = Number(anchorPayload.nextEventSeq || rec.factEvents.length + 1);
  if (rec.checkedFloor > 0) {
    pushRingSnapshot(rec, rec.checkedFloor, rec.lastReplyFingerprint);
  }
  recomputeLiveStateEffectiveView(rec);
  return rec;
}

/**
 * 将实时状态表格式化为紧凑主提示锚点块（控制在 ~150-250 tok，不占用前尘 <= 10 条记忆卡额度）
 * @param {Record<string, any>} rec
 * @param {{ disabledEntityIds?: Set<string> }} [opts]
 * @returns {{
 *   hasContent: boolean;
 *   checkedFloor: number;
 *   text: string;
 *   previewText: string;
 *   estimatedTokens: number;
 * }}
 */
export function formatLiveStateForPrompt(rec, opts = {}) {
  if (!rec || !rec.currentState) {
    return { hasContent: false, checkedFloor: 0, text: '', previewText: '', estimatedTokens: 0 };
  }
  recomputeLiveStateEffectiveView(rec, { disabledEntityIds: opts.disabledEntityIds });
  const st = rec.currentState;
  const checkedFloor = Number(rec.checkedFloor || st.checkedFloor || 0);
  const lines = [];

  const tp = st.timeAndPlace || {};
  const tpParts = [tp.currentDateTime, tp.timeElapsed, tp.region, tp.scene].filter((x) => String(x || '').trim());
  if (tpParts.length > 0) {
    lines.push(`时空：${tpParts.join(' · ')}`);
  }

  const pro = st.protagonist || {};
  const proParts = [pro.nameAndRole, pro.age, pro.condition, pro.recentStatus].filter((x) => String(x || '').trim());
  if (proParts.length > 0) {
    lines.push(`主角：${proParts.join(' · ')}`);
  }

  const visibleItems = (Array.isArray(st.keyItems) ? st.keyItems : []).filter(
    (it) => it && it.name && !it.userDisabled && !it.needsReverify && it.holder !== '未知',
  );
  if (visibleItems.length > 0) {
    const itemStr = visibleItems
      .slice(0, 8)
      .map((it) => `${it.name}（持:${it.holder || '未知'}${it.status ? `·${it.status}` : ''}）`)
      .join('；');
    lines.push(`物品：${itemStr}`);
  }

  const visibleQuests = (Array.isArray(st.activeQuests) ? st.activeQuests : []).filter(
    (q) => q && q.title && !q.userDisabled,
  );
  if (visibleQuests.length > 0) {
    const qStr = visibleQuests
      .slice(0, 5)
      .map((q) => `${q.title}${q.deadline ? `(${q.deadline})` : ''}:${q.progress || '进行中'}`)
      .join('；');
    lines.push(`进行中任务：${qStr}`);
  }

  if (typeof st.situationFocus === 'string' && st.situationFocus.trim()) {
    lines.push(`局势焦点：${st.situationFocus.trim()}`);
  }

  if (lines.length === 0) {
    return { hasContent: false, checkedFloor, text: '', previewText: '', estimatedTokens: 0 };
  }

  const previewText = lines.join('\n');
  const text = `[前尘·实时状态（已核对至第 ${checkedFloor} 楼）]\n${previewText}`;
  return {
    hasContent: true,
    checkedFloor,
    text,
    previewText,
    estimatedTokens: estimateTokensConservative(text),
  };
}
