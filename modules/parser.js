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
export function extractJsonPayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, reason: 'empty_response', rawPreview: '' };
  }

  let cleaned = rawText
    .trim()
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();

  if (!cleaned) {
    return { ok: false, reason: 'empty_response', rawPreview: '' };
  }

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    cleaned = fenceMatch[1].trim();
  }

  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const candidateSlice = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        parsed = JSON.parse(candidateSlice);
      } catch {
        return { ok: false, reason: 'invalid_json', rawPreview: '' };
      }
    } else {
      return { ok: false, reason: 'invalid_json', rawPreview: '' };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_json', rawPreview: '' };
  }

  // 如实保留原始摘要（不截断）与精确 Unicode 码点长度
  const rawSummary =
    typeof parsed.summary === 'string'
      ? parsed.summary.trim()
      : parsed.summary !== null && parsed.summary !== undefined
        ? String(parsed.summary).trim()
        : '';
  const summaryCharLength = Array.from(rawSummary).length;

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
      ...(typeof parsed.title === 'string' ? { title: parsed.title.trim() } : {}),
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
