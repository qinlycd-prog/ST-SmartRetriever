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
import { computeStableEntityId, normalizeEntityNameKey } from './memoryEntities.js';
import { getActiveMemorySpaceId, getVisibleChatFloors } from './memoryManager.js';

export const LIVE_STATE_RECORD_PREFIX = 'livestate_';
export const MAX_LIVE_STATE_SNAPSHOTS = 20;

const LIVE_STATE_SYSTEM_PROMPT = [
  '你是精准的剧情实时状态表更新助手。请仅根据【上一份实时状态表】与【最新已完成可见对话】，输出更新后的 5 区块紧凑实时状态表 JSON。',
  '硬性要求：',
  '1. 严格忠实于给定可见对话正文，严禁编造未出现的物品、持有者、地点或时间；',
  '2. 仅保留当前仍在生效的「进行中」任务（activeQuests）；已完结或已失效的任务请从 activeQuests 移出；',
  '3. keyItems 仅记录关键剧情物品/凭证/重要财产及当前持有者（holder）；若发生持有权转交，务必在 factEvents 中记录 {"item_name":"物品名","attr":"holder","value":"新持有人"}；',
  '4. 仅输出一个合法纯 JSON 对象（严禁额外解释），格式如下：',
  '{"timeAndPlace":{"currentDateTime":"","timeElapsed":"","region":"","scene":""},"protagonist":{"nameAndRole":"","age":"","condition":"","recentStatus":""},"keyItems":[{"itemId":"","name":"","holder":"","status":""}],"activeQuests":[{"entityId":"","title":"","deadline":"","evidenceLevel":"进行中","progress":""}],"situationFocus":"","factEvents":[{"item_name":"","attr":"holder","value":""}]}',
].join('\n');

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
    })),
    activeQuests: (rec.currentState.activeQuests || []).filter((q) => !q.userDisabled).map((q) => ({
      entityId: q.entityId,
      title: q.title,
      deadline: q.deadline,
      evidenceLevel: q.evidenceLevel,
      progress: q.progress,
    })),
    situationFocus: rec.currentState.situationFocus || '',
  };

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

  const userPrompt = [
    `【上一份实时状态表（已核对至第 ${rec.checkedFloor || 0} 楼）】：`,
    JSON.stringify(compactPrevState),
    '',
    `【最新已完成可见轮次（截至第 ${latestFloor.floor} 楼）】：`,
    turnText,
  ].join('\n');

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

  const auxRes = await requestAuxiliarySelection(cfg, {
    systemPrompt: LIVE_STATE_SYSTEM_PROMPT,
    userPayload: userPrompt,
    entriesCount: recentTurnFloors.length,
    candidateIds: [],
    signal: opts.signal,
    deadlineMs,
    perAttemptTimeoutMs,
    structuredExtraction: true,
    maxOutputTokens: Math.max(2048, Number(cfg.advanced?.maxOutputTokens) || 2048),
    parseResponse: extractLiveStatePayload,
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

  const nextQuests = [];
  for (const rawQ of data.activeQuests) {
    const title = String(rawQ.title || rawQ.name || '').trim();
    if (!title) continue;
    const statusRaw = String(rawQ.status || '进行中').trim();
    if (statusRaw === '已完成' || statusRaw === '已失效' || statusRaw === 'completed' || statusRaw === 'failed') {
      continue;
    }
    const entityId = String(rawQ.entityId || rawQ.entity_id || computeStableEntityId('quest', title)).trim();
    nextQuests.push({
      entityId,
      title,
      deadline: String(rawQ.deadline || rawQ.deadline_or_trigger || '').trim(),
      evidenceLevel: String(rawQ.evidenceLevel || rawQ.evidence_level || '进行中').trim(),
      progress: String(rawQ.progress || '').trim(),
    });
  }

  const prevCurrentDateTime = String(rec.currentState?.timeAndPlace?.currentDateTime || '').trim();
  const prevPreviousDateTime = String(rec.currentState?.timeAndPlace?.previousDateTime || '').trim();
  const nextTimeAndPlace = {
    ...(data.timeAndPlace && typeof data.timeAndPlace === 'object' ? data.timeAndPlace : {}),
    previousDateTime: prevCurrentDateTime || prevPreviousDateTime,
  };

  rec.currentState = {
    timeAndPlace: nextTimeAndPlace,
    protagonist: data.protagonist,
    keyItems: nextItems,
    activeQuests: nextQuests,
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
