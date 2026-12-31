// @ts-check
/**
 * ST-SmartRetriever 提示词预算裁剪与本地回表拼装 (promptBuilder.js)
 * 纯函数模块：不读取全局状态、不调用远程分词器、不直接写宿主提示词。
 *
 * 严格遵循 TECH_SPEC_v1.2 §4.4 / §4.6 与 v1.6.1 §2.2 / §2.3：
 * 1. 纯本地保守 Token 估算（严禁触发可能联网的宿主分词函数）
 * 2. 证据优先预算策略：按相关性逐条尝试加入完整原文，单条超预算时仅跳过该条并继续检查后续独立短证据；全部放不下则 budget_skipped
 * 3. 摘要默认关闭（enableSummary !== true 绝不注入）；开启时仅使用保留原文后的剩余预算，绝不挤出原文；
 *    若无保留原文或有原文被预算裁剪导致摘要依据无法核实，一律不注入摘要
 * 4. 可选原生触发模式：仅对宿主支持 NONE 且通过绑定/普通键/无冲突校验的世界书词条提交触发词，
 *    去重并遵守数量与总码点上限（不截断关键词），超限或不符合条件的词条自动回退预算内原文直注
 * 5. 本地回表保持一字不差；对含闭合标签 </retrieved_context> 的内容做安全转义以防破坏标签结构
 */

import {
  MAX_NATIVE_TRIGGER_CODEPOINTS,
  MAX_NATIVE_TRIGGER_KEYS,
} from './constants.js';
import { countUnicodeChars } from './strategies/baseStrategy.js';

const CLOSING_TAG_REGEX = /<\/\s*retrieved_context\s*>/gi;

/**
 * 纯本地保守 Token 估算（对中日韩汉字与标点按 ~1.15 token/字，ASCII 按 ~0.38 token/字符，向上取整）
 * @param {string} text
 * @returns {number}
 */
export function estimateTokensConservative(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return 0;
  }
  let cjkOrWideCount = 0;
  let asciiCount = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      asciiCount += 1;
    } else {
      cjkOrWideCount += 1;
    }
  }

  const rawEstimate = cjkOrWideCount * 1.15 + asciiCount * 0.38 + 4;
  return Math.ceil(rawEstimate);
}

/**
 * 安全转义可能破坏外层结构的 </retrieved_context> 闭合标签
 * @param {string} raw
 * @returns {{ text: string; escaped: boolean }}
 */
export function guardClosingTagBreakout(raw) {
  if (typeof raw !== 'string' || !CLOSING_TAG_REGEX.test(raw)) {
    CLOSING_TAG_REGEX.lastIndex = 0;
    return { text: raw || '', escaped: false };
  }
  CLOSING_TAG_REGEX.lastIndex = 0;
  return {
    text: raw.replace(CLOSING_TAG_REGEX, '&lt;/retrieved_context&gt;'),
    escaped: true,
  };
}

/**
 * 按给定摘要与词条列表渲染最终的 <retrieved_context> 块
 * @param {string} cleanSummary
 * @param {ReadonlyArray<{ title: string; content: string; source?: string }>} resolvedEntries
 * @param {string} [liveStateText]
 * @returns {string}
 */
function renderRetrievedContextBlock(cleanSummary, resolvedEntries, liveStateText = '') {
  const cleanLiveState = typeof liveStateText === 'string' ? liveStateText.trim() : '';
  if (!cleanSummary && resolvedEntries.length === 0 && !cleanLiveState) {
    return '';
  }

  /** @type {string[]} */
  const lines = ['<retrieved_context>'];

  if (cleanSummary) {
    lines.push('### 本轮相关设定浓缩');
    lines.push(cleanSummary);
  }

  if (cleanLiveState) {
    if (lines.length > 1) {
      lines.push('');
    }
    lines.push('### 前尘实时状态');
    lines.push(cleanLiveState);
  }

  const staticEntries = resolvedEntries.filter((e) => e.source !== 'memory');
  const memoryEntries = resolvedEntries.filter((e) => e.source === 'memory');

  if (staticEntries.length > 0) {
    if (lines.length > 1) {
      lines.push('');
    }
    lines.push('### 核心参考原文（按重要度排序）');
    staticEntries.forEach((entry, index) => {
      if (index > 0) {
        lines.push('');
      }
      lines.push(`#### ${entry.title}`);
      lines.push(entry.content);
    });
  }

  if (memoryEntries.length > 0) {
    if (lines.length > 1) {
      lines.push('');
    }
    lines.push('### 前尘记忆（近期衔接、剧情纪要与实体档案）');
    memoryEntries.forEach((entry, index) => {
      if (index > 0) {
        lines.push('');
      }
      lines.push(`#### ${entry.title}`);
      lines.push(entry.content);
    });
  }

  lines.push('</retrieved_context>');
  return lines.join('\n');
}

/**
 * 清洗原生触发关键词（移除可能破坏 HTML 注释闭合的 `-->` 与多余换行控制符）
 * @param {string} rawKey
 * @returns {string}
 */
export function sanitizeTriggerKeyword(rawKey) {
  if (typeof rawKey !== 'string') return '';
  return rawKey
    .replace(/-->/g, '')
    .replace(/<!--/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

const EXACT_DEDUP_LONG_CONTENT_MIN_CHARS = 20;

/**
 * 轻量空白规整：统一换行符、去除首尾空白并折叠连续空白（不改写原文语义）
 * @param {string} raw
 * @returns {string}
 */
function normalizeForExactDedup(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n?/g, '\n').trim().replace(/\s+/g, ' ');
}

/**
 * 检查已见来源集合中是否包含与当前来源不同的其他来源
 * @param {Set<string> | undefined} seenSources
 * @param {string} currentSource
 * @returns {boolean}
 */
function hasDifferentSource(seenSources, currentSource) {
  if (!seenSources || seenSources.size === 0) return false;
  for (const s of seenSources) {
    if (s !== currentSource) return true;
  }
  return false;
}

/**
 * @typedef {'injected' | 'preview_only_budget' | 'preview_only_empty_hit' | 'disabled' | 'empty_from_model'} SummaryStatus
 */

/**
 * @typedef {{
 *   title: string;
 *   content: string;
 *   source: 'lorebook' | 'markdown' | 'memory';
 *   estimatedTokens: number;
 *   nativeTriggered: boolean;
 *   passthroughConstant?: boolean;
 *   memoryKind?: 'summary' | 'character' | 'quest';
 *   memoryMode?: 'recent_continuity' | 'on_demand';
 *   sourceOrigin?: 'lorebook' | 'new_npc';
 *   questStatus?: 'active' | 'completed' | 'failed';
 *   evidenceLevel?: string;
 *   floorRange?: [number, number];
 * }} IncludedCardEntry
 */

/**
 * @typedef {{
 *   title: string;
 *   source: 'lorebook' | 'markdown' | 'memory';
 *   reason: 'duplicate_merged' | 'over_budget';
 * }} SkippedCardEntry
 */

const CONSTANT_LARGE_WARNING_SOFT_TOKENS = 4000;

/**
 * 本地回表并按主注入预算与双轨注入模式拼装最终提示词 (§4.4, §4.6, v1.6.1–v2.0 Batch 1B)
 * - 蓝灯直通词条无条件全量透传，不参与检索预算扣减、绝不截断或因预算跳过
 * - mainInjectBudget 独立约束全部动态内容（绿灯/外挂文档 + 前尘近期衔接/按需纪要/实体卡 + 可选摘要），从 0 起算
 * - 当存在前尘记忆时，按卷宗动态参考上限（默认 2500t）与前尘参考上限（默认 1500t）分账，且单轮前尘硬上限 <= 10 条（近期衔接 <=3、历史纪要 <=3、实体卡 <=4）
 *
 * @param {{
 *   summary: string;
 *   ranked: ReadonlyArray<import('./strategies/baseStrategy.js').RankedEntryRef>;
 *   entries: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *   constantEntries?: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *   recentMemoryEntries?: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *   liveStateBlock?: { text: string; checkedFloor: number; previewText?: string } | null;
 *   mainInjectBudget: number;
 *   lorebookBudgetCap?: number;
 *   memoryBudgetCap?: number;
 *   maxRecentSummaries?: number;
 *   maxOnDemandSummaries?: number;
 *   maxOnDemandEntities?: number;
 *   injectionMode?: 'cache_first' | 'native_trigger';
 *   enableSummary?: boolean;
 *   hostSupportsNone?: boolean;
 *   maxTriggerKeys?: number;
 *   maxTriggerCodepoints?: number;
 *   nativeTriggerEligibleResolver?: (entry: Readonly<import('./strategies/baseStrategy.js').StandardEntry>) => { eligible: boolean; reason: string };
 * }} params
 * @returns {{
 *   status: 'ok' | 'empty' | 'budget_skipped';
 *   prompt: string;
 *   triggerPrompt: string;
 *   triggerKeys: ReadonlyArray<string>;
 *   nativeTriggerStatus: 'none' | 'submitted_unconfirmed' | 'fallback_only';
 *   nativeTriggeredCount: number;
 *   nativeFallbackCount: number;
 *   includedTitles: ReadonlyArray<string>;
 *   includedEntries: ReadonlyArray<IncludedCardEntry>;
 *   memoryEntries: ReadonlyArray<IncludedCardEntry>;
 *   skippedEntries: ReadonlyArray<SkippedCardEntry>;
 *   includedCount: number;
 *   constantIncludedCount: number;
 *   memoryIncludedCount: number;
 *   constantTokens: number;
 *   dynamicTokens: number;
 *   lorebookDynamicTokens: number;
 *   memoryTokens: number;
 *   constantLargeWarning: boolean;
 *   duplicateMergedCount: number;
 *   droppedByBudgetCount: number;
 *   summaryIncluded: boolean;
 *   summaryStatus: SummaryStatus;
 *   summaryPreview: string;
 *   estimatedTokens: number;
 *   notes: ReadonlyArray<string>;
 * }}
 */
export function buildRetrievedContextPrompt(params) {
  const budget = Math.max(1, Number(params.mainInjectBudget) || 3000);
  const injectionMode = params.injectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first';
  const enableSummary = Boolean(params.enableSummary);
  const rawSummary =
    enableSummary && typeof params.summary === 'string' ? params.summary.trim() : '';
  const hostSupportsNone = params.hostSupportsNone !== false;
  const maxTriggerKeys = Math.max(
    1,
    Math.round(Number(params.maxTriggerKeys) || MAX_NATIVE_TRIGGER_KEYS),
  );
  const maxTriggerCodepoints = Math.max(
    1,
    Math.round(Number(params.maxTriggerCodepoints) || MAX_NATIVE_TRIGGER_CODEPOINTS),
  );
  const maxRecentCap = Math.min(3, Math.max(0, Number(params.maxRecentSummaries ?? 3)));
  const maxOnDemandSummaryCap = Math.min(3, Math.max(0, Number(params.maxOnDemandSummaries ?? 3)));
  const maxOnDemandEntityCap = Math.min(4, Math.max(0, Number(params.maxOnDemandEntities ?? 4)));
  const MAX_TOTAL_MEMORY_PER_TURN = 10;

  /** @type {string[]} */
  const notes = [];

  // 0. 准备经授权的蓝灯常驻直通词条（按 sourceKey 严格去重，无条件全量透传，不参与检索预算扣减 v1.7.1 §2.1）
  /** @type {Array<{ title: string; content: string; source: 'lorebook'; passthroughConstant: true }>} */
  const preparedConstantEntries = [];
  const seenConstantSourceKeys = new Set();
  for (const cEntry of params.constantEntries || []) {
    if (!cEntry || typeof cEntry.content !== 'string' || !cEntry.content.trim()) continue;
    const sk = typeof cEntry.sourceKey === 'string' ? cEntry.sourceKey : '';
    if (sk && seenConstantSourceKeys.has(sk)) continue;
    if (sk) seenConstantSourceKeys.add(sk);
    const titleGuard = guardClosingTagBreakout(cEntry.title);
    const contentGuard = guardClosingTagBreakout(cEntry.content);
    if (titleGuard.escaped || contentGuard.escaped) {
      notes.push('escaped_closing_tag_in_entry');
    }
    preparedConstantEntries.push({
      title: titleGuard.text,
      content: contentGuard.text,
      source: 'lorebook',
      passthroughConstant: true,
    });
  }

  // 0.5 准备近期衔接直发的前尘纪要（v2.0 Batch 1B §2.4，严格 <=3 条，按 sourceKey 去重，受前尘参考上限与动态总上限约束）
  /**
   * @typedef {{
   *   sourceKey: string;
   *   title: string;
   *   content: string;
   *   source: 'memory';
   *   passthroughConstant: false;
   *   memoryKind: 'summary' | 'character' | 'quest';
   *   memoryMode: 'recent_continuity' | 'on_demand';
   *   sourceOrigin?: 'lorebook' | 'new_npc';
   *   questStatus?: 'active' | 'completed' | 'failed';
   *   evidenceLevel?: string;
   *   floorRange?: [number, number];
   * }} PreparedMemoryEntry
   */
  /** @type {PreparedMemoryEntry[]} */
  const preparedRecentMemories = [];
  const seenMemorySourceKeys = new Set();
  for (const mEntry of params.recentMemoryEntries || []) {
    if (preparedRecentMemories.length >= maxRecentCap) break;
    if (!mEntry || typeof mEntry.content !== 'string' || !mEntry.content.trim()) continue;
    const sk = typeof mEntry.sourceKey === 'string' ? mEntry.sourceKey : '';
    if (sk && seenMemorySourceKeys.has(sk)) continue;
    if (sk) seenMemorySourceKeys.add(sk);
    const titleGuard = guardClosingTagBreakout(mEntry.title);
    const contentGuard = guardClosingTagBreakout(mEntry.content);
    if (titleGuard.escaped || contentGuard.escaped) {
      notes.push('escaped_closing_tag_in_entry');
    }
    preparedRecentMemories.push({
      sourceKey: sk,
      title: titleGuard.text,
      content: contentGuard.text,
      source: 'memory',
      passthroughConstant: false,
      memoryKind: 'summary',
      memoryMode: 'recent_continuity',
      ...(Array.isArray(mEntry.meta?.floorRange)
        ? { floorRange: /** @type {[number, number]} */ ([...mEntry.meta.floorRange]) }
        : {}),
    });
  }

  // 1. 构建当前候选快照索引并按 (sourceKey, version) 严格回表
  /** @type {Map<string, Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} */
  const snapshotMap = new Map();
  for (const e of params.entries || []) {
    snapshotMap.set(e.sourceKey, e);
  }

  /** @type {Array<{ title: string; content: string; source: 'lorebook' | 'markdown'; passthroughConstant: false }>} */
  const directStaticEntries = [];
  /** @type {PreparedMemoryEntry[]} */
  const directOnDemandMemories = [];
  let onDemandSummaryCount = 0;
  let onDemandEntityCount = 0;
  /** @type {string[]} */
  const nativeTriggeredTitles = [];
  /** @type {IncludedCardEntry[]} */
  const nativeTriggeredCardEntries = [];
  /** @type {string[]} */
  const triggerKeys = [];
  /** @type {Set<string>} */
  const seenTriggerKeys = new Set();
  let nativeTriggeredCount = 0;
  let nativeFallbackCount = 0;

  for (const ref of params.ranked || []) {
    const found = snapshotMap.get(ref.sourceKey);
    if (!found || found.version !== ref.version) {
      notes.push(`version_mismatch_or_missing:${ref.sourceKey}`);
      continue;
    }

    if (found.source === 'memory') {
      if (seenMemorySourceKeys.has(found.sourceKey)) {
        continue;
      }
      const mKind =
        found.meta?.memoryKind === 'character' ||
        found.meta?.memoryKind === 'quest' ||
        found.meta?.memoryKind === 'faction'
          ? found.meta.memoryKind
          : 'summary';
      if (mKind === 'summary') {
        if (onDemandSummaryCount >= maxOnDemandSummaryCap) continue;
        onDemandSummaryCount += 1;
      } else {
        if (onDemandEntityCount >= maxOnDemandEntityCap) continue;
        onDemandEntityCount += 1;
      }
      seenMemorySourceKeys.add(found.sourceKey);
      const titleGuard = guardClosingTagBreakout(found.title);
      const contentGuard = guardClosingTagBreakout(found.content);
      if (titleGuard.escaped || contentGuard.escaped) {
        notes.push('escaped_closing_tag_in_entry');
      }
      directOnDemandMemories.push({
        sourceKey: found.sourceKey,
        title: titleGuard.text,
        content: contentGuard.text,
        source: 'memory',
        passthroughConstant: false,
        memoryKind: mKind,
        memoryMode: found.meta?.memoryMode === 'recent_continuity' ? 'recent_continuity' : 'on_demand',
        ...(found.meta?.sourceOrigin ? { sourceOrigin: found.meta.sourceOrigin } : {}),
        ...(found.meta?.questStatus ? { questStatus: found.meta.questStatus } : {}),
        ...(found.meta?.evidenceLevel ? { evidenceLevel: found.meta.evidenceLevel } : {}),
        ...(Array.isArray(found.meta?.floorRange)
          ? { floorRange: /** @type {[number, number]} */ ([...found.meta.floorRange]) }
          : {}),
      });
      continue;
    }

    if (injectionMode === 'native_trigger' && found.source === 'lorebook') {
      if (!hostSupportsNone) {
        nativeFallbackCount += 1;
        notes.push('native_trigger_fallback:host_none_unsupported');
      } else {
        const elig =
          typeof params.nativeTriggerEligibleResolver === 'function'
            ? params.nativeTriggerEligibleResolver(found)
            : {
                eligible: found.nativeTriggerEligible === true,
                reason: found.nativeTriggerBlockReason || 'native_trigger_ineligible',
              };
        const cleanKey = elig.eligible ? sanitizeTriggerKeyword(found.primaryKey || '') : '';
        if (elig.eligible && cleanKey) {
          const dedupeKey = cleanKey.toLowerCase();
          if (seenTriggerKeys.has(dedupeKey)) {
            nativeTriggeredCount += 1;
            nativeTriggeredTitles.push(found.title);
            nativeTriggeredCardEntries.push(
              Object.freeze({
                title: found.title,
                content: found.content,
                source: 'lorebook',
                estimatedTokens: estimateTokensConservative(found.content),
                nativeTriggered: true,
                passthroughConstant: false,
              }),
            );
            continue;
          }
          const candidateKeys = [...triggerKeys, cleanKey];
          const nextJoinedCodepoints = countUnicodeChars(candidateKeys.join(', '));
          if (
            candidateKeys.length <= maxTriggerKeys &&
            nextJoinedCodepoints <= maxTriggerCodepoints
          ) {
            seenTriggerKeys.add(dedupeKey);
            triggerKeys.push(cleanKey);
            nativeTriggeredCount += 1;
            nativeTriggeredTitles.push(found.title);
            nativeTriggeredCardEntries.push(
              Object.freeze({
                title: found.title,
                content: found.content,
                source: 'lorebook',
                estimatedTokens: estimateTokensConservative(found.content),
                nativeTriggered: true,
                passthroughConstant: false,
              }),
            );
            continue;
          }
          // 超出触发词数量或总码点上限：严禁截断关键词，自动回退预算内原文直注
          nativeFallbackCount += 1;
          notes.push('native_trigger_fallback:trigger_limit_exceeded');
        } else {
          nativeFallbackCount += 1;
          notes.push(`native_trigger_fallback:${elig.reason || 'no_plain_primary_key'}`);
        }
      }
    }

    const titleGuard = guardClosingTagBreakout(found.title);
    const contentGuard = guardClosingTagBreakout(found.content);
    if (titleGuard.escaped || contentGuard.escaped) {
      notes.push('escaped_closing_tag_in_entry');
    }
    directStaticEntries.push({
      title: titleGuard.text,
      content: contentGuard.text,
      source: found.source === 'markdown' ? 'markdown' : 'lorebook',
      passthroughConstant: false,
    });
  }

  const liveStateRawText =
    params.liveStateBlock && typeof params.liveStateBlock.text === 'string'
      ? params.liveStateBlock.text.trim()
      : '';
  // 实时状态可以独立存在。没有任何有效依据时，仍禁止仅凭模型摘要注入。
  if (
    nativeTriggeredCount === 0 &&
    directStaticEntries.length === 0 &&
    preparedConstantEntries.length === 0 &&
    preparedRecentMemories.length === 0 &&
    directOnDemandMemories.length === 0 &&
    !liveStateRawText
  ) {
    /** @type {SummaryStatus} */
    const emptySummaryStatus = !enableSummary
      ? 'disabled'
      : rawSummary
        ? 'preview_only_empty_hit'
        : 'empty_from_model';
    return {
      status: 'empty',
      prompt: '',
      triggerPrompt: '',
      triggerKeys: Object.freeze([]),
      nativeTriggerStatus: 'none',
      nativeTriggeredCount: 0,
      nativeFallbackCount: 0,
      includedTitles: Object.freeze([]),
      includedEntries: Object.freeze([]),
      memoryEntries: Object.freeze([]),
      skippedEntries: Object.freeze([]),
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
      summaryStatus: emptySummaryStatus,
      summaryPreview: rawSummary,
      estimatedTokens: 0,
      notes: Object.freeze(notes),
    };
  }

  const triggerPrompt =
    triggerKeys.length > 0 ? `<!-- st-sr-triggers: ${triggerKeys.join(', ')} -->` : '';

  // 1.5 跨来源确定性精确去重 (v1.6.5 §1.1)：
  // 在装入主注入预算前，按相关性顺序保留靠前条目；所有长度统一按「规整标题 + 规整正文」联合判断跨来源重复
  /** @type {Array<{ title: string; content: string; source: 'lorebook' | 'markdown'; passthroughConstant: false }>} */
  const dedupedStaticEntries = [];
  /** @type {SkippedCardEntry[]} */
  const skippedEntries = [];
  /** @type {Map<string, Set<string>>} */
  const seenTitleContentSources = new Map();
  let duplicateMergedCount = 0;

  // 蓝灯直通词条先登记来源，防止跨来源重复直注
  for (const cEntry of preparedConstantEntries) {
    const normContent = normalizeForExactDedup(cEntry.content);
    if (countUnicodeChars(normContent) > 0) {
      const normTitle = normalizeForExactDedup(cEntry.title);
      const pairKey = `${normTitle}\u0000${normContent}`;
      const existingSources = seenTitleContentSources.get(pairKey);
      if (existingSources) {
        existingSources.add('lorebook');
      } else {
        seenTitleContentSources.set(pairKey, new Set(['lorebook']));
      }
    }
  }

  for (const entry of directStaticEntries) {
    const normContent = normalizeForExactDedup(entry.content);
    const contentCharLen = countUnicodeChars(normContent);

    if (contentCharLen > 0) {
      const normTitle = normalizeForExactDedup(entry.title);
      const pairKey = `${normTitle}\u0000${normContent}`;
      const existingSources = seenTitleContentSources.get(pairKey);
      if (hasDifferentSource(existingSources, entry.source)) {
        duplicateMergedCount += 1;
        skippedEntries.push(
          Object.freeze({
            title: entry.title,
            source: entry.source,
            reason: /** @type {const} */ ('duplicate_merged'),
          }),
        );
        notes.push('duplicate_cross_source_merged');
        continue;
      }
      if (existingSources) {
        existingSources.add(entry.source);
      } else {
        seenTitleContentSources.set(pairKey, new Set([entry.source]));
      }
    }

    dedupedStaticEntries.push(entry);
  }

  // 2. 蓝灯独立拆账 + 动态总预算分账 (v1.7.1 §2.1 & v2.0 Batch 1B §2.4.2)：
  //    - 蓝灯常驻直通词条一律无条件全量透传，不参与 mainInjectBudget 扣减、绝不截断或因预算跳过
  //    - mainInjectBudget 专供动态内容（卷宗绿灯/文档 + 前尘近期衔接/按需纪要/实体卡 + 可选摘要），从 0 起算
  //    - 存在前尘记忆时按卷宗参考上限（默认 2500t）与前尘参考上限（默认 1500t）分账，合计受 mainInjectBudget 约束
  const hasAnyMemoryCandidates =
    preparedRecentMemories.length > 0 || directOnDemandMemories.length > 0 || !!liveStateRawText;
  const hadDirectEntries =
    preparedConstantEntries.length > 0 ||
    dedupedStaticEntries.length > 0 ||
    hasAnyMemoryCandidates;

  const keptConstantEntries = [...preparedConstantEntries];
  const constantIncludedCount = keptConstantEntries.length;

  const effectiveLorebookCap = hasAnyMemoryCandidates
    ? Math.min(budget, Math.max(100, Number(params.lorebookBudgetCap) || 2500))
    : budget;
  const effectiveMemoryCap = Math.min(
    budget,
    Math.max(100, Number(params.memoryBudgetCap) || 1500),
  );

  /** @type {Array<{ title: string; content: string; source: 'lorebook' | 'markdown'; passthroughConstant: false }>} */
  const keptGreenEntries = [];
  /** @type {PreparedMemoryEntry[]} */
  const keptMemoryEntries = [];
  let droppedByBudgetCount = 0;

  let activeLiveStateText = '';
  if (liveStateRawText) {
    const lsGuard = guardClosingTagBreakout(liveStateRawText);
    if (lsGuard.escaped) {
      notes.push('escaped_closing_tag_in_entry');
    }
    const lsOnlyTokens = estimateTokensConservative(
      renderRetrievedContextBlock('', [], lsGuard.text),
    );
    if (lsOnlyTokens <= effectiveMemoryCap && lsOnlyTokens <= budget) {
      activeLiveStateText = lsGuard.text;
    } else {
      notes.push('live_state_skipped_over_budget');
    }
  }

  // 2A. 优先装入近期衔接前尘纪要（<=3条，受前尘上限与动态总上限约束）
  for (const mEntry of preparedRecentMemories) {
    if (keptMemoryEntries.length >= MAX_TOTAL_MEMORY_PER_TURN) break;
    const candMemOnly = [...keptMemoryEntries, mEntry];
    const candAllDynamic = [...keptGreenEntries, ...candMemOnly];
    if (
      estimateTokensConservative(renderRetrievedContextBlock('', candMemOnly, activeLiveStateText)) <=
        effectiveMemoryCap &&
      estimateTokensConservative(renderRetrievedContextBlock('', candAllDynamic, activeLiveStateText)) <=
        budget
    ) {
      keptMemoryEntries.push(mEntry);
    } else {
      droppedByBudgetCount += 1;
      skippedEntries.push(
        Object.freeze({
          title: mEntry.title,
          source: /** @type {const} */ ('memory'),
          reason: /** @type {const} */ ('over_budget'),
        }),
      );
      notes.push('memory_entry_skipped_over_budget');
    }
  }

  // 2B. 装入卷宗绿灯与外挂文档（受卷宗参考上限与动态总上限约束）
  for (const entry of dedupedStaticEntries) {
    const candStaticOnly = [...keptGreenEntries, entry];
    const candAllDynamic = [...candStaticOnly, ...keptMemoryEntries];
    const fitsStaticCap = hasAnyMemoryCandidates || Boolean(activeLiveStateText)
      ? estimateTokensConservative(renderRetrievedContextBlock('', candStaticOnly)) <= effectiveLorebookCap
      : true;
    if (
      fitsStaticCap &&
      estimateTokensConservative(renderRetrievedContextBlock('', candAllDynamic, activeLiveStateText)) <=
        budget
    ) {
      keptGreenEntries.push(entry);
    } else {
      droppedByBudgetCount += 1;
      skippedEntries.push(
        Object.freeze({
          title: entry.title,
          source: entry.source,
          reason: /** @type {const} */ ('over_budget'),
        }),
      );
      notes.push('entry_skipped_over_budget');
    }
  }

  // 2C. 装入按需召回的前尘历史纪要与实体卡（总计 <=10 条，与近期衔接累计受前尘参考上限及动态总上限约束）
  for (const mEntry of directOnDemandMemories) {
    if (keptMemoryEntries.length >= MAX_TOTAL_MEMORY_PER_TURN) break;
    const candMemOnly = [...keptMemoryEntries, mEntry];
    const candAllDynamic = [...keptGreenEntries, ...candMemOnly];
    if (
      estimateTokensConservative(renderRetrievedContextBlock('', candMemOnly, activeLiveStateText)) <=
        effectiveMemoryCap &&
      estimateTokensConservative(renderRetrievedContextBlock('', candAllDynamic, activeLiveStateText)) <=
        budget
    ) {
      keptMemoryEntries.push(mEntry);
    } else {
      droppedByBudgetCount += 1;
      skippedEntries.push(
        Object.freeze({
          title: mEntry.title,
          source: /** @type {const} */ ('memory'),
          reason: /** @type {const} */ ('over_budget'),
        }),
      );
      notes.push('memory_entry_skipped_over_budget');
    }
  }

  const keptDynamicEntries = [...keptGreenEntries, ...keptMemoryEntries];
  const keptDirectEntries = [...keptConstantEntries, ...keptDynamicEntries];

  // 若全部直注原文均超出预算（且无蓝灯透传、无原生触发词、无实时状态），直接返回 budget_skipped
  if (hadDirectEntries && keptDirectEntries.length === 0 && !activeLiveStateText) {
    notes.push('all_entries_dropped_by_budget');
    if (!triggerPrompt) {
      /** @type {SummaryStatus} */
      const budgetSummaryStatus = !enableSummary
        ? 'disabled'
        : rawSummary
          ? 'preview_only_budget'
          : 'empty_from_model';
      return {
        status: 'budget_skipped',
        prompt: '',
        triggerPrompt: '',
        triggerKeys: Object.freeze([]),
        nativeTriggerStatus:
          injectionMode === 'native_trigger' && nativeFallbackCount > 0 ? 'fallback_only' : 'none',
        nativeTriggeredCount: 0,
        nativeFallbackCount,
        includedTitles: Object.freeze([]),
        includedEntries: Object.freeze([]),
        memoryEntries: Object.freeze([]),
        skippedEntries: Object.freeze(skippedEntries),
        includedCount: 0,
        constantIncludedCount: 0,
        memoryIncludedCount: 0,
        constantTokens: 0,
        dynamicTokens: 0,
        lorebookDynamicTokens: 0,
        memoryTokens: 0,
        constantLargeWarning: false,
        duplicateMergedCount,
        droppedByBudgetCount,
        summaryIncluded: false,
        summaryStatus: budgetSummaryStatus,
        summaryPreview: rawSummary,
        estimatedTokens: 0,
        notes: Object.freeze(notes),
      };
    }
  }

  // 3. 摘要仅在显式开启、存在完整保留的按需检索原文、未裁剪证据且不挤出任何原文的独立动态剩余预算内注入主提示
  let activeSummary = '';
  if (
    enableSummary &&
    keptDynamicEntries.length > 0 &&
    droppedByBudgetCount === 0 &&
    rawSummary
  ) {
    const sumGuard = guardClosingTagBreakout(rawSummary);
    if (sumGuard.escaped) {
      notes.push('escaped_closing_tag_in_summary');
    }
    const candidateDynamicWithSummary = renderRetrievedContextBlock(
      sumGuard.text,
      keptDynamicEntries,
      activeLiveStateText,
    );
    if (estimateTokensConservative(candidateDynamicWithSummary) <= budget) {
      activeSummary = sumGuard.text;
    } else {
      notes.push('summary_rejected_over_remaining_budget');
    }
  } else if (enableSummary && droppedByBudgetCount > 0 && rawSummary) {
    notes.push('summary_dropped_due_to_trimmed_evidence');
  }

  const finalPrompt =
    keptDirectEntries.length > 0 || activeLiveStateText
      ? renderRetrievedContextBlock(activeSummary, keptDirectEntries, activeLiveStateText)
      : '';

  if (!finalPrompt && !triggerPrompt) {
    /** @type {SummaryStatus} */
    const budgetSummaryStatus = !enableSummary
      ? 'disabled'
      : rawSummary
        ? 'preview_only_budget'
        : 'empty_from_model';
    return {
      status: 'budget_skipped',
      prompt: '',
      triggerPrompt: '',
      triggerKeys: Object.freeze([]),
      nativeTriggerStatus:
        injectionMode === 'native_trigger' && nativeFallbackCount > 0 ? 'fallback_only' : 'none',
      nativeTriggeredCount: 0,
      nativeFallbackCount,
      includedTitles: Object.freeze([]),
      includedEntries: Object.freeze([]),
      memoryEntries: Object.freeze([]),
      skippedEntries: Object.freeze(skippedEntries),
      includedCount: 0,
      constantIncludedCount: 0,
      memoryIncludedCount: 0,
      constantTokens: 0,
      dynamicTokens: 0,
      lorebookDynamicTokens: 0,
      memoryTokens: 0,
      constantLargeWarning: false,
      duplicateMergedCount,
      droppedByBudgetCount,
      summaryIncluded: false,
      summaryStatus: budgetSummaryStatus,
      summaryPreview: rawSummary,
      estimatedTokens: 0,
      notes: Object.freeze(notes),
    };
  }

  const directBlockTokens = finalPrompt ? estimateTokensConservative(finalPrompt) : 0;
  const triggerBlockTokens = triggerPrompt ? estimateTokensConservative(triggerPrompt) : 0;
  const estimatedTokens = directBlockTokens + triggerBlockTokens;

  // 拆分统计常驻蓝灯与动态检索（含卷宗绿灯 + 前尘）Token（两者相加严格等于直注块估算 Token v1.7.1 §2.2 & v2.0 §3.1）
  let constantTokens = 0;
  let dynamicTokens = directBlockTokens;
  if (keptConstantEntries.length > 0) {
    if (keptDynamicEntries.length === 0 && !activeSummary && !activeLiveStateText) {
      constantTokens = directBlockTokens;
      dynamicTokens = 0;
    } else {
      const pureConstTokens = estimateTokensConservative(
        renderRetrievedContextBlock('', keptConstantEntries),
      );
      constantTokens = Math.min(directBlockTokens, pureConstTokens);
      dynamicTokens = Math.max(0, directBlockTokens - constantTokens);
    }
  }

  let memoryTokens = 0;
  let lorebookDynamicTokens = dynamicTokens;
  if (keptMemoryEntries.length > 0 || activeLiveStateText) {
    if (keptGreenEntries.length === 0 && !activeSummary) {
      memoryTokens = dynamicTokens;
      lorebookDynamicTokens = 0;
    } else {
      const pureMemTokens = estimateTokensConservative(
        renderRetrievedContextBlock('', keptMemoryEntries, activeLiveStateText),
      );
      memoryTokens = Math.min(dynamicTokens, pureMemTokens);
      lorebookDynamicTokens = Math.max(0, dynamicTokens - memoryTokens);
    }
  }

  const constantLargeWarning =
    constantTokens > 0 &&
    (constantTokens > budget || constantTokens >= CONSTANT_LARGE_WARNING_SOFT_TOKENS);
  if (constantLargeWarning) {
    notes.push('constant_passthrough_large_non_blocking');
  }

  const includedTitles = [
    ...keptConstantEntries.map((e) => e.title),
    ...nativeTriggeredTitles,
    ...keptGreenEntries.map((e) => e.title),
    ...(activeLiveStateText
      ? [`实时状态（已核对至第 ${Number(params.liveStateBlock?.checkedFloor || 0)} 楼）`]
      : []),
    ...keptMemoryEntries.map((e) => e.title),
  ];

  /** @type {IncludedCardEntry[]} */
  const memoryCardEntries = [
    ...(activeLiveStateText
      ? [
          Object.freeze({
            title: `实时状态（已核对至第 ${Number(params.liveStateBlock?.checkedFloor || 0)} 楼）`,
            content: params.liveStateBlock?.previewText || activeLiveStateText,
            source: /** @type {const} */ ('memory'),
            estimatedTokens: estimateTokensConservative(activeLiveStateText),
            nativeTriggered: false,
            passthroughConstant: false,
            memoryKind: /** @type {const} */ ('live_state'),
            memoryMode: /** @type {const} */ ('live_state'),
            checkedFloor: Number(params.liveStateBlock?.checkedFloor || 0),
          }),
        ]
      : []),
    ...keptMemoryEntries.map((e) =>
      Object.freeze({
        title: e.title,
        content: e.content,
        source: /** @type {const} */ ('memory'),
        estimatedTokens: estimateTokensConservative(e.content),
        nativeTriggered: false,
        passthroughConstant: false,
        memoryKind: e.memoryKind,
        memoryMode: e.memoryMode,
        ...(e.sourceOrigin ? { sourceOrigin: e.sourceOrigin } : {}),
        ...(e.questStatus ? { questStatus: e.questStatus } : {}),
        ...(e.evidenceLevel ? { evidenceLevel: e.evidenceLevel } : {}),
        ...(e.floorRange ? { floorRange: e.floorRange } : {}),
      }),
    ),
  ];

  /** @type {IncludedCardEntry[]} */
  const includedEntries = [
    ...keptConstantEntries.map((e) =>
      Object.freeze({
        title: e.title,
        content: e.content,
        source: /** @type {const} */ ('lorebook'),
        estimatedTokens: estimateTokensConservative(e.content),
        nativeTriggered: false,
        passthroughConstant: true,
      }),
    ),
    ...nativeTriggeredCardEntries,
    ...keptGreenEntries.map((e) =>
      Object.freeze({
        title: e.title,
        content: e.content,
        source: e.source,
        estimatedTokens: estimateTokensConservative(e.content),
        nativeTriggered: false,
        passthroughConstant: false,
      }),
    ),
    ...memoryCardEntries,
  ];
  /** @type {'none' | 'submitted_unconfirmed' | 'fallback_only'} */
  const nativeTriggerStatus =
    triggerKeys.length > 0
      ? 'submitted_unconfirmed'
      : injectionMode === 'native_trigger' && nativeFallbackCount > 0
        ? 'fallback_only'
        : 'none';
  const summaryIncluded = Boolean(activeSummary && finalPrompt);
  /** @type {SummaryStatus} */
  const summaryStatus = !enableSummary
    ? 'disabled'
    : !rawSummary
      ? 'empty_from_model'
      : summaryIncluded
        ? 'injected'
        : 'preview_only_budget';

  return {
    status: 'ok',
    prompt: finalPrompt,
    triggerPrompt,
    triggerKeys: Object.freeze(triggerKeys),
    nativeTriggerStatus,
    nativeTriggeredCount,
    nativeFallbackCount,
    includedTitles: Object.freeze(includedTitles),
    includedEntries: Object.freeze(includedEntries),
    memoryEntries: Object.freeze(memoryCardEntries),
    skippedEntries: Object.freeze(skippedEntries),
    includedCount: nativeTriggeredCount + keptDirectEntries.length,
    constantIncludedCount,
    memoryIncludedCount: memoryCardEntries.length,
    constantTokens,
    dynamicTokens,
    lorebookDynamicTokens,
    memoryTokens,
    constantLargeWarning,
    duplicateMergedCount,
    droppedByBudgetCount,
    summaryIncluded,
    summaryStatus,
    summaryPreview: rawSummary,
    estimatedTokens,
    notes: Object.freeze(notes),
  };
}
