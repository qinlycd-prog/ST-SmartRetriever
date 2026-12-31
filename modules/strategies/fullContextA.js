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
  let sourcePrefix = '';
  if (entry.source === 'memory') {
    const mKind = entry.meta?.memoryKind;
    if (mKind === 'character') {
      sourcePrefix =
        entry.meta?.sourceOrigin === 'new_npc' ? '[前尘·人物·新NPC] ' : '[前尘·人物] ';
    } else if (mKind === 'quest') {
      const qs = entry.meta?.questStatus;
      const statusTag =
        qs === 'completed' ? '[已完成]' : qs === 'failed' ? '[已失效]' : '[进行中]';
      sourcePrefix = `[前尘·任务]${statusTag} `;
    } else if (mKind === 'faction') {
      sourcePrefix = '[前尘·势力] ';
    } else {
      sourcePrefix = '[前尘·纪要] ';
    }
  }
  const parts = [`[${entry.id}] ${sourcePrefix}${entry.title}`];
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
 * 构造仅含最小外发字段的辅助模型用户载荷 (§4.2, v1.6 §2.2 & v2.0 Batch 1B §2.4)
 * @param {import('./baseStrategy.js').RetrievalContext} context
 * @param {ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>} entries
 * @param {number} maxEntries
 * @param {{ retrievalInputMode?: 'index' | 'full'; indexPreviewChars?: number; maxMemoryEntries?: number; maxMemoryEntities?: number }} [modeOpts]
 * @returns {string}
 */
export function buildStrategyAUserPayload(context, entries, maxEntries, modeOpts = {}) {
  const inputMode = modeOpts.retrievalInputMode === 'full' ? 'full' : 'index';
  const previewChars = Number(modeOpts.indexPreviewChars) || 80;
  const hasMemorySummaries = entries.some(
    (e) =>
      e.source === 'memory' &&
      e.meta?.memoryKind !== 'character' &&
      e.meta?.memoryKind !== 'quest' &&
      e.meta?.memoryKind !== 'faction',
  );
  const hasMemoryEntities = entries.some(
    (e) =>
      e.source === 'memory' &&
      (e.meta?.memoryKind === 'character' ||
        e.meta?.memoryKind === 'quest' ||
        e.meta?.memoryKind === 'faction'),
  );
  const maxMemoryEntries = Math.min(3, Math.max(0, Number(modeOpts.maxMemoryEntries ?? 3)));
  const maxMemoryEntities = Math.min(4, Math.max(0, Number(modeOpts.maxMemoryEntities ?? 4)));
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

  let quotaHint = `【检索数量上限】：最多选择 ${maxEntries} 条最相关词条（宁缺毋滥）。`;
  if (hasMemorySummaries || hasMemoryEntities) {
    const quotaParts = [`卷宗静态设定最多选择 ${maxEntries} 条`];
    if (hasMemorySummaries && maxMemoryEntries > 0) {
      quotaParts.push(`前尘历史纪要最多另选 ${maxMemoryEntries} 条`);
    }
    if (hasMemoryEntities && maxMemoryEntities > 0) {
      quotaParts.push(`前尘人物与任务卡合计最多另选 ${maxMemoryEntities} 条`);
    }
    quotaHint = `【检索数量上限】：${quotaParts.join('，')}（各自独立名额，允许空选，宁缺毋滥）。`;
  }

  if (inputMode === 'full') {
    const minimalCandidates = entries.map((e) => ({
      id: e.id,
      ...(e.source === 'memory'
        ? {
            kind: 'memory',
            memoryKind: e.meta?.memoryKind || 'summary',
            ...(e.meta?.memoryKind === 'quest' && e.meta?.questStatus
              ? {
                  status:
                    e.meta.questStatus === 'completed'
                      ? '已完成'
                      : e.meta.questStatus === 'failed'
                        ? '已失效'
                        : '进行中',
                }
              : {}),
          }
        : {}),
      title: e.title,
      content: e.content,
    }));

    return [
      quotaHint,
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
    quotaHint,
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
 * 辅助输入超限降级保护（v2.0 Batch 1B §2.4.2 & V39 / V48）：
 * 当新增记忆导致辅助输入超出 auxTokenBudget 时，严格按以下顺序优先裁减（先裁低优先级、优先保全高优先级）：
 * 1) 先裁低相关旧历史纪要（summary，越早越先裁）
 * 2) 再裁已归档旧任务（completed / failed）与远期未出场角色
 * 3) 优先保住静态卷宗、`进行中` 任务与近期出场角色
 *
 * @param {import('./baseStrategy.js').RetrievalContext} context
 * @param {ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>} entries
 * @param {import('./baseStrategy.js').RetrievalConfig} config
 * @param {number} auxTokenBudget
 * @returns {{
 *   ok: boolean;
 *   effectiveEntries: ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>;
 *   userPayload: string;
 *   estimatedInputTokens: number;
 *   auxDegradation: import('./baseStrategy.js').AuxDegradationInfo | null;
 * }}
 */
function prepareAuxPayloadWithMemoryDegradation(context, entries, config, auxTokenBudget) {
  const modeOpts = {
    retrievalInputMode: /** @type {'index' | 'full'} */ (
      config.retrievalInputMode === 'full' ? 'full' : 'index'
    ),
    indexPreviewChars: config.indexPreviewChars || 80,
    maxMemoryEntries: config.maxMemoryEntries ?? 3,
    maxMemoryEntities: config.maxMemoryEntities ?? 4,
  };
  const systemTokens = estimateTokensConservative(config.systemPrompt);

  const measure = (/** @type {ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>} */ list) => {
    const payload = buildStrategyAUserPayload(context, list, config.maxEntries, modeOpts);
    return {
      payload,
      tokens: systemTokens + estimateTokensConservative(payload),
    };
  };

  const fullMeasure = measure(entries);
  if (fullMeasure.tokens <= auxTokenBudget) {
    return {
      ok: true,
      effectiveEntries: entries,
      userPayload: fullMeasure.payload,
      estimatedInputTokens: fullMeasure.tokens,
      auxDegradation: null,
    };
  }

  // 分离静态卷宗与前尘记忆；若无记忆可裁减则沿用既有 aux_over_budget 行为
  /** @type {Array<{ entry: Readonly<import('./baseStrategy.js').StandardEntry>; origIdx: number }>} */
  const staticItems = [];
  /** @type {Array<{ entry: Readonly<import('./baseStrategy.js').StandardEntry>; origIdx: number; endFloor: number; memoryKind: string; questStatus: string }>} */
  const memoryItems = [];
  let maxMemoryFloor = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (item.source === 'memory') {
      const endFloor =
        typeof item.meta?.lastEndFloor === 'number'
          ? item.meta.lastEndFloor
          : Array.isArray(item.meta?.floorRange)
            ? Number(item.meta.floorRange[1]) || 0
            : 0;
      if (endFloor > maxMemoryFloor) maxMemoryFloor = endFloor;
      memoryItems.push({
        entry: item,
        origIdx: i,
        endFloor,
        memoryKind: item.meta?.memoryKind || 'summary',
        questStatus: item.meta?.questStatus || '',
      });
    } else {
      staticItems.push({ entry: item, origIdx: i });
    }
  }

  if (memoryItems.length === 0) {
    return {
      ok: false,
      effectiveEntries: entries,
      userPayload: fullMeasure.payload,
      estimatedInputTokens: fullMeasure.tokens,
      auxDegradation: null,
    };
  }

  // 校验只保留静态卷宗（0 条前尘）是否可装入预算；若连静态卷宗都装不下则如实返回 aux_over_budget
  const staticOnlyEntries = staticItems.map((s) => s.entry);
  if (staticOnlyEntries.length > 0) {
    const staticOnlyMeasure = measure(staticOnlyEntries);
    if (staticOnlyMeasure.tokens > auxTokenBudget) {
      return {
        ok: false,
        effectiveEntries: entries,
        userPayload: fullMeasure.payload,
        estimatedInputTokens: fullMeasure.tokens,
        auxDegradation: null,
      };
    }
  }

  // 识别近期出场角色阈值：距离当前最晚前尘楼层 <= 15 楼视为近期出场角色，更早视为远期未出场角色
  const recentCharCutoff = Math.max(0, maxMemoryFloor - 15);
  const getRetentionTier = (/** @type {(typeof memoryItems)[number]} */ item) => {
    if (item.memoryKind === 'quest' && item.questStatus === 'active') {
      return 4; // 最高优：进行中任务
    }
    if (item.memoryKind === 'character' && item.endFloor >= recentCharCutoff && item.endFloor > 0) {
      return 3; // 次高优：近期出场角色
    }
    if (item.memoryKind === 'quest' || item.memoryKind === 'character' || item.memoryKind === 'faction') {
      return 2; // 中低优：已归档旧任务、势力与远期未出场角色
    }
    return 1; // 最低优（最先裁减）：旧历史纪要
  };

  // 按保留优先级从高到低排序（末尾项最先被裁减）
  const prioritizedMemories = [...memoryItems].sort((a, b) => {
    const tierDiff = getRetentionTier(b) - getRetentionTier(a);
    if (tierDiff !== 0) return tierDiff;
    if (b.endFloor !== a.endFloor) return b.endFloor - a.endFloor;
    return b.origIdx - a.origIdx;
  });

  /**
   * 构造保留前 k 条最高优先前尘记忆的组合列表（还原原始相对顺序）
   * @param {number} k
   */
  const combineTopK = (k) => {
    const keptSet = new Set(prioritizedMemories.slice(0, k).map((m) => m.origIdx));
    return entries.filter((e, idx) => e.source !== 'memory' || keptSet.has(idx));
  };

  // 二分查找在 auxTokenBudget 内可保留的最大前尘记忆数 k
  let lo = staticOnlyEntries.length > 0 ? 0 : 1;
  let hi = prioritizedMemories.length - 1;
  let bestK = -1;
  let bestPayload = '';
  let bestTokens = Infinity;
  /** @type {ReadonlyArray<Readonly<import('./baseStrategy.js').StandardEntry>>} */
  let bestEntries = staticOnlyEntries;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = combineTopK(mid);
    if (candidate.length === 0) {
      lo = mid + 1;
      continue;
    }
    const m = measure(candidate);
    if (m.tokens <= auxTokenBudget) {
      bestK = mid;
      bestPayload = m.payload;
      bestTokens = m.tokens;
      bestEntries = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (bestK < 0) {
    return {
      ok: false,
      effectiveEntries: entries,
      userPayload: fullMeasure.payload,
      estimatedInputTokens: fullMeasure.tokens,
      auxDegradation: null,
    };
  }

  const droppedItems = prioritizedMemories.slice(bestK);
  const droppedMemoryCount = droppedItems.length;
  const droppedSummaries = droppedItems.filter((x) => x.memoryKind === 'summary').length;
  const droppedArchivedQuests = droppedItems.filter(
    (x) => x.memoryKind === 'quest' && x.questStatus !== 'active',
  ).length;
  const droppedChars = droppedItems.filter((x) => x.memoryKind === 'character').length;
  const droppedActiveQuests = droppedItems.filter(
    (x) => x.memoryKind === 'quest' && x.questStatus === 'active',
  ).length;

  /** @type {string[]} */
  const scopeParts = [];
  if (droppedSummaries > 0) scopeParts.push(`旧历史纪要 ${droppedSummaries} 条`);
  if (droppedArchivedQuests > 0) scopeParts.push(`归档任务 ${droppedArchivedQuests} 条`);
  if (droppedChars > 0) scopeParts.push(`角色卡 ${droppedChars} 条`);
  if (droppedActiveQuests > 0) scopeParts.push(`进行中任务 ${droppedActiveQuests} 条`);

  /** @type {import('./baseStrategy.js').AuxDegradationInfo} */
  const auxDegradation = Object.freeze({
    degraded: droppedMemoryCount > 0,
    droppedMemoryCount,
    keptMemoryCount: bestK,
    originalMemoryCount: memoryItems.length,
    reason: 'aux_input_budget_trim_old_memory',
    summaryText:
      bestK > 0
        ? `辅助输入超限：已优先裁减 ${droppedMemoryCount} 条前尘记忆（${scopeParts.join('、') || '旧记忆'}，保留 ${bestK}/${memoryItems.length} 条），优先保全静态卷宗、进行中任务与近期角色。`
        : `辅助输入超限：已临时裁减全部 ${droppedMemoryCount} 条按需前尘记忆（${scopeParts.join('、') || '全部'}），以保全静态卷宗正常检索。`,
  });

  return {
    ok: true,
    effectiveEntries: bestEntries,
    userPayload: bestPayload,
    estimatedInputTokens: bestTokens,
    auxDegradation,
  };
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

      const prepared = prepareAuxPayloadWithMemoryDegradation(
        context,
        entries,
        config,
        options.auxTokenBudget,
      );
      if (!prepared.ok) {
        return { status: 'skipped', reason: 'aux_over_budget' };
      }

      const effectiveEntries = prepared.effectiveEntries;
      const userPayload = prepared.userPayload;
      const estimatedInputTokens = prepared.estimatedInputTokens;
      const auxDegradation = prepared.auxDegradation;

      const response = await deps.requestSelectionJson({
        systemPrompt: config.systemPrompt,
        userPayload,
        entriesCount: effectiveEntries.length,
        candidateIds: effectiveEntries.map((e) => e.id),
        signal: options.signal,
        deadlineMs: options.deadlineMs,
      });

      const diagWithAuxTokens = response.diagnostics
        ? {
            ...response.diagnostics,
            auxInputTokens: estimatedInputTokens,
            ...(auxDegradation ? { auxDegradation } : {}),
          }
        : {
            auxInputTokens: estimatedInputTokens,
            ...(auxDegradation ? { auxDegradation } : {}),
          };

      if (!response.ok) {
        return {
          status: 'error',
          reason: response.reason,
          diagnostics: diagWithAuxTokens,
        };
      }

      const validated = validateAndMapModelSelection(
        response.data,
        effectiveEntries,
        config.maxEntries,
        diagWithAuxTokens,
        {
          enableSummary: Boolean(config.enableSummary),
          maxMemoryEntries: config.maxMemoryEntries ?? 3,
          maxMemoryEntities: config.maxMemoryEntities ?? 4,
        },
      );

      if (auxDegradation?.degraded && (validated.status === 'ok' || validated.status === 'empty')) {
        const mergedWarnings = Object.freeze([
          ...(validated.warnings || []),
          `aux_memory_degraded:${auxDegradation.droppedMemoryCount}`,
        ]);
        return {
          ...validated,
          warnings: mergedWarnings,
        };
      }

      return validated;
    },
  };
}
