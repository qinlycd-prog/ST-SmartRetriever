// @ts-check
/**
 * ST-SmartRetriever v2.0 Batch 1B 实体记忆卡纯逻辑模块 (memoryEntities.js)
 *
 * 严格模块边界：
 * - 纯函数与数据结构归一化：负责角色动态卡 (character) 与任务/约定卡 (quest) 的
 *   稳定 entityId 分配、别名匹配、出场校验、卷宗已有 vs 新 NPC 分流、
 *   新 NPC 原话本地正文证据校验、状态机与证据力度校验、增量合并及快照回退
 * - 严禁操作 DOM、网络或宿主提示词，严禁引入第三方依赖
 */

import { hashStringFNV1a } from './config.js';
import { sanitizeDiagnosticText } from './parser.js';

/**
 * @typedef {'lorebook' | 'new_npc'} CharacterSourceOrigin
 */

/**
 * @typedef {'active' | 'shelved' | 'completed' | 'failed'} QuestStatus
 */

/**
 * @typedef {'plan' | 'hearsay' | 'speculation' | 'committed' | 'completed'} QuestEvidenceLevel
 */

/**
 * @typedef {{
 *   text: string;
 *   verified: boolean;
 *   floor: number | null;
 * }} VerifiedQuoteItem
 */

/**
 * @typedef {{
 *   title: string;
 *   keys: string[];
 *   content: string;
 * }} StaticLoreMatchItem
 */

const QUEST_STATUS_LABELS = Object.freeze({
  active: '进行中',
  shelved: '搁置中',
  completed: '已完成',
  failed: '搁置中',
});

const UNICODE_ROMANS = ['', 'Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ', 'Ⅴ', 'Ⅵ', 'Ⅶ', 'Ⅷ', 'Ⅸ', 'Ⅹ', 'Ⅺ', 'Ⅻ'];
const UNICODE_TO_ASCII_ROMAN = Object.freeze({
  'Ⅰ': 'I',
  'Ⅱ': 'II',
  'Ⅲ': 'III',
  'Ⅳ': 'IV',
  'Ⅴ': 'V',
  'Ⅵ': 'VI',
  'Ⅶ': 'VII',
  'Ⅷ': 'VIII',
  'Ⅸ': 'IX',
  'Ⅹ': 'X',
  'Ⅺ': 'XI',
  'Ⅻ': 'XII',
});

/**
 * 正整数转规范 Unicode 罗马数字（1→Ⅰ, 2→Ⅱ, …, 12→Ⅻ，v2.0.10 S2）
 * @param {number} num
 * @returns {string}
 */
export function toRomanNumeral(num) {
  const n = Math.max(1, Math.floor(Number(num) || 1));
  if (n < UNICODE_ROMANS.length) return UNICODE_ROMANS[n];
  const pairs = [
    [1000, 'M'],
    [900, 'CM'],
    [500, 'D'],
    [400, 'CD'],
    [100, 'C'],
    [90, 'XC'],
    [50, 'L'],
    [40, 'XL'],
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ];
  let rem = n;
  let out = '';
  for (const [val, sym] of pairs) {
    while (rem >= /** @type {number} */ (val)) {
      out += sym;
      rem -= /** @type {number} */ (val);
    }
  }
  return out;
}

/**
 * 解析 Unicode 或 ASCII 罗马数字（以及阿拉伯数字）为正整数（v2.0.10 S2）
 * @param {string} raw
 * @returns {number}
 */
export function parseRomanNumeral(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return parseInt(s, 10) || 0;
  let ascii = '';
  for (const ch of s) {
    ascii += UNICODE_TO_ASCII_ROMAN[ch] || ch.toUpperCase();
  }
  if (!/^[IVXLCDM]+$/.test(ascii)) return 0;
  const map = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < ascii.length; i += 1) {
    const cur = map[ascii[i]] || 0;
    const next = map[ascii[i + 1]] || 0;
    total += cur < next ? -cur : cur;
  }
  return total > 0 ? total : 0;
}

/**
 * 任务编号等价归一化（MQ-I / MQ.I / MQ_Ⅰ → MQ-Ⅰ；SQ.1 / sq_2 → SQ-1 / SQ-2，v2.0.10 S2）
 * @param {string} rawCode
 * @returns {string}
 */
export function normalizeQuestCode(rawCode) {
  const s = String(rawCode || '').trim();
  if (!s) return '';
  const mq = s.match(/^MQ[\s._-]*([0-9IVXLCDMⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]+)$/i);
  if (mq) {
    const n = parseRomanNumeral(mq[1]);
    return n > 0 ? `MQ-${toRomanNumeral(n)}` : '';
  }
  const sq = s.match(/^SQ[\s._-]*(\d+)$/i);
  if (sq) {
    const n = parseInt(sq[1], 10);
    return n > 0 ? `SQ-${n}` : '';
  }
  return '';
}

/**
 * 从任务标题/名称中拆出规范编号、类型与纯净任务名（兼容 `MQ-Ⅰ_xxx`、`MQ.I_xxx`、`任务 · xxx`）
 * @param {string} rawTitle
 * @returns {{ code: string; type: 'main' | 'side' | ''; number: number; cleanName: string }}
 */
export function extractQuestCodeFromTitle(rawTitle) {
  const trimmed = String(rawTitle || '')
    .trim()
    .replace(/^任务\s*[·:：-]\s*/, '')
    .trim();
  const m = trimmed.match(/^(MQ|SQ)[\s._-]*([0-9IVXLCDMⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]+)(?:[\s_·:：-]+(.*))?$/i);
  if (m) {
    const prefix = m[1].toUpperCase();
    const num = prefix === 'MQ' ? parseRomanNumeral(m[2]) : parseInt(m[2], 10) || 0;
    if (num > 0) {
      const code = prefix === 'MQ' ? `MQ-${toRomanNumeral(num)}` : `SQ-${num}`;
      const cleanName = String(m[3] || '').trim();
      return {
        code,
        type: prefix === 'MQ' ? 'main' : 'side',
        number: num,
        cleanName,
      };
    }
  }
  return { code: '', type: '', number: 0, cleanName: trimmed };
}

/**
 * 由插件代码自增分配下一个规范任务编号（绝不让 AI 自己数数，v2.0.10 S2）
 * @param {{ nextMqIndex?: number; nextSqIndex?: number }} counters
 * @param {'main' | 'side'} questType
 * @returns {string}
 */
export function allocateNextQuestCode(counters, questType) {
  if (questType === 'main') {
    const cur = Math.max(1, Math.floor(Number(counters.nextMqIndex) || 1));
    counters.nextMqIndex = cur + 1;
    return `MQ-${toRomanNumeral(cur)}`;
  }
  const cur = Math.max(1, Math.floor(Number(counters.nextSqIndex) || 1));
  counters.nextSqIndex = cur + 1;
  return `SQ-${cur}`;
}

/**
 * 格式化展示用任务标题：`编号_任务名`
 * @param {string} code
 * @param {string} cleanName
 * @returns {string}
 */
export function formatQuestTitleWithCode(code, cleanName) {
  const normCode = normalizeQuestCode(code);
  const name = String(cleanName || '').trim();
  if (normCode && name) return `${normCode}_${name}`;
  return normCode || name || '未命名任务';
}

/**
 * 计算两段短语的二元组 Jaccard 相似度（用于搁置中任务原号复活防呆查重，v2.0.10 S2）
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function computeBigramSimilarity(a, b) {
  const clean = (/** @type {string} */ s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
  const sa = clean(a);
  const sb = clean(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  if (sa.length >= 3 && sb.length >= 3 && (sa.includes(sb) || sb.includes(sa))) return 0.85;
  const toBigrams = (/** @type {string} */ s) => {
    const set = new Set();
    if (s.length < 2) {
      set.add(s);
      return set;
    }
    for (let i = 0; i < s.length - 1; i += 1) {
      set.add(s.slice(i, i + 2));
    }
    return set;
  };
  const ba = toBigrams(sa);
  const bb = toBigrams(sb);
  let inter = 0;
  for (const g of ba) {
    if (bb.has(g)) inter += 1;
  }
  const union = ba.size + bb.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 在「搁置中」任务清单中查找高度重合的任务，防止辅助 AI 误发 create 导致重复建单（v2.0.10 S2）
 * @param {string} candidateName
 * @param {string} candidateNature
 * @param {ReadonlyArray<Record<string, any>>} shelvedQuests
 * @returns {Record<string, any> | null}
 */
export function findSimilarShelvedQuest(candidateName, candidateNature, shelvedQuests) {
  if (!candidateName || !Array.isArray(shelvedQuests) || shelvedQuests.length === 0) return null;
  const parsedCand = extractQuestCodeFromTitle(candidateName);
  const candClean = parsedCand.cleanName || candidateName;
  let best = null;
  let bestScore = 0;
  for (const q of shelvedQuests) {
    if (!q) continue;
    const qCode = normalizeQuestCode(q.questCode || extractQuestCodeFromTitle(q.title || q.name || '').code);
    if (parsedCand.code && qCode && parsedCand.code === qCode) {
      return q;
    }
    const qClean = extractQuestCodeFromTitle(q.name || q.title || '').cleanName || String(q.name || q.title || '');
    let score = computeBigramSimilarity(candClean, qClean);
    const qDesc = String(q.description || q.fields?.description || '');
    if (qDesc) {
      score = Math.max(score, computeBigramSimilarity(candClean, qDesc) * 0.9);
    }
    const qNature = String(q.nature || q.fields?.nature || '');
    if (candidateNature && qNature && computeBigramSimilarity(candidateNature, qNature) >= 0.5) {
      score += 0.12;
    }
    if (score >= 0.42 && score > bestScore) {
      bestScore = score;
      best = q;
    }
  }
  return best;
}

const QUEST_EVIDENCE_LABELS = Object.freeze({
  plan: '计划',
  hearsay: '转述',
  speculation: '推测',
  committed: '已承诺',
  completed: '已完成',
});

/**
 * 归一化实体名称/别名用于比较与稳定哈希
 * @param {string} raw
 * @returns {string}
 */
export function normalizeEntityNameKey(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s·・•\-_—–'"“”‘’「」『』()（）【】[\]<>《》]+/g, '');
}

/**
 * 归一化文本用于新 NPC 原话本地子串证据校验（忽略全/半角引号、标点与连续空白差异）
 * @param {string} raw
 * @returns {string}
 */
export function normalizeForQuoteEvidence(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/["'“”‘’「」『』《》<>]/g, '')
    .replace(/，/g, ',')
    .replace(/。/g, '.')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/：/g, ':')
    .replace(/；/g, ';')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/、/g, ',')
    .replace(/……/g, '...')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * 计算不可变稳定 entityId（char_<hash> / quest_<hash> / faction_<hash>）
 * @param {'character' | 'quest' | 'faction'} kind
 * @param {string} canonicalName
 * @returns {string}
 */
export function computeStableEntityId(kind, canonicalName) {
  const norm = normalizeEntityNameKey(canonicalName) || String(canonicalName || '').trim().toLowerCase();
  const prefix = kind === 'quest' ? 'quest' : kind === 'faction' ? 'faction' : 'char';
  const h = hashStringFNV1a(`sr_ent_v2::${prefix}::${norm}`).padStart(8, '0').slice(0, 8);
  return `${prefix}_${h}`;
}

/**
 * 归一化字符串数组（去重、裁剪、脱敏）
 * @param {any} rawList
 * @param {number} [maxItems]
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function cleanStringList(rawList, maxItems = 12, maxChars = 60) {
  const arr = Array.isArray(rawList)
    ? rawList
    : typeof rawList === 'string' && rawList.trim()
      ? rawList.split(/[、,，;；\n]+/)
      : [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = sanitizeDiagnosticText(typeof item === 'string' ? item : String(item ?? ''), {
      maxChars,
      preserveNewlines: false,
    });
    if (!clean) continue;
    const key = normalizeEntityNameKey(clean) || clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 归一化任务状态
 * @param {any} raw
 * @returns {QuestStatus}
 */
export function normalizeQuestStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (
    s === 'completed' ||
    s === 'done' ||
    s === 'finished' ||
    s === '已完成' ||
    s === '完成' ||
    s === '已达成'
  ) {
    return 'completed';
  }
  if (
    s === 'shelved' ||
    s === 'paused' ||
    s === 'hold' ||
    s === 'on_hold' ||
    s === '搁置中' ||
    s === '搁置' ||
    s === '暂缓' ||
    s === '挂起' ||
    s === 'failed' ||
    s === 'expired' ||
    s === 'cancelled' ||
    s === 'canceled' ||
    s === 'abandoned' ||
    s === 'invalid' ||
    s === '已失效' ||
    s === '失效' ||
    s === '失败' ||
    s === '已放弃' ||
    s === '已取消'
  ) {
    return 'shelved';
  }
  return 'active';
}

/**
 * 归一化任务证据力度
 * @param {any} raw
 * @returns {QuestEvidenceLevel}
 */
export function normalizeQuestEvidenceLevel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'verified_done' || s === '已完成' || s === '已履约') {
    return 'completed';
  }
  if (
    s === 'committed' ||
    s === 'promised' ||
    s === 'confirmed' ||
    s === 'agreed' ||
    s === '已承诺' ||
    s === '承诺' ||
    s === '已约定'
  ) {
    return 'committed';
  }
  if (s === 'hearsay' || s === 'rumor' || s === 'reported' || s === '转述' || s === '听闻') {
    return 'hearsay';
  }
  if (s === 'speculation' || s === 'guess' || s === 'inferred' || s === '推测' || s === '猜测') {
    return 'speculation';
  }
  return 'plan';
}

/**
 * 获取任务状态中文标签
 * @param {QuestStatus} status
 * @returns {string}
 */
export function getQuestStatusLabel(status) {
  return QUEST_STATUS_LABELS[status] || QUEST_STATUS_LABELS.active;
}

/**
 * 获取任务证据力度中文标签
 * @param {QuestEvidenceLevel} level
 * @returns {string}
 */
export function getQuestEvidenceLabel(level) {
  return QUEST_EVIDENCE_LABELS[level] || QUEST_EVIDENCE_LABELS.plan;
}

/**
 * 在已有实体列表中按 entityId 或规范名称/别名匹配（绝不因换称呼重复建卡）
 * @param {ReadonlyArray<Record<string, any>>} existingEntities
 * @param {'character' | 'quest'} kind
 * @param {{ entityId?: string; name: string; aliases?: string[] }} incoming
 * @returns {Record<string, any> | null}
 */
export function matchExistingEntity(existingEntities, kind, incoming) {
  const candidates = (existingEntities || []).filter((e) => e && e.kind === kind);
  if (candidates.length === 0) return null;

  const reqEntityId = typeof incoming.entityId === 'string' ? incoming.entityId.trim() : '';
  if (reqEntityId) {
    const byId = candidates.find((e) => e.entityId === reqEntityId);
    if (byId) return byId;
  }

  const incomingKeys = new Set();
  const mainKey = normalizeEntityNameKey(incoming.name);
  if (mainKey) incomingKeys.add(mainKey);
  for (const a of incoming.aliases || []) {
    const ak = normalizeEntityNameKey(a);
    if (ak) incomingKeys.add(ak);
  }
  if (incomingKeys.size === 0) return null;

  for (const ent of candidates) {
    const entMain = normalizeEntityNameKey(ent.name);
    if (entMain && incomingKeys.has(entMain)) {
      return ent;
    }
    for (const alias of ent.aliases || []) {
      const ak = normalizeEntityNameKey(alias);
      if (ak && incomingKeys.has(ak)) {
        return ent;
      }
    }
  }
  return null;
}

/**
 * 校验角色是否在本区间可见对话中实际出场（出场才建卡，严禁为仅在原设世界书里存在的未出场人物建卡）
 * @param {{ name: string; aliases: string[] }} charInfo
 * @param {ReadonlyArray<{ floor: number; role: 'user' | 'assistant'; text: string }>} selectedFloors
 * @param {{ activeCharName?: string; existingEntity?: Record<string, any> | null }} [opts]
 * @returns {boolean}
 */
export function didCharacterAppearInFloors(charInfo, selectedFloors, opts = {}) {
  if (!Array.isArray(selectedFloors) || selectedFloors.length === 0) {
    return false;
  }
  const namesToCheck = new Set();
  const pushName = (/** @type {any} */ v) => {
    const clean = typeof v === 'string' ? v.trim() : '';
    if (clean) namesToCheck.add(clean);
  };
  pushName(charInfo.name);
  for (const a of charInfo.aliases || []) pushName(a);
  if (opts.existingEntity) {
    pushName(opts.existingEntity.name);
    for (const a of opts.existingEntity.aliases || []) pushName(a);
  }

  const hasAssistantFloor = selectedFloors.some((f) => f.role === 'assistant');
  const activeCharNorm = normalizeEntityNameKey(opts.activeCharName || '');
  if (hasAssistantFloor && activeCharNorm) {
    for (const n of namesToCheck) {
      if (normalizeEntityNameKey(n) === activeCharNorm) {
        return true;
      }
    }
  }

  const joinedNorm = selectedFloors
    .map((f) => normalizeForQuoteEvidence(f.text))
    .join('\n');
  const joinedLower = selectedFloors
    .map((f) => String(f.text || '').toLowerCase())
    .join('\n');

  for (const n of namesToCheck) {
    const rawLower = n.toLowerCase();
    const norm = normalizeForQuoteEvidence(n);
    if (rawLower.length >= 1 && joinedLower.includes(rawLower)) {
      return true;
    }
    if (norm.length >= 2 && joinedNorm.includes(norm)) {
      return true;
    }
  }
  return false;
}

/**
 * 对照当前会话有效静态卷宗（外挂世界书 + 独立 Markdown 文档 + 当前角色卡）轻量判定「卷宗已有 vs 新 NPC」
 * @param {{ name: string; aliases: string[] }} charInfo
 * @param {ReadonlyArray<StaticLoreMatchItem>} staticLoreItems
 * @param {string} [activeCharName]
 * @returns {{ matched: boolean; matchedEntries: StaticLoreMatchItem[] }}
 */
export function matchCharacterInStaticLore(charInfo, staticLoreItems, activeCharName = '') {
  /** @type {string[]} */
  const charKeys = [];
  const seen = new Set();
  const addKey = (/** @type {string} */ s) => {
    const norm = normalizeEntityNameKey(s);
    if (norm && norm.length >= 2 && !seen.has(norm)) {
      seen.add(norm);
      charKeys.push(norm);
    }
  };
  addKey(charInfo.name);
  for (const a of charInfo.aliases || []) addKey(a);

  const activeNorm = normalizeEntityNameKey(activeCharName);
  let matchedByActiveCard = false;
  if (activeNorm && seen.has(activeNorm)) {
    matchedByActiveCard = true;
  }

  /** @type {StaticLoreMatchItem[]} */
  const matchedEntries = [];
  for (const item of staticLoreItems || []) {
    if (!item) continue;
    const titleNorm = normalizeEntityNameKey(item.title || '');
    const keyNorms = (item.keys || []).map((k) => normalizeEntityNameKey(k)).filter((k) => k.length >= 2);
    let hit = false;
    for (const ck of charKeys) {
      if (titleNorm && (titleNorm === ck || titleNorm.includes(ck) || ck.includes(titleNorm))) {
        hit = true;
        break;
      }
      if (keyNorms.some((kn) => kn === ck || kn.includes(ck) || ck.includes(kn))) {
        hit = true;
        break;
      }
    }
    if (hit) {
      matchedEntries.push(item);
    }
  }

  return {
    matched: matchedByActiveCard || matchedEntries.length > 0,
    matchedEntries,
  };
}

/**
 * 在当前区间已净化可见楼层正文中对原话进行本地归一化子串校验 (§2.1.3 & V43)
 * @param {ReadonlyArray<string>} rawQuotes
 * @param {ReadonlyArray<{ floor: number; role: 'user' | 'assistant'; text: string }>} selectedFloors
 * @returns {{
 *   items: VerifiedQuoteItem[];
 *   verifiedCount: number;
 *   unverifiedCount: number;
 *   hasUnverifiedQuotes: boolean;
 * }}
 */
export function verifyQuotesInVisibleFloors(rawQuotes, selectedFloors) {
  const placeholderRegex = /^(?:无|暂无|暂无原话|无原话|无直接发言|未发言|沿用卷宗原设|n\/a|none|null)$/i;
  const floorNorms = (selectedFloors || []).map((f) => ({
    floor: f.floor,
    norm: normalizeForQuoteEvidence(f.text),
  }));

  /** @type {VerifiedQuoteItem[]} */
  const items = [];
  const seen = new Set();

  for (const rawQ of rawQuotes || []) {
    const cleanQ = sanitizeDiagnosticText(String(rawQ || '').replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, ''), {
      maxChars: 160,
      preserveNewlines: false,
    });
    if (!cleanQ || placeholderRegex.test(cleanQ)) continue;
    const normQ = normalizeForQuoteEvidence(cleanQ);
    if (!normQ || Array.from(normQ).length < 2) continue;
    if (seen.has(normQ)) continue;
    seen.add(normQ);

    let matchedFloor = /** @type {number | null} */ (null);
    for (const fn of floorNorms) {
      if (fn.norm && fn.norm.includes(normQ)) {
        matchedFloor = fn.floor;
        break;
      }
    }

    items.push({
      text: cleanQ,
      verified: matchedFloor !== null,
      floor: matchedFloor,
    });
    if (items.length >= 3) break;
  }

  const verifiedCount = items.filter((i) => i.verified).length;
  const unverifiedCount = items.length - verifiedCount;
  return {
    items,
    verifiedCount,
    unverifiedCount,
    hasUnverifiedQuotes: unverifiedCount > 0,
  };
}

/**
 * 判断文本是否直接转抄了静态卷宗原设正文（且未出现在本区间对话中）
 * @param {string} candidateText
 * @param {ReadonlyArray<StaticLoreMatchItem>} matchedLoreEntries
 * @param {ReadonlyArray<{ text: string }>} selectedFloors
 * @returns {boolean}
 */
function isCopiedFromStaticLore(candidateText, matchedLoreEntries, selectedFloors) {
  const normCand = normalizeForQuoteEvidence(candidateText);
  if (!normCand || Array.from(normCand).length < 8) return false;
  const floorsJoined = (selectedFloors || []).map((f) => normalizeForQuoteEvidence(f.text)).join('\n');
  if (floorsJoined.includes(normCand)) {
    return false;
  }
  for (const lore of matchedLoreEntries || []) {
    const loreNorm = normalizeForQuoteEvidence(lore.content || '');
    if (loreNorm && loreNorm.includes(normCand)) {
      return true;
    }
  }
  return false;
}

/**
 * 格式化角色动态卡的 10 个固定结构化字段正文 (§2.1.2)
 * @param {Record<string, any>} fields
 * @returns {string}
 */
export function formatCharacterCardContent(fields) {
  const name = fields.name || '未命名角色';
  const aliases = Array.isArray(fields.aliases) ? fields.aliases.filter(Boolean) : [];
  const nameDisplay = aliases.length > 0 ? `${name}（别名：${aliases.join('、')}）` : name;
  const sourceLabel = fields.sourceOrigin === 'lorebook' ? '卷宗已有' : '新NPC';
  const exps = Array.isArray(fields.keyExperiences) ? fields.keyExperiences.filter(Boolean) : [];
  const expText = exps.length > 0 ? exps.join('；') : '暂无';

  const gender = String(fields.gender || '').trim() || String(fields.genderAge || '').trim();
  const age = String(fields.age || '').trim();
  const appearance =
    String(fields.appearance || '').trim() ||
    String(fields.appearanceIntro || '').trim() ||
    (fields.sourceOrigin === 'lorebook' ? '沿用卷宗原设' : '待补充');
  const intro = String(fields.intro || '').trim();
  const tone = String(fields.tone || '').trim();
  const quoteLines = String(fields.recentQuotesText || '').trim();

  const lines = [
    `姓名（含别名）：${nameDisplay}`,
    `来源：${sourceLabel}`,
    `性别：${gender || '未知'}`,
  ];
  if (age && !/^(?:无|暂无|未知|待补充|n\/a|none|null)$/i.test(age)) {
    lines.push(`年龄：${age}`);
  }
  lines.push(`当前身份：${fields.identity || '待补充'}`);
  lines.push(`外貌：${appearance}`);
  if (intro && !/^(?:无|暂无|未知|待补充|沿用卷宗原设|n\/a|none|null)$/i.test(intro)) {
    lines.push(`简介：${intro}`);
  }
  lines.push(`与主角关系：${fields.relationship || '待补充'}`);
  lines.push(`当前地点：${fields.location || '未知'}`);
  lines.push(`最新近况：${fields.recentStatus || '待补充'}`);
  lines.push(`关键经历：${expText}`);
  if (tone && !/^(?:暂无原话|无|暂无)$/i.test(tone)) {
    lines.push(`性格底色：${tone}`);
  } else if (fields.sourceOrigin === 'lorebook' && !quoteLines) {
    lines.push('性格底色：沿用卷宗原设');
  }
  if (quoteLines && !/^(?:暂无原话|无|暂无)$/i.test(quoteLines)) {
    lines.push(`近期台词：${quoteLines}`);
  }
  return lines.join('\n');
}

/**
 * 格式化任务与约定卡的 4 个标准字段正文（描述 / 性质 / 时限 / 进度，v2.0.10 S2）
 * @param {Record<string, any>} fields
 * @returns {string}
 */
export function formatQuestCardContent(fields) {
  const rawDeadline = String(fields.deadline || fields.deadlineOrTrigger || '').trim();
  const deadline =
    !rawDeadline || /^(?:未明确|无|暂无|无明确时限|不限)$/i.test(rawDeadline)
      ? '长期'
      : rawDeadline;
  const nature = String(fields.nature || fields.category || '').trim() || '事务 / 进展';
  return [
    `描述：${fields.description || '待补充'}`,
    `性质：${nature}`,
    `时限：${deadline}`,
    `进度：${fields.progress || '初始阶段'}`,
  ].join('\n');
}

/**
 * 合并单条角色动态卡提案（含出场校验、来源分流、新 NPC 原话本地校验、卷宗已有防静态转抄与手改保护）
 * @param {Record<string, any>} rawChar
 * @param {{
 *   existingEntities: ReadonlyArray<Record<string, any>>;
 *   selectedFloors: ReadonlyArray<{ floor: number; role: 'user' | 'assistant'; text: string }>;
 *   staticLoreItems: ReadonlyArray<StaticLoreMatchItem>;
 *   activeCharName?: string;
 *   startFloor: number;
 *   endFloor: number;
 * }} ctxInfo
 * @returns {Record<string, any> | null}
 */
export function buildCharacterProposal(rawChar, ctxInfo) {
  if (!rawChar || typeof rawChar !== 'object') return null;

  const rawName = sanitizeDiagnosticText(
    rawChar.name || rawChar.character_name || rawChar.title || '',
    { maxChars: 40, preserveNewlines: false },
  );
  if (!rawName) return null;

  const incomingAliases = cleanStringList(rawChar.aliases || rawChar.alias || rawChar.nicknames || [], 8, 30)
    .filter((a) => normalizeEntityNameKey(a) !== normalizeEntityNameKey(rawName));

  const existing = matchExistingEntity(ctxInfo.existingEntities, 'character', {
    entityId: rawChar.entity_id || rawChar.entityId || '',
    name: rawName,
    aliases: incomingAliases,
  });

  // 严格遵循出场才建卡：本区间未出场人物绝不新建或伪造更新
  const appeared = didCharacterAppearInFloors(
    { name: rawName, aliases: incomingAliases },
    ctxInfo.selectedFloors,
    { activeCharName: ctxInfo.activeCharName, existingEntity: existing },
  );
  if (!appeared) {
    return null;
  }

  const canonicalName = existing?.name || rawName;
  const mergedAliases = cleanStringList(
    [
      ...(existing?.aliases || []),
      ...(normalizeEntityNameKey(rawName) !== normalizeEntityNameKey(canonicalName) ? [rawName] : []),
      ...incomingAliases,
    ],
    10,
    30,
  ).filter((a) => normalizeEntityNameKey(a) !== normalizeEntityNameKey(canonicalName));

  // 判定来源：卷宗已有 (lorebook) vs 新 NPC (new_npc)
  const loreMatch = matchCharacterInStaticLore(
    { name: canonicalName, aliases: mergedAliases },
    ctxInfo.staticLoreItems,
    ctxInfo.activeCharName,
  );
  const rawOrigin = String(rawChar.source_origin || rawChar.sourceOrigin || rawChar.source || '').trim().toLowerCase();
  /** @type {CharacterSourceOrigin} */
  const sourceOrigin =
    loreMatch.matched || existing?.sourceOrigin === 'lorebook' || rawOrigin === 'lorebook' || rawOrigin === '卷宗已有'
      ? 'lorebook'
      : 'new_npc';

  const cleanField = (/** @type {any} */ v, maxChars = 160) =>
    sanitizeDiagnosticText(typeof v === 'string' ? v : '', { maxChars, preserveNewlines: false });

  const prevFields = existing?.fields && typeof existing.fields === 'object' ? existing.fields : {};

  let gender = cleanField(rawChar.gender, 20) || prevFields.gender || '';
  let age = cleanField(rawChar.age, 24) || prevFields.age || '';
  let genderAge = cleanField(rawChar.gender_age || rawChar.genderAge, 40) || prevFields.genderAge || '';
  if (!gender && genderAge) {
    const parts = genderAge
      .split(/[，,、/\s·（(]+/)
      .map((s) => s.replace(/[）)]+$/g, '').trim())
      .filter(Boolean);
    if (parts[0]) gender = parts[0];
    if (!age && parts[1]) age = parts.slice(1).join(' ');
  }
  if (!genderAge && (gender || age)) {
    genderAge = [gender, age].filter(Boolean).join('，');
  }

  let identity = cleanField(rawChar.identity || rawChar.current_identity || rawChar.role, 80) || prevFields.identity || '';
  let appearance =
    cleanField(rawChar.appearance, 140) ||
    cleanField(rawChar.appearance_intro || rawChar.appearanceIntro, 140) ||
    prevFields.appearance ||
    prevFields.appearanceIntro ||
    '';
  let intro = cleanField(rawChar.intro || rawChar.brief_intro, 120) || prevFields.intro || '';
  const relationship =
    cleanField(rawChar.relationship || rawChar.relation || rawChar.relation_to_user, 100) ||
    prevFields.relationship ||
    '';
  const location =
    cleanField(rawChar.location || rawChar.current_location, 80) || prevFields.location || '';
  const recentStatus =
    cleanField(rawChar.recent_status || rawChar.recentStatus || rawChar.status, 180) ||
    prevFields.recentStatus ||
    '';

  const incomingExps = cleanStringList(
    rawChar.key_experiences || rawChar.keyExperiences || rawChar.experiences || [],
    6,
    120,
  );
  const keyExperiences = cleanStringList(
    [...(Array.isArray(prevFields.keyExperiences) ? prevFields.keyExperiences : []), ...incomingExps],
    12,
    120,
  );

  // 原话本地正文证据校验 & 卷宗已有防静态转抄
  const rawQuotes = cleanStringList(rawChar.quotes || rawChar.sample_quotes || rawChar.lines || [], 4, 160);
  const quoteCheck = verifyQuotesInVisibleFloors(rawQuotes, ctxInfo.selectedFloors);
  let tone = cleanField(rawChar.tone || rawChar.voice || rawChar.tone_and_quotes || rawChar.toneAndQuotes, 140);

  if (sourceOrigin === 'lorebook') {
    // 卷宗已有角色：严禁转抄静态原设、背景或旧语料
    if (appearance && isCopiedFromStaticLore(appearance, loreMatch.matchedEntries, ctxInfo.selectedFloors)) {
      appearance = '沿用卷宗原设';
    }
    if (!appearance) {
      appearance = '沿用卷宗原设';
    }
    if (intro && isCopiedFromStaticLore(intro, loreMatch.matchedEntries, ctxInfo.selectedFloors)) {
      intro = '';
    }
    if (tone && isCopiedFromStaticLore(tone, loreMatch.matchedEntries, ctxInfo.selectedFloors)) {
      tone = '';
    }
    // 仅保留确实在本区间可见对话中命中的标志性新台词
    const verifiedLoreQuotes = quoteCheck.items.filter((q) => q.verified);
    const quoteParts = verifiedLoreQuotes.map((q) => `「${q.text}」（第 ${q.floor} 楼）`);
    const cleanTone =
      tone && !/^(?:沿用卷宗原设|无|暂无)$/i.test(tone)
        ? tone
        : prevFields.tone && prevFields.tone !== '暂无原话'
          ? prevFields.tone
          : '';
    const recentQuotesText =
      quoteParts.length > 0 ? quoteParts.join(' / ') : prevFields.recentQuotesText || '';
    const parts = [];
    if (cleanTone) parts.push(cleanTone);
    if (recentQuotesText) parts.push(`近期台词：${recentQuotesText}`);
    const mergedLoreTone = parts.length > 0 ? parts.join('；') : '沿用卷宗原设';

    const fields = {
      name: canonicalName,
      aliases: mergedAliases,
      sourceOrigin,
      gender,
      age,
      genderAge,
      identity,
      appearance,
      intro,
      appearanceIntro: [appearance, intro].filter(Boolean).join('；'),
      relationship,
      location,
      recentStatus,
      keyExperiences,
      tone: cleanTone || '沿用卷宗原设',
      recentQuotesText,
      toneAndQuotes: mergedLoreTone,
      verifiedQuotes: verifiedLoreQuotes,
      unverifiedQuotes: [],
    };
    const mergedContent = formatCharacterCardContent(fields);
    const entityId = existing?.entityId || computeStableEntityId('character', canonicalName);
    const title = `人物 · ${canonicalName}`;
    const userEditedConflict = Boolean(existing?.userEdited);

    return {
      kind: /** @type {const} */ ('character'),
      action: existing ? /** @type {const} */ ('update') : /** @type {const} */ ('create'),
      entityId,
      existingEntryId: existing?.entryId || '',
      existingUid: existing?.uid || 0,
      name: canonicalName,
      aliases: mergedAliases,
      sourceOrigin,
      title: userEditedConflict ? existing.title : title,
      content: userEditedConflict ? existing.content : mergedContent,
      suggestedContent: mergedContent,
      fields,
      tags: cleanStringList(['人物', '卷宗已有', canonicalName, ...mergedAliases], 8, 30),
      hasUnverifiedQuotes: false,
      verifiedQuotes: verifiedLoreQuotes,
      unverifiedQuotes: [],
      userEdited: Boolean(existing?.userEdited),
      userEditedConflict,
      selected: true,
      startFloor: ctxInfo.startFloor,
      endFloor: ctxInfo.endFloor,
    };
  }

  // 新 NPC：结合已核实原话（附楼层锚点）与未匹配降级原话（待核实原话）
  const prevVerified = Array.isArray(prevFields.verifiedQuotes) ? prevFields.verifiedQuotes : [];
  const allVerifiedMap = new Map();
  for (const vq of [...prevVerified, ...quoteCheck.items.filter((q) => q.verified)]) {
    const k = normalizeForQuoteEvidence(vq.text);
    if (k && !allVerifiedMap.has(k)) allVerifiedMap.set(k, vq);
  }
  const verifiedQuotes = Array.from(allVerifiedMap.values()).slice(-3);
  const unverifiedQuotes = quoteCheck.items.filter((q) => !q.verified);

  const cleanTone =
    tone && !/^(?:暂无原话|无|暂无)$/i.test(tone)
      ? tone
      : prevFields.tone && !/^(?:暂无原话|无|暂无)$/i.test(prevFields.tone)
        ? prevFields.tone
        : '';
  const quoteParts = [];
  if (verifiedQuotes.length > 0) {
    quoteParts.push(verifiedQuotes.map((q) => `「${q.text}」（第 ${q.floor} 楼）`).join(' / '));
  }
  if (unverifiedQuotes.length > 0) {
    quoteParts.push(
      `待核实（未匹配正文）：${unverifiedQuotes.map((q) => `「${q.text}」`).join(' / ')}`,
    );
  }
  const recentQuotesText = quoteParts.join('；');
  const toneParts = [];
  if (cleanTone) toneParts.push(cleanTone);
  if (recentQuotesText) toneParts.push(`近期台词：${recentQuotesText}`);

  const fields = {
    name: canonicalName,
    aliases: mergedAliases,
    sourceOrigin,
    gender,
    age,
    genderAge,
    identity,
    appearance,
    intro,
    appearanceIntro: [appearance, intro].filter(Boolean).join('；'),
    relationship,
    location,
    recentStatus,
    keyExperiences,
    tone: cleanTone,
    recentQuotesText,
    toneAndQuotes: toneParts.join('；'),
    verifiedQuotes,
    unverifiedQuotes,
  };
  const mergedContent = formatCharacterCardContent(fields);
  const entityId = existing?.entityId || computeStableEntityId('character', canonicalName);
  const title = `人物 · ${canonicalName}`;
  const userEditedConflict = Boolean(existing?.userEdited);

  return {
    kind: /** @type {const} */ ('character'),
    action: existing ? /** @type {const} */ ('update') : /** @type {const} */ ('create'),
    entityId,
    existingEntryId: existing?.entryId || '',
    existingUid: existing?.uid || 0,
    name: canonicalName,
    aliases: mergedAliases,
    sourceOrigin,
    title: userEditedConflict ? existing.title : title,
    content: userEditedConflict ? existing.content : mergedContent,
    suggestedContent: mergedContent,
    fields,
    tags: cleanStringList(['人物', '新NPC', canonicalName, ...mergedAliases], 8, 30),
    hasUnverifiedQuotes: unverifiedQuotes.length > 0,
    verifiedQuotes,
    unverifiedQuotes,
    userEdited: Boolean(existing?.userEdited),
    userEditedConflict,
    selected: true,
    startFloor: ctxInfo.startFloor,
    endFloor: ctxInfo.endFloor,
  };
}

/**
 * 合并单条任务与约定卡提案（含状态机、证据力度防幻觉约束与手改保护，§2.2）
 * @param {Record<string, any>} rawQuest
 * @param {{
 *   existingEntities: ReadonlyArray<Record<string, any>>;
 *   startFloor: number;
 *   endFloor: number;
 * }} ctxInfo
 * @returns {Record<string, any> | null}
 */
export function buildQuestProposal(rawQuest, ctxInfo) {
  if (!rawQuest || typeof rawQuest !== 'object') return null;

  const rawTitleInput = sanitizeDiagnosticText(
    rawQuest.name || rawQuest.title || rawQuest.quest_name || '',
    { maxChars: 60, preserveNewlines: false },
  );
  const parsedInput = extractQuestCodeFromTitle(rawTitleInput);
  const explicitCode = normalizeQuestCode(
    rawQuest.code || rawQuest.questCode || rawQuest.quest_code || parsedInput.code || '',
  );
  const cleanName = parsedInput.cleanName || rawTitleInput;
  if (!cleanName && !explicitCode) return null;

  const incomingAliases = cleanStringList(rawQuest.aliases || [], 4, 40)
    .filter((a) => normalizeEntityNameKey(a) !== normalizeEntityNameKey(cleanName));

  const existingQuests = (ctxInfo.existingEntities || []).filter((e) => e && e.kind === 'quest');

  // 1. 优先按归一化编号匹配（MQ-I / MQ.I === MQ-Ⅰ，杜绝全半角分裂）
  let existing = explicitCode
    ? existingQuests.find((q) => {
        const qCode = normalizeQuestCode(
          q.questCode || q.fields?.questCode || extractQuestCodeFromTitle(q.title || q.name || '').code,
        );
        return qCode && qCode === explicitCode;
      }) || null
    : null;

  // 2. 其次按 entityId / 规范名 / 别名匹配
  if (!existing) {
    existing = matchExistingEntity(ctxInfo.existingEntities, 'quest', {
      entityId: rawQuest.entity_id || rawQuest.entityId || '',
      name: cleanName,
      aliases: incomingAliases,
    });
  }

  const cleanField = (/** @type {any} */ v, maxChars = 200) =>
    sanitizeDiagnosticText(typeof v === 'string' ? v : '', { maxChars, preserveNewlines: false });

  const rawNature = cleanField(rawQuest.nature || rawQuest.category || rawQuest.domain, 24)
    .replace(/^(?:主线任务|支线任务|主线|支线)\s*[·/:：-]?\s*/g, '')
    .trim();

  // 3. 代码层防呆查重：若未命中已有任务，检查是否与「搁置中」任务高度重合，命中则强制原号复活
  const rawAction = String(rawQuest.action || '').trim().toLowerCase();
  if (!existing) {
    const shelvedPool = existingQuests.filter((q) => normalizeQuestStatus(q.questStatus) === 'shelved');
    const similarShelved = findSimilarShelvedQuest(cleanName, rawNature, shelvedPool);
    if (similarShelved) {
      existing = similarShelved;
    }
  }

  const canonicalName =
    extractQuestCodeFromTitle(existing?.name || existing?.title || '').cleanName ||
    existing?.name ||
    cleanName ||
    explicitCode;

  const rawType = String(rawQuest.type || rawQuest.quest_type || rawQuest.questType || '').trim().toLowerCase();
  /** @type {'main' | 'side'} */
  const questType =
    existing?.questType === 'main' ||
    existing?.fields?.questType === 'main' ||
    explicitCode.startsWith('MQ-') ||
    parsedInput.type === 'main' ||
    rawType === 'main' ||
    rawType === 'mq' ||
    rawType === '主线'
      ? 'main'
      : 'side';

  // 编号归属：已有任务沿用原号（归一化）；若 AI 明确引用实时层已有编号做 update/shelve/reactivate 也沿用该归一化编号；仅新建任务由代码自增分配
  let questCode =
    normalizeQuestCode(
      existing?.questCode ||
        existing?.fields?.questCode ||
        extractQuestCodeFromTitle(existing?.title || existing?.name || '').code,
    ) || '';
  if (!questCode && explicitCode && rawAction !== 'create') {
    questCode = explicitCode;
  }
  if (!questCode) {
    if (ctxInfo.questCounters && typeof ctxInfo.questCounters === 'object') {
      questCode = allocateNextQuestCode(ctxInfo.questCounters, questType);
    } else if (explicitCode) {
      questCode = explicitCode;
    } else {
      questCode = questType === 'main' ? 'MQ-Ⅰ' : 'SQ-1';
    }
  }

  const mergedAliases = cleanStringList(
    [
      ...(existing?.aliases || []),
      ...(cleanName && normalizeEntityNameKey(cleanName) !== normalizeEntityNameKey(canonicalName) ? [cleanName] : []),
      ...incomingAliases,
    ],
    6,
    40,
  ).filter((a) => normalizeEntityNameKey(a) !== normalizeEntityNameKey(canonicalName));

  const prevFields = existing?.fields && typeof existing.fields === 'object' ? existing.fields : {};

  const description =
    cleanField(rawQuest.description || rawQuest.desc || rawQuest.summary, 240) ||
    prevFields.description ||
    '';
  const nature = rawNature || prevFields.nature || '事务 / 进展';
  const rawDeadline =
    cleanField(rawQuest.deadline_or_trigger || rawQuest.deadlineOrTrigger || rawQuest.deadline || rawQuest.trigger, 120) ||
    prevFields.deadline ||
    prevFields.deadlineOrTrigger ||
    '';
  const deadline =
    !rawDeadline || /^(?:未明确|无|暂无|无明确时限|不限)$/i.test(rawDeadline) ? '长期' : rawDeadline;
  const progress =
    cleanField(rawQuest.progress || rawQuest.current_progress, 200) ||
    prevFields.progress ||
    '初始阶段';

  let evidenceLevel = normalizeQuestEvidenceLevel(
    rawQuest.evidence_level || rawQuest.evidenceLevel || rawQuest.evidence || prevFields.evidenceLevel || 'plan',
  );
  let questStatus = normalizeQuestStatus(
    rawAction === 'shelve'
      ? 'shelved'
      : rawAction === 'reactivate'
        ? 'active'
        : rawQuest.status || rawQuest.quest_status || rawQuest.questStatus || (existing ? 'active' : prevFields.questStatus || 'active'),
  );

  // 防幻觉约束：计划 / 转述 / 推测 不得直接标为 已完成！
  if (
    questStatus === 'completed' &&
    (evidenceLevel === 'plan' || evidenceLevel === 'hearsay' || evidenceLevel === 'speculation')
  ) {
    questStatus = 'active';
  }
  if (evidenceLevel === 'completed' && questStatus === 'active') {
    questStatus = 'completed';
  }

  const fields = {
    name: canonicalName,
    questCode,
    questType,
    description,
    nature,
    deadline,
    deadlineOrTrigger: deadline,
    questStatus,
    progress,
    evidenceLevel,
  };
  const mergedContent = formatQuestCardContent(fields);
  const entityId = existing?.entityId || computeStableEntityId('quest', `${questCode}_${canonicalName}`);
  const title = formatQuestTitleWithCode(questCode, canonicalName);
  const userEditedConflict = Boolean(existing?.userEdited);
  const statusLabel = getQuestStatusLabel(questStatus);

  return {
    kind: /** @type {const} */ ('quest'),
    action: existing ? /** @type {const} */ ('update') : /** @type {const} */ ('create'),
    entityId,
    questCode,
    questType,
    existingEntryId: existing?.entryId || '',
    existingUid: existing?.uid || 0,
    name: canonicalName,
    aliases: mergedAliases,
    questStatus,
    evidenceLevel,
    title: userEditedConflict ? existing.title : title,
    content: userEditedConflict ? existing.content : mergedContent,
    suggestedContent: mergedContent,
    fields,
    tags: cleanStringList(['任务', questCode, statusLabel, nature, canonicalName, ...mergedAliases], 8, 30),
    hasUnverifiedQuotes: false,
    userEdited: Boolean(existing?.userEdited),
    userEditedConflict,
    selected: true,
    startFloor: ctxInfo.startFloor,
    endFloor: ctxInfo.endFloor,
  };
}

/**
 * 格式化势力局势卡固定 5 字段文本（v2.0.11 P2：管辖领域 / 核心人物 / 对主角立场 / 最新动向 / 关键事件）
 * @param {Record<string, any>} fields
 * @returns {string}
 */
export function formatFactionCardContent(fields) {
  const domain = String(fields.domain || '').trim();
  const coreFigures = String(fields.coreFigures || '').trim();
  const stance = String(fields.stance || '').trim();
  const recentMoves = String(fields.recentMoves || '').trim();
  const keyEvents = String(fields.keyEvents || '').trim();
  const lines = [];
  if (domain) lines.push(`管辖领域：${domain}`);
  if (coreFigures) lines.push(`核心人物：${coreFigures}`);
  if (stance) lines.push(`对主角立场：${stance}`);
  if (recentMoves) lines.push(`最新动向：${recentMoves}`);
  if (keyEvents) lines.push(`关键事件：${keyEvents}`);
  if (lines.length === 0) {
    lines.push('管辖领域：未知', '对主角立场：中立/待观察', '最新动向：暂无新动向');
  }
  return lines.join('\n');
}

/**
 * 构建单个势力局势卡提案（含稳定 faction_<hash>、增量合并与 userEdited 写保护 v2.0.11 P2）
 * @param {Record<string, any>} rawFaction
 * @param {{
 *   existingEntities: ReadonlyArray<Record<string, any>>;
 *   startFloor: number;
 *   endFloor: number;
 * }} ctxInfo
 */
export function buildFactionProposal(rawFaction, ctxInfo) {
  if (!rawFaction || typeof rawFaction !== 'object') return null;
  const rawName = String(
    rawFaction.name || rawFaction.faction_name || rawFaction.title || '',
  ).trim();
  if (!rawName) return null;

  const incomingAliases = cleanStringList(rawFaction.aliases, 6, 30);
  const existing = matchExistingEntity(ctxInfo.existingEntities, 'faction', {
    entityId: rawFaction.entity_id || rawFaction.entityId,
    name: rawName,
    aliases: incomingAliases,
  });

  const canonicalName = existing?.name || rawName;
  const mergedAliases = cleanStringList(
    [...(existing?.aliases || []), rawName, ...incomingAliases].filter(
      (a) => normalizeEntityNameKey(a) !== normalizeEntityNameKey(canonicalName),
    ),
    6,
    30,
  );

  const prevFields = existing?.fields || {};
  const pick = (/** @type {any[]} */ ...vals) => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && v.length > 0) {
        const joined = v
          .map((x) => String(x || '').trim())
          .filter(Boolean)
          .join('；');
        if (joined) return joined;
      }
    }
    return '';
  };

  const domain = pick(
    rawFaction.domain,
    rawFaction.jurisdiction,
    rawFaction.territory,
    rawFaction.business,
    rawFaction.control_area,
    prevFields.domain,
  );
  const coreFigures = pick(
    rawFaction.core_figures,
    rawFaction.coreFigures,
    rawFaction.leaders,
    rawFaction.key_figures,
    prevFields.coreFigures,
  );
  const stance = pick(
    rawFaction.stance,
    rawFaction.attitude,
    rawFaction.stance_to_protagonist,
    prevFields.stance,
  );
  const recentMoves = pick(
    rawFaction.recent_moves,
    rawFaction.recentMoves,
    rawFaction.latest_moves,
    rawFaction.moves,
    prevFields.recentMoves,
  );
  const keyEvents = pick(
    rawFaction.key_events,
    rawFaction.keyEvents,
    rawFaction.events,
    prevFields.keyEvents,
  );

  const fields = {
    name: canonicalName,
    domain,
    coreFigures,
    stance,
    recentMoves,
    keyEvents,
  };
  const mergedContent = formatFactionCardContent(fields);
  const entityId = existing?.entityId || computeStableEntityId('faction', canonicalName);
  const title = `势力 · ${canonicalName}`;
  const userEditedConflict = Boolean(existing?.userEdited);

  return {
    kind: /** @type {const} */ ('faction'),
    action: existing ? /** @type {const} */ ('update') : /** @type {const} */ ('create'),
    entityId,
    existingEntryId: existing?.entryId || '',
    existingUid: existing?.uid || 0,
    name: canonicalName,
    aliases: mergedAliases,
    title: userEditedConflict ? existing.title : title,
    content: userEditedConflict ? existing.content : mergedContent,
    suggestedContent: mergedContent,
    fields,
    tags: cleanStringList(['势力', canonicalName, stance, ...mergedAliases], 8, 30),
    hasUnverifiedQuotes: false,
    userEdited: Boolean(existing?.userEdited),
    userEditedConflict,
    selected: true,
    startFloor: ctxInfo.startFloor,
    endFloor: ctxInfo.endFloor,
  };
}
