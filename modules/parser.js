// @ts-check
/**
 * ST-SmartRetriever v1.5.1 JSON 提取器与脱敏响应诊断工具 (parser.js)
 *
 * 严格遵循 v1.5.1 P1-05 & P1-06：
 * 1. 保留思考块与 Markdown 代码围栏剥离及 `{ ... }` 宽容 JSON 提取
 * 2. 如实传递 top_ids 类型校验结果（topIdsIsArray）与原始摘要 Unicode 码点长度（summaryCharLength），
 *    不在解析层截断超长摘要（交由校验层在 > 400 码点时整体舍弃摘要）
 * 3. 脱敏工具严禁回显 API Key、OAuth Token、私钥或未受信任模型正文
 */

export const MAX_SUMMARY_CHARS = 400;
export const RAW_PREVIEW_MAX_CHARS = 120;
export const ERROR_RAW_SNIPPET_MAX_CHARS = 500;

/**
 * 按 Unicode 码点安全截取前 N 个字符
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function truncateUnicodeChars(text, maxChars) {
  if (typeof text !== 'string' || !text) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  return chars.slice(0, maxChars).join('');
}

/**
 * 转义正则特殊字符
 * @param {string} str
 * @returns {string}
 */
function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 统一脱敏清洗器 (v1.6.4 §2.2.3)：
 * - 严禁泄露 API Key、Vertex 私钥（PEM 与 JSON 字段）、Bearer/JWT Token、Cookie 或用户私密聊天正文
 * - 支持按 Unicode 码点截断至 maxChars（默认 500）
 *
 * @param {any} rawInput
 * @param {{
 *   maxChars?: number;
 *   preserveNewlines?: boolean;
 *   privateTexts?: ReadonlyArray<string>;
 * }} [options]
 * @returns {string}
 */
export function sanitizeDiagnosticText(rawInput, options = {}) {
  if (rawInput === null || rawInput === undefined) return '';
  let text = '';
  try {
    text = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  } catch {
    return '';
  }
  if (!text) return '';

  let scrubbed = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/"(?:private_key|api_key|apiKey|access_token|refresh_token|authorization|cookie)"\s*:\s*"[^"]*"/gi, (m) => {
      const colonIdx = m.indexOf(':');
      return `${m.slice(0, colonIdx + 1)} "[REDACTED]"`;
    })
    .replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]')
    .replace(/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(AIza[0-9A-Za-z_-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(ya29\.[0-9A-Za-z._-]{10,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{12,})\b/g, '[REDACTED_TOKEN]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]');

  // 清洗当前会话私密聊天正文（防模型回显导致调试状态/折叠卡泄露用户输入 v1.6.5 §1.4）
  const privateTexts = Array.isArray(options.privateTexts) ? options.privateTexts : [];
  if (privateTexts.length > 0) {
    /** @type {Set<string>} */
    const needles = new Set();
    for (const rawMsg of privateTexts) {
      if (typeof rawMsg !== 'string') continue;
      const trimmed = rawMsg.trim();
      if (Array.from(trimmed).length >= 4) {
        needles.add(trimmed);
      }
      // 按空白与中英文标点拆分，所有 >=4 码点的短分句/密语一并纳入清洗，防止 4–7 字局部复述漏洗
      const tokens = trimmed.split(/[\s,，。！？!?；;：:、"'“”‘’<>《》()（）[\]【】{}]+/);
      for (const tok of tokens) {
        if (Array.from(tok).length >= 4) {
          needles.add(tok);
        }
      }
    }
    const sortedNeedles = Array.from(needles).sort((a, b) => b.length - a.length);
    for (const needle of sortedNeedles) {
      if (scrubbed.includes(needle)) {
        scrubbed = scrubbed.replace(new RegExp(escapeRegExpLiteral(needle), 'g'), '[REDACTED_CHAT]');
      }
    }

    // 针对无标点连续中文长句的局部复述（如模型回显 6+ 字私密片段），合并重叠命中区间一次性脱敏
    if (/[\u4e00-\u9fff]/.test(scrubbed)) {
      /** @type {Set<string>} */
      const cjkWindows = new Set();
      for (const needle of sortedNeedles) {
        if (!/[\u4e00-\u9fff]/.test(needle)) continue;
        const chars = Array.from(needle);
        if (chars.length < 6) continue;
        const maxStarts = Math.min(chars.length - 5, 48);
        for (let i = 0; i < maxStarts && cjkWindows.size < 200; i += 1) {
          cjkWindows.add(chars.slice(i, i + 6).join(''));
        }
      }
      if (cjkWindows.size > 0) {
        /** @type {Array<[number, number]>} */
        const spans = [];
        for (const win of cjkWindows) {
          let idx = scrubbed.indexOf(win);
          while (idx !== -1) {
            spans.push([idx, idx + win.length]);
            idx = scrubbed.indexOf(win, idx + 1);
          }
        }
        if (spans.length > 0) {
          spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
          /** @type {Array<[number, number]>} */
          const merged = [spans[0]];
          for (let i = 1; i < spans.length; i += 1) {
            const prev = merged[merged.length - 1];
            if (spans[i][0] <= prev[1]) {
              if (spans[i][1] > prev[1]) prev[1] = spans[i][1];
            } else {
              merged.push(spans[i]);
            }
          }
          let rebuilt = '';
          let cursor = 0;
          for (const [s, e] of merged) {
            rebuilt += scrubbed.slice(cursor, s) + '[REDACTED_CHAT]';
            cursor = e;
          }
          scrubbed = rebuilt + scrubbed.slice(cursor);
        }
      }
    }
  }

  if (options.preserveNewlines) {
    scrubbed = scrubbed.replace(/\r\n?/g, '\n').trim();
  } else {
    scrubbed = scrubbed.replace(/\s+/g, ' ').trim();
  }

  if (!scrubbed) return '';
  const maxChars = Math.max(1, Number(options.maxChars) || ERROR_RAW_SNIPPET_MAX_CHARS);
  const chars = Array.from(scrubbed);
  if (chars.length <= maxChars) {
    return scrubbed;
  }
  return maxChars > 3
    ? `${chars.slice(0, maxChars - 3).join('')}...`
    : chars.slice(0, maxChars).join('');
}

/**
 * 脱敏文本辅助（仅用于显式受控脱敏场景；常规诊断日志严禁拼接未受信任的模型原始返回文本 P1-05）
 * @param {any} rawInput
 * @param {number} [maxChars]
 * @returns {string}
 */
export function buildSanitizedRawPreview(rawInput, maxChars = RAW_PREVIEW_MAX_CHARS) {
  return sanitizeDiagnosticText(rawInput, { maxChars, preserveNewlines: false });
}

/**
 * 严格 JSON 提取器 (v1.5.1 P1-06)
 * - 剥离思考块与代码块围栏后尝试 JSON.parse()；失败时定位首个 `{` 到最后一个 `}` 再次解析
 * - 如实传递 top_ids 类型与原始摘要码点长度，绝不在解析层截断超长摘要
 * - 不在返回诊断对象中携带未受信任的原始模型返回文本（rawPreview 恒为空串，遵循 P1-05）
 *
 * @param {string} rawText
 * @returns {(
 *   | {
 *       ok: true;
 *       data: {
 *         summary: string;
 *         top_ids: any;
 *         topIdsIsArray: boolean;
 *         summaryCharLength: number;
 *       };
 *       rawPreview: string;
 *     }
 *   | { ok: false; reason: 'empty_response' | 'invalid_json'; rawPreview: string }
 * )}
 */
/**
 * 将字符串或字符串数组归一化为非空文本
 * @param {any} val
 * @returns {string}
 */
function normalizeTextFieldValue(val) {
  if (typeof val === 'string') {
    return val.trim();
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

/**
 * 统一剥离并提取辅助 AI 的先思后填块（<thought> / <thinking> / <think>，大小写不敏感、支持跨行，v2.0.12 M3）
 * 若模型未输出思考块而直接返回纯 JSON，返回 thought: '' 且原样保留正文，实现 100% 双向兼容。
 *
 * @param {string} rawText
 * @returns {{ thought: string; bodyText: string }}
 */
export function extractThoughtAndJson(rawText) {
  const input = String(rawText ?? '');
  if (!input.trim()) {
    return { thought: '', bodyText: '' };
  }
  /** @type {string[]} */
  const thoughtParts = [];
  const tagRe = /<(thought|thinking|think)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let bodyText = input
    .replace(tagRe, (_match, _tag, inner) => {
      const cleaned = String(inner || '').trim();
      if (cleaned) thoughtParts.push(cleaned);
      return '';
    })
    .trim();

  // 容错：若模型遗漏闭合 </thought> 直接输出 ```json 或 {...}，在 O(n) 内安全剥离未闭合思考段
  const unclosedMatch = bodyText.match(/<(thought|thinking|think)\b[^>]*>/i);
  if (unclosedMatch && typeof unclosedMatch.index === 'number') {
    const beforeTag = bodyText.slice(0, unclosedMatch.index).trim();
    const afterOpen = bodyText.slice(unclosedMatch.index + unclosedMatch[0].length);
    const fenceIdx = afterOpen.search(/```(?:json[a-z0-9_-]*)?/i);
    if (fenceIdx >= 0) {
      const strayThought = afterOpen.slice(0, fenceIdx).trim();
      if (strayThought) thoughtParts.push(strayThought);
      bodyText = [beforeTag, afterOpen.slice(fenceIdx).trim()].filter(Boolean).join('\n').trim();
    } else {
      // 查找能闭合到末尾 } 的起始 {，优先选择可解析的最早 JSON 对象
      const lastBrace = afterOpen.lastIndexOf('}');
      let jsonStart = -1;
      if (lastBrace > 0) {
        let searchFrom = 0;
        let attempts = 0;
        while (searchFrom < lastBrace && attempts < 20) {
          const braceIdx = afterOpen.indexOf('{', searchFrom);
          if (braceIdx === -1 || braceIdx >= lastBrace) break;
          attempts += 1;
          try {
            const candidate = JSON.parse(afterOpen.slice(braceIdx, lastBrace + 1));
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
              jsonStart = braceIdx;
              break;
            }
          } catch {
            // 继续尝试下一个 {
          }
          searchFrom = braceIdx + 1;
        }
      }
      if (jsonStart >= 0) {
        const strayThought = afterOpen.slice(0, jsonStart).trim();
        if (strayThought) thoughtParts.push(strayThought);
        bodyText = [beforeTag, afterOpen.slice(jsonStart).trim()].filter(Boolean).join('\n').trim();
      } else {
        const strayThought = afterOpen.trim();
        if (strayThought) thoughtParts.push(strayThought);
        bodyText = beforeTag;
      }
    }
  }

  return {
    thought: thoughtParts.join('\n\n').trim(),
    bodyText,
  };
}

/**
 * 剥离思考块（<thought> / <thinking> / <think>）
 * @param {string} rawText
 * @returns {string}
 */
function stripThinkingBlocks(rawText) {
  return extractThoughtAndJson(rawText).bodyText;
}

/**
 * 尝试从文本中提取并解析首个完整 JSON 对象
 * @param {string} text
 * @returns {Record<string, any> | null}
 */
function tryParseJsonObjectFromText(text) {
  if (!text) return null;
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // fall through to brace slice
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 严格 JSON 提取器 (v1.5.1 P1-06 & v2.0.0-alpha.2)
 * - 剥离思考块与代码块围栏后尝试 JSON.parse()；失败时定位首个 `{` 到最后一个 `}` 再次解析
 * - 如实传递 top_ids 类型与原始摘要码点长度，绝不在解析层截断超长摘要
 * - 额外保留 title / heading / content / text / body / tags / no_new_facts 供手动纪要解析复用
 * - 不在返回诊断对象中携带未受信任的原始模型返回文本（rawPreview 恒为空串，遵循 P1-05）
 *
 * @param {string} rawText
 * @returns {(
 *   | {
 *       ok: true;
 *       data: {
 *         summary: string;
 *         top_ids: any;
 *         topIdsIsArray: boolean;
 *         summaryCharLength: number;
 *         title?: string;
 *         content?: string;
 *         text?: string;
 *         body?: string;
 *         no_new_facts?: boolean;
 *         tags?: string[];
 *       };
 *       rawPreview: string;
 *     }
 *   | { ok: false; reason: 'empty_response' | 'invalid_json'; rawPreview: string }
 * )}
 */
export function extractJsonPayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, reason: 'empty_response', rawPreview: '' };
  }

  const cleanedWithoutThink = stripThinkingBlocks(rawText);
  if (!cleanedWithoutThink) {
    return { ok: false, reason: 'empty_response', rawPreview: '' };
  }

  let candidateText = cleanedWithoutThink;
  const fenceMatch = cleanedWithoutThink.match(/```(?:json[a-z0-9_-]*)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    candidateText = fenceMatch[1].trim();
  }

  let parsed = tryParseJsonObjectFromText(candidateText);
  if (!parsed && candidateText !== cleanedWithoutThink) {
    parsed = tryParseJsonObjectFromText(cleanedWithoutThink);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_json', rawPreview: '' };
  }

  // 如实保留原始摘要（不截断）与精确 Unicode 码点长度
  const rawSummary =
    typeof parsed.summary === 'string'
      ? parsed.summary.trim()
      : Array.isArray(parsed.summary)
        ? normalizeTextFieldValue(parsed.summary)
        : parsed.summary !== null && parsed.summary !== undefined
          ? String(parsed.summary).trim()
          : '';
  const summaryCharLength = Array.from(rawSummary).length;

  const altTitle =
    normalizeTextFieldValue(parsed.title) ||
    normalizeTextFieldValue(parsed.heading) ||
    normalizeTextFieldValue(parsed.subject);
  const altContent = normalizeTextFieldValue(parsed.content);
  const altText = normalizeTextFieldValue(parsed.text);
  const altBody =
    normalizeTextFieldValue(parsed.body) ||
    normalizeTextFieldValue(parsed.recap) ||
    normalizeTextFieldValue(parsed.memo);

  // 如实传递 top_ids 类型校验结果，绝不悄悄把非数组伪装成合法结果
  const topIdsIsArray = Array.isArray(parsed.top_ids);

  return {
    ok: true,
    rawPreview: '',
    data: {
      summary: rawSummary,
      top_ids: topIdsIsArray ? parsed.top_ids : parsed.top_ids,
      topIdsIsArray,
      summaryCharLength,
      ...(altTitle ? { title: altTitle } : {}),
      ...(altContent ? { content: altContent } : {}),
      ...(altText ? { text: altText } : {}),
      ...(altBody ? { body: altBody } : {}),
      ...(typeof parsed.no_new_facts === 'boolean' ? { no_new_facts: parsed.no_new_facts } : {}),
      ...(Array.isArray(parsed.tags)
        ? {
            tags: parsed.tags
              .filter((/** @type {any} */ t) => typeof t === 'string' && t.trim())
              .map((/** @type {string} */ t) => t.trim())
              .slice(0, 12),
          }
        : {}),
    },
  };
}

/**
 * 手动区间纪要与实体卡联合响应解析器 (v2.0.0-alpha.3 Batch 1B)：
 * 1. 优先解析 JSON（兼容代码块包裹 JSON、summary / content / text / body 字段别名，以及联动产出的 characters[] 与 quests[]）
 * 2. 若 JSON 解析成功但纪要正文为空（含模型返回 no_new_facts: true 交白卷），明确判定失败，绝不回落为把原始 JSON 当正文
 * 3. 若模型输出非 JSON 纯文本纪要，剥离思考块与外层围栏后按纯文本纪要兜底提取标题与正文（characters/quests 置空数组）；
 *    若疑似截断/损坏 JSON 语法或仍无有效文本内容，判定失败
 *
 * @param {string} rawText
 * @returns {(
 *   | {
 *       ok: true;
 *       data: {
 *         title: string;
 *         summary: string;
 *         tags: string[];
 *         characters: Record<string, any>[];
 *         quests: Record<string, any>[];
 *         no_new_facts: false;
 *         parseMode: 'json' | 'plain_text';
 *       };
 *       rawPreview: string;
 *     }
 *   | {
 *       ok: false;
 *       reason: 'empty_response' | 'invalid_json' | 'empty_summary_output' | 'model_returned_no_new_facts';
 *       rawPreview: string;
 *     }
 * )}
 */
export function extractMemorySummaryPayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, reason: 'empty_response', rawPreview: '' };
  }

  const cleanedWithoutThink = stripThinkingBlocks(rawText);
  if (!cleanedWithoutThink) {
    return { ok: false, reason: 'empty_response', rawPreview: '' };
  }

  let candidateText = cleanedWithoutThink;
  const fenceMatch = cleanedWithoutThink.match(/```(?:json[a-z0-9_-]*)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    candidateText = fenceMatch[1].trim();
  }

  let rawParsed = tryParseJsonObjectFromText(candidateText);
  if (!rawParsed && candidateText !== cleanedWithoutThink) {
    rawParsed = tryParseJsonObjectFromText(cleanedWithoutThink);
  }

  if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
    const nestedSummary =
      rawParsed.summary && typeof rawParsed.summary === 'object' && !Array.isArray(rawParsed.summary)
        ? rawParsed.summary
        : null;

    const titleText =
      normalizeTextFieldValue(rawParsed.title) ||
      normalizeTextFieldValue(rawParsed.heading) ||
      normalizeTextFieldValue(rawParsed.subject) ||
      (nestedSummary
        ? normalizeTextFieldValue(nestedSummary.title) ||
          normalizeTextFieldValue(nestedSummary.heading)
        : '');

    const bodyText = (
      (nestedSummary
        ? normalizeTextFieldValue(nestedSummary.summary) ||
          normalizeTextFieldValue(nestedSummary.content) ||
          normalizeTextFieldValue(nestedSummary.text) ||
          normalizeTextFieldValue(nestedSummary.body)
        : normalizeTextFieldValue(rawParsed.summary)) ||
      normalizeTextFieldValue(rawParsed.content) ||
      normalizeTextFieldValue(rawParsed.text) ||
      normalizeTextFieldValue(rawParsed.body) ||
      normalizeTextFieldValue(rawParsed.recap) ||
      normalizeTextFieldValue(rawParsed.memo)
    ).trim();

    if (!bodyText || !/[\p{L}\p{N}]/u.test(bodyText)) {
      return {
        ok: false,
        reason: rawParsed.no_new_facts === true ? 'model_returned_no_new_facts' : 'empty_summary_output',
        rawPreview: '',
      };
    }

    const rawTags = Array.isArray(rawParsed.tags)
      ? rawParsed.tags
      : Array.isArray(nestedSummary?.tags)
        ? nestedSummary.tags
        : [];
    const cleanTags = rawTags
      .filter((/** @type {any} */ t) => typeof t === 'string' && t.trim())
      .map((/** @type {string} */ t) => t.trim())
      .slice(0, 12);

    const rawCharacters =
      (Array.isArray(rawParsed.characters) && rawParsed.characters) ||
      (Array.isArray(rawParsed.character_cards) && rawParsed.character_cards) ||
      (Array.isArray(rawParsed.characterCards) && rawParsed.characterCards) ||
      (Array.isArray(rawParsed.npcs) && rawParsed.npcs) ||
      [];
    const characters = rawCharacters
      .filter((/** @type {any} */ c) => c && typeof c === 'object' && !Array.isArray(c))
      .slice(0, 16);

    const rawQuests =
      (Array.isArray(rawParsed.quests) && rawParsed.quests) ||
      (Array.isArray(rawParsed.quest_cards) && rawParsed.quest_cards) ||
      (Array.isArray(rawParsed.questCards) && rawParsed.questCards) ||
      (Array.isArray(rawParsed.promises) && rawParsed.promises) ||
      (Array.isArray(rawParsed.tasks) && rawParsed.tasks) ||
      [];
    const quests = rawQuests
      .filter((/** @type {any} */ q) => q && typeof q === 'object' && !Array.isArray(q))
      .slice(0, 16);

    const rawFactions =
      (Array.isArray(rawParsed.factions) && rawParsed.factions) ||
      (Array.isArray(rawParsed.faction_cards) && rawParsed.faction_cards) ||
      (Array.isArray(rawParsed.factionCards) && rawParsed.factionCards) ||
      [];
    const factions = rawFactions
      .filter((/** @type {any} */ f) => f && typeof f === 'object' && !Array.isArray(f))
      .slice(0, 12);

    const overviewText =
      normalizeTextFieldValue(rawParsed.overview) ||
      normalizeTextFieldValue(rawParsed.memo_overview) ||
      normalizeTextFieldValue(rawParsed.brief) ||
      (nestedSummary ? normalizeTextFieldValue(nestedSummary.overview) : '');
    const timeSpanText =
      normalizeTextFieldValue(rawParsed.time_span) ||
      normalizeTextFieldValue(rawParsed.timeSpan) ||
      (nestedSummary
        ? normalizeTextFieldValue(nestedSummary.time_span) ||
          normalizeTextFieldValue(nestedSummary.timeSpan)
        : '');

    return {
      ok: true,
      rawPreview: '',
      data: {
        title: titleText,
        overview: overviewText,
        timeSpan: timeSpanText,
        summary: bodyText,
        tags: cleanTags,
        characters,
        quests,
        factions,
        no_new_facts: false,
        parseMode: 'json',
      },
    };
  }

  // 非 JSON 响应：尝试纯文本纪要兜底
  let plain = cleanedWithoutThink;

  // 若整体被单个代码块包裹（或因 max_tokens 截断缺少闭合围栏），剥离外层围栏
  const wholeFence = plain.match(/^```(?:[a-z0-9_-]*)\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (wholeFence && wholeFence[1].trim()) {
    plain = wholeFence[1].trim();
  } else {
    const unclosedFence = plain.match(/^```(?:json[a-z0-9_-]*)?\s*\r?\n([\s\S]+)$/i);
    if (unclosedFence && unclosedFence[1].trim()) {
      plain = unclosedFence[1].trim();
    }
  }

  // 严禁将损坏或截断的 JSON 语法原文直接塞进纪要正文框
  if (
    /^\s*\{[\s\S]*?"(?:summary|overview|time_span|timeSpan|content|text|body|title|heading|no_new_facts|tags|characters|quests|factions)"\s*:/i.test(plain) ||
    /^\s*[\[{][\s\S]*[\]}]\s*$/.test(plain)
  ) {
    return { ok: false, reason: 'invalid_json', rawPreview: '' };
  }

  if (/^(?:null|undefined|none|n\/a|无|无新剧情|无新增事实|空)$/i.test(plain.trim())) {
    return { ok: false, reason: 'empty_summary_output', rawPreview: '' };
  }

  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmptyIdx === -1) {
    return { ok: false, reason: 'empty_summary_output', rawPreview: '' };
  }

  const firstLine = lines[firstNonEmptyIdx].trim();
  const restLines = lines.slice(firstNonEmptyIdx + 1);
  const restText = restLines.join('\n').trim();

  let plainTitle = '';
  let plainBody = plain.trim();

  const mdHeadingMatch = firstLine.match(/^#{1,6}\s+(.+)$/);
  const labeledTitleMatch = firstLine.match(/^(?:纪要)?标题\s*[:：]\s*(.+)$/);
  if ((mdHeadingMatch || labeledTitleMatch) && restText) {
    plainTitle = (mdHeadingMatch ? mdHeadingMatch[1] : labeledTitleMatch?.[1] || '').trim();
    plainBody = restText
      .replace(/^(?:纪要)?(?:正文|摘要|内容|纪要)\s*[:：]\s*/i, '')
      .trim();
  } else {
    plainBody = plainBody
      .replace(/^(?:纪要)?(?:正文|摘要|内容|纪要)\s*[:：]\s*/i, '')
      .trim();
  }

  if (!plainBody || !/[\p{L}\p{N}]/u.test(plainBody)) {
    return { ok: false, reason: 'empty_summary_output', rawPreview: '' };
  }

  return {
    ok: true,
    rawPreview: '',
    data: {
      title: plainTitle,
      summary: plainBody,
      tags: [],
      characters: [],
      quests: [],
      factions: [],
      no_new_facts: false,
      parseMode: 'plain_text',
    },
  };
}

const ALLOWED_FINISH_REASONS = new Set([
  'stop',
  'length',
  'max_tokens',
  'content_filter',
  'tool_calls',
  'function_call',
  'end_turn',
  'stop_sequence',
  'refusal',
  'pause_turn',
  'STOP',
  'MAX_TOKENS',
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'MALFORMED_FUNCTION_CALL',
  'LANGUAGE',
  'OTHER',
  'FINISH_REASON_UNSPECIFIED',
  'BLOCK_REASON_UNSPECIFIED',
  'IMAGE_SAFETY',
]);

/**
 * 白名单归一化 finishReason / stop_reason（未识别或不可信字符串统一映射为 'unknown' v1.6.1 §2.5）
 * @param {any} raw
 * @returns {string | null}
 */
export function sanitizeFinishReason(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  const clean = String(raw).trim();
  if (!clean) {
    return null;
  }
  return ALLOWED_FINISH_REASONS.has(clean) ? clean : 'unknown';
}

/**
 * 从各协议响应 JSON 对象中统一提取文本与白名单清洗后的 finishReason
 * 兼容 OpenAI Chat Completions、Gemini / Vertex Native、Anthropic Claude Messages 以及酒馆主 API 归一化响应。
 *
 * @param {'openai' | 'gemini' | 'claude' | 'anthropic' | 'vertex' | 'auto'} protocol
 * @param {any} body
 * @returns {{ text: string; finishReason: string | null; safetyBlocked: boolean }}
 */
export function extractTextAndFinishReason(protocol, body) {
  if (!body || typeof body !== 'object') {
    return { text: '', finishReason: null, safetyBlocked: false };
  }

  const isGeminiLike =
    protocol === 'gemini' ||
    protocol === 'vertex' ||
    Array.isArray(body.candidates) ||
    Boolean(body.promptFeedback);

  // 1. Gemini / Vertex 原生响应结构
  if (isGeminiLike) {
    const blockReason = body?.promptFeedback?.blockReason;
    const candidate = Array.isArray(body?.candidates) ? body.candidates[0] : null;
    const rawReason = candidate?.finishReason ?? blockReason ?? null;
    const finishReason = sanitizeFinishReason(rawReason);

    const parts = candidate?.content?.parts;
    const text = Array.isArray(parts)
      ? parts
          .filter((p) => p && p.thought !== true && typeof p.text === 'string')
          .map((p) => p.text)
          .join('')
      : '';

    const safetyBlocked = Boolean(
      blockReason ||
        finishReason === 'SAFETY' ||
        finishReason === 'PROHIBITED_CONTENT' ||
        finishReason === 'BLOCKLIST',
    );
    return { text, finishReason, safetyBlocked };
  }

  // 2. Anthropic (Claude) 原生 Messages 响应结构
  if (
    protocol === 'claude' ||
    protocol === 'anthropic' ||
    (Array.isArray(body.content) && !Array.isArray(body.choices))
  ) {
    const finishReason = sanitizeFinishReason(body?.stop_reason);
    const text = Array.isArray(body?.content)
      ? body.content
          .filter((block) => block && (block.type === 'text' || (!block.type && typeof block.text === 'string')))
          .map((block) => (typeof block.text === 'string' ? block.text : ''))
          .join('')
      : typeof body?.completion === 'string'
        ? body.completion
        : '';

    return {
      text,
      finishReason,
      safetyBlocked: finishReason === 'refusal',
    };
  }

  // 3. OpenAI 兼容响应结构（以及 TauriTavern / SillyTavern 主 API 归一化结构）
  const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
  const finishReason = sanitizeFinishReason(choice?.finish_reason ?? body?.stop_reason ?? null);

  const msgContent = choice?.message?.content ?? choice?.text ?? body?.response ?? '';
  const text =
    typeof msgContent === 'string'
      ? msgContent
      : Array.isArray(msgContent)
        ? msgContent
            .filter((part) => part && part.type !== 'thinking' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('')
        : '';

  return {
    text,
    finishReason,
    safetyBlocked: finishReason === 'content_filter',
  };
}

/**
 * 高频实时状态表独立 Flash 响应解析器（v2.0 Batch 2 §2.1）：
 * 仅接受含有效 5 区块结构（timeAndPlace / protagonist / keyItems / activeQuests / situationFocus）的 JSON 对象；
 * 解析失败时返回 { ok: false }，由调用方保留上一份有效快照，绝不覆盖清空现态。
 *
 * @param {string} rawText
 * @returns {(
 *   | {
 *       ok: true;
 *       data: {
 *         timeAndPlace: { currentDateTime: string; timeElapsed: string; region: string; scene: string };
 *         protagonist: { nameAndRole: string; age: string; condition: string; recentStatus: string };
 *         keyItems: Array<Record<string, any>>;
 *         activeQuests: Array<Record<string, any>>;
 *         situationFocus: string;
 *         factEvents: Array<Record<string, any>>;
 *       };
 *     }
 *   | { ok: false; reason: 'empty_response' | 'invalid_json' | 'invalid_live_state_shape' }
 * )}
 */
export function extractLiveStatePayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, reason: 'empty_response' };
  }
  const cleanedWithoutThink = stripThinkingBlocks(rawText);
  if (!cleanedWithoutThink) {
    return { ok: false, reason: 'empty_response' };
  }

  let candidateText = cleanedWithoutThink;
  const fenceMatch = cleanedWithoutThink.match(/```(?:json[a-z0-9_-]*)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    candidateText = fenceMatch[1].trim();
  }

  let parsed = tryParseJsonObjectFromText(candidateText);
  if (!parsed && candidateText !== cleanedWithoutThink) {
    parsed = tryParseJsonObjectFromText(cleanedWithoutThink);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_json' };
  }

  const hasAnyBlock =
    (parsed.timeAndPlace && typeof parsed.timeAndPlace === 'object') ||
    (parsed.time_and_place && typeof parsed.time_and_place === 'object') ||
    (parsed.protagonist && typeof parsed.protagonist === 'object') ||
    Array.isArray(parsed.keyItems) ||
    Array.isArray(parsed.key_items) ||
    Array.isArray(parsed.activeQuests) ||
    Array.isArray(parsed.active_quests) ||
    typeof parsed.situationFocus === 'string' ||
    typeof parsed.situation_focus === 'string';

  if (!hasAnyBlock) {
    return { ok: false, reason: 'invalid_live_state_shape' };
  }

  const tpRaw =
    (parsed.timeAndPlace && typeof parsed.timeAndPlace === 'object' ? parsed.timeAndPlace : null) ||
    (parsed.time_and_place && typeof parsed.time_and_place === 'object' ? parsed.time_and_place : null) ||
    {};
  const proRaw =
    (parsed.protagonist && typeof parsed.protagonist === 'object' ? parsed.protagonist : null) || {};

  const itemsRaw = Array.isArray(parsed.keyItems)
    ? parsed.keyItems
    : Array.isArray(parsed.key_items)
      ? parsed.key_items
      : [];
  const questsRaw = Array.isArray(parsed.activeQuests)
    ? parsed.activeQuests
    : Array.isArray(parsed.active_quests)
      ? parsed.active_quests
      : [];
  const eventsRaw = Array.isArray(parsed.factEvents)
    ? parsed.factEvents
    : Array.isArray(parsed.fact_events)
      ? parsed.fact_events
      : [];

  const arRaw =
    (parsed.archiveRecord && typeof parsed.archiveRecord === 'object' && !Array.isArray(parsed.archiveRecord)
      ? parsed.archiveRecord
      : null) ||
    (parsed.archive_record && typeof parsed.archive_record === 'object' && !Array.isArray(parsed.archive_record)
      ? parsed.archive_record
      : null);

  return {
    ok: true,
    data: {
      timeAndPlace: {
        currentDateTime: normalizeTextFieldValue(tpRaw.currentDateTime ?? tpRaw.current_date_time ?? tpRaw.dateTime ?? ''),
        timeElapsed: normalizeTextFieldValue(tpRaw.timeElapsed ?? tpRaw.time_elapsed ?? ''),
        region: normalizeTextFieldValue(tpRaw.region ?? tpRaw.area ?? ''),
        scene: normalizeTextFieldValue(tpRaw.scene ?? tpRaw.location ?? ''),
      },
      protagonist: {
        nameAndRole: normalizeTextFieldValue(proRaw.nameAndRole ?? proRaw.name_and_role ?? proRaw.name ?? ''),
        age: normalizeTextFieldValue(proRaw.age ?? ''),
        condition: normalizeTextFieldValue(proRaw.condition ?? proRaw.status ?? ''),
        recentStatus: normalizeTextFieldValue(proRaw.recentStatus ?? proRaw.recent_status ?? ''),
      },
      keyItems: itemsRaw
        .filter((/** @type {any} */ it) => it && typeof it === 'object' && !Array.isArray(it))
        .slice(0, 20),
      activeQuests: questsRaw
        .filter((/** @type {any} */ q) => q && typeof q === 'object' && !Array.isArray(q))
        .slice(0, 20),
      situationFocus: normalizeTextFieldValue(
        parsed.situationFocus ?? parsed.situation_focus ?? '',
      ),
      factEvents: eventsRaw
        .filter((/** @type {any} */ e) => e && typeof e === 'object' && !Array.isArray(e))
        .slice(0, 20),
      archiveRecord: arRaw
        ? {
            timeSpan: normalizeTextFieldValue(arRaw.timeSpan ?? arRaw.time_span ?? ''),
            summary: normalizeTextFieldValue(arRaw.summary ?? arRaw.brief ?? arRaw.content ?? ''),
            keyDialogue: normalizeTextFieldValue(
              arRaw.keyDialogue ?? arRaw.key_dialogue ?? arRaw.dialogue ?? '',
            ),
          }
        : null,
    },
  };
}
