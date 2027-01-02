// @ts-check
// 聊天右下角「档案」3×2 总览与全高详情页（v2.0.5：0 宿主世界书写入、零控制台输出、零浏览器原生弹窗）
import { getConfig, hasValidAuxiliaryCredentials, subscribeConfig } from './config.js';
import { sanitizeDiagnosticText } from './parser.js';
import { getHostContext } from './hostAdapter.js';
import {
  extractManualSummaryProposal,
  formatConfirmedRangesLabel,
  getActiveMemorySpaceId,
  getOrLoadCurrentMemorySpace,
  getVisibleChatFloors,
  setManagedMemoryBookEntryDisabled,
  subscribeMemoryState,
  suggestNextFloorRange,
  updateManagedMemoryBookEntry,
  verifyBatchSourceIntegrity,
} from './memoryManager.js';
import {
  extractQuestCodeFromTitle,
  formatQuestCardContent,
  formatQuestTitleWithCode,
  getQuestStatusLabel,
  normalizeQuestCode,
  normalizeQuestStatus,
} from './memoryEntities.js';
import {
  loadLiveStateForSpace,
  reconcileLiveStateWithVisibleFloors,
  resolveMultiHopFactValue,
  setLiveStateFactDisabled,
  subscribeLiveState,
  updateArchiveRecordManual,
  updateLiveItemFieldManual,
  updateLiveQuestManual,
  updateLiveStateFieldManual,
  updateLiveStateForTurn,
  updateLiveStateOverrideManual,
} from './liveStateManager.js';

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' || typeof value === 'number'
    ? sanitizeDiagnosticText(String(value), { maxChars: 500 })
    : '';
}

/** @param {string} value */
export function isSafeHolderName(value) {
  return !sanitizeDiagnosticText(value, { maxChars: value.length }).includes('[REDACTED');
}

/** @param {any} block @param {'timeAndPlace'|'protagonist'} key */
export function describeLiveBlock(block, key) {
  if (typeof block === 'string') return text(block);
  const keys =
    key === 'timeAndPlace'
      ? ['currentDateTime', 'timeElapsed', 'region', 'scene']
      : ['nameAndRole', 'age', 'condition', 'recentStatus'];
  return keys.map((field) => text(block?.[field])).filter(Boolean).join(' · ');
}

/** @param {string} tag @param {string} className @param {string} [label] */
function element(tag, className, label = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (label) el.textContent = label;
  return el;
}

/** @param {string} label @param {() => void} handler @param {string} [className] */
function button(label, handler, className = '') {
  const btn = document.createElement('button');
  btn.type = 'button';
  if (className) btn.className = className;
  btn.textContent = label;
  btn.addEventListener('click', handler);
  return btn;
}

/** @param {HTMLElement} parent @param {string} title @param {string} [value] */
function section(parent, title, value = '') {
  const group = element('section', 'sr-sit-section');
  group.append(element('h3', '', title));
  if (value) group.append(element('p', '', value));
  parent.append(group);
  return group;
}

// 在手机上跟随多行输入栏高度，软键盘弹出时限制抽屉可用高度。
/** @param {HTMLElement} root */
function followComposer(root) {
  const viewport = window.visualViewport;
  let composer = document.querySelector('#send_form, #send_textarea');
  const position = () => {
    const height = viewport?.height || window.innerHeight;
    const top = viewport?.offsetTop || 0;
    const rect = composer?.getBoundingClientRect();
    const bottom =
      rect?.height && rect.top > top && rect.top < top + height ? top + height - rect.top : 0;
    root.style.setProperty(
      '--sr-sit-bottom',
      Math.ceil(window.innerHeight - height - top + bottom) + 'px',
    );
    root.style.setProperty('--sr-sit-height', Math.floor(height - bottom) + 'px');
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : null;
  window.addEventListener('resize', position);
  viewport?.addEventListener('resize', position);
  viewport?.addEventListener('scroll', position);
  return () => {
    observer?.disconnect();
    composer = document.querySelector('#send_form, #send_textarea');
    if (composer) observer?.observe(composer);
    position();
  };
}

/** @param {string} rawName */
export function stripCharacterNamePrefix(rawName) {
  return String(rawName || '')
    .trim()
    .replace(/^(?:人物|角色)[·:：\s-]+/, '')
    .trim();
}

const QUOTE_PLACEHOLDER_RE = /^(?:无|暂无|暂无原话|无原话|无直接发言|未发言|沿用卷宗原设|n\/a|none|null)$/i;
const EMPTY_FIELD_RE = /^(?:无|暂无|未知|待补充|n\/a|none|null)$/i;

const CHARACTER_KNOWN_LABELS = [
  '姓名（含别名）',
  '外貌与一句介绍',
  '本档关键经历',
  '外貌与简介',
  '性别与年龄',
  '与主角关系',
  '底色与语料',
  '本档新台词',
  '背景与动机',
  '能力与特长',
  '外貌特征',
  '性格特征',
  '性格底色',
  '人际关系',
  '当前身份',
  '身份职衔',
  '当前状态',
  '当前地点',
  '最新近况',
  '近期动态',
  '近期原话',
  '近期台词',
  '关键经历',
  '好感度',
  '姓名',
  '别名',
  '来源',
  '性别',
  '年龄',
  '身份',
  '性格',
  '外貌',
  '简介',
  '背景',
  '动机',
  '能力',
  '阵营',
  '关系',
  '地点',
  '近况',
  '原话',
  '台词',
  '备注',
];

const CHARACTER_LABEL_PATTERN = new RegExp(
  `(?:^|[\\n\\r]|[\\s　]+|[;；]\\s*)(${CHARACTER_KNOWN_LABELS.map((l) =>
    l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  ).join('|')})[：:]`,
  'g',
);

const QUOTE_LABEL_SET = new Set(['本档新台词', '近期原话', '近期台词', '原话', '台词']);

/**
 * 拆解历史老卡「性别与年龄」值（如「男」「女，25岁」「男 / 约三十岁」「女（28岁）」）
 * 若仅含性别无年龄，则 age 返回空串以自动隐藏空行（v2.0.9 T2）。
 * @param {string} raw
 * @returns {{ gender: string; age: string }}
 */
function splitGenderAndAge(raw) {
  const s = text(raw).trim();
  if (!s || EMPTY_FIELD_RE.test(s)) return { gender: '', age: '' };

  // 匹配「男（25岁）」「女(约三十岁)」
  const paren = s.match(/^([^（(]+?)[（(]([^）)]+)[）)]$/);
  if (paren) {
    const g = paren[1].trim();
    const a = paren[2].trim();
    return {
      gender: EMPTY_FIELD_RE.test(g) ? '' : g,
      age: EMPTY_FIELD_RE.test(a) ? '' : a,
    };
  }

  // 匹配分隔符「女，25岁」「男 / 约三十岁」「男 28岁」
  const parts = s
    .split(/[，,、/|\s·]+/)
    .map((p) => p.trim())
    .filter((p) => p && !EMPTY_FIELD_RE.test(p));
  if (parts.length >= 2) {
    return { gender: parts[0], age: parts.slice(1).join(' ') };
  }

  // 单段：判断是纯年龄还是性别
  if (/^(?:约)?(?:\d+|[一二三四五六七八九十百余半两]+)\s*岁?$/.test(s)) {
    return { gender: '', age: s };
  }
  return { gender: s, age: '' };
}

/**
 * 拆解历史老卡「外貌与一句介绍」值（v2.0.9 T2）：
 * 优先按分号或句号拆出「外貌」+「简介」，无明显分界则整段归入「外貌」。
 * @param {string} raw
 * @returns {{ appearance: string; intro: string }}
 */
function splitAppearanceAndIntro(raw) {
  const s = text(raw).trim();
  if (!s || EMPTY_FIELD_RE.test(s)) return { appearance: '', intro: '' };
  const semi = s.split(/[；;]+/).map((p) => p.trim()).filter(Boolean);
  if (semi.length >= 2) {
    return { appearance: semi[0], intro: semi.slice(1).join('；') };
  }
  const sentence = s.match(/^([^。]+。)\s*(.+)$/);
  if (sentence && sentence[2].trim()) {
    return { appearance: sentence[1].trim(), intro: sentence[2].trim() };
  }
  return { appearance: s, intro: '' };
}

/**
 * 规范化人物卡表格行：拆解长合并字段、去掉冗余「本档」前缀、剥离粘连台词并消除「暂无原话」（v2.0.9 T2）
 * @param {Array<{ label: string; value: string }>} rawRows
 * @returns {Array<{ label: string; value: string }>}
 */
function normalizeCharacterRows(rawRows) {
  /** @type {Array<{ label: string; value: string }>} */
  const out = [];
  const pushOrMerge = (/** @type {string} */ label, /** @type {string} */ value) => {
    const cleanVal = text(value).replace(/^[;；\s]+|[;；\s]+$/g, '').trim();
    if (!cleanVal) return;
    if (label === '近期台词' && QUOTE_PLACEHOLDER_RE.test(cleanVal)) return;
    if (label === '年龄' && EMPTY_FIELD_RE.test(cleanVal)) return;
    const existing = out.find((r) => r.label === label);
    if (existing) {
      if (!existing.value.includes(cleanVal)) {
        existing.value = `${existing.value}；${cleanVal}`;
      }
    } else {
      out.push({ label, value: cleanVal });
    }
  };

  for (const r of rawRows) {
    const lbl = String(r.label || '').trim();
    const val = text(r.value).replace(/[;；\s]+$/g, '').trim();
    if (!val) continue;

    if (lbl === '性别与年龄') {
      const { gender, age } = splitGenderAndAge(val);
      if (gender) pushOrMerge('性别', gender);
      if (age) pushOrMerge('年龄', age);
      continue;
    }
    if (lbl === '外貌与一句介绍' || lbl === '外貌与简介') {
      const { appearance, intro } = splitAppearanceAndIntro(val);
      if (appearance) pushOrMerge('外貌', appearance);
      if (intro) pushOrMerge('简介', intro);
      continue;
    }
    if (lbl === '本档关键经历') {
      pushOrMerge('关键经历', val);
      continue;
    }
    if (lbl === '底色与语料') {
      // 兜底：若内部仍有未拆开的分号后原话/台词
      const splitQuote = val.match(/^(.*?)[；;\s]+(?:本档新台词|近期原话|近期台词|原话|台词)[：:]\s*(.+)$/);
      if (splitQuote) {
        const tonePart = splitQuote[1].trim();
        const quotePart = splitQuote[2].trim();
        if (tonePart && !QUOTE_PLACEHOLDER_RE.test(tonePart)) pushOrMerge('性格底色', tonePart);
        if (quotePart && !QUOTE_PLACEHOLDER_RE.test(quotePart)) pushOrMerge('近期台词', quotePart);
      } else if (!/^(?:暂无原话|无原话)$/i.test(val)) {
        pushOrMerge('性格底色', val);
      }
      continue;
    }
    if (QUOTE_LABEL_SET.has(lbl)) {
      if (!QUOTE_PLACEHOLDER_RE.test(val)) pushOrMerge('近期台词', val);
      continue;
    }
    pushOrMerge(lbl, val);
  }
  return out;
}

/**
 * 解析人物卡内容为两列键值表格行（兼容单行空格拼接老卡、分号粘连台词、多行卡片、用户自由手改正文），
 * 并彻底消除已有有效台词时误显「近期原话：暂无原话」的问题（v2.0.8 U5 + v2.0.9 T2）。
 * @param {any} ent
 * @returns {Array<{ label: string; value: string }>}
 */
export function parseCharacterFieldsTable(ent) {
  const rawContent = String(ent?.content || '').trim();
  /** @type {Array<{ label: string; value: string }>} */
  const rawRows = [];

  if (rawContent) {
    const matches = [];
    CHARACTER_LABEL_PATTERN.lastIndex = 0;
    let m;
    while ((m = CHARACTER_LABEL_PATTERN.exec(rawContent)) !== null) {
      const fullStart = m.index;
      const label = m[1];
      const valueStart = m.index + m[0].length;
      matches.push({ fullStart, label, valueStart });
    }

    if (matches.length > 0) {
      const leading = rawContent.slice(0, matches[0].fullStart).trim();
      if (leading) {
        rawRows.push({ label: '档案正文', value: text(leading) });
      }
      for (let i = 0; i < matches.length; i += 1) {
        const cur = matches[i];
        const nextStart = i + 1 < matches.length ? matches[i + 1].fullStart : rawContent.length;
        const val = text(rawContent.slice(cur.valueStart, nextStart).replace(/[;；\s]+$/g, '').trim());
        if (val) {
          rawRows.push({ label: cur.label, value: val });
        }
      }
    } else {
      const lines = rawContent.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const loose = [];
      for (const line of lines) {
        const kv = line.match(/^([^：:]{1,12})[：:]\s*(.+)$/);
        if (kv) {
          rawRows.push({ label: text(kv[1].trim()), value: text(kv[2].trim()) });
        } else {
          loose.push(line);
        }
      }
      if (loose.length > 0) {
        rawRows.push({ label: '档案正文', value: text(loose.join('\n')) });
      }
    }
  }

  const cleaned = normalizeCharacterRows(rawRows);
  const hasValidQuoteRow = cleaned.some(
    (r) => r.label === '近期台词' && !QUOTE_PLACEHOLDER_RE.test(r.value.trim()),
  );

  // 仅当正文解析结果中无有效台词行、且 fields.quotes 存在真实非占位台词时才补充，绝不硬塞「暂无原话」
  if (!hasValidQuoteRow) {
    const quotes = Array.isArray(ent?.fields?.quotes)
      ? ent.fields.quotes
          .map((q) => text(q).trim())
          .filter((q) => q && !QUOTE_PLACEHOLDER_RE.test(q))
      : [];
    if (quotes.length > 0) {
      cleaned.push({ label: '近期台词', value: quotes.join(' / ') });
    }
  }

  if (cleaned.length === 0 && rawContent) {
    cleaned.push({ label: '档案正文', value: text(rawContent) });
  }
  return cleaned;
}

/**
 * 将规范化键值行数组重组为多行人物卡正文（供单格就地编辑写盘使用，v2.0.9 T4）
 * @param {Array<{ label: string; value: string }>} rows
 * @returns {string}
 */
export function serializeCharacterFieldsTable(rows) {
  return rows
    .filter((r) => r && String(r.value || '').trim())
    .map((r) => {
      const lbl = String(r.label || '').trim();
      const val = String(r.value || '').trim();
      return lbl === '档案正文' ? val : `${lbl}：${val}`;
    })
    .join('\n');
}

/**
 * 为人物一级列表提取单行简要信息：`性别，与主角关系，当前身份`（缺失项自动省略，v2.0.8 U5）
 * @param {any} ent
 * @returns {string}
 */
export function buildCharacterBriefLine(ent) {
  const rows = parseCharacterFieldsTable(ent);
  const findVal = (/** @type {string[]} */ labels) => {
    for (const lbl of labels) {
      const hit = rows.find((r) => r.label === lbl && r.value && !EMPTY_FIELD_RE.test(r.value.trim()));
      if (hit) return hit.value.trim();
    }
    return '';
  };

  const gender = findVal(['性别']) || text(ent?.fields?.gender || '').trim();
  const relation = findVal(['与主角关系', '人际关系', '关系']) || text(ent?.fields?.relation || '').trim();
  const role =
    findVal(['当前身份', '身份职衔', '身份']) ||
    text(ent?.fields?.identity || ent?.fields?.role || '').trim();

  const parts = [gender, relation, role].filter((v) => v && !EMPTY_FIELD_RE.test(v));
  if (parts.length > 0) {
    return parts.join('，');
  }
  const fallback =
    findVal(['简介', '外貌', '最新近况', '近期动态', '档案正文']) ||
    text(ent?.content || '').trim();
  return fallback.slice(0, 60);
}

/**
 * 提取主角短名（用于首页角标与人物列表去重，v2.0.8 U1/U4）
 * @param {any} rec
 * @param {any} ctx
 * @returns {string}
 */
export function extractProtagonistShortName(rec, ctx) {
  const raw = text(rec?.currentState?.protagonist?.nameAndRole || '').trim();
  if (raw) {
    const clean = raw
      .split(/[（(·•—\-，,、|/\s]/)[0]
      .replace(/^(?:主角|人物|角色)[·:：\s-]+/, '')
      .trim();
    if (clean && !EMPTY_FIELD_RE.test(clean)) return clean;
  }
  const hostUser = text(ctx?.name1 || '').trim();
  if (hostUser && !/^(?:user|you|玩家|用户)$/i.test(hostUser)) return hostUser;
  return '';
}

const SHORT_KV_LABELS = new Set([
  '当前时间',
  '上轮时间',
  '经过时间',
  '当前地点',
  '姓名',
  '性别',
  '年龄',
  '当前身份',
  '与主角关系',
  '人际关系',
  '来源',
]);

/**
 * 渲染带圆角外框的两列键值表格（.st-sr-kv-card > .st-sr-kv-table），
 * 支持每行右侧轻量化「✎」单格就地编辑（同一时间仅编辑一格，v2.0.9 T1/T4）。
 * @param {Array<{ label: string; value: string; rawValue?: string; multiline?: boolean; onSave?: (nextVal: string) => Promise<void> }>} rows
 * @param {{ onOpenEditor?: (closeFn: () => void) => void }} [opts]
 * @returns {HTMLElement}
 */
function createKvTable(rows, opts = {}) {
  const card = element('div', 'st-sr-kv-card');
  const table = document.createElement('table');
  table.className = 'st-sr-kv-table';
  const tbody = document.createElement('tbody');

  for (const r of rows) {
    const tr = document.createElement('tr');
    tr.dataset.kvLabel = r.label;
    const th = document.createElement('th');
    th.scope = 'row';
    th.textContent = r.label;
    const td = document.createElement('td');

    const renderReadMode = () => {
      td.replaceChildren();
      const cell = element('div', 'st-sr-kv-cell');
      const valSpan = element('span', 'st-sr-kv-val', r.value);
      cell.append(valSpan);
      if (typeof r.onSave === 'function') {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'st-sr-kv-edit-btn';
        editBtn.textContent = '✎';
        editBtn.title = `编辑${r.label}`;
        editBtn.setAttribute('aria-label', `编辑${r.label}`);
        editBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openCellEditor();
        });
        cell.append(editBtn);
      }
      td.append(cell);
    };

    const openCellEditor = () => {
      if (typeof r.onSave !== 'function') return;
      opts.onOpenEditor?.(renderReadMode);

      const initialVal =
        typeof r.rawValue === 'string'
          ? r.rawValue
          : r.value === '暂无记录'
            ? ''
            : r.value;
      const useMultiline =
        r.multiline === true ||
        (!SHORT_KV_LABELS.has(r.label) && (initialVal.length > 26 || initialVal.includes('\n')));

      const form = document.createElement('form');
      form.className = 'st-sr-kv-cell-editor';
      /** @type {HTMLInputElement | HTMLTextAreaElement} */
      let fieldEl;
      if (useMultiline) {
        const ta = document.createElement('textarea');
        ta.rows = Math.max(3, Math.min(8, Math.ceil((initialVal.length || 40) / 22)));
        ta.value = initialVal;
        fieldEl = ta;
      } else {
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.autocomplete = 'off';
        inp.value = initialVal;
        fieldEl = inp;
      }
      fieldEl.setAttribute('aria-label', `编辑${r.label}`);

      const actions = element('div', 'st-sr-kv-cell-editor-actions');
      const saveBtn = button('保存', () => form.requestSubmit());
      const cancelBtn = button('取消', () => renderReadMode());
      actions.append(saveBtn, cancelBtn);
      form.append(fieldEl, actions);

      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        saveBtn.disabled = true;
        cancelBtn.disabled = true;
        void Promise.resolve(r.onSave?.(fieldEl.value.trim())).catch(() => {
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
        });
      });

      td.replaceChildren(form);
      fieldEl.focus();
      if ('select' in fieldEl && !useMultiline) {
        fieldEl.select();
      }
    };

    renderReadMode();
    tr.append(th, td);
    tbody.append(tr);
  }

  table.append(tbody);
  card.append(table);
  return card;
}

/**
 * 创建轻量 SVG 图标（纯原生，零外部依赖）
 * @param {string} d
 * @returns {SVGSVGElement}
 */
function svgIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

const HUB_ICONS = Object.freeze({
  status: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 5v5l3 2',
  protagonist: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  items: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4',
  characters: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm14 10v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  quests: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
  summaries: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
  factions: 'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7',
});

/**
 * @typedef {'hub' | 'status' | 'protagonist' | 'items' | 'item_detail' | 'quests' | 'quest_detail' | 'characters' | 'character_detail' | 'factions' | 'faction_detail' | 'summaries' | 'summary_detail'} ArchiveView
 */

const DETAIL_TITLES = Object.freeze({
  status: '全局',
  protagonist: '主角',
  items: '关键物品',
  item_detail: '物品详情',
  quests: '任务',
  quest_detail: '任务详情',
  characters: '人物',
  character_detail: '人物详情',
  factions: '势力局势',
  faction_detail: '势力详情',
  summaries: '纪要',
  summary_detail: '纪要详情',
});

/**
 * @param {HTMLElement} root
 * @param {{ onOpenWorkspace?: (panel?: any, opts?: any) => void; onDraftCreated?: (proposal: any) => void }} [hooks]
 */
export function mountSituationPanel(root, hooks = {}) {
  if (document.getElementById(root.id) || !document.body) return;
  const dock = /** @type {HTMLButtonElement} */ (root.querySelector('.sr-sit-open'));
  const dockFloorBadge = /** @type {HTMLElement | null} */ (root.querySelector('.sr-sit-open-floor'));
  const dialog = /** @type {HTMLDialogElement} */ (root.querySelector('dialog'));
  const backBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('.sr-sit-back'));
  const titleEl = /** @type {HTMLElement | null} */ (root.querySelector('#st_sr_situation_title'));
  const charBadge = /** @type {HTMLElement | null} */ (root.querySelector('.sr-sit-char-badge'));
  const subtitleEl = /** @type {HTMLElement} */ (root.querySelector('.sr-sit-floor'));
  const workspaceBtn = /** @type {HTMLButtonElement | null} */ (
    root.querySelector('.sr-sit-workspace-btn')
  );
  const body = /** @type {HTMLElement} */ (root.querySelector('.sr-sit-body'));
  const footerSummary = /** @type {HTMLElement | null} */ (
    root.querySelector('.sr-sit-footer-summary')
  );
  const notice = /** @type {HTMLElement} */ (root.querySelector('[role=status]'));
  const refreshBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.sr-sit-update'));
  const extractBtn = /** @type {HTMLButtonElement | null} */ (root.querySelector('.sr-sit-extract'));

  document.body.append(root);
  const reposition = followComposer(root);

  let id = '';
  let generation = 0;
  /** @type {ArchiveView} */
  let view = 'hub';
  let selectedItemId = '';
  let selectedCharacterEntryId = '';
  let selectedQuestKey = '';
  let selectedFactionEntryId = '';
  let selectedSummaryEntryId = '';
  /** @type {'am' | 'ar'} */
  let summaryTab = 'am';
  /** @type {'desc' | 'asc'} */
  let summarySort = 'desc';
  let generating = false;
  /** @type {AbortController | null} */
  let operation = null;
  /** @type {'live' | 'extract' | null} */
  let operationKind = null;
  /** @type {any} */
  let latestPendingProposal = null;
  /** @type {(() => void) | null} */
  let activeCellEditClose = null;

  /** @param {() => void} closeFn */
  function registerCellEditor(closeFn) {
    if (activeCellEditClose && activeCellEditClose !== closeFn) {
      try {
        activeCellEditClose();
      } catch {
        // ignore
      }
    }
    activeCellEditClose = closeFn;
  }

  function clear() {
    generation++;
    operation?.abort();
    operation = null;
    operationKind = null;
    activeCellEditClose = null;
    body.replaceChildren();
    if (subtitleEl) subtitleEl.textContent = '';
    if (footerSummary) footerSummary.textContent = '';
    notice.textContent = '';
    refreshBtn.disabled = true;
    refreshBtn.title = '正在加载本局档案…';
    if (extractBtn) {
      extractBtn.disabled = true;
      extractBtn.textContent = '提炼前尘';
      extractBtn.title = '正在加载本局档案…';
    }
    dialog.removeAttribute('aria-busy');
  }

  function close() {
    clear();
    if (dialog.open) dialog.close();
    dock.setAttribute('aria-expanded', 'false');
  }

  function updateDockFloorBadge(liveFloor) {
    if (!dockFloorBadge) return;
    const n = Number(liveFloor || 0);
    if (n > 0) {
      dockFloorBadge.textContent = `${n}F`;
      dockFloorBadge.hidden = false;
    } else {
      dockFloorBadge.textContent = '';
      dockFloorBadge.hidden = true;
    }
  }

  function syncSession() {
    const ctx = getHostContext();
    const cfg = getConfig(() => ctx);
    const enabled = cfg.enabled !== false && cfg.ui?.showChatArchiveFab !== false;
    const next = enabled ? getActiveMemorySpaceId(ctx) : '';
    if (!next || id !== next) close();
    id = next;
    root.hidden = !id;
    if (id) {
      reposition();
      void loadLiveStateForSpace(id, ctx)
        .then((rec) => {
          if (id === next) updateDockFloorBadge(rec?.checkedFloor || 0);
        })
        .catch(() => {});
    } else {
      updateDockFloorBadge(0);
    }
  }

  /** @param {string} expected */
  function current(expected) {
    return (
      dialog.open &&
      !!expected &&
      expected === id &&
      getActiveMemorySpaceId(getHostContext()) === expected
    );
  }

  /**
   * @param {(space: any, ctx: any, signal: AbortSignal) => Promise<string>} action
   * @param {'live' | 'extract'} [kind]
   */
  async function run(action, kind = 'live') {
    const expected = id;
    if (operation || !current(expected)) return;
    const token = new AbortController();
    operation = token;
    operationKind = kind;
    dialog.setAttribute('aria-busy', 'true');
    refreshBtn.disabled = true;
    if (extractBtn) {
      if (kind === 'extract') {
        extractBtn.disabled = false;
        extractBtn.textContent = '取消提炼';
      } else {
        extractBtn.disabled = true;
      }
    }
    notice.textContent = kind === 'extract' ? '正在提炼前尘记忆…' : '正在处理…';
    let message = '操作失败，请重试';
    try {
      const ctx = getHostContext();
      const space = await getOrLoadCurrentMemorySpace(ctx);
      if (
        token.signal.aborted ||
        !current(expected) ||
        space?.spaceId !== expected ||
        space.bindingStatus !== 'bound'
      ) {
        if (token.signal.aborted) message = '已取消提炼';
        return;
      }
      message = await action(space, ctx, token.signal);
    } catch {
      if (token.signal.aborted) message = '已取消提炼';
    } finally {
      if (operation === token) {
        operation = null;
        operationKind = null;
        dialog.removeAttribute('aria-busy');
        if (current(expected)) {
          notice.textContent = message;
          void render();
        } else {
          close();
        }
      }
    }
  }

  /** @param {string} target @param {boolean} disabled */
  function toggleLiveFact(target, disabled) {
    void run(async (space, ctx) => {
      await setLiveStateFactDisabled(space.spaceId, target, !disabled, ctx);
      return disabled ? '已重新启用' : '已停用';
    }, 'live');
  }

  /** @param {HTMLElement} row @param {any} item */
  function editHolder(row, item) {
    if (operation || row.querySelector('form')) return;
    const form = document.createElement('form');
    form.className = 'sr-sit-inline-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', '新持有者');
    input.placeholder = '输入新持有者';
    input.value = text(item.holder);
    const save = button('保存', () => form.requestSubmit());
    form.append(input, save, button('取消', () => form.remove()));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const value = input.value.trim();
      if (!value) return input.focus();
      if (!isSafeHolderName(value)) {
        notice.textContent = '请输入持有者名称，避免包含凭证';
        return input.focus();
      }
      void run(async (space, ctx, signal) => {
        const latest = await loadLiveStateForSpace(space.spaceId, ctx);
        const target = latest.currentState.keyItems.find(
          (/** @type {any} */ it) => it.itemId === item.itemId,
        );
        if (
          signal.aborted ||
          !current(space.spaceId) ||
          !target ||
          target.userDisabled ||
          target.needsReverify ||
          target.holder !== item.holder
        ) {
          return '物品状态已变化，请重新核对';
        }
        await updateLiveStateOverrideManual(space.spaceId, item.itemId, { holder: value }, ctx);
        return '持有者已保存到本机';
      }, 'live');
    });
    row.append(form);
    input.focus();
    input.select();
  }

  /**
   * 独立记忆书库单卡内联手改（打 userEdited: true，走 storage.js 回读核验）
   * @param {HTMLElement} row
   * @param {string} spaceId
   * @param {any} entry
   */
  function openMemoryEntryEditor(row, spaceId, entry) {
    if (operation || row.querySelector('form')) return;
    const form = document.createElement('form');
    form.className = 'sr-sit-inline-form is-multiline';
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.autocomplete = 'off';
    titleInput.setAttribute('aria-label', '卡片标题');
    titleInput.value = text(entry.title || entry.name);
    const contentInput = document.createElement('textarea');
    contentInput.rows = 7;
    contentInput.setAttribute('aria-label', '卡片正文');
    contentInput.value = String(entry.content || '');
    const btnRow = element('div', 'sr-sit-actions');
    btnRow.append(
      button('保存', () => form.requestSubmit()),
      button('取消', () => form.remove()),
    );
    form.append(titleInput, contentInput, btnRow);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const nextContent = contentInput.value.trim();
      if (!nextContent) {
        notice.textContent = '正文不能为空';
        return contentInput.focus();
      }
      void run(async () => {
        const res = await updateManagedMemoryBookEntry(spaceId, entry.entryId, {
          title: titleInput.value.trim() || entry.title || entry.name,
          content: nextContent,
        });
        return res.ok ? '已保存（已标记手改保护）' : res.userMessage || '保存失败';
      }, 'live');
    });
    row.append(form);
    contentInput.focus();
  }

  /**
   * 单格保存实时状态字段（全局 5 项 / 主角实时状态，不触发 LLM 请求，v2.0.9 T4）
   * @param {'timeAndPlace' | 'root' | 'protagonist'} sectionKey
   * @param {string} fieldKey
   * @param {string} nextVal
   */
  function saveLiveSingleField(sectionKey, fieldKey, nextVal) {
    return run(async (space, ctx) => {
      await updateLiveStateFieldManual(space.spaceId, sectionKey, fieldKey, nextVal, ctx);
      activeCellEditClose = null;
      return '已保存到实时状态';
    }, 'live');
  }

  /**
   * 单格保存人物档案字段（仅修改目标行，其余字段无损保留，走 memspace 串行队列并标 userEdited: true，v2.0.9 T4）
   * @param {string} spaceId
   * @param {any} ent
   * @param {string} targetLabel
   * @param {string} nextVal
   */
  function saveCharacterSingleField(spaceId, ent, targetLabel, nextVal) {
    return run(async () => {
      const parsed = parseCharacterFieldsTable(ent);
      const updated = parsed.map((r) => ({ ...r }));
      const idx = updated.findIndex((r) => r.label === targetLabel);
      const cleanVal = String(nextVal || '').trim();
      if (idx >= 0) {
        if (cleanVal) updated[idx].value = cleanVal;
        else updated.splice(idx, 1);
      } else if (cleanVal) {
        updated.push({ label: targetLabel, value: cleanVal });
      }
      const nextContent = serializeCharacterFieldsTable(updated);
      if (!nextContent) {
        return '正文不能为空，未保存';
      }
      const res = await updateManagedMemoryBookEntry(spaceId, ent.entryId, {
        title: ent.title || ent.name,
        content: nextContent,
      });
      activeCellEditClose = null;
      return res.ok ? '已保存（已标记手改保护）' : res.userMessage || '保存失败';
    }, 'live');
  }

  /** @param {string} spaceId @param {any} entry */
  function toggleMemoryEntry(spaceId, entry) {
    const nextDisabled = !entry.disableReason;
    void run(async () => {
      const res = await setManagedMemoryBookEntryDisabled(spaceId, entry.entryId, nextDisabled);
      return res.ok ? (nextDisabled ? '已停用' : '已重新启用') : res.userMessage || '操作失败';
    }, 'live');
  }

  /**
   * 过滤有效且来源完整的人物卡列表（供首页计数、主角去重与人物列表复用）
   * @param {any} space
   * @param {any} ctx
   */
  function getValidCharacterEntities(space, ctx) {
    const floors = getVisibleChatFloors(ctx);
    return (Array.isArray(space.entities) ? space.entities : []).filter((e) => {
      if (!e || e.kind !== 'character' || e.status !== 'confirmed' || e.needsReverify) return false;
      const last = e.snapshots?.at(-1);
      if (last && !verifyBatchSourceIntegrity(last, floors).valid) return false;
      return true;
    });
  }

  /**
   * 查找与当前主角同名的人物卡（优先合并到「主角」页并在「人物」列表去重，v2.0.8 U4）
   * @param {any[]} validChars
   * @param {string} protagonistShortName
   */
  function findProtagonistCharacterEntity(validChars, protagonistShortName) {
    const target = stripCharacterNamePrefix(protagonistShortName).toLowerCase();
    if (!target) return null;
    return (
      validChars.find((e) => {
        const cleanName = stripCharacterNamePrefix(e.name || e.title).toLowerCase();
        if (cleanName && cleanName === target) return true;
        const aliases = Array.isArray(e.aliases) ? e.aliases : [];
        return aliases.some((a) => stripCharacterNamePrefix(String(a || '')).toLowerCase() === target);
      }) || null
    );
  }

  // ==================== 1 通栏 + 3×2 纯净入口总览页（v2.0.8 U1） ====================
  function renderHub(space, rec, ctx) {
    const cfg = getConfig(() => ctx);
    const enableFactions = Boolean(cfg.memoryConfig?.enableFactionCards);
    const s = rec.currentState || {};
    const liveFloor = Number(rec.checkedFloor || 0);

    const activeItems = (s.keyItems || []).filter((it) => !it.userDisabled && !it.needsReverify);
    const activeQuests = (s.activeQuests || []).filter((q) => !q.userDisabled && !q.needsReverify);
    const entities = Array.isArray(space.entities) ? space.entities : [];
    const protagonistName = extractProtagonistShortName(rec, ctx);
    const validChars = getValidCharacterEntities(space, ctx);
    const protagonistEntity = findProtagonistCharacterEntity(validChars, protagonistName);
    const activeChars = validChars.filter(
      (e) => !e.disableReason && (!protagonistEntity || e.entryId !== protagonistEntity.entryId),
    );
    const activeFactions = entities.filter(
      (e) => e.kind === 'faction' && e.status === 'confirmed' && !e.disableReason && !e.needsReverify,
    );
    const activeSummaries = (space.entries || []).filter(
      (e) => e && e.status === 'confirmed' && !e.noNewFacts && !e.disableReason,
    );

    // 顶部通栏：全局
    const bannerBtn = document.createElement('button');
    bannerBtn.type = 'button';
    bannerBtn.className = 'sr-sit-hub-banner';
    bannerBtn.dataset.archiveTarget = 'status';
    const bannerLeft = element('span', 'sr-sit-hub-banner-left');
    bannerLeft.append(
      svgIcon(HUB_ICONS.status),
      element('span', 'sr-sit-hub-card-title', '全局'),
    );
    const bannerRight = element('span', 'sr-sit-hub-banner-right');
    bannerRight.append(
      element('span', 'sr-sit-hub-card-badge', liveFloor > 0 ? `${liveFloor}F` : '未核对'),
      element('span', 'sr-sit-chevron', '›'),
    );
    bannerBtn.append(bannerLeft, bannerRight);
    bannerBtn.addEventListener('click', () => selectView('status'));
    body.append(bannerBtn);

    // 下方 3×2 纯净宫格（固定顺序：主角|物品、人物|任务、纪要|势力；0 预览正文）
    const cards = [
      {
        id: 'protagonist',
        title: '主角',
        badge: protagonistName || '实时',
        icon: HUB_ICONS.protagonist,
      },
      {
        id: 'items',
        title: '物品',
        badge: `${activeItems.length} 件`,
        icon: HUB_ICONS.items,
      },
      {
        id: 'characters',
        title: '人物',
        badge: `${activeChars.length} 人`,
        icon: HUB_ICONS.characters,
      },
      {
        id: 'quests',
        title: '任务',
        badge: `${activeQuests.length} 项`,
        icon: HUB_ICONS.quests,
      },
      {
        id: 'summaries',
        title: '纪要',
        badge: `${activeSummaries.length} 篇`,
        icon: HUB_ICONS.summaries,
      },
      ...(enableFactions
        ? [
            {
              id: 'factions',
              title: '势力',
              badge: `${activeFactions.length} 个`,
              icon: HUB_ICONS.factions,
            },
          ]
        : []),
    ];

    const grid = element('div', 'sr-sit-hub-grid');
    for (const c of cards) {
      const cardBtn = document.createElement('button');
      cardBtn.type = 'button';
      cardBtn.className = 'sr-sit-hub-card';
      cardBtn.dataset.archiveTarget = c.id;
      const left = element('span', 'sr-sit-hub-card-left');
      left.append(svgIcon(c.icon), element('span', 'sr-sit-hub-card-title', c.title));
      const badgeEl = element('span', 'sr-sit-hub-card-badge', c.badge);
      cardBtn.append(left, badgeEl);
      cardBtn.addEventListener('click', () => {
        selectView(/** @type {ArchiveView} */ (c.id));
      });
      grid.append(cardBtn);
    }
    body.append(grid);

    if (latestPendingProposal) {
      const banner = element('div', 'sr-sit-draft-banner');
      banner.append(
        element(
          'span',
          '',
          `已提炼 ${latestPendingProposal.startFloor}–${latestPendingProposal.endFloor} 楼草稿，待审核落盘`,
        ),
        button('前往审核落盘', () => {
          const proposal = latestPendingProposal;
          latestPendingProposal = null;
          close();
          hooks.onDraftCreated?.(proposal);
        }),
      );
      body.append(banner);
    }
  }

  // ==================== 「全局」5 行键值表格详情页（v2.0.8 U3 + v2.0.9 T4 单格编辑） ====================
  function renderStatusDetail(rec) {
    const s = rec.currentState || {};
    const tp = s.timeAndPlace && typeof s.timeAndPlace === 'object' ? s.timeAndPlace : {};
    const location = [text(tp.region), text(tp.scene)].filter(Boolean).join(' · ');
    const rows = [
      {
        label: '当前时间',
        value: text(tp.currentDateTime) || '暂无记录',
        rawValue: text(tp.currentDateTime),
        onSave: (v) => saveLiveSingleField('timeAndPlace', 'currentDateTime', v),
      },
      {
        label: '当前地点',
        value: location || '暂无记录',
        rawValue: location,
        onSave: (v) => saveLiveSingleField('timeAndPlace', 'location', v),
      },
      {
        label: '当前焦点',
        value: text(s.situationFocus) || '暂无记录',
        rawValue: text(s.situationFocus),
        multiline: true,
        onSave: (v) => saveLiveSingleField('root', 'situationFocus', v),
      },
      {
        label: '上轮时间',
        value: text(tp.previousDateTime) || '暂无记录',
        rawValue: text(tp.previousDateTime),
        onSave: (v) => saveLiveSingleField('timeAndPlace', 'previousDateTime', v),
      },
      {
        label: '经过时间',
        value: text(tp.timeElapsed) || '暂无记录',
        rawValue: text(tp.timeElapsed),
        onSave: (v) => saveLiveSingleField('timeAndPlace', 'timeElapsed', v),
      },
    ];
    const wrap = element('div', 'sr-sit-table-wrap');
    wrap.append(createKvTable(rows, { onOpenEditor: registerCellEditor }));
    body.append(wrap);
  }

  // ==================== 独立「主角」分区表格详情页（v2.0.9 T3/T4：实时状态 + 人物档案去重与单格编辑） ====================
  function renderProtagonistDetail(space, rec, ctx) {
    const s = rec.currentState || {};
    const p = s.protagonist && typeof s.protagonist === 'object' ? s.protagonist : {};
    const tp = s.timeAndPlace && typeof s.timeAndPlace === 'object' ? s.timeAndPlace : {};
    const protagonistName = extractProtagonistShortName(rec, ctx);
    const validChars = getValidCharacterEntities(space, ctx);
    const matchedEntity = findProtagonistCharacterEntity(validChars, protagonistName);
    const location = [text(tp.region), text(tp.scene)].filter(Boolean).join(' · ');

    // 若无独立记忆书档案卡且 nameAndRole 含括号内身份（如「陈森淼（青城外门弟子）」），剥离姓名后作为当前身份展示
    const rawNameAndRole = text(p.nameAndRole).trim();
    let strippedLiveRole = '';
    if (!matchedEntity && rawNameAndRole && protagonistName && rawNameAndRole !== protagonistName) {
      const parenRole = rawNameAndRole.match(/[（(]([^）)]+)[）)]/);
      if (parenRole && parenRole[1].trim()) {
        strippedLiveRole = parenRole[1].trim();
      } else {
        strippedLiveRole = rawNameAndRole
          .replace(protagonistName, '')
          .replace(/^[·•—\-，,、|/\s：:]+/, '')
          .trim();
      }
    }

    const entityRowsAll = matchedEntity ? parseCharacterFieldsTable(matchedEntity) : [];
    const entityHasAge = entityRowsAll.some((r) => r.label === '年龄' && !EMPTY_FIELD_RE.test(r.value));

    /** @type {Array<{ label: string; value: string; rawValue?: string; multiline?: boolean; onSave?: (v: string) => Promise<void> }>} */
    const liveRows = [];
    if (protagonistName) {
      liveRows.push({
        label: '姓名',
        value: protagonistName,
        rawValue: protagonistName,
        onSave: (v) => saveLiveSingleField('protagonist', 'nameAndRole', v),
      });
    }
    if (strippedLiveRole && !EMPTY_FIELD_RE.test(strippedLiveRole)) {
      liveRows.push({
        label: '当前身份',
        value: strippedLiveRole,
        rawValue: rawNameAndRole,
        onSave: (v) => saveLiveSingleField('protagonist', 'nameAndRole', v),
      });
    }
    if (p.age && !EMPTY_FIELD_RE.test(text(p.age)) && !entityHasAge) {
      liveRows.push({
        label: '年龄',
        value: text(p.age),
        rawValue: text(p.age),
        onSave: (v) => saveLiveSingleField('protagonist', 'age', v),
      });
    }
    if (p.condition && !EMPTY_FIELD_RE.test(text(p.condition))) {
      liveRows.push({
        label: '当前状态',
        value: text(p.condition),
        rawValue: text(p.condition),
        multiline: true,
        onSave: (v) => saveLiveSingleField('protagonist', 'condition', v),
      });
    }
    if (location) {
      liveRows.push({
        label: '当前地点',
        value: location,
        rawValue: location,
        onSave: (v) => saveLiveSingleField('timeAndPlace', 'location', v),
      });
    }
    if (p.recentStatus && !EMPTY_FIELD_RE.test(text(p.recentStatus))) {
      liveRows.push({
        label: '当前动向',
        value: text(p.recentStatus),
        rawValue: text(p.recentStatus),
        multiline: true,
        onSave: (v) => saveLiveSingleField('protagonist', 'recentStatus', v),
      });
    }

    const wrap = element('div', 'sr-sit-table-wrap');
    if (liveRows.length > 0) {
      const liveTitle = element('h4', 'sr-sit-subtable-title', '实时状态');
      liveTitle.dataset.protagonistSection = 'live';
      wrap.append(liveTitle, createKvTable(liveRows, { onOpenEditor: registerCellEditor }));
    } else if (!matchedEntity) {
      wrap.append(element('p', 'sr-sit-muted', '暂无主角实时状态，可点击下方「刷新状态」获取。'));
    }

    if (matchedEntity) {
      const skipInArchive = new Set([
        '姓名',
        '姓名（含别名）',
        '来源',
        '当前地点',
        '地点',
        '最新近况',
        '近况',
        '近期动态',
      ]);
      const archiveRows = [];
      for (const er of entityRowsAll) {
        if (skipInArchive.has(er.label)) continue;
        const displayLabel =
          er.label === '与主角关系' || er.label === '关系' ? '人际关系' : er.label;
        const sourceLabel = er.label;
        archiveRows.push({
          label: displayLabel,
          value: er.value,
          rawValue: er.value,
          onSave: (v) => saveCharacterSingleField(space.spaceId, matchedEntity, sourceLabel, v),
        });
      }
      if (archiveRows.length > 0) {
        const archiveTitle = element('h4', 'sr-sit-subtable-title', '人物档案');
        archiveTitle.dataset.protagonistSection = 'archive';
        wrap.append(
          archiveTitle,
          createKvTable(archiveRows, { onOpenEditor: registerCellEditor }),
        );
      }
      const metaHint = element(
        'div',
        'sr-sit-detail-meta',
        `已关联记忆书人物卡：${stripCharacterNamePrefix(matchedEntity.name || matchedEntity.title)}${
          matchedEntity.userEdited ? ' · 已手改' : ''
        }`,
      );
      const actions = element('div', 'sr-sit-actions');
      actions.append(
        button(
          '全文编辑',
          () => openMemoryEntryEditor(wrap, space.spaceId, matchedEntity),
          'sr-sit-btn-subtle',
        ),
      );
      wrap.append(metaHint, actions);
    }
    body.append(wrap);
  }

  // ==================== 「物品」二级卡片化（v2.0.11 P2：紧凑小卡片列表 → 5 行 .st-sr-kv-card 详情 + 单格 ✎ 编辑） ====================
  function renderItemsList(rec) {
    const s = rec.currentState || {};
    const facts = s.keyItems || [];
    const wrap = element('div', 'sr-sit-char-list');
    if (!facts.length) {
      wrap.append(element('p', 'sr-sit-muted', '暂无关键物品记录'));
      body.append(wrap);
      return;
    }
    for (const fact of facts) {
      const held = Boolean(fact.needsReverify || fact.userDisabled);
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'sr-sit-char-item sr-sit-item-card';
      itemBtn.dataset.itemId = String(fact.itemId || '');

      const top = element('div', 'sr-sit-char-item-top');
      top.append(element('span', 'sr-sit-char-item-name', text(fact.name) || '未命名物品'));
      const rightMeta = element('div', 'sr-sit-char-item-meta');
      const statusText = held
        ? fact.needsReverify
          ? '待重核'
          : '已停用'
        : text(fact.status) || '持有中';
      const pill = element(
        'span',
        `sr-sit-status-pill${held ? ' is-disabled' : ' is-active'}`,
        statusText,
      );
      rightMeta.append(pill, element('span', 'sr-sit-char-item-arrow', '›'));
      top.append(rightMeta);

      const holderStr = held ? '未知' : text(fact.holder) || '未知';
      const descSnippet = text(fact.features || fact.origin || fact.usage || '').trim();
      const subParts = [`持有者：${holderStr}`];
      if (descSnippet) subParts.push(descSnippet);
      const sub = element('div', 'sr-sit-char-item-sub', subParts.join(' · '));

      itemBtn.append(top, sub);
      itemBtn.addEventListener('click', () => {
        selectedItemId = String(fact.itemId || '');
        selectView('item_detail');
      });
      wrap.append(itemBtn);
    }
    body.append(wrap);
  }

  function renderItemDetail(rec) {
    const s = rec.currentState || {};
    const disabled = new Set(rec.disabledFactIds || []);
    const facts = s.keyItems || [];
    const fact = facts.find((it) => it && String(it.itemId || '') === selectedItemId) || null;
    if (!fact) {
      selectedItemId = '';
      renderItemsList(rec);
      return null;
    }
    const target = fact.itemId;
    const held = Boolean(fact.needsReverify || fact.userDisabled);
    const wrap = element('div', 'sr-sit-table-wrap');

    const saveItemCell = (/** @type {'holder' | 'status' | 'origin' | 'features' | 'usage'} */ fk, /** @type {string} */ v) =>
      run(async (space, ctx) => {
        if (fk === 'holder' && v && !isSafeHolderName(v)) {
          return '请输入持有者名称，避免包含凭证';
        }
        await updateLiveItemFieldManual(space.spaceId, target, fk, v, ctx);
        activeCellEditClose = null;
        return '物品字段已保存';
      }, 'live');

    const itemRows = [
      {
        label: '持有者',
        value: held ? '未知' : text(fact.holder) || '未知',
        rawValue: held ? '' : text(fact.holder),
        onSave: held ? undefined : (v) => saveItemCell('holder', v),
      },
      {
        label: '状态',
        value: held ? (fact.needsReverify ? '待重核' : '已停用') : text(fact.status) || '持有中',
        rawValue: text(fact.status),
        onSave: held ? undefined : (v) => saveItemCell('status', v),
      },
      {
        label: '来历',
        value: text(fact.origin) || '暂无记录',
        rawValue: text(fact.origin),
        onSave: held ? undefined : (v) => saveItemCell('origin', v),
      },
      {
        label: '特征',
        value: text(fact.features) || '暂无记录',
        rawValue: text(fact.features),
        multiline: true,
        onSave: held ? undefined : (v) => saveItemCell('features', v),
      },
      {
        label: '用途',
        value: text(fact.usage) || '暂无记录',
        rawValue: text(fact.usage),
        multiline: true,
        onSave: held ? undefined : (v) => saveItemCell('usage', v),
      },
    ];
    wrap.append(createKvTable(itemRows, { onOpenEditor: registerCellEditor }));

    const actions = element('div', 'sr-sit-actions');
    if (!held || disabled.has(target)) {
      actions.append(
        button(
          disabled.has(target) ? '重新启用' : '停用',
          () => toggleLiveFact(target, disabled.has(target)),
          'sr-sit-btn-subtle',
        ),
      );
    }
    if (!fact.needsReverify && !disabled.has(target)) {
      const event = resolveMultiHopFactValue(rec, target, 'holder');
      if (event.eventId && (!held || disabled.has(event.eventId))) {
        actions.append(
          button(
            disabled.has(event.eventId) ? '启用本次交接' : '停用本次交接',
            () => toggleLiveFact(event.eventId, disabled.has(event.eventId)),
            'sr-sit-btn-subtle',
          ),
        );
      }
    }
    if (actions.childElementCount > 0) wrap.append(actions);
    body.append(wrap);
    return fact;
  }

  /**
   * 合并实时层与独立记忆书库任务列表并按规范编号去重（消除「进行中 · 进行中」重复与双表割裂，v2.0.10 S2）
   * @param {any} space
   * @param {any} rec
   */
  function buildMergedQuestItems(space, rec) {
    /** @type {Map<string, any>} */
    const map = new Map();

    const parseQuestContentFields = (/** @type {string} */ content) => {
      const out = { description: '', nature: '', deadline: '', progress: '' };
      const lines = String(content || '').split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^([^：:]{1,12})[：:]\s*(.+)$/);
        if (!m) continue;
        const k = m[1].trim();
        const v = m[2].trim();
        if (k === '描述') out.description = v;
        else if (k === '性质') out.nature = v;
        else if (k === '时限' || k === '时限/触发条件') out.deadline = v;
        else if (k === '进度' || k === '当前进度') out.progress = v;
      }
      return out;
    };

    // 1. 先载入独立记忆书库中的已落盘任务卡
    const storedQuests = (space.entities || []).filter(
      (e) => e && e.kind === 'quest' && e.status === 'confirmed',
    );
    for (const q of storedQuests) {
      const parsedT = extractQuestCodeFromTitle(q.title || q.name || '');
      const code = normalizeQuestCode(q.questCode || q.fields?.questCode || parsedT.code || '');
      const cleanName = parsedT.cleanName || text(q.name || q.title);
      const key = code || q.entityId || q.entryId;
      const parsedBody = parseQuestContentFields(q.content);
      const questType =
        q.questType === 'main' || q.fields?.questType === 'main' || code.startsWith('MQ-')
          ? 'main'
          : 'side';
      const rawDeadline = text(
        parsedBody.deadline || q.fields?.deadline || q.fields?.deadlineOrTrigger || '',
      );
      map.set(key, {
        key,
        code,
        questType,
        title: formatQuestTitleWithCode(code, cleanName),
        cleanName,
        status: normalizeQuestStatus(q.questStatus || q.fields?.questStatus || 'active'),
        description: text(parsedBody.description || q.fields?.description || ''),
        nature: text(parsedBody.nature || q.fields?.nature || '') || '事务 / 进展',
        deadline:
          !rawDeadline || /^(?:未明确|无|暂无|无明确时限|不限)$/i.test(rawDeadline)
            ? '长期'
            : rawDeadline,
        progress: text(parsedBody.progress || q.fields?.progress || '') || '初始阶段',
        memoryEntity: q,
        liveQuest: null,
        userEdited: Boolean(q.userEdited),
      });
    }

    // 2. 合并实时层活跃任务与搁置中任务（同编号优先融合最新实时进度）
    const liveAll = [
      ...(Array.isArray(rec.currentState?.activeQuests) ? rec.currentState.activeQuests : []).map(
        (q) => ({ ...q, _liveStatus: 'active' }),
      ),
      ...(Array.isArray(rec.currentState?.shelvedQuests) ? rec.currentState.shelvedQuests : []).map(
        (q) => ({ ...q, _liveStatus: 'shelved' }),
      ),
    ];
    for (const lq of liveAll) {
      if (!lq || lq.userDisabled || lq.needsReverify) continue;
      const parsedT = extractQuestCodeFromTitle(lq.title || lq.name || '');
      const code = normalizeQuestCode(lq.questCode || parsedT.code || '');
      const cleanName = parsedT.cleanName || text(lq.name || lq.title);
      const key =
        (code && map.has(code) ? code : '') ||
        Array.from(map.values()).find((x) => x.memoryEntity?.entityId === lq.entityId)?.key ||
        code ||
        lq.entityId ||
        cleanName;
      const existing = map.get(key);
      const questType =
        existing?.questType === 'main' ||
        lq.questType === 'main' ||
        code.startsWith('MQ-') ||
        parsedT.type === 'main'
          ? 'main'
          : 'side';
      const rawDeadline = text(lq.deadline || existing?.deadline || '');
      const deadline =
        !rawDeadline || /^(?:未明确|无|暂无|无明确时限|不限)$/i.test(rawDeadline)
          ? '长期'
          : rawDeadline;

      if (existing) {
        existing.liveQuest = lq;
        if (!existing.userEdited) {
          if (lq.progress) existing.progress = text(lq.progress);
          if (lq.description && !existing.description) existing.description = text(lq.description);
          if (lq.nature && existing.nature === '事务 / 进展') existing.nature = text(lq.nature);
          if (deadline) existing.deadline = deadline;
          if (lq._liveStatus === 'shelved' && existing.status === 'active') {
            existing.status = 'shelved';
          }
        }
      } else {
        map.set(key, {
          key,
          code,
          questType,
          title: formatQuestTitleWithCode(code, cleanName),
          cleanName,
          status: normalizeQuestStatus(lq.status || lq._liveStatus || 'active'),
          description: text(lq.description || ''),
          nature: text(lq.nature || '') || '事务 / 进展',
          deadline,
          progress: text(lq.progress || '') || '初始阶段',
          memoryEntity: null,
          liveQuest: lq,
          userEdited: Boolean(lq.userEdited),
        });
      }
    }

    return Array.from(map.values());
  }

  // ==================== 「任务」一级分组紧凑列表（v2.0.10 S2） ====================
  function renderQuestsDetail(space, rec) {
    const allQuests = buildMergedQuestItems(space, rec);
    const wrap = element('div', 'sr-sit-table-wrap');
    if (!allQuests.length) {
      wrap.append(element('p', 'sr-sit-muted', '暂无进行中或已归档任务'));
      body.append(wrap);
      return;
    }

    const activeMain = allQuests.filter((q) => q.status === 'active' && q.questType === 'main');
    const activeSide = allQuests.filter((q) => q.status === 'active' && q.questType !== 'main');
    const shelvedList = allQuests.filter((q) => q.status === 'shelved');
    const completedList = allQuests.filter((q) => q.status === 'completed');

    const renderQuestCard = (/** @type {any} */ q) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sr-sit-char-item';
      btn.dataset.questKey = q.key;
      const top = element('div', 'sr-sit-char-item-top');
      top.append(element('span', 'sr-sit-char-item-name', q.title));
      const right = element('span', 'sr-sit-char-item-right');
      const statusLabel = getQuestStatusLabel(q.status);
      const pillCls =
        q.status === 'shelved'
          ? 'sr-sit-status-pill is-disabled'
          : 'sr-sit-status-pill';
      right.append(element('span', pillCls, statusLabel), element('span', 'sr-sit-chevron', '›'));
      top.append(right);
      btn.append(top);
      const briefParts = [q.nature, q.deadline, q.progress].filter(Boolean);
      if (briefParts.length > 0) {
        btn.append(element('p', 'sr-sit-char-item-brief', briefParts.join(' · ')));
      }
      btn.addEventListener('click', () => {
        selectedQuestKey = q.key;
        selectView('quest_detail');
      });
      return btn;
    };

    if (activeMain.length > 0) {
      wrap.append(element('h4', 'sr-sit-subtable-title', `活跃主线 (${activeMain.length})`));
      const listEl = element('div', 'sr-sit-char-list');
      listEl.style.paddingTop = '2px';
      for (const q of activeMain) listEl.append(renderQuestCard(q));
      wrap.append(listEl);
    }

    if (activeSide.length > 0) {
      wrap.append(element('h4', 'sr-sit-subtable-title', `活跃支线 (${activeSide.length})`));
      const listEl = element('div', 'sr-sit-char-list');
      listEl.style.paddingTop = '2px';
      for (const q of activeSide) listEl.append(renderQuestCard(q));
      wrap.append(listEl);
    }

    if (shelvedList.length > 0) {
      const det = document.createElement('details');
      det.className = 'sr-sit-group-details';
      det.dataset.questGroup = 'shelved';
      det.append(element('summary', '', `搁置中 (${shelvedList.length})`));
      const listEl = element('div', 'sr-sit-char-list');
      for (const q of shelvedList) listEl.append(renderQuestCard(q));
      det.append(listEl);
      wrap.append(det);
    }

    if (completedList.length > 0) {
      const det = document.createElement('details');
      det.className = 'sr-sit-group-details';
      det.dataset.questGroup = 'completed';
      det.append(element('summary', '', `已完成 (${completedList.length})`));
      const listEl = element('div', 'sr-sit-char-list');
      for (const q of completedList) listEl.append(renderQuestCard(q));
      det.append(listEl);
      wrap.append(det);
    }

    body.append(wrap);
  }

  // ==================== 「任务」二级 4 行外框表格详情页（v2.0.10 S2） ====================
  function renderQuestDetail(space, rec) {
    const allQuests = buildMergedQuestItems(space, rec);
    const q = allQuests.find((item) => item.key === selectedQuestKey) || null;
    if (!q) {
      selectedQuestKey = '';
      view = 'quests';
      body.append(element('p', 'sr-sit-muted', '该任务已不存在，请返回任务列表。'));
      return null;
    }

    const wrap = element('div', 'sr-sit-table-wrap');

    const saveQuestPatch = (/** @type {Record<string, any>} */ patch) =>
      run(async (sp, ctx) => {
        const nextFields = {
          description: typeof patch.description === 'string' ? patch.description : q.description,
          nature: typeof patch.nature === 'string' ? patch.nature : q.nature,
          deadline: typeof patch.deadline === 'string' ? patch.deadline : q.deadline,
          progress: typeof patch.progress === 'string' ? patch.progress : q.progress,
        };
        const nextStatus = patch.status || q.status;
        if (q.memoryEntity) {
          const nextContent = formatQuestCardContent(nextFields);
          const res = await updateManagedMemoryBookEntry(sp.spaceId, q.memoryEntity.entryId, {
            title: q.title,
            content: nextContent,
            questStatus: nextStatus,
          });
          if (!res.ok) return res.userMessage || '保存失败';
        }
        if (q.liveQuest) {
          await updateLiveQuestManual(
            sp.spaceId,
            q.liveQuest.entityId,
            { ...nextFields, status: nextStatus },
            ctx,
          );
        }
        activeCellEditClose = null;
        return '任务已保存（已标记手改保护）';
      }, 'live');

    // 顶部三态徽章（可点击切换：进行中 → 搁置中 → 已完成 → 进行中）
    const headBar = element('div', 'sr-sit-detail-headbar');
    headBar.append(
      element(
        'span',
        'sr-sit-muted',
        `${q.questType === 'main' ? '主线任务' : '支线任务'}${q.userEdited ? ' · 已手改' : ''}`,
      ),
    );
    const nextStatusMap = { active: 'shelved', shelved: 'completed', completed: 'active' };
    const statusBtn = document.createElement('button');
    statusBtn.type = 'button';
    statusBtn.className = `sr-sit-status-btn${q.status === 'shelved' ? ' is-shelved' : q.status === 'completed' ? ' is-completed' : ''}`;
    statusBtn.dataset.questStatus = q.status;
    statusBtn.textContent = getQuestStatusLabel(q.status);
    statusBtn.title = '点击切换状态（进行中 / 搁置中 / 已完成）';
    statusBtn.addEventListener('click', () => {
      const nextSt = nextStatusMap[q.status] || 'active';
      void saveQuestPatch({ status: nextSt });
    });
    headBar.append(statusBtn);
    wrap.append(headBar);

    const rows = [
      {
        label: '描述',
        value: q.description || '待补充',
        rawValue: q.description,
        multiline: true,
        onSave: (v) => saveQuestPatch({ description: v }),
      },
      {
        label: '性质',
        value: q.nature || '事务 / 进展',
        rawValue: q.nature,
        onSave: (v) => saveQuestPatch({ nature: v }),
      },
      {
        label: '时限',
        value: q.deadline || '长期',
        rawValue: q.deadline,
        onSave: (v) => saveQuestPatch({ deadline: v || '长期' }),
      },
      {
        label: '进度',
        value: q.progress || '初始阶段',
        rawValue: q.progress,
        multiline: true,
        onSave: (v) => saveQuestPatch({ progress: v }),
      },
    ];
    wrap.append(createKvTable(rows, { onOpenEditor: registerCellEditor }));

    if (q.memoryEntity) {
      const actions = element('div', 'sr-sit-actions');
      actions.append(
        button(
          '全文编辑',
          () => openMemoryEntryEditor(wrap, space.spaceId, q.memoryEntity),
          'sr-sit-btn-subtle',
        ),
        button(
          q.memoryEntity.disableReason ? '恢复' : '停用',
          () => toggleMemoryEntry(space.spaceId, q.memoryEntity),
          'sr-sit-btn-subtle',
        ),
      );
      wrap.append(actions);
    }

    body.append(wrap);
    return q;
  }

  // ==================== 「人物」一级简要列表（v2.0.8 U5） ====================
  function renderCharactersList(space, rec, ctx) {
    const protagonistName = extractProtagonistShortName(rec, ctx);
    const validChars = getValidCharacterEntities(space, ctx);
    const protagonistEntity = findProtagonistCharacterEntity(validChars, protagonistName);
    const list = validChars.filter(
      (e) => !protagonistEntity || e.entryId !== protagonistEntity.entryId,
    );

    const wrap = element('div', 'sr-sit-char-list');
    if (!list.length) {
      wrap.append(element('p', 'sr-sit-muted', '暂无已落盘人物卡'));
      body.append(wrap);
      return;
    }

    for (const ent of list) {
      const pureName = stripCharacterNamePrefix(ent.name || ent.title) || '未命名人物';
      const brief = buildCharacterBriefLine(ent);
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'sr-sit-char-item';
      itemBtn.dataset.charEntryId = String(ent.entryId || '');

      const topRow = element('div', 'sr-sit-char-item-top');
      topRow.append(element('span', 'sr-sit-char-item-name', pureName));
      const rightMeta = element('span', 'sr-sit-char-item-right');
      const statusPill = element(
        'span',
        `sr-sit-status-pill${ent.disableReason ? ' is-disabled' : ''}`,
        ent.disableReason ? '已停用' : '有效',
      );
      rightMeta.append(statusPill, element('span', 'sr-sit-chevron', '›'));
      topRow.append(rightMeta);

      itemBtn.append(topRow);
      if (brief) {
        itemBtn.append(element('p', 'sr-sit-char-item-brief', brief));
      }
      itemBtn.addEventListener('click', () => {
        selectedCharacterEntryId = String(ent.entryId || '');
        selectView('character_detail');
      });
      wrap.append(itemBtn);
    }
    body.append(wrap);
  }

  // ==================== 「人物」二级表格化详情页（v2.0.8 U5 + v2.0.9 T4 单格编辑） ====================
  function renderCharacterDetail(space, ctx) {
    const validChars = getValidCharacterEntities(space, ctx);
    const ent = validChars.find((e) => e.entryId === selectedCharacterEntryId) || null;
    if (!ent) {
      selectedCharacterEntryId = '';
      view = 'characters';
      body.append(element('p', 'sr-sit-muted', '该人物卡已不存在，请返回人物列表。'));
      return null;
    }

    const parsedRows = parseCharacterFieldsTable(ent);
    const editableRows = parsedRows.map((r) => ({
      label: r.label,
      value: r.value,
      rawValue: r.value,
      onSave: (/** @type {string} */ v) =>
        saveCharacterSingleField(space.spaceId, ent, r.label, v),
    }));
    const wrap = element('div', 'sr-sit-table-wrap');
    if (editableRows.length > 0) {
      wrap.append(createKvTable(editableRows, { onOpenEditor: registerCellEditor }));
    } else {
      wrap.append(element('p', 'sr-sit-muted', '暂无详细档案内容'));
    }

    const statusLine = element(
      'div',
      'sr-sit-detail-meta',
      `${ent.disableReason ? '已停用' : '有效'}${ent.userEdited ? ' · 已手改' : ''}`,
    );
    const actions = element('div', 'sr-sit-actions');
    actions.append(
      button(
        '全文编辑',
        () => openMemoryEntryEditor(wrap, space.spaceId, ent),
        'sr-sit-btn-subtle',
      ),
      button(ent.disableReason ? '恢复' : '停用', () => toggleMemoryEntry(space.spaceId, ent)),
    );
    wrap.append(statusLine, actions);
    body.append(wrap);
    return ent;
  }

  // ==================== 「势力」二级卡片化与老卡兼容拆行（v2.0.11 P2） ====================
  function stripFactionNamePrefix(rawName) {
    return String(rawName || '')
      .replace(/^\s*势力\s*[·・:：\-]\s*/, '')
      .trim();
  }

  function getValidFactionEntities(space, ctx) {
    const floors = getVisibleChatFloors(ctx);
    const list = (space.entities || []).filter(
      (e) => e && e.kind === 'faction' && e.status === 'confirmed' && !e.needsReverify,
    );
    return list.filter((ent) => {
      const last = ent.snapshots?.at(-1);
      return !last || verifyBatchSourceIntegrity(last, floors).valid;
    });
  }

  /**
   * 兼容新 5 字段势力卡与真机已有老势力卡（去除冗余「势力名：」、映射「控制地盘/业务领域」→「管辖领域」、保留未命中自由文本为「档案正文」）
   * @param {any} ent
   */
  function parseFactionCardFields(ent) {
    const f = ent?.fields || {};
    const out = {
      domain: text(f.domain || f.territory || f.business || f.control_area),
      coreFigures: text(f.coreFigures || f.core_figures || f.leaders),
      stance: text(f.stance || f.attitude),
      recentMoves: text(f.recentMoves || f.recent_moves || f.latest_moves),
      keyEvents: text(f.keyEvents || f.key_events),
      fallbackText: '',
    };
    const rawContent = String(ent?.content || '').trim();
    const unmatched = [];
    if (rawContent) {
      const lines = rawContent.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = line.match(/^([^：:]{1,18})[：:]\s*(.*)$/);
        if (m) {
          const k = m[1].trim();
          const v = m[2].trim();
          if (k === '势力名' || k === '名称' || k === '势力名称') {
            continue;
          }
          if (k === '管辖领域' || k === '控制地盘/业务领域' || k === '控制地盘' || k === '业务领域') {
            if (v) out.domain = v;
            continue;
          }
          if (k === '核心人物' || k === '核心成员' || k === '代表人物') {
            if (v) out.coreFigures = v;
            continue;
          }
          if (k === '对主角立场' || k === '立场' || k === '态度') {
            if (v) out.stance = v;
            continue;
          }
          if (k === '最新动向' || k === '近期动向') {
            if (v) out.recentMoves = v;
            continue;
          }
          if (k === '关键事件' || k === '重要事件') {
            if (v) out.keyEvents = v;
            continue;
          }
          if (k === '档案正文') {
            if (v) unmatched.push(v);
            continue;
          }
        }
        unmatched.push(line);
      }
    }
    out.fallbackText = unmatched.join('\n').trim();
    return out;
  }

  /**
   * @param {Record<string, string>} parsed
   * @returns {string}
   */
  function serializeFactionCardFields(parsed) {
    const lines = [];
    if (text(parsed.domain)) lines.push(`管辖领域：${text(parsed.domain)}`);
    if (text(parsed.coreFigures)) lines.push(`核心人物：${text(parsed.coreFigures)}`);
    if (text(parsed.stance)) lines.push(`对主角立场：${text(parsed.stance)}`);
    if (text(parsed.recentMoves)) lines.push(`最新动向：${text(parsed.recentMoves)}`);
    if (text(parsed.keyEvents)) lines.push(`关键事件：${text(parsed.keyEvents)}`);
    if (text(parsed.fallbackText)) lines.push(text(parsed.fallbackText));
    return lines.join('\n');
  }

  function renderFactionsList(space, ctx) {
    const list = getValidFactionEntities(space, ctx);
    const wrap = element('div', 'sr-sit-char-list');
    if (!list.length) {
      wrap.append(element('p', 'sr-sit-muted', '暂无已落盘势力卡'));
      body.append(wrap);
      return;
    }
    for (const ent of list) {
      const parsed = parseFactionCardFields(ent);
      const displayName = stripFactionNamePrefix(ent.name || ent.title) || '未命名势力';
      const isDisabled = Boolean(ent.disableReason);

      const cardBtn = document.createElement('button');
      cardBtn.type = 'button';
      cardBtn.className = 'sr-sit-char-item sr-sit-faction-card';
      cardBtn.dataset.entryId = String(ent.entryId || '');

      const top = element('div', 'sr-sit-char-item-top');
      top.append(element('span', 'sr-sit-char-item-name', displayName));
      const rightMeta = element('div', 'sr-sit-char-item-meta');
      const statusText = isDisabled
        ? '已停用'
        : parsed.stance
          ? parsed.stance.slice(0, 12)
          : '有效';
      rightMeta.append(
        element(
          'span',
          `sr-sit-status-pill${isDisabled ? ' is-disabled' : ' is-active'}`,
          statusText,
        ),
        element('span', 'sr-sit-char-item-arrow', '›'),
      );
      top.append(rightMeta);

      const subParts = [];
      if (parsed.domain) subParts.push(parsed.domain);
      if (parsed.recentMoves) subParts.push(parsed.recentMoves);
      if (subParts.length === 0 && parsed.fallbackText) subParts.push(parsed.fallbackText);
      const sub = element('div', 'sr-sit-char-item-sub', subParts.join(' · ') || '点击查看势力详情');

      cardBtn.append(top, sub);
      cardBtn.addEventListener('click', () => {
        selectedFactionEntryId = String(ent.entryId || '');
        selectView('faction_detail');
      });
      wrap.append(cardBtn);
    }
    body.append(wrap);
  }

  function renderFactionDetail(space, ctx) {
    const validFactions = getValidFactionEntities(space, ctx);
    const ent = validFactions.find((e) => e.entryId === selectedFactionEntryId) || null;
    if (!ent) {
      selectedFactionEntryId = '';
      renderFactionsList(space, ctx);
      return null;
    }
    const parsed = parseFactionCardFields(ent);
    const wrap = element('div', 'sr-sit-table-wrap');

    const saveFactionField = (
      /** @type {'domain' | 'coreFigures' | 'stance' | 'recentMoves' | 'keyEvents' | 'fallbackText'} */ fk,
      /** @type {string} */ v,
    ) =>
      run(async () => {
        const nextParsed = { ...parsed, [fk]: text(v) };
        const nextContent = serializeFactionCardFields(nextParsed);
        const res = await updateManagedMemoryBookEntry(space.spaceId, ent.entryId, {
          content: nextContent,
          fields: {
            ...(ent.fields || {}),
            name: stripFactionNamePrefix(ent.name || ent.title),
            domain: nextParsed.domain,
            coreFigures: nextParsed.coreFigures,
            stance: nextParsed.stance,
            recentMoves: nextParsed.recentMoves,
            keyEvents: nextParsed.keyEvents,
          },
        });
        if (!res.ok) return res.userMessage || '保存失败';
        activeCellEditClose = null;
        return '势力字段已保存';
      }, 'memory');

    const rows = [];
    if (parsed.domain) {
      rows.push({
        label: '管辖领域',
        value: parsed.domain,
        rawValue: parsed.domain,
        multiline: true,
        onSave: (v) => saveFactionField('domain', v),
      });
    }
    if (parsed.coreFigures) {
      rows.push({
        label: '核心人物',
        value: parsed.coreFigures,
        rawValue: parsed.coreFigures,
        onSave: (v) => saveFactionField('coreFigures', v),
      });
    }
    if (parsed.stance) {
      rows.push({
        label: '对主角立场',
        value: parsed.stance,
        rawValue: parsed.stance,
        onSave: (v) => saveFactionField('stance', v),
      });
    }
    if (parsed.recentMoves) {
      rows.push({
        label: '最新动向',
        value: parsed.recentMoves,
        rawValue: parsed.recentMoves,
        multiline: true,
        onSave: (v) => saveFactionField('recentMoves', v),
      });
    }
    if (parsed.keyEvents) {
      rows.push({
        label: '关键事件',
        value: parsed.keyEvents,
        rawValue: parsed.keyEvents,
        multiline: true,
        onSave: (v) => saveFactionField('keyEvents', v),
      });
    }
    if (parsed.fallbackText || rows.length === 0) {
      rows.push({
        label: '档案正文',
        value: parsed.fallbackText || '暂无记录',
        rawValue: parsed.fallbackText,
        multiline: true,
        onSave: (v) => saveFactionField('fallbackText', v),
      });
    }

    wrap.append(createKvTable(rows, { onOpenEditor: registerCellEditor }));

    const statusLine = element(
      'div',
      'sr-sit-detail-meta',
      `${ent.disableReason ? '已停用' : '有效'}${ent.userEdited ? ' · 已手改保护' : ''}`,
    );
    const actions = element('div', 'sr-sit-actions');
    actions.append(
      button(
        ent.disableReason ? '恢复' : '停用',
        () => toggleMemoryEntry(space.spaceId, ent),
        'sr-sit-btn-subtle',
      ),
      button(
        '全文编辑',
        () => openMemoryEntryEditor(wrap, space.spaceId, ent),
        'sr-sit-btn-ghost',
      ),
    );
    wrap.append(statusLine, actions);
    body.append(wrap);
    return ent;
  }

  /**
   * 渲染单条近期存档 AR 的紧凑外框表（无重要对话时自动隐藏该行，支持单格 ✎ 编辑，v2.0.10 S3）
   * @param {any} ar
   * @returns {HTMLElement}
   */
  function buildArchiveRecordCard(ar) {
    const block = element('div', 'sr-sit-item-card-block');
    block.dataset.arCode = String(ar.arCode || '');
    const head = element('div', 'sr-sit-item-card-head');
    head.append(element('h4', 'sr-sit-subtable-title', text(ar.arCode || 'AR')));
    if (ar.mergedIntoAm) {
      head.append(element('span', 'sr-sit-status-pill is-disabled', `已归并 ${ar.mergedIntoAm}`));
    }
    block.append(head);

    const saveArField = (/** @type {'timeSpan' | 'summary' | 'keyDialogue'} */ fk, /** @type {string} */ v) =>
      run(async (sp, ctx) => {
        await updateArchiveRecordManual(sp.spaceId, ar.arCode, { [fk]: v }, ctx);
        activeCellEditClose = null;
        return `${ar.arCode} 已保存`;
      }, 'live');

    const rows = [
      {
        label: '时间跨度',
        value: text(ar.timeSpan) || '暂无记录',
        rawValue: text(ar.timeSpan),
        onSave: (v) => saveArField('timeSpan', v),
      },
      {
        label: '简要概括',
        value: text(ar.summary) || '暂无记录',
        rawValue: text(ar.summary),
        multiline: true,
        onSave: (v) => saveArField('summary', v),
      },
    ];
    const cleanDialogue = text(ar.keyDialogue || '').trim();
    if (cleanDialogue && !QUOTE_PLACEHOLDER_RE.test(cleanDialogue)) {
      rows.push({
        label: '重要对话',
        value: cleanDialogue,
        rawValue: cleanDialogue,
        multiline: true,
        onSave: (v) => saveArField('keyDialogue', v),
      });
    }
    block.append(createKvTable(rows, { onOpenEditor: registerCellEditor }));
    return block;
  }

  // ==================== 「纪要」页双视图（阶段纪要 AM / 近期存档 AR，v2.0.10 S3） ====================
  function renderSummariesDetail(space, rec) {
    const amList = (space.entries || [])
      .filter((e) => e && e.status === 'confirmed' && !e.noNewFacts)
      .slice()
      .sort((a, b) =>
        summarySort === 'desc'
          ? (b.endFloor || 0) - (a.endFloor || 0)
          : (a.endFloor || 0) - (b.endFloor || 0),
      );
    const arAll = (Array.isArray(rec?.archiveRecords) ? rec.archiveRecords : []).slice().reverse();

    const tabBar = element('div', 'sr-sit-subfilter');
    const amTabBtn = button(
      `阶段纪要 (AM · ${amList.length})`,
      () => {
        summaryTab = 'am';
        void render();
      },
      summaryTab === 'am' ? 'is-active' : '',
    );
    amTabBtn.dataset.summaryTab = 'am';
    const arTabBtn = button(
      `近期存档 (AR · ${arAll.length})`,
      () => {
        summaryTab = 'ar';
        void render();
      },
      summaryTab === 'ar' ? 'is-active' : '',
    );
    arTabBtn.dataset.summaryTab = 'ar';
    tabBar.append(amTabBtn, arTabBtn);
    body.append(tabBar);

    const wrap = element('div', 'sr-sit-table-wrap');

    if (summaryTab === 'ar') {
      const unmerged = arAll.filter((ar) => ar && !ar.mergedIntoAm);
      const merged = arAll.filter((ar) => ar && ar.mergedIntoAm);
      if (!unmerged.length && !merged.length) {
        wrap.append(element('p', 'sr-sit-muted', '暂无近期存档（刷新实时状态后自动生成 AR-1）'));
        body.append(wrap);
        return;
      }
      if (unmerged.length > 0) {
        wrap.append(element('h4', 'sr-sit-subtable-title', `未归并存档 (${unmerged.length})`));
        for (const ar of unmerged) {
          wrap.append(buildArchiveRecordCard(ar));
        }
      }
      if (merged.length > 0) {
        const det = document.createElement('details');
        det.className = 'sr-sit-group-details';
        det.dataset.arGroup = 'merged';
        det.append(element('summary', '', `已归并历史存档 (${merged.length})`));
        const inner = element('div', 'sr-sit-linked-ar-box');
        for (const ar of merged) {
          inner.append(buildArchiveRecordCard(ar));
        }
        det.append(inner);
        wrap.append(det);
      }
      body.append(wrap);
      return;
    }

    // AM 视图
    if (!amList.length) {
      wrap.append(element('p', 'sr-sit-muted', '尚无已落盘阶段纪要'));
      body.append(wrap);
      return;
    }

    const listEl = element('div', 'sr-sit-char-list');
    listEl.style.paddingTop = '2px';
    for (const entry of amList) {
      const amLabel = text(entry.amCode || entry.title || `AM`);
      const timeSpan = text(entry.timeSpan || `${entry.startFloor}–${entry.endFloor}楼`);
      const overview = text(entry.overview || String(entry.content || '').slice(0, 36));
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'sr-sit-char-item';
      itemBtn.dataset.summaryEntryId = String(entry.entryId || '');
      const top = element('div', 'sr-sit-char-item-top');
      top.append(element('span', 'sr-sit-char-item-name', amLabel));
      const right = element('span', 'sr-sit-char-item-right');
      if (entry.linkedArRange) {
        right.append(element('span', 'sr-sit-status-pill', text(entry.linkedArRange)));
      } else {
        right.append(
          element(
            'span',
            `sr-sit-status-pill${entry.disableReason ? ' is-disabled' : ''}`,
            entry.disableReason ? '已停用' : `${entry.startFloor}–${entry.endFloor}F`,
          ),
        );
      }
      right.append(element('span', 'sr-sit-chevron', '›'));
      top.append(right);
      itemBtn.append(top);
      const briefText = [timeSpan, overview].filter(Boolean).join(' · ');
      if (briefText) {
        itemBtn.append(element('p', 'sr-sit-char-item-brief', briefText));
      }
      itemBtn.addEventListener('click', () => {
        selectedSummaryEntryId = String(entry.entryId || '');
        selectView('summary_detail');
      });
      listEl.append(itemBtn);
    }
    wrap.append(listEl);
    body.append(wrap);
  }

  // ==================== 「阶段纪要 AM」二级 4 行外框表 + 对应存档跳转（v2.0.10 S3） ====================
  function renderSummaryDetail(space, rec) {
    const entry = (space.entries || []).find((e) => e && e.entryId === selectedSummaryEntryId) || null;
    if (!entry) {
      selectedSummaryEntryId = '';
      view = 'summaries';
      body.append(element('p', 'sr-sit-muted', '该纪要已不存在，请返回纪要列表。'));
      return null;
    }

    const wrap = element('div', 'sr-sit-table-wrap');
    const saveAmField = (/** @type {Record<string, any>} */ patch) =>
      run(async (sp) => {
        const res = await updateManagedMemoryBookEntry(sp.spaceId, entry.entryId, {
          title: entry.title,
          content: typeof patch.content === 'string' ? patch.content : entry.content,
          ...(typeof patch.timeSpan === 'string' ? { timeSpan: patch.timeSpan } : {}),
          ...(typeof patch.overview === 'string' ? { overview: patch.overview } : {}),
          ...(typeof patch.linkedArRange === 'string' ? { linkedArRange: patch.linkedArRange } : {}),
        });
        activeCellEditClose = null;
        return res.ok ? '纪要已保存（已标记手改保护）' : res.userMessage || '保存失败';
      }, 'live');

    const rows = [
      {
        label: '时间跨度',
        value: text(entry.timeSpan || `${entry.startFloor}–${entry.endFloor}楼`),
        rawValue: text(entry.timeSpan || ''),
        onSave: (v) => saveAmField({ timeSpan: v }),
      },
      {
        label: '纪要概览',
        value: text(entry.overview || String(entry.content || '').slice(0, 28)),
        rawValue: text(entry.overview || ''),
        onSave: (v) => saveAmField({ overview: v }),
      },
      {
        label: '详细纪要',
        value: text(entry.content),
        rawValue: String(entry.content || ''),
        multiline: true,
        onSave: (v) => saveAmField({ content: v }),
      },
      {
        label: '对应存档',
        value: text(entry.linkedArRange) || '无对应存档',
        rawValue: text(entry.linkedArRange || ''),
        onSave: (v) => saveAmField({ linkedArRange: v }),
      },
    ];
    wrap.append(createKvTable(rows, { onOpenEditor: registerCellEditor }));

    // 若存在对应存档（linkedArIds / linkedArRange），提供点击直接展开对应 AR 详情
    const allAr = Array.isArray(rec?.archiveRecords) ? rec.archiveRecords : [];
    const linkedIds = Array.isArray(entry.linkedArIds) ? entry.linkedArIds : [];
    const matchedArs =
      linkedIds.length > 0
        ? allAr.filter((ar) => ar && linkedIds.includes(ar.arCode))
        : entry.linkedArRange
          ? allAr.filter((ar) => ar && ar.mergedIntoAm === (entry.amCode || entry.title))
          : [];
    if (matchedArs.length > 0) {
      const arBox = element('div', 'sr-sit-linked-ar-box');
      arBox.hidden = true;
      for (const ar of matchedArs) {
        arBox.append(buildArchiveRecordCard(ar));
      }
      const toggleArBtn = document.createElement('button');
      toggleArBtn.type = 'button';
      toggleArBtn.className = 'sr-sit-ar-link-btn';
      toggleArBtn.dataset.toggleLinkedAr = '1';
      toggleArBtn.textContent = `查看对应存档：${text(entry.linkedArRange || matchedArs.map((a) => a.arCode).join(', '))}`;
      toggleArBtn.addEventListener('click', () => {
        arBox.hidden = !arBox.hidden;
      });
      wrap.append(toggleArBtn, arBox);
    }

    const actions = element('div', 'sr-sit-actions');
    actions.append(
      button(
        '全文编辑',
        () => openMemoryEntryEditor(wrap, space.spaceId, entry),
        'sr-sit-btn-subtle',
      ),
      button(
        entry.disableReason ? '恢复' : '停用',
        () => toggleMemoryEntry(space.spaceId, entry),
        'sr-sit-btn-subtle',
      ),
    );
    wrap.append(actions);
    body.append(wrap);
    return entry;
  }

  function triggerManualExtract(space, ctx, signal, pendingRange) {
    return (async () => {
      const floors = getVisibleChatFloors(ctx);
      if (generating) return '请等待角色完成回复';
      if (floors.length === 0) return '暂无已完成回复';
      const cred = hasValidAuxiliaryCredentials(getConfig(() => ctx), ctx);
      if (!cred.ready) return `缺少辅助模型凭证（${cred.label}）`;
      if (!pendingRange) return '当前前尘已全部落盘';
      const res = await extractManualSummaryProposal(getHostContext, {
        startFloor: pendingRange.startFloor,
        endFloor: pendingRange.endFloor,
        onlyFillGaps: true,
        triggerSource: 'manual',
        signal,
      });
      if (!res.ok || !res.proposal) {
        if (signal.aborted || res.reason === 'aborted') {
          return '已取消提炼';
        }
        return res.userMessage || '提炼失败，请检查辅助模型配置';
      }
      latestPendingProposal = res.proposal;
      return `已提炼 ${res.targetRange[0]}–${res.targetRange[1]} 楼草稿，请点「前往审核落盘」`;
    })();
  }

  async function render() {
    if (!dialog.open || operation) return;
    const expected = id;
    const version = ++generation;
    const valid = () => version === generation && !operation && current(expected);
    try {
      const ctx = getHostContext();
      const cfg = getConfig(() => ctx);
      const space = await getOrLoadCurrentMemorySpace(ctx);
      if (!valid()) return;
      if (space?.spaceId !== expected || space.bindingStatus !== 'bound') {
        clear();
        refreshBtn.title = '请先在工作台确认记忆空间归属';
        notice.textContent = '请先在工作台确认记忆空间归属';
        return;
      }

      if (view === 'factions' && !cfg.memoryConfig?.enableFactionCards) {
        view = 'hub';
      }

      const floors = getVisibleChatFloors(ctx);
      const cred = hasValidAuxiliaryCredentials(cfg, ctx);
      const disabledEntityIds = new Set(
        (space.entities || [])
          .filter((e) => e.disableReason === 'user_disabled')
          .map((e) => e.entityId),
      );
      const { rec } = await reconcileLiveStateWithVisibleFloors(expected, ctx, {
        disabledEntityIds,
      });
      if (!valid()) return;

      const liveFloor = Number(rec.checkedFloor || 0);
      updateDockFloorBadge(liveFloor);

      const rangesLabel = formatConfirmedRangesLabel(space.confirmedRanges);
      const hasConfirmed = Array.isArray(space.confirmedRanges) && space.confirmedRanges.length > 0;
      const pendingRange = suggestNextFloorRange(floors.length, space.confirmedRanges, 10);
      const pendingCount = pendingRange
        ? Math.max(0, pendingRange.endFloor - pendingRange.startFloor + 1)
        : 0;

      // 二级详情页前置解析（若目标已不存在则自动回退到对应一级列表）
      let activeItemFact = null;
      if (view === 'item_detail') {
        const allItems = rec.currentState?.keyItems || [];
        activeItemFact =
          allItems.find((it) => it && String(it.itemId || '') === selectedItemId) || null;
        if (!activeItemFact) {
          selectedItemId = '';
          view = 'items';
        }
      }
      let activeCharEntity = null;
      if (view === 'character_detail') {
        const validChars = getValidCharacterEntities(space, ctx);
        activeCharEntity =
          validChars.find((e) => e.entryId === selectedCharacterEntryId) || null;
        if (!activeCharEntity) {
          selectedCharacterEntryId = '';
          view = 'characters';
        }
      }
      let activeQuestItem = null;
      if (view === 'quest_detail') {
        const allQ = buildMergedQuestItems(space, rec);
        activeQuestItem = allQ.find((q) => q.key === selectedQuestKey) || null;
        if (!activeQuestItem) {
          selectedQuestKey = '';
          view = 'quests';
        }
      }
      let activeFactionEntity = null;
      if (view === 'faction_detail') {
        const validFactions = getValidFactionEntities(space, ctx);
        activeFactionEntity =
          validFactions.find((e) => e.entryId === selectedFactionEntryId) || null;
        if (!activeFactionEntity) {
          selectedFactionEntryId = '';
          view = 'factions';
        }
      }
      let activeSummaryEntry = null;
      if (view === 'summary_detail') {
        activeSummaryEntry =
          (space.entries || []).find((e) => e && e.entryId === selectedSummaryEntryId) || null;
        if (!activeSummaryEntry) {
          selectedSummaryEntryId = '';
          view = 'summaries';
        }
      }

      // 头部渲染（U2：总览彻底隐藏返回，详情页隐藏角色徽章且标题单行不换行）
      const isHub = view === 'hub';
      if (backBtn) {
        backBtn.hidden = isHub;
        backBtn.setAttribute(
          'aria-label',
          view === 'item_detail'
            ? '返回物品列表'
            : view === 'character_detail'
              ? '返回人物列表'
              : view === 'quest_detail'
                ? '返回任务列表'
                : view === 'faction_detail'
                  ? '返回势力列表'
                  : view === 'summary_detail'
                    ? '返回纪要列表'
                    : '返回档案总览',
        );
      }
      if (titleEl) {
        if (isHub) {
          titleEl.textContent = '本局档案';
        } else if (view === 'item_detail' && activeItemFact) {
          titleEl.textContent = text(activeItemFact.name) || '物品详情';
        } else if (view === 'character_detail' && activeCharEntity) {
          titleEl.textContent =
            stripCharacterNamePrefix(activeCharEntity.name || activeCharEntity.title) || '人物详情';
        } else if (view === 'quest_detail' && activeQuestItem) {
          titleEl.textContent = activeQuestItem.title || '任务详情';
        } else if (view === 'faction_detail' && activeFactionEntity) {
          titleEl.textContent =
            stripFactionNamePrefix(activeFactionEntity.name || activeFactionEntity.title) || '势力详情';
        } else if (view === 'summary_detail' && activeSummaryEntry) {
          titleEl.textContent = text(activeSummaryEntry.amCode || activeSummaryEntry.title || '纪要详情');
        } else {
          titleEl.textContent = DETAIL_TITLES[view] || '本局档案';
        }
      }
      if (charBadge) {
        const shortName = text(space.charDisplayShort || space.charScopeKey || '');
        charBadge.textContent = shortName;
        charBadge.hidden = !isHub || !shortName;
      }
      if (subtitleEl) {
        if (isHub) {
          subtitleEl.textContent = `核对至 ${liveFloor} 楼 · ${
            hasConfirmed ? `已落盘 ${rangesLabel}` : '尚无已落盘'
          }`;
        } else if (
          view === 'status' ||
          view === 'protagonist' ||
          view === 'items' ||
          view === 'item_detail'
        ) {
          subtitleEl.textContent = `高频实时层 · 已核对至第 ${liveFloor} 楼`;
        } else {
          subtitleEl.textContent = hasConfirmed
            ? `独立记忆书库 · 已落盘 ${rangesLabel}`
            : '独立记忆书库 · 尚无已落盘';
        }
      }

      const scroll = body.scrollTop;
      body.replaceChildren();
      dialog.dataset.archiveView = view;
      try {
        if (view === 'hub') renderHub(space, rec, ctx);
        else if (view === 'status') renderStatusDetail(rec);
        else if (view === 'protagonist') renderProtagonistDetail(space, rec, ctx);
        else if (view === 'items') renderItemsList(rec);
        else if (view === 'item_detail') renderItemDetail(rec);
        else if (view === 'quests') renderQuestsDetail(space, rec);
        else if (view === 'quest_detail') renderQuestDetail(space, rec);
        else if (view === 'characters') renderCharactersList(space, rec, ctx);
        else if (view === 'character_detail') renderCharacterDetail(space, ctx);
        else if (view === 'factions') renderFactionsList(space, ctx);
        else if (view === 'faction_detail') renderFactionDetail(space, ctx);
        else if (view === 'summaries') renderSummariesDetail(space, rec);
        else if (view === 'summary_detail') renderSummaryDetail(space, rec);
      } catch (renderErr) {
        body.replaceChildren(
          element(
            'div',
            'sr-sit-empty',
            '当前视图存在异常记录，已自动隔离以保护主对话与其余档案；可在「工作台 → 日志 → 报错日志」查看详情或通过「还原档案」恢复。',
          ),
        );
        if (typeof hooks.onRenderError === 'function') {
          try {
            hooks.onRenderError(renderErr, view);
          } catch {
            // ignore
          }
        }
      }
      body.scrollTop = scroll;

      // 底部联动操作栏
      const showLiveBtn =
        isHub ||
        view === 'status' ||
        view === 'protagonist' ||
        view === 'items' ||
        view === 'item_detail';
      const showExtractBtn = isHub || !showLiveBtn;
      refreshBtn.hidden = !showLiveBtn;
      if (extractBtn) extractBtn.hidden = !showExtractBtn;

      if (footerSummary) {
        if (isHub) {
          footerSummary.textContent =
            pendingCount > 0
              ? `实时 ${liveFloor}F · 未整理 ${pendingCount} 楼`
              : `实时 ${liveFloor}F · 前尘已同步`;
        } else if (showLiveBtn) {
          footerSummary.textContent = '高频实时层 · 仅写入本机缓存';
        } else {
          footerSummary.textContent = pendingRange
            ? `未整理：${pendingRange.startFloor}–${pendingRange.endFloor} 楼`
            : '前尘已同步';
        }
      }

      const hostGenerating = isHostCurrentlyGenerating(ctx);
      const hasCompletedReply = hasCompletedAssistantReply(floors);

      refreshBtn.textContent = isHub ? '刷新状态' : '刷新实时状态';
      if (!hasCompletedReply) {
        refreshBtn.disabled = true;
        refreshBtn.title = '暂无已完成的角色回复';
      } else if (!cred.ready) {
        refreshBtn.disabled = true;
        refreshBtn.title = `缺少辅助模型凭证（${cred.label}）`;
      } else if (hostGenerating) {
        refreshBtn.disabled = true;
        refreshBtn.title = '请等待角色完成回复';
      } else {
        refreshBtn.disabled = false;
        refreshBtn.title = '使用当前辅助渠道手动更新实时状态表';
      }

      if (extractBtn) {
        extractBtn.dataset.pendingStart = pendingRange ? String(pendingRange.startFloor) : '';
        extractBtn.dataset.pendingEnd = pendingRange ? String(pendingRange.endFloor) : '';
        if (!hasCompletedReply) {
          extractBtn.disabled = true;
          extractBtn.textContent = isHub ? '提炼前尘' : '提炼未整理楼层';
          extractBtn.title = '暂无已完成的角色回复';
        } else if (!pendingRange) {
          extractBtn.disabled = true;
          extractBtn.textContent = '已落盘';
          extractBtn.title = '当前可见楼层已全部落盘';
        } else if (!cred.ready) {
          extractBtn.disabled = true;
          extractBtn.textContent = isHub ? '提炼前尘' : '提炼未整理楼层';
          extractBtn.title = `缺少辅助模型凭证（${cred.label}）`;
        } else if (hostGenerating) {
          extractBtn.disabled = true;
          extractBtn.textContent = isHub ? '提炼前尘' : '提炼未整理楼层';
          extractBtn.title = '请等待角色完成回复';
        } else {
          extractBtn.disabled = false;
          extractBtn.textContent = isHub ? '提炼前尘' : '提炼未整理楼层';
          extractBtn.title = `提炼第 ${pendingRange.startFloor}–${pendingRange.endFloor} 楼前尘草稿`;
        }
      }
    } catch {
      if (!valid()) return;
      clear();
      refreshBtn.title = '暂时无法读取，重新打开后再试';
      notice.textContent = '暂时无法读取，重新打开后再试';
    }
  }

  function selectView(/** @type {ArchiveView} */ next) {
    activeCellEditClose = null;
    view = next;
    body.scrollTop = 0;
    void render();
  }

  dock.addEventListener('click', () => {
    // 打开「本局档案」时严格继承当前宿主生成中状态，绝不重置 generating（R08）
    syncSession();
    if (!id || dialog.open) return;
    selectedItemId = '';
    selectedCharacterEntryId = '';
    selectedQuestKey = '';
    selectedFactionEntryId = '';
    selectedSummaryEntryId = '';
    dialog.showModal();
    dock.setAttribute('aria-expanded', 'true');
    selectView('hub');
  });

  backBtn?.addEventListener('click', () => {
    if (view === 'item_detail') {
      selectedItemId = '';
      selectView('items');
    } else if (view === 'character_detail') {
      selectedCharacterEntryId = '';
      selectView('characters');
    } else if (view === 'quest_detail') {
      selectedQuestKey = '';
      selectView('quests');
    } else if (view === 'faction_detail') {
      selectedFactionEntryId = '';
      selectView('factions');
    } else if (view === 'summary_detail') {
      selectedSummaryEntryId = '';
      selectView('summaries');
    } else if (view !== 'hub') {
      selectedItemId = '';
      selectedCharacterEntryId = '';
      selectedQuestKey = '';
      selectedFactionEntryId = '';
      selectedSummaryEntryId = '';
      selectView('hub');
    }
  });

  workspaceBtn?.addEventListener('click', () => {
    close();
    hooks.onOpenWorkspace?.('overview');
  });

  root.querySelector('.sr-sit-close')?.addEventListener('click', close);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientY < rect.top ||
      event.clientX > rect.right ||
      event.clientY > rect.bottom
    ) {
      close();
    }
  });

  /**
   * 兼容 SillyTavern 函数型 isGenerating() 与布尔型 is_generating 的生成状态读取（v2.0.6 R08）
   * @param {any} liveCtx
   * @returns {boolean}
   */
  function isHostCurrentlyGenerating(liveCtx) {
    if (generating) return true;
    const raw =
      liveCtx && typeof liveCtx.isGenerating !== 'undefined'
        ? liveCtx.isGenerating
        : liveCtx?.is_generating;
    if (typeof raw === 'function') {
      try {
        return Boolean(raw.call(liveCtx));
      } catch {
        return false;
      }
    }
    return Boolean(raw);
  }

  /**
   * 校验聊天中是否存在至少 1 条非开场白、已完成的角色回复（v2.0.7 F08：必须出现在用户消息之后）
   * @param {any[]} floors
   * @returns {boolean}
   */
  function hasCompletedAssistantReply(floors) {
    if (!Array.isArray(floors) || floors.length === 0) return false;
    const firstUserIdx = floors.findIndex((f) => f && f.role === 'user');
    if (firstUserIdx < 0) return false;
    return floors.slice(firstUserIdx + 1).some((f) => f && f.role === 'assistant');
  }

  /**
   * 刷新实时状态与提炼前尘共用的「主模型未生成中且最新回复已完成」前置守卫（R08）
   * @param {any} liveCtx
   * @param {any[]} floors
   * @returns {string}
   */
  function getCompletedReplyGuardReason(liveCtx, floors) {
    if (isHostCurrentlyGenerating(liveCtx)) {
      return '请等待角色完成回复';
    }
    if (!hasCompletedAssistantReply(floors)) {
      return '暂无已完成的角色回复';
    }
    return '';
  }

  refreshBtn.addEventListener('click', () => {
    void run(async (space, ctx, signal) => {
      const floors = getVisibleChatFloors(ctx);
      const guardReason = getCompletedReplyGuardReason(ctx, floors);
      if (guardReason) return guardReason;
      const cred = hasValidAuxiliaryCredentials(getConfig(() => ctx), ctx);
      if (!cred.ready) return `缺少辅助模型凭证（${cred.label}）`;
      const disabledEntityIds = new Set(
        (space.entities || [])
          .filter((e) => e.disableReason === 'user_disabled')
          .map((e) => e.entityId),
      );
      const result = await updateLiveStateForTurn(getHostContext, space.spaceId, {
        signal,
        disabledEntityIds,
        triggerSource: 'manual',
      });
      if (!result.ok) return result.userMessage || '更新失败，已保留上次状态';
      return result.skipped ? '已是最新状态' : '实时状态已更新';
    }, 'live');
  });

  extractBtn?.addEventListener('click', () => {
    if (operation && operationKind === 'extract') {
      operation.abort();
      return;
    }
    const sFloor = Number(extractBtn.dataset.pendingStart || 0);
    const eFloor = Number(extractBtn.dataset.pendingEnd || 0);
    const pendingRange = sFloor > 0 && eFloor >= sFloor ? { startFloor: sFloor, endFloor: eFloor } : null;
    void run((space, ctx, signal) => {
      const floors = getVisibleChatFloors(ctx);
      const guardReason = getCompletedReplyGuardReason(ctx, floors);
      if (guardReason) return Promise.resolve(guardReason);
      return triggerManualExtract(space, ctx, signal, pendingRange);
    }, 'extract');
  });

  subscribeLiveState(() => {
    void render();
  });
  subscribeMemoryState((spaceId) => {
    if (spaceId === id) void render();
  });
  const sync = () => {
    syncSession();
    void render();
  };
  subscribeConfig(() => {
    clear();
    sync();
  });
  const ctx = getHostContext();
  const on = (/** @type {string} */ name, /** @type {(...args: any[]) => void} */ fn) => {
    if (ctx?.eventTypes?.[name]) ctx.eventSource?.on?.(ctx.eventTypes[name], fn);
  };
  on('CHAT_CHANGED', () => {
    generating = false;
    latestPendingProposal = null;
    selectedItemId = '';
    selectedCharacterEntryId = '';
    selectedQuestKey = '';
    selectedFactionEntryId = '';
    selectedSummaryEntryId = '';
    activeCellEditClose?.();
    activeCellEditClose = null;
    close();
    syncSession();
  });
  on('GENERATION_STARTED', (type, _opts, dryRun) => {
    if (dryRun === true || type === 'quiet') return;
    generating = true;
    clear();
    sync();
  });
  on('GENERATION_STOPPED', () => {
    generating = false;
    clear();
    sync();
  });
  on('GENERATION_ENDED', () => {
    generating = false;
    sync();
  });
  on('MESSAGE_RECEIVED', () => {
    generating = false;
    sync();
  });
  on('CHARACTER_MESSAGE_RENDERED', () => {
    generating = false;
    sync();
  });
  on('APP_READY', sync);
  for (const event of [
    'MESSAGE_SWIPED',
    'MESSAGE_DELETED',
    'MESSAGE_EDITED',
    'MESSAGE_UPDATED',
    'MESSAGE_SENT',
    'SETTINGS_UPDATED',
  ]) {
    on(event, () => {
      clear();
      sync();
    });
  }
  syncSession();
}
