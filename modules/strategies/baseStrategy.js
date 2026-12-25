// @ts-check
/**
 * ST-SmartRetriever 统一检索策略契约 (v1.3 增强版)
 * 确保策略 A（全文直筛）、策略 B（模糊搜索初筛）、策略 C（向量混合检索）无缝替换。
 */

import { MAX_SUMMARY_CHARS, truncateUnicodeChars } from '../parser.js';

export { MAX_SUMMARY_CHARS };

/**
 * @typedef {Object} StandardEntry
 * @property {string} id        仅限本轮请求内有效的临时短 ID（如 "E001"）
 * @property {string} sourceKey 跨轮次稳定唯一键（`lb:${bookName}:${uid}` 或 `md:${docId}:${chunkIdx}`）
 * @property {string} version   数据版本/内容哈希，用于缓存失效与未来 B/C 索引更新
 * @property {string} title     词条标题 / 注释名
 * @property {string} content   词条完整原文
 * @property {ReadonlyArray<string>} tags 关键词或标签（预留给策略 B/C）
 * @property {'lorebook' | 'markdown'} source 数据源类型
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
 */

/**
 * @typedef {Object} RetrievalConfig
 * @property {number} maxEntries
 * @property {string} systemPrompt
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
 * @typedef {Object} RetrievalDiagnostics
 * @property {string | null} [finishReason]
 * @property {string} [rawPreview]
 * @property {string} [provider]
 * @property {string} [model]
 * @property {string} [attemptInfo]
 * @property {number | null} [httpStatus]
 * @property {number} [elapsedMs]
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
 * 对辅助模型返回的 JSON 对象做本地严格校验与容错归一化 (§4.5 & v1.3 §5.2)
 * - 将短 ID 映射为稳定 (sourceKey, version)
 * - 按首次出现顺序去重并限制 maxEntries
 * - top_ids 非数组时容错为空数组 []
 * - summary 超过 400 字时自动截断至 400 字；若 top_ids 包含快照外未知短 ID，则舍弃摘要防幻觉（校验通过的有效原文仍保留）
 *
 * @param {any} rawJson
 * @param {ReadonlyArray<Readonly<StandardEntry>>} entries
 * @param {number} maxEntries
 * @param {RetrievalDiagnostics} [diagnostics]
 * @returns {RetrievalResult}
 */
export function validateAndMapModelSelection(rawJson, entries, maxEntries, diagnostics) {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    return { status: 'error', reason: 'invalid_json_shape', diagnostics };
  }

  const rawTopIds = Array.isArray(rawJson.top_ids) ? rawJson.top_ids : [];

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

  for (const rawId of rawTopIds) {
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
    if (ranked.length < limit) {
      ranked.push(Object.freeze({ sourceKey: matched.sourceKey, version: matched.version }));
    }
  }

  if (hasUnknownId) {
    warnings.push('summary_dropped_unknown_id');
  }

  let summary =
    typeof rawJson.summary === 'string'
      ? rawJson.summary.trim()
      : rawJson.summary !== null && rawJson.summary !== undefined
        ? String(rawJson.summary).trim()
        : '';

  if (summary && countUnicodeChars(summary) > MAX_SUMMARY_CHARS) {
    summary = truncateUnicodeChars(summary, MAX_SUMMARY_CHARS);
    warnings.push('summary_truncated_to_400_chars');
  }

  if (hasUnknownId && summary) {
    summary = '';
  }

  if (!summary && ranked.length === 0) {
    return warnings.length > 0
      ? { status: 'empty', warnings: Object.freeze(warnings), diagnostics }
      : { status: 'empty', diagnostics };
  }

  return {
    status: 'ok',
    summary,
    ranked: Object.freeze(ranked),
    warnings: Object.freeze(warnings),
    diagnostics,
  };
}
