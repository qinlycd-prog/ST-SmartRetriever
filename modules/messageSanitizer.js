// @ts-check
/**
 * ST-SmartRetriever v2.0.10 跨预设零维护消息清洗管线 (messageSanitizer.js)
 *
 * 三道防线（统一作用于所有送往辅助 AI 的 chat[i].mes）：
 * 1. 自动复用宿主 SillyTavern 当前启用的 AI_OUTPUT + promptOnly 正则规则（换预设零维护）
 * 2. 内置通用非正文标签块与末尾裸露预设任务/存档 Log 块剥离
 * 3. 可选用户自定义兜底正则（异常正则安全静默降级，绝不崩溃）
 */

const BUILTIN_BLOCK_TAG_NAMES = [
  'think',
  'thinking',
  'cot',
  'konatan_planning~?',
  'options',
  'tucao',
  'advice',
  'current_event',
  'progress',
  'IzumiEdit',
  'details',
  'htmlcontent',
  'disclaimer',
  'danmu',
];

const BUILTIN_PAIRED_TAG_PATTERNS = BUILTIN_BLOCK_TAG_NAMES.map(
  (tag) => new RegExp(`<(${tag})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`, 'gi'),
);

const BUILTIN_UNCLOSED_TRAILING_PATTERNS = [
  /<think(?:\s[^>]*)?>[\s\S]*$/gi,
  /<thinking(?:\s[^>]*)?>[\s\S]*$/gi,
  /<konatan_planning~?(?:\s[^>]*)?>[\s\S]*$/gi,
  /<details(?:\s[^>]*)?>[\s\S]*$/gi,
];

const TRAILING_META_HEADER_RE =
  /^\s*(?:当前主线任务|当前支线事件|最新使用支线事件编号|当前任务|支线事件列表)\s*[:：]?|^\s*PG\.\d+\b/i;

const TRAILING_META_CONT_RE =
  /^\s*(?:$|[-–—=*_#]{3,}|(?:当前主线任务|当前支线事件|最新使用支线事件编号|当前任务|支线事件列表|任务描述|任务性质|任务时限|当前进度|时间跨度|简要概括|重要对话)\s*[:：]?|(?:MQ|SQ|PG|AR|AM)[._-][0-9IVXLCDMⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]+|(?:[•·*-]\s*)?(?:MQ|SQ|PG)[._-])/i;

/**
 * 静态拦截高危嵌套量词正则（如 `(a+)+` / `(.+)*`），防止灾难性回溯 ReDoS
 * @param {string} pattern
 * @returns {boolean}
 */
function hasCatastrophicNestedQuantifier(pattern) {
  return /\([^()]*[+*][^()]*\)\s*[+*]|\([^()]*\{\d+,\d*\}[^()]*\)\s*(?:[+*]|\{\d+,)/.test(pattern);
}

/**
 * 解析正则字符串（支持 `/pattern/flags` 与纯模式字符串），非法或高危回溯正则返回 null 绝不抛出
 * @param {string} raw
 * @param {string} [defaultFlags]
 * @returns {RegExp | null}
 */
export function compileSafeRegex(raw, defaultFlags = 'gi') {
  const s = String(raw || '').trim();
  if (!s || s.length > 500) return null;
  try {
    if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
      const lastSlash = s.lastIndexOf('/');
      const body = s.slice(1, lastSlash);
      if (hasCatastrophicNestedQuantifier(body)) return null;
      const flagsRaw = s.slice(lastSlash + 1);
      const flags = flagsRaw.replace(/[^gimsuy]/g, '') || 'g';
      return new RegExp(body, flags);
    }
    if (hasCatastrophicNestedQuantifier(s)) return null;
    return new RegExp(s, defaultFlags);
  } catch {
    return null;
  }
}

/**
 * 读取宿主 SillyTavern 启用的 AI_OUTPUT + promptOnly 正则规则并安全应用
 * @param {string} text
 * @param {any} ctx
 * @returns {string}
 */
function applyHostPromptOnlyRegexes(text, ctx) {
  const scripts =
    (Array.isArray(ctx?.extensionSettings?.regex) && ctx.extensionSettings.regex) ||
    (Array.isArray(ctx?.regex) && ctx.regex) ||
    [];
  if (scripts.length === 0) return text;

  let out = text;
  for (const script of scripts) {
    if (!script || typeof script !== 'object') continue;
    if (script.disabled === true) continue;
    // SillyTavern regex_placement.AI_OUTPUT === 2
    const placement = Array.isArray(script.placement) ? script.placement : [];
    if (placement.length > 0 && !placement.includes(2)) continue;

    const isPromptOnly = script.promptOnly === true;
    const isHideNonBody =
      script.markdownOnly !== true &&
      typeof script.replaceString === 'string' &&
      script.replaceString.trim() === '' &&
      typeof script.findRegex === 'string' &&
      /<[a-zA-Z_~-]+/.test(script.findRegex);
    if (!isPromptOnly && !isHideNonBody) continue;

    const re = compileSafeRegex(script.findRegex, 'gi');
    if (!re) continue;
    const replacement = typeof script.replaceString === 'string' ? script.replaceString : '';
    try {
      out = out.replace(re, replacement);
    } catch {
      // 宿主正则异常时静默跳过，绝不阻塞
    }
  }
  return out;
}

/**
 * 剥离消息末尾裸露的外部预设任务与存档 Log 块（例如 `当前主线任务:`、`当前支线事件:`、`PG.6` 等）
 * @param {string} text
 * @returns {string}
 */
function stripTrailingMetaBlocks(text) {
  const lines = text.split(/\r?\n/);
  let cutIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!TRAILING_META_HEADER_RE.test(lines[i])) continue;
    // 确认从该行到末尾（或到连续元信息结束）均属于元信息块，避免误伤正文中偶发台词
    let allMetaToEnd = true;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!TRAILING_META_CONT_RE.test(lines[j])) {
        allMetaToEnd = false;
        break;
      }
    }
    if (allMetaToEnd) {
      cutIndex = i;
      break;
    }
  }
  if (cutIndex >= 0) {
    return lines.slice(0, cutIndex).join('\n').trim();
  }
  return text;
}

/**
 * 应用用户可选自定义兜底正则（多行，每行一条；非法正则静默跳过）
 * @param {string} text
 * @param {string} customRegexText
 * @returns {string}
 */
function applyCustomSanitizeRegexes(text, customRegexText) {
  const raw = String(customRegexText || '').trim();
  if (!raw) return text;
  let out = text;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  for (const line of lines.slice(0, 20)) {
    const re = compileSafeRegex(line, 'gi');
    if (!re) continue;
    try {
      out = out.replace(re, '');
    } catch {
      // 静默降级
    }
  }
  return out;
}

/**
 * 统一跨预设消息清洗入口（三道防线 + 空白安全回退）
 * @param {string} rawText
 * @param {{ ctx?: any; customRegexText?: string; isAssistant?: boolean }} [options]
 * @returns {string}
 */
export function sanitizeMessageForAuxiliary(rawText, options = {}) {
  if (typeof rawText !== 'string') return '';
  const original = rawText.trim();
  if (!original) return '';

  let out = rawText;

  // 防线 1：自动复用宿主启用的 AI_OUTPUT + promptOnly 正则
  if (options.isAssistant !== false && options.ctx) {
    out = applyHostPromptOnlyRegexes(out, options.ctx);
  }

  // 防线 2：内置通用非正文标签块、HTML 注释与末尾裸露任务/Log 块剥离
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  for (const re of BUILTIN_PAIRED_TAG_PATTERNS) {
    out = out.replace(re, '');
  }
  for (const re of BUILTIN_UNCLOSED_TRAILING_PATTERNS) {
    out = out.replace(re, '');
  }
  out = stripTrailingMetaBlocks(out);

  // 防线 3：可选自定义兜底正则
  if (options.customRegexText) {
    out = applyCustomSanitizeRegexes(out, options.customRegexText);
  }

  out = out.replace(/\n{3,}/g, '\n\n').trim();

  // 安全回退：若清洗后意外为空白，则回退为仅剥离 HTML/XML 标签后的纯文本或原文有效片段
  if (!out) {
    const tagStripped = original
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return tagStripped || original;
  }
  return out;
}
