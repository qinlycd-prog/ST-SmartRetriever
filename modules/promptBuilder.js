// @ts-check
/**
 * ST-SmartRetriever 提示词预算裁剪与本地回表拼装 (promptBuilder.js)
 * 纯函数模块：不读取全局状态、不调用远程分词器、不直接写宿主提示词。
 *
 * 严格遵循 TECH_SPEC_v1.2 §4.4 与 §4.6：
 * 1. 纯本地保守 Token 估算（严禁触发可能联网的宿主分词函数）
 * 2. 若摘要+包装单独超限，拒绝该摘要
 * 3. 绝不截断单条原文，超预算时从排名末尾逐条移除完整词条
 * 4. 若所有原文均因预算被移除，一并放弃摘要并标记 budget_skipped
 * 5. 本地回表保持一字不差；对含闭合标签 </retrieved_context> 的内容做安全转义以防破坏标签结构
 * 6. 块内严格按“摘要 → 排名原文”顺序拼装；无有效内容时不注入任何标签
 */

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
 * 本地回表并按主注入预算拼装最终提示词 (§4.4 & §4.6)
 *
 * @param {{
 *   summary: string;
 *   ranked: ReadonlyArray<import('./strategies/baseStrategy.js').RankedEntryRef>;
 *   entries: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *   mainInjectBudget: number;
 * }} params
 * @returns {{
 *   status: 'ok' | 'empty' | 'budget_skipped';
 *   prompt: string;
 *   includedTitles: ReadonlyArray<string>;
 *   includedCount: number;
 *   droppedByBudgetCount: number;
 *   summaryIncluded: boolean;
 *   estimatedTokens: number;
 *   notes: ReadonlyArray<string>;
 * }}
 */
export function buildRetrievedContextPrompt(params) {
  const budget = Math.max(1, Number(params.mainInjectBudget) || 3000);
  /** @type {string[]} */
  const notes = [];

  // 1. 构建当前候选快照索引并按 (sourceKey, version) 严格回表
  /** @type {Map<string, Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} */
  const snapshotMap = new Map();
  for (const e of params.entries || []) {
    snapshotMap.set(e.sourceKey, e);
  }

  /** @type {Array<{ title: string; content: string }>} */
  const matchedEntries = [];
  for (const ref of params.ranked || []) {
    const found = snapshotMap.get(ref.sourceKey);
    if (!found || found.version !== ref.version) {
      notes.push(`version_mismatch_or_missing:${ref.sourceKey}`);
      continue;
    }
    const titleGuard = guardClosingTagBreakout(found.title);
    const contentGuard = guardClosingTagBreakout(found.content);
    if (titleGuard.escaped || contentGuard.escaped) {
      notes.push('escaped_closing_tag_in_entry');
    }
    matchedEntries.push({
      title: titleGuard.text,
      content: contentGuard.text,
    });
  }

  // P1-06：若无任何有效回表命中的原文词条，禁止仅凭摘要注入
  if (matchedEntries.length === 0) {
    return {
      status: 'empty',
      prompt: '',
      includedTitles: Object.freeze([]),
      includedCount: 0,
      droppedByBudgetCount: 0,
      summaryIncluded: false,
      estimatedTokens: 0,
      notes: Object.freeze(notes),
    };
  }

  // 2. 处理摘要转义与单独超限判定
  let activeSummary = '';
  if (typeof params.summary === 'string' && params.summary.trim()) {
    const sumGuard = guardClosingTagBreakout(params.summary.trim());
    if (sumGuard.escaped) {
      notes.push('escaped_closing_tag_in_summary');
    }
    activeSummary = sumGuard.text;
  }

  // 规则 1：若摘要 + 包装单独超限，拒绝该摘要
  if (activeSummary) {
    const summaryOnlyBlock = renderRetrievedContextBlock(activeSummary, []);
    if (estimateTokensConservative(summaryOnlyBlock) > budget) {
      activeSummary = '';
      notes.push('summary_rejected_over_budget');
    }
  }

  // 规则 2：绝不截断单条原文，从排名末尾逐条移除完整词条直至满足预算
  const hadOriginalEntries = matchedEntries.length > 0;
  const keptEntries = [...matchedEntries];
  let droppedByBudgetCount = 0;

  while (keptEntries.length > 0) {
    const candidatePrompt = renderRetrievedContextBlock(activeSummary, keptEntries);
    if (estimateTokensConservative(candidatePrompt) <= budget) {
      break;
    }
    keptEntries.pop();
    droppedByBudgetCount += 1;
  }

  // 规则 3：若原本命中了原文词条，但所有原文均因预算被移除，一并放弃摘要并标 budget_skipped
  if (hadOriginalEntries && keptEntries.length === 0) {
    notes.push('all_entries_dropped_by_budget');
    return {
      status: 'budget_skipped',
      prompt: '',
      includedTitles: Object.freeze([]),
      includedCount: 0,
      droppedByBudgetCount,
      summaryIncluded: false,
      estimatedTokens: 0,
      notes: Object.freeze(notes),
    };
  }

  // 若既无原文，摘要也因超预算被拒绝
  if (!activeSummary && keptEntries.length === 0) {
    return {
      status: 'budget_skipped',
      prompt: '',
      includedTitles: Object.freeze([]),
      includedCount: 0,
      droppedByBudgetCount,
      summaryIncluded: false,
      estimatedTokens: 0,
      notes: Object.freeze(notes),
    };
  }

  const finalPrompt = renderRetrievedContextBlock(activeSummary, keptEntries);
  const estimatedTokens = estimateTokensConservative(finalPrompt);

  return {
    status: 'ok',
    prompt: finalPrompt,
    includedTitles: Object.freeze(keptEntries.map((e) => e.title)),
    includedCount: keptEntries.length,
    droppedByBudgetCount,
    summaryIncluded: Boolean(activeSummary),
    estimatedTokens,
    notes: Object.freeze(notes),
  };
}
