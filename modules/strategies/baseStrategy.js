// @ts-check
/**
 * ST-SmartRetriever 统一检索策略契约 (v1.3 增强版)
 * 确保策略 A（全文直筛）、策略 B（模糊搜索初筛）、策略 C（向量混合检索）无缝替换。
 */

import { MAX_SUMMARY_CHARS, truncateUnicodeChars } from '../parser.js';

export { MAX_SUMMARY_CHARS };

/**
 * @typedef {Object} StandardEntryMeta
 * @property {[number, number]} [floorRange]
 * @property {number} [timestamp]
 * @property {number} [importance]
 * @property {string} [category]
 * @property {boolean} [passthroughConstant]
 * @property {'summary' | 'character' | 'quest'} [memoryKind]
 * @property {'recent_continuity' | 'on_demand'} [memoryMode]
 * @property {string} [entityId]
 * @property {'lorebook' | 'new_npc'} [sourceOrigin]
 * @property {'active' | 'completed' | 'failed'} [questStatus]
 * @property {string} [evidenceLevel]
 * @property {number} [lastEndFloor]
 * @property {string} [spaceId]
 * @property {string} [entryId]
 * @property {string} [batchId]
 */

/**
 * @typedef {Object} StandardEntry
 * @property {string} id        仅限本轮请求内有效的临时短 ID（如 "E001"）
 * @property {string} sourceKey 跨轮次稳定唯一键（`lb:${bookName}:${uid}`、`md:${docId}:${chunkIdx}` 或 `mem:...`）
 * @property {string} version   数据版本/内容哈希，用于缓存失效与未来 B/C 索引更新
 * @property {string} title     词条标题 / 注释名
 * @property {string} content   词条完整原文
 * @property {ReadonlyArray<string>} tags 关键词或标签（预留给策略 B/C 与目录路由）
 * @property {'lorebook' | 'markdown' | 'memory'} source 数据源类型
 * @property {'chat' | 'character' | 'global'} [scope] 作用域隔离标记
 * @property {string} [bookName] 世界书来源名称（仅本地原生触发判定与依赖追踪使用，严禁外发）
 * @property {string} [primaryKey] 世界书首个可用普通主触发词（供 native_trigger 模式使用）
 * @property {boolean} [nativeTriggerEligible] 是否满足原生触发准入条件（已确认绑定 + 普通非正则非冲突键 + 无未满足条件）
 * @property {string} [nativeTriggerBlockReason] 不可走原生触发时的原因说明
 * @property {string} [preview] 自动生成的单行轻量预览文本（供 index 模式使用）
 * @property {StandardEntryMeta} [meta] 未来记忆模块与粗召回漏斗扩展元数据
 */

/**
 * @typedef {Object} RetrievalMessage
 * @property {'user' | 'assistant'} role
 * @property {string} name
 * @property {string} content
 */

/**
 * @typedef {Object} RetrievalContext
 * @property {ReadonlyArray<RetrievalMessage>} recentMessages
 * @property {string} latestInput
 * @property {'user' | 'assistant'} [latestRole]
 * @property {boolean} [isContinue]
 */

/**
 * @typedef {Object} RetrievalConfig
 * @property {number} maxEntries
 * @property {number} [maxMemoryEntries]
 * @property {number} [maxMemoryEntities]
 * @property {string} systemPrompt
 * @property {'index' | 'full'} [retrievalInputMode]
 * @property {number} [indexPreviewChars]
 * @property {boolean} [enableSummary]
 */

/**
 * @typedef {Object} RetrievalOptions
 * @property {AbortSignal} signal
 * @property {number} deadlineMs
 * @property {number} auxTokenBudget
 */

/**
 * @typedef {{ sourceKey: string; version: string }} RankedEntryRef
 */

/**
 * @typedef {Object} AuxDegradationInfo
 * @property {boolean} degraded
 * @property {number} droppedMemoryCount
 * @property {number} keptMemoryCount
 * @property {number} originalMemoryCount
 * @property {string} reason
 * @property {string} summaryText
 */

/**
 * @typedef {Object} RetrievalDiagnostics
 * @property {string | null} [finishReason]
 * @property {string} [rawPreview]
 * @property {string} [rawSnippet]
 * @property {string} [provider]
 * @property {string} [model]
 * @property {string} [attemptInfo]
 * @property {number | null} [httpStatus]
 * @property {number} [elapsedMs]
 * @property {number} [auxInputTokens]
 * @property {AuxDegradationInfo | null} [auxDegradation]
 */

/**
 * @typedef {(
 *   | {
 *       status: 'ok';
 *       summary: string;
 *       ranked: ReadonlyArray<RankedEntryRef>;
 *       warnings?: ReadonlyArray<string>;
 *       diagnostics?: RetrievalDiagnostics;
 *     }
 *   | {
 *       status: 'empty';
 *       summary?: string;
 *       warnings?: ReadonlyArray<string>;
 *       diagnostics?: RetrievalDiagnostics;
 *     }
 *   | {
 *       status: 'skipped' | 'error';
 *       reason: string;
 *       diagnostics?: RetrievalDiagnostics;
 *     }
 * )} RetrievalResult
 */

/**
 * @typedef {Object} Strategy
 * @property {string} id
 * @property {(
 *   context: RetrievalContext,
 *   entries: ReadonlyArray<Readonly<StandardEntry>>,
 *   config: RetrievalConfig,
 *   options: RetrievalOptions
 * ) => Promise<RetrievalResult>} retrieve
 * @property {(sourceKeyPrefix?: string) => void} [invalidateIndex]
 */

/**
 * 按 Unicode 码点统计字符数（中文与 Emoji 均按 1 字计）
 * @param {string} text
 * @returns {number}
 */
export function countUnicodeChars(text) {
  if (typeof text !== 'string' || !text) return 0;
  return Array.from(text).length;
}

/**
 * 校验并提取辅助模型返回的浓缩摘要（仅在 enableSummary === true 时调用）
 * - 超 400 Unicode 码点或存在未知短 ID 幻觉时整体舍弃摘要并记录 warning
 *
 * @param {any} rawJson
 * @param {boolean} hasUnknownId
 * @param {string[]} warnings
 * @returns {string}
 */
function extractValidatedSummary(rawJson, hasUnknownId, warnings) {
  let summary =
    typeof rawJson.summary === 'string'
      ? rawJson.summary.trim()
      : rawJson.summary !== null && rawJson.summary !== undefined
        ? String(rawJson.summary).trim()
        : '';

  const summaryLen =
    typeof rawJson.summaryCharLength === 'number' && Number.isFinite(rawJson.summaryCharLength)
      ? Math.max(rawJson.summaryCharLength, countUnicodeChars(summary))
      : countUnicodeChars(summary);

  // 严格按 Unicode 码点区分 400 与 401：超 400 码点整体舍弃摘要（用例 18）
  if (summary && summaryLen > MAX_SUMMARY_CHARS) {
    summary = '';
    warnings.push('summary_dropped_over_400_chars');
  }

  // 包含未知 ID 时整体舍弃摘要防幻觉（用例 19）
  if (hasUnknownId) {
    warnings.push('summary_dropped_unknown_id');
    summary = '';
  }

  return summary;
}

/**
 * 对辅助模型返回的 JSON 对象做本地严格校验 (v1.5.1 P1-06, v1.6.1 §2.3, v1.6.3 §2.1 & v2.0 Batch 1B §2.4)
 * - top_ids 缺失、非数组、为空或无任何有效短 ID 时直接返回 { status: 'empty' }，严禁仅凭摘要注入主提示（用例 15–17）
 * - 卷宗（<= maxEntries）、前尘历史纪要（<= 3）与前尘实体卡（character + quest <= 4）严格独立分名额、互不挤占
 * - enableSummary !== true 时本地强制丢弃一切返回摘要（即使自定义提示词或模型仍返回 summary）
 *
 * @param {any} rawJson
 * @param {ReadonlyArray<Readonly<StandardEntry>>} entries
 * @param {number} maxEntries
 * @param {RetrievalDiagnostics} [diagnostics]
 * @param {{ enableSummary?: boolean; maxMemoryEntries?: number; maxMemoryEntities?: number }} [options]
 * @returns {RetrievalResult}
 */
export function validateAndMapModelSelection(
  rawJson,
  entries,
  maxEntries,
  diagnostics,
  options = {},
) {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    return { status: 'error', reason: 'invalid_json_shape', diagnostics };
  }

  const enableSummary = Boolean(options?.enableSummary);

  // top_ids 缺失或非数组直接返回 empty（不信任异常形态下的 summary）
  if (!Array.isArray(rawJson.top_ids)) {
    return {
      status: 'empty',
      summary: '',
      warnings: Object.freeze(['no_valid_top_ids']),
      diagnostics,
    };
  }

  // top_ids 为合法空数组 []：仍保持 status='empty'（绝不注入主提示），但开启摘要时保留合法 summary 供调试面板仅预览
  if (rawJson.top_ids.length === 0) {
    /** @type {string[]} */
    const emptyWarnings = ['no_valid_top_ids'];
    const previewSummary = enableSummary
      ? extractValidatedSummary(rawJson, false, emptyWarnings)
      : '';
    return {
      status: 'empty',
      summary: previewSummary,
      warnings: Object.freeze(emptyWarnings),
      diagnostics,
    };
  }

  /** @type {Map<string, Readonly<StandardEntry>>} */
  const byShortId = new Map();
  for (const entry of entries) {
    byShortId.set(entry.id, entry);
  }

  /** @type {string[]} */
  const warnings = [];
  let hasUnknownId = false;

  /** @type {Set<string>} */
  const seenSourceKeys = new Set();
  /** @type {RankedEntryRef[]} */
  const ranked = [];
  const limit = Math.max(1, Number(maxEntries) || 8);
  const memorySummaryLimit = Math.min(
    3,
    Math.max(
      0,
      options?.maxMemoryEntries !== undefined && Number.isFinite(Number(options.maxMemoryEntries))
        ? Number(options.maxMemoryEntries)
        : 3,
    ),
  );
  const memoryEntityLimit = Math.min(
    4,
    Math.max(
      0,
      options?.maxMemoryEntities !== undefined && Number.isFinite(Number(options.maxMemoryEntities))
        ? Number(options.maxMemoryEntities)
        : 4,
    ),
  );
  let staticCount = 0;
  let memorySummaryCount = 0;
  let memoryEntityCount = 0;

  for (const rawId of rawJson.top_ids) {
    if (typeof rawId !== 'string') {
      hasUnknownId = true;
      continue;
    }
    const cleanId = rawId.trim();
    if (!cleanId) continue;
    const matched = byShortId.get(cleanId);
    if (!matched) {
      hasUnknownId = true;
      continue;
    }
    if (seenSourceKeys.has(matched.sourceKey)) {
      continue;
    }
    seenSourceKeys.add(matched.sourceKey);
    if (matched.source === 'memory') {
      const mKind = matched.meta?.memoryKind;
      if (mKind === 'character' || mKind === 'quest' || mKind === 'faction') {
        if (memoryEntityCount < memoryEntityLimit) {
          memoryEntityCount += 1;
          ranked.push(Object.freeze({ sourceKey: matched.sourceKey, version: matched.version }));
        }
      } else if (memorySummaryCount < memorySummaryLimit) {
        memorySummaryCount += 1;
        ranked.push(Object.freeze({ sourceKey: matched.sourceKey, version: matched.version }));
      }
    } else if (staticCount < limit) {
      staticCount += 1;
      ranked.push(Object.freeze({ sourceKey: matched.sourceKey, version: matched.version }));
    }
  }

  // 若无任何合法命中的有效原文词条，一律返回 empty（绝不仅凭摘要注入主提示）
  if (ranked.length === 0) {
    const previewSummary = enableSummary
      ? extractValidatedSummary(rawJson, hasUnknownId, warnings)
      : '';
    if (!enableSummary && hasUnknownId) {
      warnings.push('summary_dropped_unknown_id');
    }
    return warnings.length > 0
      ? { status: 'empty', summary: previewSummary, warnings: Object.freeze(warnings), diagnostics }
      : { status: 'empty', summary: previewSummary, diagnostics };
  }

  let summary = '';
  if (enableSummary) {
    summary = extractValidatedSummary(rawJson, hasUnknownId, warnings);
  } else if (hasUnknownId) {
    warnings.push('unknown_id_ignored');
  }

  return {
    status: 'ok',
    summary,
    ranked: Object.freeze(ranked),
    warnings: Object.freeze(warnings),
    diagnostics,
  };
}
