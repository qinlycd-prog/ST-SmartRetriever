// @ts-check
/**
 * ST-SmartRetriever v1.3 宽容 JSON 提取器与脱敏响应诊断工具 (parser.js)
 *
 * 严格遵循 v1.3 §5.2 与 §5.3：
 * 1. 剥离可能前置的 <think>...</think> 思考块与 Markdown ```json ... ``` 代码块围栏
 * 2. 先直接 JSON.parse()；失败后截取首尾花括号 `{ ... }` 再次尝试 JSON.parse()
 * 3. 容错标准化：summary 转为字符串并截断至最多 400 字；top_ids 非数组时容错为空数组 []
 * 4. 提取各协议 finishReason 与前 120 字符脱敏 rawPreview（自动掩码疑似密钥串）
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
 * 生成最多前 120 字符的脱敏原始响应摘要（用于 empty_response / invalid_json 排障，严防泄露意外回显的密钥）
 * @param {any} rawInput
 * @param {number} [maxChars]
 * @returns {string}
 */
export function buildSanitizedRawPreview(rawInput, maxChars = RAW_PREVIEW_MAX_CHARS) {
  if (rawInput === null || rawInput === undefined) return '';
  const text = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  if (!text) return '';

  // 折叠空白并掩码任何形似 API Key / Bearer Token 的片段
  const scrubbed = text
    .replace(/\s+/g, ' ')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(AIza[0-9A-Za-z_-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(Bearer\s+[A-Za-z0-9._-]{10,})\b/gi, 'Bearer [REDACTED]')
    .trim();

  if (!scrubbed) return '';
  const chars = Array.from(scrubbed);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}...` : scrubbed;
}

/**
 * 宽容 JSON 提取器 (§5.2 extractJsonPayload)
 *
 * @param {string} rawText
 * @returns {(
 *   | { ok: true; data: { summary: string; top_ids: any[]; rawSummaryTruncated: boolean }; rawPreview: string }
 *   | { ok: false; reason: 'empty_response' | 'invalid_json'; rawPreview: string }
 * )}
 */
export function extractJsonPayload(rawText) {
  const rawPreview = buildSanitizedRawPreview(rawText);
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, reason: 'empty_response', rawPreview };
  }

  // 1. 去除首尾空白，并剥离推理模型可能前置输出的闭合 <think> / <thinking> 思考块
  let cleaned = rawText
    .trim()
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();

  if (!cleaned) {
    return { ok: false, reason: 'empty_response', rawPreview };
  }

  // 2. 若包含 Markdown 代码块围栏（```json ... ``` 或 ``` ... ```），优先提取围栏内部内容
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    cleaned = fenceMatch[1].trim();
  }

  // 3. 尝试直接 JSON.parse()；若失败，定位第一个 `{` 与最后一个 `}` 之间的子串再次解析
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
        return { ok: false, reason: 'invalid_json', rawPreview };
      }
    } else {
      return { ok: false, reason: 'invalid_json', rawPreview };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_json', rawPreview };
  }

  // 4. 校验与容错归一化必要字段：
  //    - summary：转为字符串，超过 400 字自动截断至 400 字
  //    - top_ids：非数组时容错为空数组 []
  const rawSummary =
    typeof parsed.summary === 'string'
      ? parsed.summary.trim()
      : parsed.summary !== null && parsed.summary !== undefined
        ? String(parsed.summary).trim()
        : '';

  const summaryChars = Array.from(rawSummary);
  const rawSummaryTruncated = summaryChars.length > MAX_SUMMARY_CHARS;
  const normalizedSummary = rawSummaryTruncated
    ? summaryChars.slice(0, MAX_SUMMARY_CHARS).join('')
    : rawSummary;

  const normalizedTopIds = Array.isArray(parsed.top_ids) ? parsed.top_ids : [];

  return {
    ok: true,
    rawPreview,
    data: {
      summary: normalizedSummary,
      top_ids: normalizedTopIds,
      rawSummaryTruncated,
    },
  };
}

/**
 * 从各协议响应 JSON 对象中统一提取文本与 finishReason (§5.3)
 * 兼容 OpenAI Chat Completions、Gemini Native、Anthropic Messages 以及酒馆主 API 归一化响应。
 *
 * @param {'openai' | 'gemini' | 'anthropic' | 'auto'} protocol
 * @param {any} body
 * @returns {{ text: string; finishReason: string | null; safetyBlocked: boolean }}
 */
export function extractTextAndFinishReason(protocol, body) {
  if (!body || typeof body !== 'object') {
    return { text: '', finishReason: null, safetyBlocked: false };
  }

  // 1. Gemini 原生响应结构（或酒馆 Makersuite 透传结构）
  if (protocol === 'gemini' || Array.isArray(body.candidates) || body.promptFeedback) {
    const blockReason = body?.promptFeedback?.blockReason;
    const candidate = Array.isArray(body?.candidates) ? body.candidates[0] : null;
    const finishReason = candidate?.finishReason
      ? String(candidate.finishReason)
      : blockReason
        ? String(blockReason)
        : null;

    const parts = candidate?.content?.parts;
    // 排除 Gemini 2.5 thinking part (part.thought === true)，仅拼接正文输出 part
    const text = Array.isArray(parts)
      ? parts
          .filter((p) => p && p.thought !== true && typeof p.text === 'string')
          .map((p) => p.text)
          .join('')
      : '';

    const safetyBlocked = Boolean(
      blockReason || finishReason === 'SAFETY' || finishReason === 'PROHIBITED_CONTENT' || finishReason === 'BLOCKLIST',
    );
    return { text, finishReason, safetyBlocked };
  }

  // 2. Anthropic (Claude) 原生 Messages 响应结构
  if (protocol === 'anthropic' || (Array.isArray(body.content) && !Array.isArray(body.choices))) {
    const finishReason = body?.stop_reason ? String(body.stop_reason) : null;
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
  const finishReason = choice?.finish_reason
    ? String(choice.finish_reason)
    : body?.stop_reason
      ? String(body.stop_reason)
      : null;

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
