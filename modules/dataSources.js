// @ts-check
/**
 * ST-SmartRetriever 双模数据源层 (dataSources.js)
 * 支持现有世界书（Lorebook）与独立 Markdown/TXT 文档同时启用并汇总，输出不可变 StandardEntry[]。
 *
 * 严格遵循 TECH_SPEC_v1.2 §4.1：
 * 1. 世界书发送前强制过滤：
 *    - 排除已禁用词条（基准字段名为 entry.disable，兼容 entry.disabled）
 *    - 可选仅读取非蓝灯（entry.constant !== true）非常驻词条
 *    - 按宿主差异处理角色、标签、人设与生成类型限制（TT 角色条件为对象，ST 为数组）；
 *      遇到无法识别的限制默认排除（fail-closed），并统计 skippedRestrictedCount
 *    - 若任一已勾选的世界书读取失败，立即跳过本次检索并标记 source_unavailable
 * 2. Markdown / TXT 文档：
 *    - 在导入时完成拆分与字符数预统计（二级/三级标题、忽略代码围栏、保留首标题前导言、无标题整篇保留、重名标题追加序号）
 *    - 经 storage.js 持久化至 TT api.extension.store 或 ST IndexedDB，编辑/删除更新数据版本号
 */

import { hashStringFNV1a, mutateConfig } from './config.js';
import {
  getActiveFilterIdentities,
  getHostAccountHandle,
  readHostLorebook,
} from './hostAdapter.js';
import {
  deleteMarkdownDocumentRaw,
  loadMarkdownDocument,
  runSerialDocTask,
  writeMarkdownDocumentRaw,
} from './storage.js';
import { countUnicodeChars } from './strategies/baseStrategy.js';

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
 * 格式化本轮临时短 ID（如 E001, E002）
 * @param {number} index 0-based
 * @returns {string}
 */
export function formatShortEntryId(index) {
  return `E${String(index + 1).padStart(3, '0')}`;
}

/**
 * 按 TECH_SPEC §4.1 规则拆分 Markdown / TXT 文档（导入期预拆分）
 * - 按二级/三级标题 (`## ` / `### `) 拆分
 * - 忽略代码围栏 (``` 或 ~~~) 内的伪标题
 * - 首个标题前的正文单独保留为一条
 * - 无标题纯文本整篇作为一条
 * - 重名标题按位置追加序号区分
 *
 * @param {string} docName
 * @param {string} rawText
 * @returns {Array<{ title: string; content: string }>}
 */
export function splitMarkdownContent(docName, rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return [];
  }

  const baseTitle = (docName || '未命名文档').replace(/\.(md|txt)$/i, '').trim() || '未命名文档';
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
            rawTitle: currentTitle || `${baseTitle}（导言）`,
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
      rawTitle: currentTitle || baseTitle,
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
 * 生成符合 TauriTavern api.extension.store 命名约束 `[A-Za-z0-9_.-]` 的文档唯一 ID
 * @returns {string}
 */
function generateSafeDocId() {
  const rand = Math.random().toString(36).slice(2, 8).replace(/[^A-Za-z0-9]/g, 'x');
  return `doc_${Date.now()}_${rand}`;
}

/**
 * 导入（上传或粘贴）Markdown / TXT 文档，在导入期完成拆分、字符预统计与持久化 (§4.1.2)
 *
 * @param {{ name: string; rawText: string; existingDocId?: string }} input
 * @param {() => any} getContextFn
 * @returns {Promise<{ ok: true; meta: Record<string, any> } | { ok: false; reason: string }>}
 */
export async function importAndPersistMarkdownDoc(input, getContextFn) {
  const cleanName = String(input.name || '未命名设定.md').trim() || '未命名设定.md';
  const chunksRaw = splitMarkdownContent(cleanName, input.rawText);
  if (chunksRaw.length === 0) {
    return { ok: false, reason: 'empty_document' };
  }

  const docId =
    typeof input.existingDocId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.existingDocId)
      ? input.existingDocId
      : generateSafeDocId();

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

  const docVersion = hashStringFNV1a(
    `${cleanName}|${preparedChunks.map((c) => `${c.chunkIdx}:${c.version}`).join(',')}`,
  );
  const updatedAt = new Date().toISOString();

  const meta = {
    docId,
    name: cleanName,
    version: docVersion,
    chunkCount: preparedChunks.length,
    charCount: totalChars,
    updatedAt,
  };

  return runSerialDocTask(docId, async () => {
    const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
    const accountHandle = getHostAccountHandle(ctx);

    await writeMarkdownDocumentRaw(
      docId,
      {
        ...meta,
        chunks: preparedChunks,
      },
      { accountHandle },
    );

    mutateConfig(
      getContextFn,
      (draft) => {
        const list = Array.isArray(draft.dataSources.markdownDocsMeta)
          ? draft.dataSources.markdownDocsMeta.filter((m) => m && m.docId !== docId)
          : [];
        list.push(meta);
        draft.dataSources.markdownDocsMeta = list;
      },
      { reason: 'markdown_doc_imported', bumpVersion: true },
    );

    return { ok: /** @type {const} */ (true), meta };
  });
}

/**
 * 删除已导入的 Markdown / TXT 文档并清理持久化存储与版本号 (§4.1.2)
 *
 * @param {string} docId
 * @param {() => any} getContextFn
 * @returns {Promise<void>}
 */
export async function removePersistedMarkdownDoc(docId, getContextFn) {
  if (!docId) return;
  await runSerialDocTask(docId, async () => {
    const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
    const accountHandle = getHostAccountHandle(ctx);

    await deleteMarkdownDocumentRaw(docId, { accountHandle });

    mutateConfig(
      getContextFn,
      (draft) => {
        if (Array.isArray(draft.dataSources.markdownDocsMeta)) {
          draft.dataSources.markdownDocsMeta = draft.dataSources.markdownDocsMeta.filter(
            (m) => m && m.docId !== docId,
          );
        }
      },
      { reason: 'markdown_doc_removed', bumpVersion: true },
    );
  });
}

/**
 * 检查字符串数组条件是否全部为合法字符串，并在给定身份集合上求值
 * @param {any[]} arr
 * @param {ReadonlySet<string>} activeTokens
 * @returns {{ recognized: true; matched: boolean } | { recognized: false }}
 */
function matchIdentityTokenList(arr, activeTokens) {
  let matched = false;
  for (const item of arr) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (activeTokens.has(trimmed) || activeTokens.has(trimmed.toLowerCase())) {
        matched = true;
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      // 兼容部分对象元素 { name?: string, avatar?: string }
      const candidateName = typeof item.name === 'string' ? item.name.trim() : '';
      const candidateAvatar = typeof item.avatar === 'string' ? item.avatar.trim() : '';
      if (!candidateName && !candidateAvatar) {
        return { recognized: false };
      }
      if (
        (candidateName && (activeTokens.has(candidateName) || activeTokens.has(candidateName.toLowerCase()))) ||
        (candidateAvatar && (activeTokens.has(candidateAvatar) || activeTokens.has(candidateAvatar.toLowerCase())))
      ) {
        matched = true;
      }
    } else {
      return { recognized: false };
    }
  }
  return { recognized: true, matched };
}

/**
 * 评估单条世界书词条的角色、标签、人设与生成类型限制 (§4.1.1)
 * - 兼容 TauriTavern（characterFilter 为对象 { isExclude, names, tags }）与 SillyTavern（数组或对象形态）
 * - 遇到任何无法识别或当前无法核实的限制条件，默认返回 { allowed: false, reason: 'unrecognized_or_restricted' }（fail-closed）
 *
 * @param {Record<string, any>} entry
 * @param {{
 *   normalizedType: 'normal' | 'swipe' | 'regenerate';
 *   identities: ReturnType<typeof getActiveFilterIdentities>;
 * }} filterCtx
 * @returns {{ allowed: boolean; restrictedSkip: boolean }}
 */
export function evaluateLorebookEntryRestrictions(entry, filterCtx) {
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

  // 2. 角色与标签限制（TT 对象形态 vs ST 数组/对象形态）
  const cf = entry.characterFilter ?? entry.characters;
  if (cf !== undefined && cf !== null) {
    if (Array.isArray(cf)) {
      // ST 数组形态：characterFilter: ['Alice', 'Bob']
      const nonEmpty = cf.filter((x) => !(typeof x === 'string' && !x.trim()));
      if (nonEmpty.length > 0) {
        if (filterCtx.identities.characterTokens.size === 0) {
          return { allowed: false, restrictedSkip: true };
        }
        const check = matchIdentityTokenList(nonEmpty, filterCtx.identities.characterTokens);
        if (!check.recognized) {
          return { allowed: false, restrictedSkip: true };
        }
        const isExclude = Boolean(entry.characterFilterExclude ?? entry.excludeCharacters ?? false);
        const pass = isExclude ? !check.matched : check.matched;
        if (!pass) {
          return { allowed: false, restrictedSkip: true };
        }
      }
    } else if (typeof cf === 'object') {
      // TT / ST 对象形态：{ isExclude: boolean, names: [...], tags: [...] }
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
        let matchedAny = false;

        if (activeNames.length > 0) {
          if (filterCtx.identities.characterTokens.size === 0) {
            return { allowed: false, restrictedSkip: true };
          }
          const nameCheck = matchIdentityTokenList(activeNames, filterCtx.identities.characterTokens);
          if (!nameCheck.recognized) {
            return { allowed: false, restrictedSkip: true };
          }
          if (nameCheck.matched) matchedAny = true;
        }

        if (activeTags.length > 0) {
          // 若宿主上下文未暴露角色标签映射，无法核实标签限制，保守排除
          if (!filterCtx.identities.characterTags) {
            return { allowed: false, restrictedSkip: true };
          }
          const tagCheck = matchIdentityTokenList(activeTags, filterCtx.identities.characterTags);
          if (!tagCheck.recognized) {
            return { allowed: false, restrictedSkip: true };
          }
          if (tagCheck.matched) matchedAny = true;
        }

        const isExclude = Boolean(cf.isExclude);
        const pass = isExclude ? !matchedAny : matchedAny;
        if (!pass) {
          return { allowed: false, restrictedSkip: true };
        }
      }
    } else {
      // 非数组亦非对象的未知 characterFilter 形态
      return { allowed: false, restrictedSkip: true };
    }
  }

  // 3. 人设（Persona）限制（兼容数组与对象形态）
  const pf = entry.personaFilter ?? entry.personas;
  if (pf !== undefined && pf !== null) {
    if (Array.isArray(pf)) {
      const nonEmpty = pf.filter((x) => !(typeof x === 'string' && !x.trim()));
      if (nonEmpty.length > 0) {
        if (filterCtx.identities.personaTokens.size === 0) {
          return { allowed: false, restrictedSkip: true };
        }
        const check = matchIdentityTokenList(nonEmpty, filterCtx.identities.personaTokens);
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
        if (filterCtx.identities.personaTokens.size === 0) {
          return { allowed: false, restrictedSkip: true };
        }
        const check = matchIdentityTokenList(nonEmpty, filterCtx.identities.personaTokens);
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
 * 计算全体有效候选集指纹（涵盖成员、顺序、标题与正文版本），用于 §4.3 检索缓存严格核验
 * @param {ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>} entries
 * @returns {string}
 */
export function computeCandidateManifestFingerprint(entries) {
  const parts = entries.map((e) => `${e.sourceKey}@${e.version}:${hashStringFNV1a(e.title)}`);
  return hashStringFNV1a(parts.join('|'));
}

/**
 * 读取并过滤本轮可用词条（现有世界书 + 持久化 Markdown 文档），输出不可变 StandardEntry[] 快照
 *
 * @param {Record<string, any>} config
 * @param {{ normalizedType: 'normal' | 'swipe' | 'regenerate'; ctx: any }} turnMeta
 * @param {{ signal: AbortSignal }} options
 * @returns {Promise<(
 *   | { ok: true; entries: ReadonlyArray<Readonly<import('./strategies/baseStrategy.js').StandardEntry>>; skippedRestrictedCount: number }
 *   | { ok: false; reason: string }
 * )>}
 */
export async function loadCandidateEntries(config, turnMeta, options) {
  if (options.signal.aborted) {
    return { ok: false, reason: 'aborted' };
  }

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
      /** @type {Readonly<import('./strategies/baseStrategy.js').StandardEntry>} */
      const entry = Object.freeze({
        id: formatShortEntryId(idx),
        sourceKey: item.key,
        version,
        title: item.title,
        content: item.content,
        tags: Object.freeze([...item.tags]),
        source: item.key.startsWith('lb:') ? 'lorebook' : 'markdown',
      });
      return entry;
    });

    return {
      ok: true,
      entries: Object.freeze(entries),
      skippedRestrictedCount: 0,
    };
  }

  const selectedBooks = Array.isArray(config.dataSources?.lorebooks)
    ? config.dataSources.lorebooks.filter((b) => typeof b === 'string' && b.trim())
    : [];
  const nonConstantOnly = Boolean(config.dataSources?.nonConstantOnly);
  const mdMetas = Array.isArray(config.dataSources?.markdownDocsMeta)
    ? config.dataSources.markdownDocsMeta.filter((m) => m && typeof m.docId === 'string')
    : [];

  if (selectedBooks.length === 0 && mdMetas.length === 0) {
    return {
      ok: true,
      entries: Object.freeze([]),
      skippedRestrictedCount: 0,
    };
  }

  const identities = getActiveFilterIdentities(turnMeta.ctx);
  let skippedRestrictedCount = 0;

  /** @type {Array<Omit<import('./strategies/baseStrategy.js').StandardEntry, 'id'>>} */
  const collected = [];

  // 1. 读取并强制过滤所有已勾选的世界书 (§4.1.1)
  for (const rawName of selectedBooks) {
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }
    const bookName = rawName.trim();
    const bookData = await readHostLorebook(bookName);

    // 若任一已勾选的世界书读取失败，跳过本次检索并标记 source_unavailable，绝不把局部结果当完整筛选
    if (!bookData || !bookData.entries || typeof bookData.entries !== 'object') {
      return { ok: false, reason: 'source_unavailable' };
    }

    const rawEntries = Object.entries(bookData.entries).map(([dictKey, val]) => ({
      dictKey,
      entry: val,
    }));

    // 按 uid / dictKey 确定性排序，保证候选集顺序跨轮次稳定
    rawEntries.sort((a, b) => {
      const uidA = Number(a.entry?.uid ?? a.dictKey);
      const uidB = Number(b.entry?.uid ?? b.dictKey);
      if (Number.isFinite(uidA) && Number.isFinite(uidB) && uidA !== uidB) {
        return uidA - uidB;
      }
      return String(a.dictKey).localeCompare(String(b.dictKey));
    });

    for (const { dictKey, entry } of rawEntries) {
      if (!entry || typeof entry !== 'object') continue;

      // 强制排除已禁用词条（注意基准版本字段名为 entry.disable）
      if (entry.disable === true || entry.disabled === true) {
        continue;
      }

      // 非蓝灯过滤：开启时排除常驻蓝灯词条 (entry.constant === true)
      if (nonConstantOnly && entry.constant === true) {
        continue;
      }

      // 角色、标签、人设与生成类型限制过滤（含未知限制默认排除与跳过计数）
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

      const uid = entry.uid !== undefined && entry.uid !== null ? String(entry.uid) : String(dictKey);
      const primaryKeys = Array.isArray(entry.key)
        ? entry.key.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
        : [];
      const secondaryKeys = Array.isArray(entry.keysecondary)
        ? entry.keysecondary.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
        : [];
      const tags = Array.from(new Set([...primaryKeys, ...secondaryKeys]));

      const commentTitle = typeof entry.comment === 'string' ? entry.comment.trim() : '';
      const fallbackKeyTitle = primaryKeys.slice(0, 3).join(', ');
      const title = commentTitle || fallbackKeyTitle || `${bookName} #${uid}`;

      const sourceKey = `lb:${bookName}:${uid}`;
      const version = hashStringFNV1a(`${title}\0${content}`);

      collected.push({
        sourceKey,
        version,
        title,
        content,
        tags: Object.freeze(tags),
        source: 'lorebook',
      });
    }
  }

  // 2. 读取持久化 Markdown / TXT 文档拆分词条 (§4.1.2)
  const accountHandle = getHostAccountHandle(turnMeta.ctx);
  for (const docMeta of mdMetas) {
    if (options.signal.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    let docRecord = null;
    try {
      docRecord = await loadMarkdownDocument(docMeta.docId, { accountHandle });
    } catch {
      return { ok: false, reason: 'source_unavailable' };
    }

    if (!docRecord || !Array.isArray(docRecord.chunks)) {
      return { ok: false, reason: 'source_unavailable' };
    }

    for (let idx = 0; idx < docRecord.chunks.length; idx += 1) {
      const chunk = docRecord.chunks[idx];
      if (!chunk || typeof chunk.content !== 'string' || !chunk.content.trim()) {
        continue;
      }
      const chunkIdx = typeof chunk.chunkIdx === 'number' ? chunk.chunkIdx : idx;
      const title =
        typeof chunk.title === 'string' && chunk.title.trim()
          ? chunk.title.trim()
          : `${docRecord.name || docMeta.name || '文档'} #${chunkIdx + 1}`;
      const content = chunk.content.trim();
      const version =
        typeof chunk.version === 'string' && chunk.version
          ? chunk.version
          : hashStringFNV1a(`${title}\0${content}`);

      collected.push({
        sourceKey: `md:${docMeta.docId}:${chunkIdx}`,
        version,
        title,
        content,
        tags: Object.freeze([]),
        source: 'markdown',
      });
    }
  }

  // 3. 分配仅限本轮请求内有效的临时短 ID (E001, E002...) 并冻结整个快照
  const frozenEntries = collected.map((item, idx) =>
    Object.freeze({
      id: formatShortEntryId(idx),
      sourceKey: item.sourceKey,
      version: item.version,
      title: item.title,
      content: item.content,
      tags: item.tags,
      source: item.source,
    }),
  );

  return {
    ok: true,
    entries: Object.freeze(frozenEntries),
    skippedRestrictedCount,
  };
}
