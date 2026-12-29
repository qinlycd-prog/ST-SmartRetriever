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
 * 脱敏文本辅助（仅用于显式受控脱敏场景；常规诊断日志严禁拼接未受信任的模型原始返回文本 P1-05）
 * @param {any} rawInput
 * @param {number} [maxChars]
 * @returns {string}
 */
export function buildSanitizedRawPreview(rawInput, maxChars = RAW_PREVIEW_MAX_CHARS) {
  if (rawInput === null || rawInput === undefined) return '';
  let text = '';
  try {
    text = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  } catch {
    return '';
  }
  if (!text) return '';

  const scrubbed = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/"private_key"\s*:\s*"[^"]*"/gi, '"private_key":"[REDACTED]"')
    .replace(/\s+/g, ' ')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(AIza[0-9A-Za-z_-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(ya29\.[0-9A-Za-z._-]{10,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+[A-Za-z0-9._-]{8,})\b/gi, 'Bearer [REDACTED]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .trim();

  if (!scrubbed) return '';
  const chars = Array.from(scrubbed);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}...` : scrubbed;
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
