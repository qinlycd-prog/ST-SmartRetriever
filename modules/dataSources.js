// @ts-check
/**
 * ST-SmartRetriever v1.5.1 双模数据源层 (dataSources.js)
 * 支持现有世界书（Lorebook）与独立 Markdown/TXT 文档同时启用并汇总，输出不可变 StandardEntry[]。
 *
 * v1.5.1 安全与稳定性加固：
 * 1. P0-01：严格对齐 SillyTavern 1.20.1（character/tag/persona + excluded/required/oneOf）与
 *    TauriTavern v2.5.1（文件名去扩展名 + 原始标签 ID，角色与标签分开独立判断），未知/无法核实一律 fail-closed
 * 2. P0-04：文件与粘贴共用导入前校验（拒绝服务账号 JSON、PEM 私钥、二进制、过大或纯空白内容），
 *    且导言/无标题段落均采用中性临时编号，绝不泄露原始文件名
 * 3. P1-04：严格校验持久化 Markdown 文档的 docId、version、chunkCount 与块完整性，不符即整轮 source_unavailable
 * 4. P1-05：世界书词条无标题/无关键词时使用中性临时编号兜底，绝不带书名或 UID
 * 5. P2-12：将 AbortSignal 纳入世界书与文档异步读取外层竞争，停止生成时立即释放等待
 */

import {
  getConfig,
  hashStringFNV1a,
  isBookConstantPassthroughEnabled,
  mutateConfig,
  normalizeMarkdownDocMeta,
  resolveEffectiveWorldbooks,
} from './config.js';
import {
  getActiveDocumentScopeContext,
  getActiveFilterIdentities,
  getHostAccountScope,
  inspectHostWorldbookBindings,
  readHostLorebook,
} from './hostAdapter.js';
import {
  bumpDataVersion,
  deleteMarkdownDocumentRaw,
  loadMarkdownDocument,
  runSerialDocTask,
  writeMarkdownDocumentRaw,
} from './storage.js';
import { estimateTokensConservative } from './promptBuilder.js';
import { countUnicodeChars } from './strategies/baseStrategy.js';
import {
  isDedicatedMemoryBook,
  loadActiveMemoryForRetrieval,
} from './memoryManager.js';

export const MAX_MARKDOWN_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MiB

/** @type {ReadonlyArray<{ key: string; title: string; content: string; tags: string[] }>} */
const STAGE1_MOCK_RAW_ENTRIES = Object.freeze([
  {
    key: 'lb:mock_world:101',
    title: '白银议会与宵禁法令',
    content:
      '自凛冬历 314 年起，王都内城区由白银议会接管夜间防务。每晚钟楼敲响十下后实施宵禁，未持议会通行徽章者将被巡夜狮鹫卫队拘留审查。',
    tags: ['白银议会', '宵禁', '王都', '狮鹫卫队'],
  },
  {
    key: 'lb:mock_world:102',
    title: '星辉怀表的契约代价',
    content:
      '主角随身携带的星辉怀表每次拨回指针最多可逆转十二秒局势，但每次发动都会在手腕留下银色霜纹，连续使用三次将引发短暂失温与听觉剥夺。',
    tags: ['星辉怀表', '契约', '霜纹'],
  },
  {
    key: 'md:mock_doc:0',
    title: '旧港地下黑市“雾灯巷”',
    content:
      '位于旧港区排水渠下方的隐秘交易街区，入口设在“独眼海鸥”酒馆酒窖第三排橡木桶后。通行暗语为向酒保点一杯“不加冰的北风麦酒”。',
    tags: ['雾灯巷', '黑市', '独眼海鸥', '暗语'],
  },
  {
    key: 'md:mock_doc:1',
    title: '角色关系：炼金术士伊芙琳',
    content:
      '伊芙琳曾任皇家炼金学院导师，因私自研究灰烬结晶被除名，现居雾灯巷深处工坊。她对白银议会怀有戒心，但愿意为持有旧学院铜币的访客提供药剂支援。',
    tags: ['伊芙琳', '炼金术士', '灰烬结晶'],
  },
]);

/**
 * 支持 AbortSignal 的异步延迟工具
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function abortableDelay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  if (!ms || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 将不支持原生 AbortSignal 的宿主异步读取包裹为可立即中止的 Promise（P2-12）
 * 迟到的原 Promise 解决或拒绝会被静默吸收，不会产生未捕获异常。
 *
 * @template T
 * @param {Promise<T>} targetPromise
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
export function raceWithAbortSignal(targetPromise, signal) {
  if (!signal) {
    return targetPromise;
  }
  if (signal.aborted) {
    targetPromise.catch(() => {});
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    targetPromise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * 格式化本轮临时短 ID（如 E001, E002）
 * @param {number} index 0-based
 * @returns {string}
 */
export function formatShortEntryId(index) {
  return `E${String(index + 1).padStart(3, '0')}`;
}

/**
 * 共享文档导入前安全校验（覆盖文件上传与文本粘贴 P0-04）：
 * - 拒绝纯空白内容、超大内容、二进制/NUL 内容
 * - 强制拒绝服务账号 JSON 结构与 PEM 私钥块（无视扩展名与 MIME）
 *
 * @param {string} rawText
 * @param {{ sizeBytes?: number }} [meta]
 * @returns {{ ok: true } | { ok: false; reason: string; userMessage: string }}
 */
export function validateMarkdownDocImportInput(rawText, meta = {}) {
  if (typeof meta.sizeBytes === 'number' && meta.sizeBytes > MAX_MARKDOWN_IMPORT_BYTES) {
    return {
      ok: false,
      reason: 'file_too_large',
      userMessage: '文档大小超过 5 MB 限制，请拆分后再导入。',
    };
  }
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      reason: 'empty_document',
      userMessage: '文档内容无效或为空。',
    };
  }
  const byteLen =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(rawText).byteLength
      : rawText.length * 2;
  if (byteLen > MAX_MARKDOWN_IMPORT_BYTES) {
    return {
      ok: false,
      reason: 'file_too_large',
      userMessage: '文档大小超过 5 MB 限制，请拆分后再导入。',
    };
  }

  // 1. 二进制内容检测：包含 NUL 字节或异常比例不可打印控制字符
  if (rawText.includes('\u0000')) {
    return {
      ok: false,
      reason: 'binary_content_rejected',
      userMessage: '检测到二进制文件内容，文档入口仅接受纯文本设定文件。',
    };
  }
  const sampleLen = Math.min(rawText.length, 4096);
  let ctrlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = rawText.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      ctrlCount += 1;
    }
  }
  if (sampleLen > 0 && ctrlCount / sampleLen > 0.08) {
    return {
      ok: false,
      reason: 'binary_content_rejected',
      userMessage: '检测到非纯文本/二进制内容，已拒绝导入。',
    };
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: 'empty_document',
      userMessage: '文档内容为空，未导入。',
    };
  }

  // 2. PEM 私钥块强制拒绝
  if (/-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/i.test(trimmed)) {
    return {
      ok: false,
      reason: 'credential_content_rejected',
      userMessage: '检测到私钥凭证内容，已拒绝导入设定文档库（请移步 Vertex AI 凭证入口）。',
    };
  }

  // 3. 服务账号 JSON 结构强制拒绝（先做精确 JSON 解析，再做容错特征兜底）
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const isServiceAccount =
          parsed.type === 'service_account' ||
          (typeof parsed.private_key === 'string' &&
            (typeof parsed.client_email === 'string' ||
              typeof parsed.project_id === 'string' ||
              typeof parsed.private_key_id === 'string'));
        if (isServiceAccount) {
          return {
            ok: false,
            reason: 'credential_content_rejected',
            userMessage: '检测到 Google 服务账号凭证 JSON，已拒绝导入设定文档库（请改从 Vertex AI 凭证入口导入）。',
          };
        }
      }
    } catch {
      // 非完整 JSON 时继续检查下方凭证特征模式
    }
  }

  const hasSaType = /"type"\s*:\s*"service_account"/i.test(trimmed);
  const hasSaFields =
    /"private_key"\s*:/i.test(trimmed) &&
    (/"client_email"\s*:/i.test(trimmed) || /"project_id"\s*:/i.test(trimmed));
  if (hasSaType && (hasSaFields || /"client_email"\s*:/i.test(trimmed) || /"private_key"\s*:/i.test(trimmed))) {
    return {
      ok: false,
      reason: 'credential_content_rejected',
      userMessage: '检测到服务账号 JSON 凭证特征，已拒绝导入设定文档库。',
    };
  }
  if (hasSaFields) {
    return {
      ok: false,
      reason: 'credential_content_rejected',
      userMessage: '检测到服务账号私钥字段特征，已拒绝导入设定文档库。',
    };
  }

  return { ok: true };
}

/**
 * 拆分 Markdown / TXT 文档（导入期预拆分）
 * - 按二级/三级标题 (`## ` / `### `) 拆分
 * - 忽略代码围栏 (``` 或 ~~~) 内的伪标题
 * - 首个标题前的正文单独保留为一条，使用中性标题（绝不包含原始文件名 P0-04）
 * - 无标题纯文本整篇作为一条，使用中性标题（绝不包含原始文件名 P0-04）
 * - 重名标题按位置追加序号区分
 *
 * @param {string} _docName 仅保留签名兼容，绝不写入任何词条标题
 * @param {string} rawText
 * @returns {Array<{ title: string; content: string }>}
 */
export function splitMarkdownContent(_docName, rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return [];
  }

  const lines = normalized.split('\n');

  /** @type {Array<{ rawTitle: string; bodyLines: string[] }>} */
  const rawSections = [];
  /** @type {string[]} */
  let currentLines = [];
  let currentTitle = '';
  let activeFence = ''; // '`' | '~' 对应围栏长度

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      if (!activeFence) {
        activeFence = `${fenceChar}:${fenceLen}`;
      } else {
        const [openChar, openLenStr] = activeFence.split(':');
        if (fenceChar === openChar && fenceLen >= Number(openLenStr)) {
          activeFence = '';
        }
      }
      currentLines.push(line);
      continue;
    }

    if (!activeFence) {
      const headingMatch = line.match(/^(#{2,3})\s+(.+?)\s*$/);
      if (headingMatch) {
        const prevText = currentLines.join('\n').trim();
        if (currentTitle || prevText) {
          rawSections.push({
            rawTitle: currentTitle || '导言',
            bodyLines: [...currentLines],
          });
        }
        currentTitle = headingMatch[2].trim();
        currentLines = [];
        continue;
      }
    }

    currentLines.push(line);
  }

  const tailText = currentLines.join('\n').trim();
  if (currentTitle || tailText) {
    rawSections.push({
      rawTitle: currentTitle || '片段 1',
      bodyLines: currentLines,
    });
  }

  /** @type {Map<string, number>} */
  const titleTotals = new Map();
  for (const sec of rawSections) {
    const body = sec.bodyLines.join('\n').trim();
    if (!body) continue;
    titleTotals.set(sec.rawTitle, (titleTotals.get(sec.rawTitle) || 0) + 1);
  }

  /** @type {Map<string, number>} */
  const titleSeen = new Map();
  /** @type {Array<{ title: string; content: string }>} */
  const chunks = [];

  for (const sec of rawSections) {
    const body = sec.bodyLines.join('\n').trim();
    if (!body) continue;

    const total = titleTotals.get(sec.rawTitle) || 1;
    const seq = (titleSeen.get(sec.rawTitle) || 0) + 1;
    titleSeen.set(sec.rawTitle, seq);

    const finalTitle = total > 1 ? `${sec.rawTitle} (${seq})` : sec.rawTitle;
    chunks.push({ title: finalTitle, content: body });
  }

  return chunks;
}

/**
 * 自动生成词条单行轻量预览文本（v1.6 §2.2 目录路由模式）
 * 纯函数：剥离代码块围栏、Markdown 语法符号、常见 XML/HTML 标签与多余空白换行，
 * 压缩为单行纯文本后按 Unicode 码点安全截取前 maxChars 字符（超出追加 `…`）。
 * 注意：保留标识符内部的下划线（如 snake_case / UPPER_SNAKE_CASE），仅剥离配对的 Markdown 强调符号。
 *
 * @param {string} content
 * @param {number} [maxChars]
 * @returns {string}
 */
export function buildEntryPreview(content, maxChars = 80) {
  if (typeof content !== 'string' || !content) {
    return '';
  }
  const limit = Math.max(1, Math.round(Number(maxChars) || 80));
  let text = content.replace(/\r\n?/g, '\n');

  // 1. 剥离代码块围栏行（```lang / ~~~lang）
  text = text.replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, ' ');
  // 2. 剥离 HTML 注释与常见 XML/HTML 标签
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s[^<>]*?)?\/?>/g, ' ');
  // 3. 剥离 Markdown 图片与链接语法，保留可读文本
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // 4. 剥离行首标题、引用、列表与水平分隔线标记
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ');
  text = text.replace(/^\s*#{1,6}\s+/gm, '');
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/^\s*[-*+]\s+/gm, '');
  text = text.replace(/^\s*\d+[.)]\s+/gm, '');
  // 5. 剥离行内代码反引号、配对粗体/斜体/删除线与表格竖线（不破坏标识符内部下划线）
  text = text.replace(/`+([^`]*)`+/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/(^|[\s\p{P}])__([^_]+)__(?=$|[\s\p{P}])/gu, '$1$2');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/\*([^*\n]+)\*/g, '$1');
  text = text.replace(/(^|\s)_([^_\n]+)_(?=$|\s|[.,!?;:，。！？；：])/g, '$1$2');
  text = text.replace(/\|/g, ' ');
  // 6. 压缩多余空白与换行为单行纯文本
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) {
    return '';
  }

  // 7. 按 Unicode 码点安全截取前 maxChars 字符，超出追加 `…`
  const chars = Array.from(text);
  if (chars.length <= limit) {
    return text;
  }
  return `${chars.slice(0, limit).join('').trimEnd()}…`;
}

/**
 * 判断一条独立 Markdown 文档在当前宿主作用域上下文下是否应当参与检索 (v1.6.1 §2.1)
 * - 必须同时满足 enabled === true、!needsRebind 且作用域严格匹配
 * - 若传入 accountScope，则要求账号已确认（confirmed === true）且 accountScopeKey 不冲突
 * - scope === 'chat' 必须同时匹配 charScopeKey 与 chatScopeKey
 * - scope === 'character' 必须匹配 charScopeKey
 * - 未识别 scope 或绑定键缺失一律保守跳过 (fail-closed)
 *
 * @param {any} docMeta
 * @param {{ chatScopeKey?: string; charScopeKey?: string } | null | undefined} scopeCtx
 * @param {{ handle?: string; confirmed?: boolean } | null | undefined} [accountScope]
 * @returns {boolean}
 */
export function isMarkdownDocActiveInScope(docMeta, scopeCtx, accountScope) {
  if (!docMeta || typeof docMeta !== 'object') {
    return false;
  }
  if (docMeta.enabled !== true || docMeta.needsRebind === true) {
    return false;
  }
  if (accountScope && accountScope.confirmed !== true) {
    return false;
  }
  const targetAccount =
    typeof docMeta.accountScopeKey === 'string' ? docMeta.accountScopeKey.trim() : '';
  if (accountScope && targetAccount && targetAccount !== String(accountScope.handle || '').trim()) {
    return false;
  }

  const scope = typeof docMeta.scope === 'string' ? docMeta.scope.trim() : '';
  if (scope === 'global') {
    return true;
  }
  if (scope === 'character') {
    const currentChar = typeof scopeCtx?.charScopeKey === 'string' ? scopeCtx.charScopeKey.trim() : '';
    if (!currentChar) {
      return false;
    }
    if (Array.isArray(docMeta.charScopeKeys) && docMeta.charScopeKeys.length > 0) {
      if (docMeta.charScopeKeys.some((/** @type {any} */ k) => typeof k === 'string' && k.trim() === currentChar)) {
        return true;
      }
    }
    const targetChar = typeof docMeta.charScopeKey === 'string' ? docMeta.charScopeKey.trim() : '';
    return Boolean(targetChar && currentChar === targetChar);
  }
  if (scope === 'chat') {
    const currentChar = typeof scopeCtx?.charScopeKey === 'string' ? scopeCtx.charScopeKey.trim() : '';
    const targetChar = typeof docMeta.charScopeKey === 'string' ? docMeta.charScopeKey.trim() : '';
    const currentChat = typeof scopeCtx?.chatScopeKey === 'string' ? scopeCtx.chatScopeKey.trim() : '';
    const targetChat = typeof docMeta.chatScopeKey === 'string' ? docMeta.chatScopeKey.trim() : '';
    if (!currentChar || !targetChar || !currentChat || !targetChat) {
      return false;
    }
    return currentChar === targetChar && currentChat === targetChat;
  }
  return false;
}

/**
 * 为旧版未保存 rawText 的持久化文档重建可编辑的 Markdown 正文
 * @param {Array<{ title?: string; content?: string }>} chunks
 * @returns {string}
 */
function reconstructMarkdownFromChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return '';
  }
  return chunks
    .map((chunk) => {
      const body = typeof chunk?.content === 'string' ? chunk.content.trim() : '';
      const title = typeof chunk?.title === 'string' ? chunk.title.trim() : '';
      if (!body) return '';
      if (!title || title === '导言' || /^片段 \d+(?: \(\d+\))?$/.test(title)) {
        return body;
      }
      return `## ${title}\n${body}`;
    })
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 解析文档目标作用域与绑定键 (v1.6.1 §2.1)
 * - chat 作用域必须同时写入并校验 charScopeKey 与 chatScopeKey
 * - 待重绑文档（existingMeta.needsRebind）绝不在普通保存/编辑/启停时自动认领当前会话，必须显式 rebindToCurrent=true
 *
 * @param {{
 *   requestedScope?: string;
 *   explicitChatScopeKey?: string;
 *   explicitCharScopeKey?: string;
 *   explicitCharScopeKeys?: string[];
 *   existingMeta?: Record<string, any> | null;
 *   rebindToCurrent?: boolean;
 * }} params
 * @param {ReturnType<typeof getActiveDocumentScopeContext>} activeScopeCtx
 * @returns {(
 *   | { ok: true; scope: 'chat' | 'character' | 'global'; chatScopeKey: string; charScopeKey: string; charScopeKeys: string[] }
 *   | { ok: false; reason: string; userMessage: string }
 * )}
 */
function resolveDocScopeBinding(params, activeScopeCtx) {
  const existing = params.existingMeta || null;
  const rebindToCurrent = Boolean(params.rebindToCurrent);
  const reqRaw = typeof params.requestedScope === 'string' ? params.requestedScope.trim() : '';

  if (existing?.needsRebind && !rebindToCurrent) {
    return {
      ok: false,
      reason: 'doc_needs_rebind',
      userMessage: '该文档处于待重绑状态，请先明确选择绑定范围并执行重绑后再保存或启用。',
    };
  }

  /** @type {'chat' | 'character' | 'global'} */
  let scope;
  if (reqRaw === 'chat' || reqRaw === 'character' || reqRaw === 'global') {
    scope = reqRaw;
  } else if (
    existing?.scope === 'chat' ||
    existing?.scope === 'character' ||
    existing?.scope === 'global'
  ) {
    scope = existing.scope;
  } else if (rebindToCurrent || !existing) {
    scope = activeScopeCtx.defaultImportScope;
  } else {
    return {
      ok: false,
      reason: 'doc_needs_rebind',
      userMessage: '该文档作用域配置无效，请明确重新绑定作用域。',
    };
  }

  if (scope === 'global') {
    return { ok: true, scope: 'global', chatScopeKey: '', charScopeKey: '', charScopeKeys: [] };
  }

  if (scope === 'character') {
    /** @type {string[]} */
    const charKeys = [];
    const seen = new Set();
    const addKey = (/** @type {any} */ k) => {
      const clean = typeof k === 'string' ? k.trim() : '';
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        charKeys.push(clean);
      }
    };
    if (Array.isArray(params.explicitCharScopeKeys)) {
      for (const k of params.explicitCharScopeKeys) addKey(k);
    }
    const explicitSingle =
      typeof params.explicitCharScopeKey === 'string' ? params.explicitCharScopeKey.trim() : '';
    if (explicitSingle) addKey(explicitSingle);

    if (charKeys.length === 0 && !rebindToCurrent && existing?.scope === 'character') {
      if (Array.isArray(existing.charScopeKeys)) {
        for (const k of existing.charScopeKeys) addKey(k);
      }
      addKey(existing.charScopeKey);
      if (charKeys.length === 0) {
        return {
          ok: false,
          reason: 'doc_needs_rebind',
          userMessage: '该角色文档缺少角色绑定键，请先显式重绑作用域。',
        };
      }
    }
    if (charKeys.length === 0 && (!existing || rebindToCurrent || reqRaw === 'character')) {
      addKey(activeScopeCtx.charScopeKey);
    }
    if (charKeys.length === 0) {
      return {
        ok: false,
        reason: 'scope_identity_unavailable',
        userMessage: '当前未检测到激活角色，请勾选至少 1 张角色卡或改选“全局”。',
      };
    }
    return {
      ok: true,
      scope: 'character',
      chatScopeKey: '',
      charScopeKey: charKeys[0],
      charScopeKeys: charKeys,
    };
  }

  // scope === 'chat'：必须同时记录 charScopeKey 与 chatScopeKey
  let chatKey =
    typeof params.explicitChatScopeKey === 'string' ? params.explicitChatScopeKey.trim() : '';
  let charKey =
    typeof params.explicitCharScopeKey === 'string' ? params.explicitCharScopeKey.trim() : '';

  if (!rebindToCurrent && existing?.scope === 'chat') {
    if (!chatKey && typeof existing.chatScopeKey === 'string') {
      chatKey = existing.chatScopeKey.trim();
    }
    if (!charKey && typeof existing.charScopeKey === 'string') {
      charKey = existing.charScopeKey.trim();
    }
    if (!chatKey || !charKey) {
      return {
        ok: false,
        reason: 'doc_needs_rebind',
        userMessage: '该聊天文档缺少角色或聊天归属键，请先显式重新绑定作用域后再启用或保存。',
      };
    }
  } else {
    if (!chatKey) {
      chatKey = activeScopeCtx.chatScopeKey;
    }
    if (!charKey) {
      charKey = activeScopeCtx.charScopeKey;
    }
  }

  if (!chatKey || !charKey) {
    return {
      ok: false,
      reason: 'scope_identity_unavailable',
      userMessage: '当前未检测到完整的角色与聊天身份，无法绑定到“当前聊天”，请先进入角色单聊或改选“全局”。',
    };
  }
  return {
    ok: true,
    scope: 'chat',
    chatScopeKey: chatKey,
    charScopeKey: charKey,
    charScopeKeys: [charKey],
  };
}

/**
 * 生成符合 TauriTavern api.extension.store 命名约束 `[A-Za-z0-9_.-]` 的文档唯一 ID
 * @returns {string}
 */
function generateSafeDocId() {
  const rand = Math.random().toString(36).slice(2, 8).replace(/[^A-Za-z0-9]/g, 'x');
  return `doc_${Date.now()}_${rand}`;
}

/**
 * 构建拆分词条与新版本元数据（v1.6.1：chat 保留 charScopeKey+chatScopeKey 双键，记录 accountScopeKey）
 * @param {{
 *   docId: string;
 *   name: string;
 *   rawText: string;
 *   prevRevision?: number;
 *   enabled: boolean;
 *   scope: 'chat' | 'character' | 'global';
 *   chatScopeKey: string;
 *   charScopeKey: string;
 *   charScopeKeys?: string[];
 *   accountScopeKey?: string;
 * }} params
 */
function prepareMarkdownDocPayload(params) {
  const chunksRaw = splitMarkdownContent(params.name, params.rawText);
  if (chunksRaw.length === 0) {
    return null;
  }

  let totalChars = 0;
  const preparedChunks = chunksRaw.map((chunk, idx) => {
    const chars = countUnicodeChars(chunk.content);
    totalChars += chars;
    const chunkVer = hashStringFNV1a(`${chunk.title}\0${chunk.content}`);
    return {
      chunkIdx: idx,
      title: chunk.title,
      content: chunk.content,
      charCount: chars,
      version: chunkVer,
    };
  });

  const nextRevision =
    Number.isInteger(params.prevRevision) && Number(params.prevRevision) >= 1
      ? Number(params.prevRevision) + 1
      : 1;
  const contentHash = hashStringFNV1a(
    `${params.docId}|${preparedChunks.map((c) => `${c.chunkIdx}:${c.version}`).join(',')}`,
  );
  const docVersion = `v${nextRevision}_${contentHash}`;
  const updatedAt = new Date().toISOString();

  const meta = {
    docId: params.docId,
    name: params.name,
    version: docVersion,
    revision: nextRevision,
    chunkCount: preparedChunks.length,
    charCount: totalChars,
    updatedAt,
    enabled: Boolean(params.enabled),
    scope: params.scope,
    chatScopeKey: params.scope === 'chat' ? params.chatScopeKey : '',
    charScopeKey:
      params.scope === 'chat' || params.scope === 'character' ? params.charScopeKey : '',
    charScopeKeys:
      params.scope === 'character'
        ? Array.isArray(params.charScopeKeys) && params.charScopeKeys.length > 0
          ? [...params.charScopeKeys]
          : params.charScopeKey
            ? [params.charScopeKey]
            : []
        : params.scope === 'chat' && params.charScopeKey
          ? [params.charScopeKey]
          : [],
    accountScopeKey: typeof params.accountScopeKey === 'string' ? params.accountScopeKey.trim() : '',
    needsRebind: false,
  };

  return { meta, preparedChunks };
}

/**
 * 导入（上传或粘贴）Markdown / TXT 文档，在导入期完成安全校验、作用域绑定、拆分、字符预统计与持久化
 * 支持 verifyStillValid 回调，在写入存储前与登记元数据前复核会话/账号/操作序号，防止异步竞态串台 (v1.6.1 §2.5)
 *
 * @param {{
 *   name: string;
 *   rawText: string;
 *   sizeBytes?: number;
 *   existingDocId?: string;
 *   scope?: 'chat' | 'character' | 'global';
 *   chatScopeKey?: string;
 *   charScopeKey?: string;
 *   enabled?: boolean;
 *   verifyStillValid?: () => boolean;
 * }} input
 * @param {() => any} getContextFn
 * @returns {Promise<{ ok: true; meta: Record<string, any> } | { ok: false; reason: string; userMessage?: string }>}
 */
export async function importAndPersistMarkdownDoc(input, getContextFn) {
  const preCheck = validateMarkdownDocImportInput(input?.rawText, {
    sizeBytes: input?.sizeBytes,
  });
  if (!preCheck.ok) {
    return preCheck;
  }

  const isStillValid = () =>
    typeof input?.verifyStillValid === 'function' ? Boolean(input.verifyStillValid()) : true;

  if (!isStillValid()) {
    return {
      ok: false,
      reason: 'import_aborted_stale',
      userMessage: '导入前会话或账号已切换，已取消本次导入。',
    };
  }

  const cleanName = String(input.name || '未命名设定.md').trim() || '未命名设定.md';
  const docId =
    typeof input.existingDocId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.existingDocId)
      ? input.existingDocId
      : generateSafeDocId();

  return runSerialDocTask(docId, async () => {
    if (!isStillValid()) {
      return {
        ok: false,
        reason: 'import_aborted_stale',
        userMessage: '导入前会话或账号已切换，已取消本次导入。',
      };
    }

    const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
    const accountScope = getHostAccountScope(ctx);
    if (!accountScope.confirmed) {
      return {
        ok: false,
        reason: 'account_unconfirmed',
        userMessage: '当前无法确认宿主账户归属，已暂停导入私有外挂文档以避免误写入公共账户。',
      };
    }

    const activeScopeCtx = getActiveDocumentScopeContext(ctx);
    const currentCfg = getConfig(getContextFn);
    const existingMeta = (currentCfg.dataSources?.markdownDocsMeta || []).find(
      (/** @type {any} */ m) => m && m.docId === docId,
    );

    const scopeBinding = resolveDocScopeBinding(
      {
        requestedScope: input.scope,
        explicitChatScopeKey: input.chatScopeKey,
        explicitCharScopeKey: input.charScopeKey,
        explicitCharScopeKeys: input.charScopeKeys,
        existingMeta: existingMeta || null,
      },
      activeScopeCtx,
    );
    if (!scopeBinding.ok) {
      return scopeBinding;
    }

    const enabled =
      typeof input.enabled === 'boolean'
        ? input.enabled
        : existingMeta
          ? Boolean(existingMeta.enabled)
          : true;

    const prepared = prepareMarkdownDocPayload({
      docId,
      name: cleanName,
      rawText: input.rawText,
      prevRevision: existingMeta ? Number(existingMeta.revision) || 1 : 0,
      enabled,
      scope: scopeBinding.scope,
      chatScopeKey: scopeBinding.chatScopeKey,
      charScopeKey: scopeBinding.charScopeKey,
      charScopeKeys: scopeBinding.charScopeKeys,
      accountScopeKey: accountScope.handle,
    });
    if (!prepared) {
      return { ok: false, reason: 'empty_document', userMessage: '文档内容为空，未导入。' };
    }

    // 写入持久化存储前再次复核操作与会话有效性
    if (!isStillValid()) {
      return {
        ok: false,
        reason: 'import_aborted_stale',
        userMessage: '写入前会话或账号已切换，已取消本次导入。',
      };
    }

    await writeMarkdownDocumentRaw(
      docId,
      {
        ...prepared.meta,
        rawText: input.rawText,
        chunks: prepared.preparedChunks,
      },
      { accountHandle: accountScope.handle, accountConfirmed: accountScope.confirmed },
    );

    // 登记元数据前再次复核：若在异步写库期间切换账号/聊天/重选，严禁登记到新会话，并安全清理本次孤立记录
    const liveCtxAfterWrite = typeof getContextFn === 'function' ? getContextFn() : null;
    const liveAccountAfterWrite = getHostAccountScope(liveCtxAfterWrite);
    const accountDrifted =
      !liveAccountAfterWrite.confirmed || liveAccountAfterWrite.handle !== accountScope.handle;

    if (!isStillValid() || accountDrifted) {
      if (!existingMeta) {
        try {
          const orphanCheck = await loadMarkdownDocument(docId, {
            accountHandle: accountScope.handle,
            accountConfirmed: accountScope.confirmed,
            expectedVersion: prepared.meta.version,
          });
          if (
            orphanCheck &&
            orphanCheck.docId === docId &&
            orphanCheck.version === prepared.meta.version
          ) {
            await deleteMarkdownDocumentRaw(docId, {
              accountHandle: accountScope.handle,
              accountConfirmed: accountScope.confirmed,
            });
          }
        } catch {
          // 清理失败不影响安全拦截（绝不登记到新会话）
        }
      }
      return {
        ok: false,
        reason: 'import_aborted_stale',
        userMessage: '导入完成前会话或账号已切换，已放弃登记并清理临时记录。',
      };
    }

    mutateConfig(
      getContextFn,
      (draft) => {
        const list = Array.isArray(draft.dataSources.markdownDocsMeta)
          ? draft.dataSources.markdownDocsMeta.filter((m) => m && m.docId !== docId)
          : [];
        list.push(prepared.meta);
        draft.dataSources.markdownDocsMeta = list;
      },
      { reason: 'markdown_doc_imported', bumpVersion: true },
    );

    const budgetCheck = inspectOversizedMarkdownChunks(
      prepared.preparedChunks,
      currentCfg.retrieval?.mainInjectBudget,
    );

    return {
      ok: /** @type {const} */ (true),
      meta: prepared.meta,
      oversizedChunkCount: budgetCheck.oversizedChunkCount,
      mainInjectBudget: budgetCheck.mainInjectBudget,
      oversizedChunkHint: budgetCheck.oversizedChunkHint,
    };
  });
}

/**
 * 统计超过当前主注入预算上限的分块数量并生成非阻断提示 (v1.6.2 §2.4)
 * 采用与主注入一致的外层标签与保守 Token 估算，不改写用户原文。
 *
 * @param {ReadonlyArray<{ title: string; content: string }>} chunks
 * @param {number | undefined} rawMainInjectBudget
 * @returns {{ oversizedChunkCount: number; mainInjectBudget: number; oversizedChunkHint: string }}
 */
export function inspectOversizedMarkdownChunks(chunks, rawMainInjectBudget) {
  const mainInjectBudget = Math.max(1, Number(rawMainInjectBudget) || 3000);
  let oversizedChunkCount = 0;
  for (const chunk of chunks || []) {
    const singleBlock = `<retrieved_context>\n### 核心参考原文（按重要度排序）\n#### ${chunk.title || '片段'}\n${chunk.content || ''}\n</retrieved_context>`;
    if (estimateTokensConservative(singleBlock) > mainInjectBudget) {
      oversizedChunkCount += 1;
    }
  }
  const oversizedChunkHint =
    oversizedChunkCount > 0
      ? `检测到 ${oversizedChunkCount} 个分块超过当前主注入预算（${mainInjectBudget} Token），建议用 ## 二级标题分段以便按需召回。`
      : '';
  return { oversizedChunkCount, mainInjectBudget, oversizedChunkHint };
}

/**
 * 按需从持久化存储异步加载单条文档的完整原始正文供在线查看与编辑（大文档正文绝不写入 extension_settings）
 *
 * @param {string} docId
 * @param {() => any} getContextFn
 * @returns {Promise<(
 *   | { ok: true; meta: NonNullable<ReturnType<typeof normalizeMarkdownDocMeta>>; rawText: string }
 *   | { ok: false; reason: string; userMessage: string }
 * )>}
 */
export async function loadMarkdownDocForEditing(docId, getContextFn) {
  if (typeof docId !== 'string' || !docId.trim()) {
    return { ok: false, reason: 'invalid_doc_id', userMessage: '文档标识无效。' };
  }
  const cleanId = docId.trim();
  const cfg = getConfig(getContextFn);
  const rawMeta = (cfg.dataSources?.markdownDocsMeta || []).find(
    (/** @type {any} */ m) => m && m.docId === cleanId,
  );
  const meta = normalizeMarkdownDocMeta(rawMeta);
  if (!meta) {
    return { ok: false, reason: 'doc_not_found', userMessage: '未在文档列表中找到目标文档。' };
  }

  const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
  const accountScope = getHostAccountScope(ctx);
  if (!accountScope.confirmed) {
    return {
      ok: false,
      reason: 'account_unconfirmed',
      userMessage: '当前无法确认宿主账户归属，已暂停读取私有外挂文档。',
    };
  }
  let record = null;
  try {
    record = await loadMarkdownDocument(cleanId, {
      accountHandle: accountScope.handle,
      accountConfirmed: accountScope.confirmed,
      expectedVersion: meta.version || undefined,
    });
  } catch {
    return { ok: false, reason: 'storage_read_failed', userMessage: '读取文档存储失败，请稍后重试。' };
  }

  if (!record || typeof record !== 'object' || record.docId !== cleanId) {
    return {
      ok: false,
      reason: 'doc_storage_missing',
      userMessage: '未在本地存储中找到该文档正文，建议删除后重新导入。',
    };
  }

  const rawText =
    typeof record.rawText === 'string' && record.rawText.length > 0
      ? record.rawText
      : reconstructMarkdownFromChunks(record.chunks);

  return { ok: true, meta, rawText };
}

/**
 * 在线修改独立 Markdown 文档（标题 / 作用域 / 完整正文 / 启用状态）(v1.6.1 §2.1 / v1.6.2 §2.4)
 * - 修改正文时强制复用 validateMarkdownDocImportInput，拦截服务账号 JSON / PEM 私钥 / 二进制 / 超限 / 空白且绝不破坏原文档
 * - 待重绑文档（needsRebind === true）在未显式指定 rebindToCurrent: true 时，严禁通过普通保存、编辑或重新启用自动认领
 * - 按 docId 串行提交，触发数据版本递增、旧缓存失效与在途任务取消
 *
 * @param {string} docId
 * @param {{
 *   name?: string;
 *   rawText?: string;
 *   scope?: 'chat' | 'character' | 'global';
 *   chatScopeKey?: string;
 *   charScopeKey?: string;
 *   rebindToCurrent?: boolean;
 *   enabled?: boolean;
 * }} updates
 * @param {() => any} getContextFn
 * @returns {Promise<(
 *   | { ok: true; meta: Record<string, any>; oversizedChunkCount: number; mainInjectBudget: number; oversizedChunkHint: string }
 *   | { ok: false; reason: string; userMessage: string }
 * )>}
 */
export async function updatePersistedMarkdownDoc(docId, updates, getContextFn) {
  if (typeof docId !== 'string' || !docId.trim()) {
    return { ok: false, reason: 'invalid_doc_id', userMessage: '文档标识无效。' };
  }
  const cleanId = docId.trim();

  // 修改正文前先做前置校验：不合规直接拒绝，绝不触碰原文档
  if (updates && updates.rawText !== undefined) {
    const preCheck = validateMarkdownDocImportInput(updates.rawText);
    if (!preCheck.ok) {
      return preCheck;
    }
  }

  return runSerialDocTask(cleanId, async () => {
    const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
    const accountScope = getHostAccountScope(ctx);
    if (!accountScope.confirmed) {
      return {
        ok: false,
        reason: 'account_unconfirmed',
        userMessage: '当前无法确认宿主账户归属，已暂停修改私有外挂文档。',
      };
    }

    const activeScopeCtx = getActiveDocumentScopeContext(ctx);
    const currentCfg = getConfig(getContextFn);
    const existingMeta = (currentCfg.dataSources?.markdownDocsMeta || []).find(
      (/** @type {any} */ m) => m && m.docId === cleanId,
    );
    if (!existingMeta) {
      return { ok: false, reason: 'doc_not_found', userMessage: '未找到目标文档，可能已被删除。' };
    }

    const isExplicitRebind = Boolean(updates?.rebindToCurrent);
    if (existingMeta.needsRebind && !isExplicitRebind) {
      return {
        ok: false,
        reason: 'doc_needs_rebind',
        userMessage: '该文档处于待重绑状态，请先明确选择绑定范围并重绑后再保存或启用。',
      };
    }

    const nextName =
      typeof updates?.name === 'string' && updates.name.trim()
        ? updates.name.trim()
        : existingMeta.name;
    const nextEnabled =
      typeof updates?.enabled === 'boolean' ? updates.enabled : existingMeta.enabled;

    const scopeBinding = resolveDocScopeBinding(
      {
        requestedScope: updates?.scope,
        explicitChatScopeKey: updates?.chatScopeKey,
        explicitCharScopeKey: updates?.charScopeKey,
        explicitCharScopeKeys: updates?.charScopeKeys,
        existingMeta,
        rebindToCurrent: isExplicitRebind,
      },
      activeScopeCtx,
    );
    if (!scopeBinding.ok) {
      return scopeBinding;
    }

    const nextAccountKey = existingMeta.accountScopeKey || accountScope.handle;

    // 情况 A：包含正文更新 -> 重新拆分、递增 revision & version、写入存储并更新元数据
    if (updates && updates.rawText !== undefined) {
      const prepared = prepareMarkdownDocPayload({
        docId: cleanId,
        name: nextName,
        rawText: updates.rawText,
        prevRevision: existingMeta.revision,
        enabled: nextEnabled,
        scope: scopeBinding.scope,
        chatScopeKey: scopeBinding.chatScopeKey,
        charScopeKey: scopeBinding.charScopeKey,
        charScopeKeys: scopeBinding.charScopeKeys,
        accountScopeKey: nextAccountKey,
      });
      if (!prepared) {
        return { ok: false, reason: 'empty_document', userMessage: '文档内容为空，未保存修改。' };
      }

      await writeMarkdownDocumentRaw(
        cleanId,
        {
          ...prepared.meta,
          rawText: updates.rawText,
          chunks: prepared.preparedChunks,
        },
        { accountHandle: accountScope.handle, accountConfirmed: accountScope.confirmed },
      );

      mutateConfig(
        getContextFn,
        (draft) => {
          const list = Array.isArray(draft.dataSources.markdownDocsMeta)
            ? draft.dataSources.markdownDocsMeta.map((/** @type {any} */ m) =>
                m && m.docId === cleanId ? prepared.meta : m,
              )
            : [prepared.meta];
          draft.dataSources.markdownDocsMeta = list;
        },
        { reason: 'markdown_doc_updated', bumpVersion: true },
      );

      const budgetCheck = inspectOversizedMarkdownChunks(
        prepared.preparedChunks,
        currentCfg.retrieval?.mainInjectBudget,
      );

      return {
        ok: /** @type {const} */ (true),
        meta: prepared.meta,
        oversizedChunkCount: budgetCheck.oversizedChunkCount,
        mainInjectBudget: budgetCheck.mainInjectBudget,
        oversizedChunkHint: budgetCheck.oversizedChunkHint,
      };
    }

    // 情况 B：仅修改启用开关、作用域或标题 -> 保留持久化正文与 version，递增数据版本并立即失效缓存与在途任务
    const nextMeta = {
      ...existingMeta,
      name: nextName,
      enabled: nextEnabled,
      scope: scopeBinding.scope,
      chatScopeKey: scopeBinding.chatScopeKey,
      charScopeKey: scopeBinding.charScopeKey,
      charScopeKeys: scopeBinding.charScopeKeys,
      accountScopeKey: nextAccountKey,
      needsRebind: false,
      updatedAt: new Date().toISOString(),
    };

    bumpDataVersion('markdown_doc_meta_updated', `md:${cleanId}:`);

    mutateConfig(
      getContextFn,
      (draft) => {
        if (Array.isArray(draft.dataSources.markdownDocsMeta)) {
          draft.dataSources.markdownDocsMeta = draft.dataSources.markdownDocsMeta.map(
            (/** @type {any} */ m) => (m && m.docId === cleanId ? nextMeta : m),
          );
        }
      },
      { reason: 'markdown_doc_meta_updated', bumpVersion: true },
    );

    const budget = Math.max(1, Number(currentCfg.retrieval?.mainInjectBudget) || 3000);
    return {
      ok: /** @type {const} */ (true),
      meta: nextMeta,
      oversizedChunkCount: 0,
      mainInjectBudget: budget,
      oversizedChunkHint: '',
    };
  });
}

/**
 * 切换单条 Markdown 文档的启用/停用状态（绝不删除原文档；立即递增数据版本、失效缓存并取消在途任务）
 *
 * @param {string} docId
 * @param {boolean} enabled
 * @param {() => any} getContextFn
 * @returns {Promise<{ ok: true; meta: Record<string, any> } | { ok: false; reason: string; userMessage: string }>}
 */
export function setMarkdownDocEnabled(docId, enabled, getContextFn) {
  return updatePersistedMarkdownDoc(docId, { enabled: Boolean(enabled) }, getContextFn);
}

/**
 * 切换单条 Markdown 文档的作用域绑定（当前角色 / 当前聊天 / 全局）
 *
 * @param {string} docId
 * @param {'chat' | 'character' | 'global'} scope
 * @param {() => any} getContextFn
 * @param {{ rebindToCurrent?: boolean; chatScopeKey?: string; charScopeKey?: string; charScopeKeys?: string[] }} [opts]
 * @returns {Promise<{ ok: true; meta: Record<string, any> } | { ok: false; reason: string; userMessage: string }>}
 */
export function setMarkdownDocScope(docId, scope, getContextFn, opts = {}) {
  return updatePersistedMarkdownDoc(
    docId,
    {
      scope,
      rebindToCurrent: opts.rebindToCurrent !== false,
      chatScopeKey: opts.chatScopeKey,
      charScopeKey: opts.charScopeKey,
      charScopeKeys: opts.charScopeKeys,
    },
    getContextFn,
  );
}

/**
 * 删除已导入的 Markdown / TXT 文档并清理持久化存储与版本号 (v1.6.2 §2.3)
 * - 删除前强制执行与导入/编辑一致的宿主账户确认与归属校验
 * - 账号未确认或文档归属账号与当前确认账号不一致时，拒绝删除并保持存储与元数据零改动
 *
 * @param {string} docId
 * @param {() => any} getContextFn
 * @returns {Promise<{ ok: true } | { ok: false; reason: string; userMessage: string }>}
 */
export async function removePersistedMarkdownDoc(docId, getContextFn) {
  if (typeof docId !== 'string' || !docId.trim()) {
    return { ok: false, reason: 'invalid_doc_id', userMessage: '文档标识无效。' };
  }
  const cleanId = docId.trim();
  return runSerialDocTask(cleanId, async () => {
    const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
    const accountScope = getHostAccountScope(ctx);
    if (!accountScope.confirmed) {
      return {
        ok: false,
        reason: 'account_unconfirmed',
        userMessage: '当前无法确认宿主账户归属，已暂停删除私有外挂文档。',
      };
    }

    const currentCfg = getConfig(getContextFn);
    const existingMeta = (currentCfg.dataSources?.markdownDocsMeta || []).find(
      (/** @type {any} */ m) => m && m.docId === cleanId,
    );
    if (
      existingMeta &&
      typeof existingMeta.accountScopeKey === 'string' &&
      existingMeta.accountScopeKey.trim() &&
      existingMeta.accountScopeKey.trim() !== accountScope.handle
    ) {
      return {
        ok: false,
        reason: 'account_scope_mismatch',
        userMessage: '文档归属账号与当前确认账号不一致，已拒绝删除。',
      };
    }

    await deleteMarkdownDocumentRaw(cleanId, {
      accountHandle: accountScope.handle,
      accountConfirmed: accountScope.confirmed,
    });

    mutateConfig(
      getContextFn,
      (draft) => {
        if (Array.isArray(draft.dataSources.markdownDocsMeta)) {
          draft.dataSources.markdownDocsMeta = draft.dataSources.markdownDocsMeta.filter(
            (m) => m && m.docId !== cleanId,
          );
        }
      },
      { reason: 'markdown_doc_removed', bumpVersion: true },
    );

    return { ok: /** @type {const} */ (true) };
  });
}

/**
 * 检查字符串数组条件是否全部为合法字符串，并在给定精确身份集合上求值
 * @param {any[]} arr
 * @param {ReadonlySet<string>} activeTokens
 * @returns {{ recognized: true; matched: boolean } | { recognized: false }}
 */
function matchExactStringList(arr, activeTokens) {
  let matched = false;
  for (const item of arr) {
    if (typeof item !== 'string') {
      return { recognized: false };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (activeTokens.has(trimmed)) {
      matched = true;
    }
  }
  return { recognized: true, matched };
}

/**
 * 评估 SillyTavern 1.20.1 结构化 characterFilter 规则数组：
 * 元素形态：{ type: 'character' | 'tag' | 'persona', name: string, state: 'excluded' | 'required' | 'oneOf' }
 *
 * 规则（v1.5.1 P0-01）：
 * 1. 分别独立匹配角色文件名、标签 ID、人设头像 ID
 * 2. 任意规则字段不合法或对应当前宿主身份无法确认时，立即保守拒绝（fail-closed）
 * 3. 命中任意 excluded 立即拒绝；所有 required 必须全部满足；存在 oneOf 时至少命中一项
 *
 * @param {any[]} rules
 * @param {ReturnType<typeof getActiveFilterIdentities>} identities
 * @returns {{ allowed: boolean; restrictedSkip: boolean }}
 */
function evaluateSillyTavernStructuredRules(rules, identities) {
  let hasOneOf = false;
  let matchedOneOf = false;
  let allRequiredMatched = true;

  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      return { allowed: false, restrictedSkip: true };
    }
    const ruleType = typeof rule.type === 'string' ? rule.type.trim() : '';
    const ruleState = typeof rule.state === 'string' ? rule.state.trim() : '';
    const ruleName = typeof rule.name === 'string' ? rule.name.trim() : '';

    if (
      !ruleName ||
      !['character', 'tag', 'persona'].includes(ruleType) ||
      !['excluded', 'required', 'oneOf'].includes(ruleState)
    ) {
      return { allowed: false, restrictedSkip: true };
    }

    let matched = false;
    if (ruleType === 'character') {
      if (identities.characterFileTokens.size === 0) {
        return { allowed: false, restrictedSkip: true };
      }
      matched = identities.characterFileTokens.has(ruleName);
    } else if (ruleType === 'tag') {
      if (identities.characterTagIds === null) {
        return { allowed: false, restrictedSkip: true };
      }
      matched = identities.characterTagIds.has(ruleName);
    } else if (ruleType === 'persona') {
      if (identities.personaIds.size === 0) {
        return { allowed: false, restrictedSkip: true };
      }
      matched = identities.personaIds.has(ruleName);
    }

    if (ruleState === 'excluded') {
      if (matched) {
        return { allowed: false, restrictedSkip: true };
      }
    } else if (ruleState === 'required') {
      if (!matched) {
        allRequiredMatched = false;
      }
    } else if (ruleState === 'oneOf') {
      hasOneOf = true;
      if (matched) {
        matchedOneOf = true;
      }
    }
  }

  if (!allRequiredMatched) {
    return { allowed: false, restrictedSkip: true };
  }
  if (hasOneOf && !matchedOneOf) {
    return { allowed: false, restrictedSkip: true };
  }
  return { allowed: true, restrictedSkip: false };
}

/**
 * 评估单条世界书词条的角色、标签、人设与生成类型限制 (v1.5.1 P0-01)
 * - 严格对齐 SillyTavern 1.20.1 与 TauriTavern v2.5.1
 * - 遇到任何无法识别或当前无法核实的限制条件，一律 fail-closed 并计入跳过统计
 *
 * @param {Record<string, any>} entry
 * @param {{
 *   normalizedType: 'normal' | 'swipe' | 'regenerate' | 'continue';
 *   identities: ReturnType<typeof getActiveFilterIdentities>;
 * }} filterCtx
 * @returns {{ allowed: boolean; restrictedSkip: boolean }}
 */
export function evaluateLorebookEntryRestrictions(entry, filterCtx) {
  const { identities } = filterCtx;

  // 0. 未知顶层自定义限制字段防御（若存在非空的未知限制结构则保守排除）
  for (const unknownKey of ['conditions', 'restrictions', 'customFilter']) {
    const val = entry[unknownKey];
    if (val !== undefined && val !== null && val !== false && val !== '') {
      if (Array.isArray(val) && val.length === 0) continue;
      if (typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0) continue;
      return { allowed: false, restrictedSkip: true };
    }
  }

  // 1. 生成类型限制 (entry.triggers)
  if (entry.triggers !== undefined && entry.triggers !== null) {
    if (!Array.isArray(entry.triggers)) {
      return { allowed: false, restrictedSkip: true };
    }
    if (entry.triggers.length > 0) {
      const validStrings = entry.triggers.every((t) => typeof t === 'string');
      if (!validStrings) {
        return { allowed: false, restrictedSkip: true };
      }
      const normalizedTriggers = entry.triggers.map((t) => t.trim().toLowerCase()).filter(Boolean);
      if (normalizedTriggers.length > 0 && !normalizedTriggers.includes(filterCtx.normalizedType)) {
        return { allowed: false, restrictedSkip: true };
      }
    }
  }

  // 2. 角色、标签与人设限制（ST 1.20.1 结构化数组 vs TT v2.5.1 对象 vs 旧版字符串数组）
  const cf = entry.characterFilter ?? entry.characters;
  if (cf !== undefined && cf !== null) {
    if (Array.isArray(cf)) {
      const nonEmpty = cf.filter((x) => !(typeof x === 'string' && !x.trim()));
      if (nonEmpty.length > 0) {
        const hasObjects = nonEmpty.some((x) => x && typeof x === 'object');
        if (hasObjects) {
          // SillyTavern 1.20.1 结构化规则数组：[{ type, name, state }, ...]
          const stRes = evaluateSillyTavernStructuredRules(nonEmpty, identities);
          if (!stRes.allowed) {
            return stRes;
          }
        } else {
          // 传统纯字符串角色文件名数组
          if (identities.characterFileTokens.size === 0) {
            return { allowed: false, restrictedSkip: true };
          }
          const check = matchExactStringList(nonEmpty, identities.characterFileTokens);
          if (!check.recognized) {
            return { allowed: false, restrictedSkip: true };
          }
          const isExclude = Boolean(entry.characterFilterExclude ?? entry.excludeCharacters ?? false);
          const pass = isExclude ? !check.matched : check.matched;
          if (!pass) {
            return { allowed: false, restrictedSkip: true };
          }
        }
      }
    } else if (typeof cf === 'object') {
      // TauriTavern v2.5.1 对象形态：{ isExclude: boolean, names: string[], tags: string[] }
      const allowedKeys = new Set(['isExclude', 'names', 'tags']);
      for (const k of Object.keys(cf)) {
        if (!allowedKeys.has(k) && cf[k] !== undefined && cf[k] !== null) {
          return { allowed: false, restrictedSkip: true };
        }
      }

      const namesArr = cf.names === undefined || cf.names === null ? [] : cf.names;
      const tagsArr = cf.tags === undefined || cf.tags === null ? [] : cf.tags;
      if (!Array.isArray(namesArr) || !Array.isArray(tagsArr)) {
        return { allowed: false, restrictedSkip: true };
      }

      const activeNames = namesArr.filter((x) => !(typeof x === 'string' && !x.trim()));
      const activeTags = tagsArr.filter((x) => !(typeof x === 'string' && !x.trim()));

      if (activeNames.length > 0 || activeTags.length > 0) {
        const hasNames = activeNames.length > 0;
        const hasTags = activeTags.length > 0;
        let nameMatched = false;
        let tagMatched = false;

        if (hasNames) {
          if (!identities.characterStem) {
            return { allowed: false, restrictedSkip: true };
          }
          const stemTokens = new Set([identities.characterStem]);
          const nameCheck = matchExactStringList(activeNames, stemTokens);
          if (!nameCheck.recognized) {
            return { allowed: false, restrictedSkip: true };
          }
          nameMatched = nameCheck.matched;
        }

        if (hasTags) {
          if (identities.characterTagIds === null) {
            return { allowed: false, restrictedSkip: true };
          }
          const tagCheck = matchExactStringList(activeTags, identities.characterTagIds);
          if (!tagCheck.recognized) {
            return { allowed: false, restrictedSkip: true };
          }
          tagMatched = tagCheck.matched;
        }

        const isExclude = Boolean(cf.isExclude);
        if (isExclude) {
          // 排除模式：角色或标签任一命中即排除
          if ((hasNames && nameMatched) || (hasTags && tagMatched)) {
            return { allowed: false, restrictedSkip: true };
          }
        } else {
          // 允许模式：角色与标签两项条件分开独立判断，所有非空条件均须满足
          if (hasNames && !nameMatched) {
            return { allowed: false, restrictedSkip: true };
          }
          if (hasTags && !tagMatched) {
            return { allowed: false, restrictedSkip: true };
          }
        }
      }
    } else {
      return { allowed: false, restrictedSkip: true };
    }
  }

  // 3. 独立人设（Persona）限制（兼容数组与对象形态）
  const pf = entry.personaFilter ?? entry.personas;
  if (pf !== undefined && pf !== null) {
    if (Array.isArray(pf)) {
      const nonEmpty = pf.filter((x) => !(typeof x === 'string' && !x.trim()));
      if (nonEmpty.length > 0) {
        if (identities.personaIds.size === 0) {
          return { allowed: false, restrictedSkip: true };
        }
        const check = matchExactStringList(nonEmpty, identities.personaIds);
        if (!check.recognized) {
          return { allowed: false, restrictedSkip: true };
        }
        const isExclude = Boolean(entry.personaFilterExclude ?? false);
        const pass = isExclude ? !check.matched : check.matched;
        if (!pass) {
          return { allowed: false, restrictedSkip: true };
        }
      }
    } else if (typeof pf === 'object') {
      const allowedKeys = new Set(['isExclude', 'names', 'personas']);
      for (const k of Object.keys(pf)) {
        if (!allowedKeys.has(k) && pf[k] !== undefined && pf[k] !== null) {
          return { allowed: false, restrictedSkip: true };
        }
      }
      const list = pf.names ?? pf.personas ?? [];
      if (!Array.isArray(list)) {
        return { allowed: false, restrictedSkip: true };
      }
      const nonEmpty = list.filter((x) => !(typeof x === 'string' && !x.trim()));
      if (nonEmpty.length > 0) {
        if (identities.personaIds.size === 0) {
          return { allowed: false, restrictedSkip: true };
        }
        const check = matchExactStringList(nonEmpty, identities.personaIds);
        if (!check.recognized) {
          return { allowed: false, restrictedSkip: true };
        }
        const isExclude = Boolean(pf.isExclude);
        const pass = isExclude ? !check.matched : check.matched;
        if (!pass) {
          return { allowed: false, restrictedSkip: true };
        }
      }
    } else {
      return { allowed: false, restrictedSkip: true };
    }
  }

  return { allowed: true, restrictedSkip: false };
}

/**
 * 清洗旧版持久化文档中可能自动生成的含文件名标题，替换为中性临时编号 (P0-04)
 * @param {string} rawTitle
 * @param {string} docName
 * @param {number} chunkIdx
 * @returns {string}
 */
function sanitizeDocumentChunkTitle(rawTitle, docName, chunkIdx) {
  const cleanTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!cleanTitle) {
    return `片段 ${chunkIdx + 1}`;
  }
  const cleanDocName = typeof docName === 'string' ? docName.trim() : '';
  const stem = cleanDocName.replace(/\.(md|txt)$/i, '').trim();
  if (
    cleanDocName &&
    (cleanTitle === cleanDocName ||
      (stem && (cleanTitle === stem || cleanTitle === `${stem}（导言）` || cleanTitle === `${stem}(导言)`)))
  ) {
    return cleanTitle.includes('导言') ? '导言' : `片段 ${chunkIdx + 1}`;
  }
  return cleanTitle;
}

/**
 * 判断候选关键词是否为可用于原生触发的普通非正则纯文本关键词 (v1.6.1 §2.2)
 * @param {string} kw
 * @returns {boolean}
 */
export function isPlainTriggerKeyword(kw) {
  if (typeof kw !== 'string') return false;
  const clean = kw.trim();
  if (!clean) return false;
  if (/[\r\n\u0000-\u001f\u007f]/.test(clean)) return false;
  // 排除 SillyTavern / JS 正则字面量（如 /foo/i）
  if (/^\/.+\/[a-z]*$/i.test(clean)) return false;
  return true;
}

/**
 * 在缓存命中或注入模式切换时，结合当前宿主实时绑定状态重新核验单条词条的原生触发资格 (v1.6.1 §2.2 & §2.3)
 * @param {Readonly<import('./strategies/baseStrategy.js').StandardEntry>} entry
 * @param {ReadonlySet<string>} liveHostBoundBooks
 * @returns {{ eligible: boolean; reason: string }}
 */
export function evaluateEntryNativeTriggerWithLiveBindings(entry, liveHostBoundBooks) {
  if (!entry || entry.source !== 'lorebook') {
    return { eligible: false, reason: 'non_lorebook_source' };
  }
  const bookName = typeof entry.bookName === 'string' ? entry.bookName.trim() : '';
  if (!bookName || !liveHostBoundBooks || !liveHostBoundBooks.has(bookName)) {
    return { eligible: false, reason: 'book_not_host_bound' };
  }
  if (!isPlainTriggerKeyword(entry.primaryKey || '')) {
    return { eligible: false, reason: 'no_plain_primary_key' };
  }
  if (entry.nativeTriggerEligible === true) {
    return { eligible: true, reason: '' };
  }
  if (entry.nativeTriggerBlockReason === 'book_not_host_bound') {
    return { eligible: true, reason: '' };
  }
  return {
    eligible: false,
    reason: entry.nativeTriggerBlockReason || 'native_trigger_ineligible',
  };
}

/**
 * 对存量持久化 Markdown 文档执行凭证/二进制安全核验与原文分块一致性校验 (v1.6.1 §2.1)
 * - 不按 docId 单独缓存校验结果，每次读取按实际内容/版本完整核验
 * - 存在 rawText 时先校验完整 rawText，并与 chunks 做一致性比对，必要时从已验证 rawText 重新分块
 * - 不存在 rawText 时逐块检查 content、title、重建文本及全文拼接
 * - 命中疑似服务账号 JSON / PEM 私钥 / 二进制时返回 safe: false（仅在本地隔离，绝不删除存储）
 *
 * @param {Record<string, any>} docRecord
 * @param {Array<{ chunkIdx: number; title: string; content: string; version: string }>} validatedChunks
 * @returns {{
 *   safe: true;
 *   chunks: Array<{ chunkIdx: number; title: string; content: string; version: string }>;
 * } | {
 *   safe: false;
 *   reason: string;
 * }}
 */
function verifyLoadedMarkdownDocSafety(docRecord, validatedChunks) {
  const hasRawText = typeof docRecord.rawText === 'string' && docRecord.rawText.trim().length > 0;
  let effectiveChunks = validatedChunks;

  if (hasRawText) {
    const rawCheck = validateMarkdownDocImportInput(docRecord.rawText);
    if (!rawCheck.ok) {
      return { safe: false, reason: rawCheck.reason };
    }
    const resplit = splitMarkdownContent(docRecord.name || '', docRecord.rawText);
    if (resplit.length === 0) {
      return { safe: false, reason: 'empty_document' };
    }
    const chunksMatchRaw =
      resplit.length === validatedChunks.length &&
      resplit.every((r, idx) => r.content.trim() === validatedChunks[idx]?.content?.trim());

    if (!chunksMatchRaw) {
      effectiveChunks = resplit.map((chunk, idx) => ({
        chunkIdx: idx,
        title: chunk.title,
        content: chunk.content.trim(),
        version: hashStringFNV1a(`${chunk.title}\0${chunk.content.trim()}`),
      }));
    }
  }

  for (const vc of effectiveChunks) {
    const bodyCheck = validateMarkdownDocImportInput(vc.content);
    if (!bodyCheck.ok) {
      return { safe: false, reason: bodyCheck.reason };
    }
    if (vc.title) {
      const titleCheck = validateMarkdownDocImportInput(vc.title);
      if (!titleCheck.ok && titleCheck.reason !== 'empty_document') {
        return { safe: false, reason: titleCheck.reason };
      }
    }
  }

  if (!hasRawText) {
    const reconstructed = reconstructMarkdownFromChunks(effectiveChunks);
    if (reconstructed) {
      const reconCheck = validateMarkdownDocImportInput(reconstructed);
      if (!reconCheck.ok) {
        return { safe: false, reason: reconCheck.reason };
      }
    }
    const joinedBodies = effectiveChunks.map((c) => c.content).join('\n');
    if (joinedBodies) {
      const joinedCheck = validateMarkdownDocImportInput(joinedBodies);
      if (!joinedCheck.ok) {
        return { safe: false, reason: joinedCheck.reason };
      }
    }
  }

  return { safe: true, chunks: effectiveChunks };
}

/**
 * 计算全体有效候选集指纹（涵盖来源、成员、顺序、标题、有序关键词、主触发词、轻量预览与正文版本 v1.6.1 §2.5），
 * 用于检索缓存严格核验（关键词修改或重排即使无宿主事件也会失效重检）。
 * @param {ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} entries
 * @returns {string}
 */
export function computeCandidateManifestFingerprint(entries) {
  const parts = entries.map((e) => {
    const orderedTags = Array.isArray(e.tags) ? e.tags.join('\u001f') : '';
    const detailHash = hashStringFNV1a(
      `${e.title}\u0000${orderedTags}\u0000${e.primaryKey || ''}\u0000${e.preview || ''}`,
    );
    return `${e.source}|${e.sourceKey}@${e.version}:${detailHash}`;
  });
  return hashStringFNV1a(parts.join('|'));
}

/**
 * 未来情景记忆模块（v1.8）数据源合并钩子占位函数 (v1.6 §2.4)
 * 按当前会话/角色作用域上下文读取情景记忆词条；v1.6 默认返回空数组。
 *
 * @param {ReturnType<typeof getActiveDocumentScopeContext>} _scopeContext
 * @param {{ signal?: AbortSignal; config?: Record<string, any> }} [_options]
 * @returns {Promise<ReadonlyArray<Omit<import('./strategies/baseStrategy.js').StandardEntry, 'id'>>>}
 */
export async function loadMemoryEntries(_scopeContext, _options = {}) {
  return Object.freeze([]);
}

/**
 * 只读统计单本世界书中已启用的蓝灯（常驻）词条数量、粗估 Token 与特殊宿主机制提示数 (v1.7.0 §2.3.1)
 * 严禁修改任何世界书数据。
 *
 * @param {{ entries?: Record<string, any> } | null | undefined} bookData
 * @returns {{ totalEnabledConstants: number; estimatedTokens: number; specialWarningCount: number }}
 */
export function inspectLorebookConstantEntries(bookData) {
  if (!bookData || typeof bookData !== 'object' || !bookData.entries || typeof bookData.entries !== 'object') {
    return { totalEnabledConstants: 0, estimatedTokens: 0, specialWarningCount: 0 };
  }
  let totalEnabledConstants = 0;
  let estimatedTokens = 0;
  let specialWarningCount = 0;

  for (const entry of Object.values(bookData.entries)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.disable === true || entry.disabled === true) continue;
    if (entry.constant !== true) continue;
    const content = typeof entry.content === 'string' ? entry.content.trim() : '';
    if (!content) continue;

    totalEnabledConstants += 1;
    estimatedTokens += estimateTokensConservative(content);

    const hasSpecialPosition =
      (typeof entry.position === 'number' &&
        Number.isFinite(entry.position) &&
        entry.position !== 0 &&
        entry.position !== 1 &&
        entry.position !== 4) ||
      (typeof entry.position === 'string' && entry.position.trim() !== '') ||
      (typeof entry.outletName === 'string' && entry.outletName.trim() !== '');
    const hasProbability =
      entry.useProbability !== false &&
      typeof entry.probability === 'number' &&
      Number.isFinite(entry.probability) &&
      entry.probability < 100;
    const hasRecursionOrTiming =
      entry.excludeRecursion === true ||
      entry.preventRecursion === true ||
      entry.delayUntilRecursion === true ||
      (typeof entry.delayUntilRecursion === 'number' && entry.delayUntilRecursion > 0) ||
      (typeof entry.sticky === 'number' && entry.sticky > 0) ||
      (typeof entry.cooldown === 'number' && entry.cooldown > 0) ||
      (typeof entry.delay === 'number' && entry.delay > 0);

    if (hasSpecialPosition || hasProbability || hasRecursionOrTiming) {
      specialWarningCount += 1;
    }
  }

  return { totalEnabledConstants, estimatedTokens, specialWarningCount };
}

/**
 * 读取并过滤本轮可用词条（插件侧分层外挂世界书 + 启用且命中作用域的 Markdown 文档 + 预留记忆模块），输出不可变 StandardEntry[] 快照 (v1.7.0 §2.1–§2.3)
 *
 * @param {Record<string, any>} config
 * @param {{ normalizedType: 'normal' | 'swipe' | 'regenerate' | 'continue'; ctx: any }} turnMeta
 * @param {{ signal: AbortSignal }} options
 * @returns {Promise<(
 *   | {
 *       ok: true;
 *       entries: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *       constantEntries: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>;
 *       skippedRestrictedCount: number;
 *       activeDocCount: number;
 *       quarantinedDocCount: number;
 *       unconfirmedAccountPaused: boolean;
 *       dependentBooks: ReadonlyArray<string>;
 *       effectiveBooks: ReadonlyArray<string>;
 *       yieldedDualBoundBooks: ReadonlyArray<{ book: string; scopes: ReadonlyArray<'全局' | '角色' | '聊天' | '人设'>; label: string }>;
 *       hostBindingVerified: boolean;
 *       hostBindingUnverifiedReason: string;
 *       unverifiedPassthroughPausedBooks: ReadonlyArray<string>;
 *     }
 *   | { ok: false; reason: string }
 * )>}
 */
export async function loadCandidateEntries(config, turnMeta, options) {
  if (options.signal.aborted) {
    return { ok: false, reason: 'aborted' };
  }

  const rawPreviewChars = Number(config.retrieval?.indexPreviewChars);
  const previewChars = Number.isFinite(rawPreviewChars)
    ? Math.min(160, Math.max(40, Math.round(rawPreviewChars)))
    : 80;

  // 离线 Mock 演练模式
  if (config.stage1Mock?.enabled) {
    const readDelayMs = Number(config.stage1Mock.readDelayMs) || 0;
    if (readDelayMs > 0) {
      try {
        await abortableDelay(readDelayMs, options.signal);
      } catch {
        return { ok: false, reason: 'aborted' };
      }
    }

    const entries = STAGE1_MOCK_RAW_ENTRIES.map((item, idx) => {
      const version = hashStringFNV1a(`${item.title}\0${item.content}`);
      const isLorebook = item.key.startsWith('lb:');
      /** @type {Readonly<import('./strategies/baseStrategy.js').StandardEntry>} */
      const entry = Object.freeze({
        id: formatShortEntryId(idx),
        sourceKey: item.key,
        version,
        title: item.title,
        content: item.content,
        tags: Object.freeze([...item.tags]),
        source: isLorebook ? 'lorebook' : 'markdown',
        scope: 'global',
        bookName: isLorebook ? 'mock_world' : '',
        primaryKey: isLorebook ? item.tags[0] || '' : '',
        nativeTriggerEligible: false,
        nativeTriggerBlockReason: 'mock_mode',
        preview: buildEntryPreview(item.content, previewChars),
      });
      return entry;
    });

    return {
      ok: true,
      entries: Object.freeze(entries),
      constantEntries: Object.freeze([]),
      skippedRestrictedCount: 0,
      activeDocCount: 1,
      quarantinedDocCount: 0,
      unconfirmedAccountPaused: false,
      dependentBooks: Object.freeze([]),
      effectiveBooks: Object.freeze([]),
      yieldedDualBoundBooks: Object.freeze([]),
      hostBindingVerified: true,
      hostBindingUnverifiedReason: '',
      unverifiedPassthroughPausedBooks: Object.freeze([]),
    };
  }

  const nonConstantOnly = Boolean(config.dataSources?.nonConstantOnly);
  const injectionMode =
    config.retrieval?.injectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first';
  const activeScopeCtx = getActiveDocumentScopeContext(turnMeta.ctx);
  const accountScope = getHostAccountScope(turnMeta.ctx);

  // v1.7.0 §2.1：计算「全局通用 + 当前角色专属」去重并集（每本书只读取一次；角色未知/群聊不启用角色专属书）
  const resolvedBooks = resolveEffectiveWorldbooks(config, {
    accountScopeKey: accountScope.handle,
    charScopeKey: activeScopeCtx.charScopeKey,
    chatScopeKey: activeScopeCtx.chatScopeKey,
    isGroup: activeScopeCtx.isGroup,
  });
  const selectedBooks = resolvedBooks.effectiveBooks.filter(
    (b) => !isDedicatedMemoryBook(b, null, config),
  );

  // v1.6.1 §2.1：读取外挂文档前强制检查账户确认状态、enabled === true、!needsRebind 及双键作用域匹配
  const rawSchemaVersion = Number(config.schemaVersion) || undefined;
  const allMdMetas = Array.isArray(config.dataSources?.markdownDocsMeta)
    ? config.dataSources.markdownDocsMeta
        .map((m) => normalizeMarkdownDocMeta(m, { rawSchemaVersion }))
        .filter((m) => m !== null)
    : [];

  const scopeMatchedDocs = allMdMetas.filter((docMeta) =>
    isMarkdownDocActiveInScope(docMeta, activeScopeCtx),
  );
  const unconfirmedAccountPaused = !accountScope.confirmed && scopeMatchedDocs.length > 0;
  const activeMdMetas = accountScope.confirmed
    ? allMdMetas.filter((docMeta) =>
        isMarkdownDocActiveInScope(docMeta, activeScopeCtx, accountScope),
      )
    : [];

  const memoryEnabled = Boolean(config.memoryConfig?.enabled);

  if (selectedBooks.length === 0 && activeMdMetas.length === 0 && !memoryEnabled) {
    return {
      ok: true,
      entries: Object.freeze([]),
      constantEntries: Object.freeze([]),
      recentMemoryEntries: Object.freeze([]),
      skippedRestrictedCount: 0,
      activeDocCount: 0,
      quarantinedDocCount: 0,
      unconfirmedAccountPaused,
      dependentBooks: Object.freeze([]),
      effectiveBooks: Object.freeze([]),
      yieldedDualBoundBooks: Object.freeze([]),
      hostBindingVerified: true,
      hostBindingUnverifiedReason: '',
      unverifiedPassthroughPausedBooks: Object.freeze([]),
      memorySpaceSig: '',
      memoryBookName: '',
      memoryNativeBindConflict: false,
      memoryNativeBindConflictLabel: '',
    };
  }

  const identities = getActiveFilterIdentities(turnMeta.ctx);
  let skippedRestrictedCount = 0;
  let quarantinedDocCount = 0;

  /** @type {Array<Omit<import('./strategies/baseStrategy.js').StandardEntry, 'id'>>} */
  const collected = [];
  /** @type {Array<Omit<import('./strategies/baseStrategy.js').StandardEntry, 'id'>>} */
  const constantCollected = [];
  /** @type {Array<{ book: string; scopes: ReadonlyArray<'全局' | '角色' | '聊天' | '人设'>; label: string }>} */
  const yieldedDualBoundBooks = [];
  /** @type {string[]} */
  const unverifiedPassthroughPausedBooks = [];

  // 1. 核验宿主 4 个作用域绑定状态并读取过滤所有有效外挂世界书 (v1.7.0 §2.2 & §2.3, v2.0 Batch 1A §2.1)
  let hostBindings = {
    verified: true,
    unverifiedReason: '',
    allSet: /** @type {Set<string>} */ (new Set()),
    getScopesForBook: (/** @type {string} */ _b) => /** @type {Array<'全局' | '角色' | '聊天' | '人设'>} */ ([]),
    formatScopesForBook: (/** @type {string} */ _b) => '',
  };
  if (selectedBooks.length > 0 || memoryEnabled) {
    try {
      hostBindings = await raceWithAbortSignal(
        inspectHostWorldbookBindings(turnMeta.ctx),
        options.signal,
      );
    } catch {
      return { ok: false, reason: options.signal.aborted ? 'aborted' : 'source_unavailable' };
    }
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }
  }

  /** @type {Map<string, Set<string>>} */
  const lorebookKeywordOwners = new Map();

  for (const bookName of selectedBooks) {
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    const hostScopes = hostBindings.getScopesForBook(bookName);
    const isBookHostBound = hostScopes.length > 0;

    // v1.7.0 §2.2.2：默认直注模式下，若确认已由宿主 4 作用域之一绑定，默认让位给宿主原生（同时退出绿灯候选与蓝灯直通）
    if (injectionMode !== 'native_trigger' && isBookHostBound) {
      yieldedDualBoundBooks.push(
        Object.freeze({
          book: bookName,
          scopes: Object.freeze([...hostScopes]),
          label: hostBindings.formatScopesForBook(bookName),
        }),
      );
      continue;
    }

    const bookPassthroughRequested = isBookConstantPassthroughEnabled(config, bookName);
    const bookPassthroughAllowed =
      bookPassthroughRequested && !isBookHostBound && hostBindings.verified;
    if (bookPassthroughRequested && !isBookHostBound && !hostBindings.verified) {
      unverifiedPassthroughPausedBooks.push(bookName);
    }

    let bookData = null;
    try {
      bookData = await raceWithAbortSignal(readHostLorebook(bookName), options.signal);
    } catch {
      return { ok: false, reason: options.signal.aborted ? 'aborted' : 'source_unavailable' };
    }
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    if (!bookData || !bookData.entries || typeof bookData.entries !== 'object') {
      return { ok: false, reason: 'source_unavailable' };
    }

    // v2.0 Batch 1A §2.1.2：即使专属记忆书被改名，也通过内部 __SR_MEM_META__ 锚点同步排除出普通外挂候选
    if (isDedicatedMemoryBook(bookName, bookData, config)) {
      continue;
    }

    const rawEntries = Object.entries(bookData.entries).map(([dictKey, val]) => ({
      dictKey,
      entry: val,
    }));

    rawEntries.sort((a, b) => {
      const uidA = Number(a.entry?.uid ?? a.dictKey);
      const uidB = Number(b.entry?.uid ?? b.dictKey);
      if (Number.isFinite(uidA) && Number.isFinite(uidB) && uidA !== uidB) {
        return uidA - uidB;
      }
      return String(a.dictKey).localeCompare(String(b.dictKey));
    });

    const bookSources = resolvedBooks.sourcesByBook[bookName] || ['global'];
    const entryScope = bookSources.includes('character') ? 'character' : 'global';

    for (const { dictKey, entry } of rawEntries) {
      if (!entry || typeof entry !== 'object') continue;

      if (entry.disable === true || entry.disabled === true) {
        continue;
      }

      const uid = entry.uid !== undefined && entry.uid !== null ? String(entry.uid) : String(dictKey);
      const sourceKey = `lb:${bookName}:${uid}`;
      const primaryKeys = Array.isArray(entry.key)
        ? entry.key.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
        : [];
      const secondaryKeys = Array.isArray(entry.keysecondary)
        ? entry.keysecondary.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
        : [];

      // 登记本书所有启用词条的普通关键词归属，用于识别跨条目同词冲突（即便部分条目因常驻或限制被跳过）
      for (const pk of primaryKeys) {
        if (!isPlainTriggerKeyword(pk)) continue;
        const lower = pk.toLowerCase();
        if (!lorebookKeywordOwners.has(lower)) {
          lorebookKeywordOwners.set(lower, new Set());
        }
        lorebookKeywordOwners.get(lower)?.add(sourceKey);
      }

      // v1.7.0 §2.3：受控蓝灯（常驻）直通词条独立通道，绝不送入绿灯候选目录或全文列表
      if (entry.constant === true) {
        if (bookPassthroughAllowed) {
          const constRestriction = evaluateLorebookEntryRestrictions(entry, {
            normalizedType: turnMeta.normalizedType,
            identities,
          });
          if (!constRestriction.allowed) {
            if (constRestriction.restrictedSkip) {
              skippedRestrictedCount += 1;
            }
            continue;
          }
          const constContent = typeof entry.content === 'string' ? entry.content.trim() : '';
          if (!constContent) {
            continue;
          }
          const commentTitle = typeof entry.comment === 'string' ? entry.comment.trim() : '';
          const fallbackKeyTitle = primaryKeys.slice(0, 3).join(', ');
          const constTitle =
            commentTitle || fallbackKeyTitle || `C${String(constantCollected.length + 1).padStart(3, '0')}`;
          const constVersion = hashStringFNV1a(`${constTitle}\0${constContent}`);
          constantCollected.push({
            sourceKey,
            version: constVersion,
            title: constTitle,
            content: constContent,
            tags: Object.freeze(Array.from(new Set([...primaryKeys, ...secondaryKeys]))),
            source: 'lorebook',
            scope: entryScope,
            bookName,
            primaryKey: '',
            nativeTriggerEligible: false,
            nativeTriggerBlockReason: 'constant_passthrough',
            preview: buildEntryPreview(constContent, previewChars),
            meta: { passthroughConstant: true },
          });
          continue;
        }
        // 若本书请求了蓝灯直通但因宿主绑定未确认被暂停，或默认 nonConstantOnly 为真，一律不送入绿灯检索
        if (nonConstantOnly || bookPassthroughRequested) {
          continue;
        }
      }

      const restrictionRes = evaluateLorebookEntryRestrictions(entry, {
        normalizedType: turnMeta.normalizedType,
        identities,
      });
      if (!restrictionRes.allowed) {
        if (restrictionRes.restrictedSkip) {
          skippedRestrictedCount += 1;
        }
        continue;
      }

      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!content) {
        continue;
      }

      const tags = Array.from(new Set([...primaryKeys, ...secondaryKeys]));
      const plainPrimaryKey = primaryKeys.find((k) => isPlainTriggerKeyword(k)) || '';

      // 判定单条世界书词条是否满足原生触发的可靠触发条件（冲突判定在全部书读取完成后统一收口）
      let nativeTriggerEligible = true;
      let nativeTriggerBlockReason = '';
      if (!plainPrimaryKey) {
        nativeTriggerEligible = false;
        nativeTriggerBlockReason = 'no_plain_primary_key';
      } else if (entry.selective === true && secondaryKeys.length > 0) {
        nativeTriggerEligible = false;
        nativeTriggerBlockReason = 'selective_secondary_required';
      } else if (
        entry.useProbability !== false &&
        typeof entry.probability === 'number' &&
        Number.isFinite(entry.probability) &&
        entry.probability < 100
      ) {
        nativeTriggerEligible = false;
        nativeTriggerBlockReason = 'probabilistic_entry';
      } else if (entry.caseSensitive === true && entry.matchWholeWords === true && !isBookHostBound) {
        nativeTriggerEligible = false;
        nativeTriggerBlockReason = 'book_not_host_bound';
      } else if (!isBookHostBound) {
        nativeTriggerEligible = false;
        nativeTriggerBlockReason = 'book_not_host_bound';
      }

      // P1-05：词条无标题/注释且无关键词时，使用中性临时编号兜底，绝不带书名或 UID
      const commentTitle = typeof entry.comment === 'string' ? entry.comment.trim() : '';
      const fallbackKeyTitle = primaryKeys.slice(0, 3).join(', ');
      const title = commentTitle || fallbackKeyTitle || formatShortEntryId(collected.length);

      const version = hashStringFNV1a(`${title}\0${content}`);

      collected.push({
        sourceKey,
        version,
        title,
        content,
        tags: Object.freeze(tags),
        source: 'lorebook',
        scope: entryScope,
        bookName,
        primaryKey: plainPrimaryKey,
        nativeTriggerEligible,
        nativeTriggerBlockReason,
        preview: buildEntryPreview(content, previewChars),
      });
    }
  }

  // 统一收口已知同关键词冲突：若多个启用词条共用同一触发词，降级回退直接原文注入，避免误激活无关条目
  for (const item of collected) {
    if (item.source === 'lorebook' && item.primaryKey) {
      const owners = lorebookKeywordOwners.get(item.primaryKey.toLowerCase());
      if (owners && owners.size > 1) {
        item.nativeTriggerEligible = false;
        item.nativeTriggerBlockReason = 'keyword_collision';
      }
    }
  }

  // 2. 读取启用且命中作用域的持久化 Markdown / TXT 文档并严格校验 docId / version / chunkCount / 存量凭证安全 (P1-04 & v1.6.1 §2.1)
  for (const docMeta of activeMdMetas) {
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    let docRecord = null;
    try {
      docRecord = await raceWithAbortSignal(
        loadMarkdownDocument(docMeta.docId, {
          accountHandle: accountScope.handle,
          accountConfirmed: accountScope.confirmed,
          expectedVersion: typeof docMeta.version === 'string' ? docMeta.version : undefined,
        }),
        options.signal,
      );
    } catch {
      return { ok: false, reason: options.signal.aborted ? 'aborted' : 'source_unavailable' };
    }
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    // 严格校验文档元数据与持久化载荷一致性（用例 33）
    if (!docRecord || typeof docRecord !== 'object') {
      return { ok: false, reason: 'source_unavailable' };
    }
    if (docRecord.docId !== docMeta.docId) {
      return { ok: false, reason: 'source_unavailable' };
    }
    if (
      typeof docMeta.version !== 'string' ||
      !docMeta.version ||
      docRecord.version !== docMeta.version
    ) {
      return { ok: false, reason: 'source_unavailable' };
    }
    const expectedCount = Number(docMeta.chunkCount);
    if (
      !Array.isArray(docRecord.chunks) ||
      !Number.isInteger(expectedCount) ||
      expectedCount <= 0 ||
      docRecord.chunks.length !== expectedCount
    ) {
      return { ok: false, reason: 'source_unavailable' };
    }

    // 校验块索引完整性（防止缺块、重复块或空块）
    const seenChunkIndices = new Set();
    /** @type {Array<{ chunkIdx: number; title: string; content: string; version: string }>} */
    const validatedChunks = [];
    for (let idx = 0; idx < docRecord.chunks.length; idx += 1) {
      const chunk = docRecord.chunks[idx];
      if (!chunk || typeof chunk !== 'object') {
        return { ok: false, reason: 'source_unavailable' };
      }
      const chunkIdx = chunk.chunkIdx;
      if (
        !Number.isInteger(chunkIdx) ||
        chunkIdx < 0 ||
        chunkIdx >= expectedCount ||
        seenChunkIndices.has(chunkIdx)
      ) {
        return { ok: false, reason: 'source_unavailable' };
      }
      if (typeof chunk.content !== 'string' || !chunk.content.trim()) {
        return { ok: false, reason: 'source_unavailable' };
      }
      seenChunkIndices.add(chunkIdx);

      const safeTitle = sanitizeDocumentChunkTitle(
        chunk.title,
        docRecord.name || docMeta.name || '',
        chunkIdx,
      );
      const content = chunk.content.trim();
      const version =
        typeof chunk.version === 'string' && chunk.version
          ? chunk.version
          : hashStringFNV1a(`${safeTitle}\0${content}`);

      validatedChunks.push({ chunkIdx, title: safeTitle, content, version });
    }

    if (seenChunkIndices.size !== expectedCount) {
      return { ok: false, reason: 'source_unavailable' };
    }

    validatedChunks.sort((a, b) => a.chunkIdx - b.chunkIdx);

    // v1.6.1 §2.1：存量文档凭证/二进制/一致性核验，命中疑似凭证仅本地隔离，绝不进入目录/全文/缓存/调试/主提示
    const safetyCheck = verifyLoadedMarkdownDocSafety(docRecord, validatedChunks);
    if (!safetyCheck.safe) {
      quarantinedDocCount += 1;
      continue;
    }

    for (const vc of safetyCheck.chunks) {
      collected.push({
        sourceKey: `md:${docMeta.docId}:${vc.chunkIdx}`,
        version: vc.version,
        title: vc.title,
        content: vc.content,
        tags: Object.freeze([]),
        source: 'markdown',
        scope: docMeta.scope === 'chat' || docMeta.scope === 'character' ? docMeta.scope : 'global',
        bookName: '',
        primaryKey: '',
        nativeTriggerEligible: false,
        nativeTriggerBlockReason: 'markdown_direct_only',
        preview: buildEntryPreview(vc.content, previewChars),
      });
    }
  }

  // 3. 前尘专属记忆数据源加载（v2.0 Batch 1A §2.4：独立 source: 'memory'，近期衔接直发移出目录，跨界与更早历史进入按需候选）
  /** @type {Array<Omit<import('./strategies/baseStrategy.js').StandardEntry, 'id'>>} */
  const recentMemoryCollected = [];
  let memorySpaceSig = '';
  let memoryBookName = '';
  let memoryNativeBindConflict = false;
  let memoryNativeBindConflictLabel = '';
  let memLiveStateBlock = null;

  if (memoryEnabled) {
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }
    let memLoad = null;
    try {
      memLoad = await raceWithAbortSignal(
        loadActiveMemoryForRetrieval(turnMeta.ctx, config, {
          hostBindings,
          signal: options.signal,
          previewChars,
        }),
        options.signal,
      );
    } catch {
      return { ok: false, reason: options.signal.aborted ? 'aborted' : 'source_unavailable' };
    }
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    if (memLoad) {
      memorySpaceSig = memLoad.memorySpaceSig || '';
      memoryBookName = memLoad.bookName || '';
      memoryNativeBindConflict = Boolean(memLoad.nativeBindConflict);
      memoryNativeBindConflictLabel = memLoad.nativeBindConflictLabel || '';
      memLiveStateBlock = memLoad.liveStateBlock || null;

      for (const recentMem of memLoad.recentDirectEntries || []) {
        if (!recentMem || typeof recentMem.content !== 'string' || !recentMem.content.trim()) continue;
        recentMemoryCollected.push({
          sourceKey: recentMem.sourceKey,
          version: recentMem.version || hashStringFNV1a(`${recentMem.title || ''}\0${recentMem.content}`),
          title: recentMem.title,
          content: recentMem.content.trim(),
          tags: Object.freeze(Array.isArray(recentMem.tags) ? [...recentMem.tags] : []),
          source: 'memory',
          scope: 'chat',
          bookName: recentMem.bookName || memoryBookName,
          primaryKey: '',
          nativeTriggerEligible: false,
          nativeTriggerBlockReason: 'memory_direct_only',
          preview: recentMem.preview || buildEntryPreview(recentMem.content, previewChars),
          meta: recentMem.meta,
        });
      }

      for (const mem of memLoad.onDemandEntries || []) {
        if (!mem || typeof mem.content !== 'string' || !mem.content.trim()) continue;
        collected.push({
          sourceKey: mem.sourceKey,
          version: mem.version || hashStringFNV1a(`${mem.title || ''}\0${mem.content}`),
          title: mem.title || formatShortEntryId(collected.length),
          content: mem.content.trim(),
          tags: Object.freeze(Array.isArray(mem.tags) ? [...mem.tags] : []),
          source: 'memory',
          scope: 'chat',
          bookName: mem.bookName || memoryBookName,
          primaryKey: '',
          nativeTriggerEligible: false,
          nativeTriggerBlockReason: 'memory_direct_only',
          preview: mem.preview || buildEntryPreview(mem.content, previewChars),
          meta: mem.meta,
        });
      }
    }
  }

  // 4. 分配仅限本轮请求内有效的临时短 ID (E001/C001/M001...) 并冻结整个快照
  const frozenEntries = collected.map((item, idx) =>
    Object.freeze({
      id: formatShortEntryId(idx),
      sourceKey: item.sourceKey,
      version: item.version,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source: item.source,
      scope: item.scope,
      bookName: item.bookName || '',
      primaryKey: item.primaryKey || '',
      nativeTriggerEligible: Boolean(item.nativeTriggerEligible),
      nativeTriggerBlockReason: item.nativeTriggerBlockReason || '',
      preview: item.preview || '',
      ...(item.meta ? { meta: Object.freeze({ ...item.meta }) } : {}),
    }),
  );

  const frozenConstantEntries = constantCollected.map((item, idx) =>
    Object.freeze({
      id: `C${String(idx + 1).padStart(3, '0')}`,
      sourceKey: item.sourceKey,
      version: item.version,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source: item.source,
      scope: item.scope,
      bookName: item.bookName || '',
      primaryKey: '',
      nativeTriggerEligible: false,
      nativeTriggerBlockReason: 'constant_passthrough',
      preview: item.preview || '',
      meta: Object.freeze({ passthroughConstant: true }),
    }),
  );

  const frozenRecentMemoryEntries = recentMemoryCollected.map((item, idx) =>
    Object.freeze({
      id: `M${String(idx + 1).padStart(3, '0')}`,
      sourceKey: item.sourceKey,
      version: item.version,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source: /** @type {const} */ ('memory'),
      scope: /** @type {const} */ ('chat'),
      bookName: item.bookName || memoryBookName,
      primaryKey: '',
      nativeTriggerEligible: false,
      nativeTriggerBlockReason: 'memory_direct_only',
      preview: item.preview || '',
      ...(item.meta ? { meta: Object.freeze({ ...item.meta }) } : {}),
    }),
  );

  const allDependentBooks =
    memoryBookName && !selectedBooks.includes(memoryBookName)
      ? [...selectedBooks, memoryBookName]
      : [...selectedBooks];

  return {
    ok: true,
    entries: Object.freeze(frozenEntries),
    constantEntries: Object.freeze(frozenConstantEntries),
    recentMemoryEntries: Object.freeze(frozenRecentMemoryEntries),
    skippedRestrictedCount,
    activeDocCount: activeMdMetas.length - quarantinedDocCount,
    quarantinedDocCount,
    unconfirmedAccountPaused,
    dependentBooks: Object.freeze(allDependentBooks),
    effectiveBooks: Object.freeze(selectedBooks),
    yieldedDualBoundBooks: Object.freeze(yieldedDualBoundBooks),
    hostBindingVerified: hostBindings.verified,
    hostBindingUnverifiedReason: hostBindings.unverifiedReason,
    unverifiedPassthroughPausedBooks: Object.freeze(unverifiedPassthroughPausedBooks),
    memorySpaceSig,
    memoryBookName,
    memoryNativeBindConflict,
    memoryNativeBindConflictLabel,
    liveStateBlock: memLiveStateBlock,
  };
}
