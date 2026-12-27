// @ts-check
/**
 * 策略 A（MVP 实现）：全文交由辅助模型筛选、局势浓缩与本地严格校验
 * 注意：仅发送清洗后的对话正文与词条的 id / title / content，严禁外发 sourceKey、version 或元数据。
 */

import { validateAndMapModelSelection } from './baseStrategy.js';
import { estimateTokensConservative } from '../promptBuilder.js';

/**
 * 构造仅含最小外发字段的辅助模型用户载荷 (§4.2)
 * @param {import('./baseStrategy.js').RetrievalContext} context
 * @param {ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>} entries
 * @param {number} maxEntries
 * @returns {string}
 */
export function buildStrategyAUserPayload(context, entries, maxEntries) {
  const minimalCandidates = entries.map((e) => ({
    id: e.id,
    title: e.title,
    content: e.content,
  }));

  // P1-05：外发历史仅拼接角色与正文，严禁附带角色名/人名
  const historyLines = context.recentMessages.map(
    (m, idx) => `[#${idx + 1} ${m.role === 'user' ? 'User' : 'Assistant'}]:\n${m.content}`,
  );

  return [
    `【检索数量上限】：最多选择 ${maxEntries} 条最相关词条（宁缺毋滥）。`,
    '',
    '【近期对话历史】：',
    historyLines.length > 0 ? historyLines.join('\n\n') : '（无更早历史）',
    '',
    '【本轮最新用户输入】：',
    context.latestInput,
    '',
    '【候选设定库（仅允许从以下 id 中选择）】：',
    JSON.stringify(minimalCandidates),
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

      const userPayload = buildStrategyAUserPayload(context, entries, config.maxEntries);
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

      if (!response.ok) {
        return {
          status: 'error',
          reason: response.reason,
          diagnostics: response.diagnostics,
        };
      }

      return validateAndMapModelSelection(
        response.data,
        entries,
        config.maxEntries,
        response.diagnostics,
      );
    },
  };
}
