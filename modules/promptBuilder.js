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
 * @param {ReadonlyArray<{ title: string; content: string }>} resolvedEntries
 * @returns {string}
 */
function renderRetrievedContextBlock(cleanSummary, resolvedEntries) {
  if (!cleanSummary && resolvedEntries.length === 0) {
    return '';
  }

  /** @type {string[]} */
  const lines = ['<retrieved_context>'];

  if (cleanSummary) {
    lines.push('### 本轮相关设定浓缩');
    lines.push(cleanSummary);
  }

  if (resolvedEntries.length > 0) {
    if (cleanSummary) {
      lines.push('');
    }
    lines.push('### 核心参考原文（按重要度排序）');
    resolvedEntries.forEach((entry, index) => {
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
 *   source: 'lorebook' | 'markdown';
 *   estimatedTokens: number;
 *   nativeTriggered: boolean;
 *   passthroughConstant?: boolean;
 * }} IncludedCardEntry
 */

/**
 * @typedef {{
 *   title: string;
 *   source: 'lorebook' | 'markdown';
 *   reason: 'duplicate_merged' | 'over_budget' | 'constant_over_budget';
 * }} SkippedCardEntry
 */

/**
 * 本地回表并按主注入预算与双轨注入模式拼装最终提示词 (§4.4, §4.6, v1.6.1 §2.2/§2.3, v1.6.2 §2.2, v1.6.3 §2.1, v1.6.4 §2.1 & v1.7.0 §2.3)
 *
 * @param {{
 *   summary: string;
 *   ranked: ReadonlyArray<import('./strategies/baseStrategy.js').RankedEntryRef>;
 *   entries: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *   constantEntries?: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *   mainInjectBudget: number;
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
 *   skippedEntries: ReadonlyArray<SkippedCardEntry>;
 *   includedCount: number;
 *   constantIncludedCount: number;
 *   constantBudgetSkippedCount: number;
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

  /** @type {string[]} */
  const notes = [];

  // 0. 准备经授权的蓝灯常驻直通词条（按 sourceKey 严格去重，绝不重复注入 v1.7.0 §2.3）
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

  // 1. 构建当前候选快照索引并按 (sourceKey, version) 严格回表
  /** @type {Map<string, Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} */
  const snapshotMap = new Map();
  for (const e of params.entries || []) {
    snapshotMap.set(e.sourceKey, e);
  }

  /** @type {Array<{ title: string; content: string; source: 'lorebook' | 'markdown'; passthroughConstant: false }>} */
  const directEntries = [];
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
    directEntries.push({
      title: titleGuard.text,
      content: contentGuard.text,
      source: found.source === 'markdown' ? 'markdown' : 'lorebook',
      passthroughConstant: false,
    });
  }

  // P1-06 & v1.6.3 §2.1：若无任何有效回表命中的词条（且无蓝灯直通词条），禁止仅凭摘要注入主提示；
  // 但开启摘要且模型返回了非空摘要时，保留用于调试面板仅预览展示 (preview_only_empty_hit)
  if (
    nativeTriggeredCount === 0 &&
    directEntries.length === 0 &&
    preparedConstantEntries.length === 0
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
      skippedEntries: Object.freeze([]),
      includedCount: 0,
      constantIncludedCount: 0,
      constantBudgetSkippedCount: 0,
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
  // 在装入主注入预算前，按相关性顺序保留靠前条目；所有长度统一按「规整标题 + 规整正文」联合判断跨来源重复，
  // 避免异名同文（如「北门」与「南门」共用同句规则）丢失独立主体
  /** @type {Array<{ title: string; content: string; source: 'lorebook' | 'markdown'; passthroughConstant: false }>} */
  const dedupedDirectEntries = [];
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

  for (const entry of directEntries) {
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

    dedupedDirectEntries.push(entry);
  }

  // 2. 统一主注入预算分配 (v1.6.1 §2.3 & v1.7.0 §2.3)：
  //    蓝灯直通词条与绿灯/文档词条共享同一 mainInjectBudget 上限，优先尝试装入蓝灯词条，再按相关性装入绿灯词条；
  //    单条超限时整条跳过（绝不截断、绝不扩预算），分别记录 constant_over_budget 与 over_budget。
  const hadDirectEntries = preparedConstantEntries.length > 0 || dedupedDirectEntries.length > 0;
  /** @type {Array<{ title: string; content: string; source: 'lorebook' | 'markdown'; passthroughConstant: boolean }>} */
  const keptDirectEntries = [];
  let constantIncludedCount = 0;
  let constantBudgetSkippedCount = 0;
  let droppedByBudgetCount = 0;

  for (const cEntry of preparedConstantEntries) {
    const candidateList = [...keptDirectEntries, cEntry];
    const candidateBlock = renderRetrievedContextBlock('', candidateList);
    if (estimateTokensConservative(candidateBlock) <= budget) {
      keptDirectEntries.push(cEntry);
      constantIncludedCount += 1;
    } else {
      constantBudgetSkippedCount += 1;
      droppedByBudgetCount += 1;
      skippedEntries.push(
        Object.freeze({
          title: cEntry.title,
          source: 'lorebook',
          reason: /** @type {const} */ ('constant_over_budget'),
        }),
      );
      notes.push('constant_entry_skipped_over_budget');
    }
  }

  for (const entry of dedupedDirectEntries) {
    const candidateList = [...keptDirectEntries, entry];
    const candidateBlock = renderRetrievedContextBlock('', candidateList);
    if (estimateTokensConservative(candidateBlock) <= budget) {
      keptDirectEntries.push(entry);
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

  // 若全部直注原文均超出预算且无原生触发词，直接返回 budget_skipped（绝不单独注入摘要；但保留调试面板预览）
  if (hadDirectEntries && keptDirectEntries.length === 0) {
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
        skippedEntries: Object.freeze(skippedEntries),
        includedCount: 0,
        constantIncludedCount: 0,
        constantBudgetSkippedCount,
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

  // 3. 摘要仅在显式开启、存在完整保留原文、未裁剪证据且不挤出任何原文的剩余预算内注入主提示；
  // 预算紧张未注入时仍保留 summaryPreview 供调试面板预览 (v1.6.3 §2.1)
  let activeSummary = '';
  if (
    enableSummary &&
    keptDirectEntries.length > 0 &&
    droppedByBudgetCount === 0 &&
    rawSummary
  ) {
    const sumGuard = guardClosingTagBreakout(rawSummary);
    if (sumGuard.escaped) {
      notes.push('escaped_closing_tag_in_summary');
    }
    const candidateWithSummary = renderRetrievedContextBlock(sumGuard.text, keptDirectEntries);
    if (estimateTokensConservative(candidateWithSummary) <= budget) {
      activeSummary = sumGuard.text;
    } else {
      notes.push('summary_rejected_over_remaining_budget');
    }
  } else if (enableSummary && droppedByBudgetCount > 0 && rawSummary) {
    notes.push('summary_dropped_due_to_trimmed_evidence');
  }

  const finalPrompt =
    keptDirectEntries.length > 0
      ? renderRetrievedContextBlock(activeSummary, keptDirectEntries)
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
      skippedEntries: Object.freeze(skippedEntries),
      includedCount: 0,
      constantIncludedCount: 0,
      constantBudgetSkippedCount,
      duplicateMergedCount,
      droppedByBudgetCount,
      summaryIncluded: false,
      summaryStatus: budgetSummaryStatus,
      summaryPreview: rawSummary,
      estimatedTokens: 0,
      notes: Object.freeze(notes),
    };
  }

  const estimatedTokens =
    estimateTokensConservative(finalPrompt) + estimateTokensConservative(triggerPrompt);

  const keptConstantEntries = keptDirectEntries.filter((e) => e.passthroughConstant);
  const keptGreenEntries = keptDirectEntries.filter((e) => !e.passthroughConstant);

  const includedTitles = [
    ...keptConstantEntries.map((e) => e.title),
    ...nativeTriggeredTitles,
    ...keptGreenEntries.map((e) => e.title),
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
    skippedEntries: Object.freeze(skippedEntries),
    includedCount: nativeTriggeredCount + keptDirectEntries.length,
    constantIncludedCount,
    constantBudgetSkippedCount,
    duplicateMergedCount,
    droppedByBudgetCount,
    summaryIncluded,
    summaryStatus,
    summaryPreview: rawSummary,
    estimatedTokens,
    notes: Object.freeze(notes),
  };
}
