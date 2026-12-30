// @ts-check
/**
 * 策略 A（v1.6 升级版）：支持轻量目录路由（index）与完整原文（full）两种辅助输入模式
 * 隐私边界：仅发送清洗后的对话正文与词条的最小公开字段（id / title / tags前6个 / preview 或 content），
 * 严禁外发 sourceKey、version、书名、UID、文件名或历史角色名。
 */

import { validateAndMapModelSelection } from './baseStrategy.js';
import { estimateTokensConservative } from '../promptBuilder.js';
import { buildEntryPreview } from '../dataSources.js';

/**
 * 构造单条紧凑目录路由行（v1.6 §2.2）
 * 格式：`[E001] {title} | 关键词: {tags前6个, 逗号分隔，无则省略} | 预览: {preview}`
 *
 * @param {Readonly<import('./baseStrategy.js').StandardEntry>} entry
 * @param {number} [previewChars]
 * @returns {string}
 */
export function formatIndexCandidateLine(entry, previewChars = 80) {
  const parts = [`[${entry.id}] ${entry.title}`];
  const topTags = Array.isArray(entry.tags)
    ? entry.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()).slice(0, 6)
    : [];
  if (topTags.length > 0) {
    parts.push(`关键词: ${topTags.join(', ')}`);
  }
  const preview =
    typeof entry.preview === 'string' && entry.preview.length > 0
      ? entry.preview
      : buildEntryPreview(entry.content, previewChars);
  parts.push(`预览: ${preview}`);
  return parts.join(' | ');
}

/**
 * 构造仅含最小外发字段的辅助模型用户载荷 (§4.2 & v1.6 §2.2)
 * @param {import('./baseStrategy.js').RetrievalContext} context
 * @param {ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>} entries
 * @param {number} maxEntries
 * @param {{ retrievalInputMode?: 'index' | 'full'; indexPreviewChars?: number }} [modeOpts]
 * @returns {string}
 */
export function buildStrategyAUserPayload(context, entries, maxEntries, modeOpts = {}) {
  const inputMode = modeOpts.retrievalInputMode === 'full' ? 'full' : 'index';
  const previewChars = Number(modeOpts.indexPreviewChars) || 80;
  const isAssistantContinue = Boolean(context.isContinue && context.latestRole === 'assistant');

  /** @type {ReadonlyArray<import('./baseStrategy.js').RetrievalMessage>} */
  let historyMessages = context.recentMessages;
  /** @type {string} */
  let latestUserInstructionForContinue = '';

  if (isAssistantContinue) {
    let lastUserIdx = -1;
    for (let i = context.recentMessages.length - 1; i >= 0; i -= 1) {
      if (context.recentMessages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      latestUserInstructionForContinue = context.recentMessages[lastUserIdx].content;
      historyMessages = context.recentMessages.filter((_, idx) => idx !== lastUserIdx);
    }
  }

  // P1-05：外发历史仅拼接角色与正文，严禁附带角色名/人名
  const historyLines = historyMessages.map(
    (m, idx) => `[#${idx + 1} ${m.role === 'user' ? 'User' : 'Assistant'}]:\n${m.content}`,
  );

  const currentTurnBlocks = isAssistantContinue
    ? [
        '【最近用户要求】：',
        latestUserInstructionForContinue || '（无更早用户要求）',
        '',
        '【待续写的助手回复】：',
        context.latestInput,
      ]
    : ['【本轮最新用户输入】：', context.latestInput];

  if (inputMode === 'full') {
    const minimalCandidates = entries.map((e) => ({
      id: e.id,
      title: e.title,
      content: e.content,
    }));

    return [
      `【检索数量上限】：最多选择 ${maxEntries} 条最相关词条（宁缺毋滥）。`,
      '',
      '【近期对话历史】：',
      historyLines.length > 0 ? historyLines.join('\n\n') : '（无更早历史）',
      '',
      ...currentTurnBlocks,
      '',
      '【候选设定库（仅允许从以下 id 中选择）】：',
      JSON.stringify(minimalCandidates),
    ].join('\n');
  }

  // 默认 index 模式：紧凑目录清单，大幅节省辅助模型输入 Token
  const catalogLines = entries.map((e) => formatIndexCandidateLine(e, previewChars));
  return [
    `【检索数量上限】：最多选择 ${maxEntries} 条最相关词条（宁缺毋滥）。`,
    '',
    '【近期对话历史】：',
    historyLines.length > 0 ? historyLines.join('\n\n') : '（无更早历史）',
    '',
    ...currentTurnBlocks,
    '',
    '【候选设定目录（仅允许从以下 [id] 中选择）】：',
    catalogLines.join('\n'),
  ].join('\n');
}

/**
 * 创建策略 A 实例
 * @param {{ requestSelectionJson: (params: {
 *   systemPrompt: string;
 *   userPayload: string;
 *   entriesCount: number;
 *   candidateIds: ReadonlyArray<string>;
 *   signal: AbortSignal;
 *   deadlineMs: number;
 * }) => Promise<(
 *   | { ok: true; data: any; diagnostics?: import('./baseStrategy.js').RetrievalDiagnostics }
 *   | { ok: false; reason: string; diagnostics?: import('./baseStrategy.js').RetrievalDiagnostics }
 * )> }} deps
 * @returns {import('./baseStrategy.js').Strategy}
 */
export function createFullContextStrategyA(deps) {
  return {
    id: 'full_context_a',

    async retrieve(context, entries, config, options) {
      if (!entries || entries.length === 0) {
        return { status: 'empty' };
      }
      if (options.signal.aborted) {
        return { status: 'skipped', reason: 'aborted' };
      }
      if (performance.now() >= options.deadlineMs) {
        return { status: 'skipped', reason: 'timeout' };
      }

      // P1-07：辅助输入预算 <= 0（零或负值）时直接提前跳过，不构造全量外发载荷、不发请求
      if (!Number.isFinite(options.auxTokenBudget) || options.auxTokenBudget <= 0) {
        return { status: 'skipped', reason: 'aux_over_budget' };
      }

      const userPayload = buildStrategyAUserPayload(context, entries, config.maxEntries, {
        retrievalInputMode: config.retrievalInputMode === 'full' ? 'full' : 'index',
        indexPreviewChars: config.indexPreviewChars || 80,
      });
      const estimatedInputTokens =
        estimateTokensConservative(config.systemPrompt) + estimateTokensConservative(userPayload);

      if (estimatedInputTokens > options.auxTokenBudget) {
        return { status: 'skipped', reason: 'aux_over_budget' };
      }

      const response = await deps.requestSelectionJson({
        systemPrompt: config.systemPrompt,
        userPayload,
        entriesCount: entries.length,
        candidateIds: entries.map((e) => e.id),
        signal: options.signal,
        deadlineMs: options.deadlineMs,
      });

      const diagWithAuxTokens = response.diagnostics
        ? { ...response.diagnostics, auxInputTokens: estimatedInputTokens }
        : { auxInputTokens: estimatedInputTokens };

      if (!response.ok) {
        return {
          status: 'error',
          reason: response.reason,
          diagnostics: diagWithAuxTokens,
        };
      }

      return validateAndMapModelSelection(
        response.data,
        entries,
        config.maxEntries,
        diagWithAuxTokens,
        { enableSummary: Boolean(config.enableSummary) },
      );
    },
  };
}
