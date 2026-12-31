// @ts-check
// 聊天侧栏只展示当前空间的有效视图。写入和更新仍由实时状态管理器负责。
import { getConfig, hasValidAuxiliaryCredentials, subscribeConfig } from './config.js';
import { sanitizeDiagnosticText } from './parser.js';
import { getHostContext } from './hostAdapter.js';
import {
  getActiveMemorySpaceId, getOrLoadCurrentMemorySpace, getVisibleChatFloors,
  subscribeMemoryState, verifyBatchSourceIntegrity,
} from './memoryManager.js';
import {
  loadLiveStateForSpace, reconcileLiveStateWithVisibleFloors, resolveMultiHopFactValue,
  setLiveStateFactDisabled, subscribeLiveState, updateLiveStateForTurn,
  updateLiveStateOverrideManual,
} from './liveStateManager.js';

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' || typeof value === 'number'
    ? sanitizeDiagnosticText(String(value), { maxChars: 500 }) : '';
}

/** @param {string} value */
export function isSafeHolderName(value) {
  return !sanitizeDiagnosticText(value, { maxChars: value.length }).includes('[REDACTED');
}

/** @param {any} block @param {'timeAndPlace'|'protagonist'} key */
export function describeLiveBlock(block, key) {
  if (typeof block === 'string') return text(block);
  const keys = key === 'timeAndPlace'
    ? ['currentDateTime', 'timeElapsed', 'region', 'scene']
    : ['nameAndRole', 'age', 'condition', 'recentStatus'];
  return keys.map((field) => text(block?.[field])).filter(Boolean).join(' · ');
}

/** @param {string} tag @param {string} className @param {string} [label] */
function element(tag, className, label = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = label;
  return el;
}

/** @param {string} label @param {() => void} handler */
function button(label, handler) {
  const btn = document.createElement('button');
  btn.type = 'button';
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
    const bottom = rect?.height && rect.top > top && rect.top < top + height
      ? top + height - rect.top : 0;
    root.style.setProperty('--sr-sit-bottom', Math.ceil(window.innerHeight - height - top + bottom) + 'px');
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

/** @param {HTMLElement} parent @param {any} space @param {any} ctx */
function showEntities(parent, space, ctx) {
  const floors = getVisibleChatFloors(ctx);
  const factions = getConfig(() => ctx).memoryConfig.enableFactionCards;
  for (const kind of factions ? ['character', 'faction'] : ['character']) {
    const group = section(parent, kind === 'character' ? '长期角色' : '势力动向');
    for (const ent of space.entities || []) {
      if (ent.kind !== kind || ent.status !== 'confirmed' || ent.disableReason || ent.needsReverify) continue;
      const last = ent.snapshots?.at(-1);
      if (last && !verifyBatchSourceIntegrity(last, floors).valid) continue;
      const f = ent.fields || {};
      const summary = kind === 'character'
        ? [f.identity, f.relationship, f.location, f.recentStatus]
        : [f.domain, f.stance, f.recentMoves];
      const content = (!ent.userEdited && summary.map(text).filter(Boolean).join(' · ')) || text(ent.content);
      const row = element('article', 'sr-sit-row');
      row.append(element('strong', '', text(ent.title) || text(ent.name)),
        element('p', '', sanitizeDiagnosticText(content, { maxChars: 200 })));
      group.append(row);
    }
    if (!group.querySelector('article')) group.append(element('p', 'sr-sit-muted', '暂无已确认的档案'));
  }
}

/** @param {HTMLElement} root */
export function mountSituationPanel(root) {
  if (document.getElementById(root.id) || !document.body) return;
  const dock = /** @type {HTMLButtonElement} */ (root.querySelector('.sr-sit-open'));
  const dialog = /** @type {HTMLDialogElement} */ (root.querySelector('dialog'));
  const body = /** @type {HTMLElement} */ (root.querySelector('.sr-sit-body'));
  const badge = /** @type {HTMLElement} */ (root.querySelector('.sr-sit-floor'));
  const notice = /** @type {HTMLElement} */ (root.querySelector('[role=status]'));
  const refresh = /** @type {HTMLButtonElement} */ (root.querySelector('.sr-sit-update'));
  const tabs = root.querySelectorAll('button[data-view]');
  document.body.append(root);
  const reposition = followComposer(root);
  let id = '';
  let generation = 0;
  let view = 'live';
  let generating = false;
  /** @type {AbortController|null} */
  let operation = null;

  function clear() {
    generation++;
    operation?.abort();
    operation = null;
    body.replaceChildren();
    badge.textContent = notice.textContent = '';
    refresh.disabled = true;
    refresh.title = '正在加载局势档案…';
    dialog.removeAttribute('aria-busy');
  }

  function close() {
    clear();
    if (dialog.open) dialog.close();
    dock.setAttribute('aria-expanded', 'false');
  }

  function syncSession() {
    const next = getActiveMemorySpaceId(getHostContext());
    if (!next || id !== next) close();
    id = next;
    root.hidden = !id;
    if (id) reposition();
  }

  /** @param {string} expected */
  function current(expected) {
    return dialog.open && !!expected && expected === id && getActiveMemorySpaceId(getHostContext()) === expected;
  }

  /** @param {(space:any, ctx:any, signal:AbortSignal) => Promise<string>} action */
  async function run(action) {
    const expected = id;
    if (operation || !current(expected)) return;
    const token = new AbortController();
    operation = token;
    dialog.setAttribute('aria-busy', 'true');
    refresh.disabled = true;
    notice.textContent = '正在处理…';
    let message = '操作失败，请重试';
    try {
      const ctx = getHostContext();
      const space = await getOrLoadCurrentMemorySpace(ctx);
      if (token.signal.aborted || !current(expected) || space?.spaceId !== expected ||
          space.bindingStatus !== 'bound') return;
      message = await action(space, ctx, token.signal);
    } catch {
      // 不展示模型原文、存储错误正文或凭证。
    } finally {
      if (operation === token) {
        operation = null;
        dialog.removeAttribute('aria-busy');
        if (current(expected)) {
          notice.textContent = message;
          void render();
        } else close();
      }
    }
  }

  /** @param {string} target @param {boolean} disabled */
  function toggle(target, disabled) {
    void run(async (space, ctx) => {
      await setLiveStateFactDisabled(space.spaceId, target, !disabled, ctx);
      return disabled ? '已重新启用' : '已停用';
    });
  }

  /** @param {HTMLElement} row @param {any} item */
  function editHolder(row, item) {
    if (operation || row.querySelector('form')) return;
    const form = document.createElement('form');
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
        const target = latest.currentState.keyItems.find((/** @type {any} */ it) => it.itemId === item.itemId);
        if (signal.aborted || !current(space.spaceId) || !target || target.userDisabled ||
            target.needsReverify || target.holder !== item.holder) return '物品状态已变化，请重新核对';
        await updateLiveStateOverrideManual(space.spaceId, item.itemId, { holder: value }, ctx);
        return '持有者已保存到本机';
      });
    });
    row.append(form);
    input.focus();
    input.select();
  }

  /** @param {any} rec */
  function showState(rec) {
    const s = rec.currentState;
    section(body, '局势焦点', text(s.situationFocus) || '暂无已核对的局势');
    section(body, '时间与地点', describeLiveBlock(s.timeAndPlace, 'timeAndPlace') || '待补充');
    section(body, '主角状态', describeLiveBlock(s.protagonist, 'protagonist') || '待补充');
    const disabled = new Set(rec.disabledFactIds);
    for (const isItem of [true, false]) {
      const group = section(body, isItem ? '关键物品' : '进行中任务');
      const facts = isItem ? s.keyItems : s.activeQuests;
      if (!facts.length) group.append(element('p', 'sr-sit-muted', '暂无记录'));
      for (const fact of facts) {
        const target = isItem ? fact.itemId : fact.entityId;
        const row = element('article', 'sr-sit-row');
        const held = fact.needsReverify || fact.userDisabled;
        const value = isItem ? [fact.holder, fact.status] : [fact.progress, fact.deadline, fact.evidenceLevel];
        row.append(element('strong', '', text(isItem ? fact.name : fact.title)),
          element('p', '', held ? (fact.needsReverify ? '未知 · 待重核' : '未知 · 已停用')
            : value.map(text).filter(Boolean).join(' · ') || '未知'));
        const actions = element('div', 'sr-sit-actions');
        if (isItem && !held) actions.append(button('改持有者', () => editHolder(row, fact)));
        if (!held || disabled.has(target)) {
          actions.append(button(disabled.has(target) ? '重新启用' : '停用',
            () => toggle(target, disabled.has(target))));
        }
        if (isItem && !fact.needsReverify && !disabled.has(target)) {
          const event = resolveMultiHopFactValue(rec, target, 'holder');
          if (event.eventId && (!held || disabled.has(event.eventId))) {
            actions.append(button(disabled.has(event.eventId) ? '启用本次交接' : '停用本次交接',
              () => toggle(event.eventId, disabled.has(event.eventId))));
          }
        }
        row.append(actions);
        group.append(row);
      }
    }
  }

  async function render() {
    if (!dialog.open || operation) return;
    const expected = id;
    const version = ++generation;
    const valid = () => version === generation && !operation && current(expected);
    try {
      const ctx = getHostContext();
      const space = await getOrLoadCurrentMemorySpace(ctx);
      if (!valid()) return;
      if (space?.spaceId !== expected || space.bindingStatus !== 'bound') {
        clear();
        refresh.title = '请先在工作台确认记忆空间归属';
        notice.textContent = '请先在工作台确认记忆空间归属';
        return;
      }
      const floors = getVisibleChatFloors(ctx);
      const cred = hasValidAuxiliaryCredentials(getConfig(() => ctx), ctx);
      const disabledEntityIds = new Set(space.entities
        .filter((e) => e.disableReason === 'user_disabled').map((e) => e.entityId));
      const { rec } = await reconcileLiveStateWithVisibleFloors(expected, ctx, { disabledEntityIds });
      if (!valid()) return;
      const scroll = body.scrollTop;
      body.replaceChildren();
      badge.textContent = '已核对至第 ' + Number(rec.checkedFloor || 0) + ' 楼';
      if (view === 'live') showState(rec);
      else showEntities(body, space, ctx);
      body.scrollTop = scroll;
      if (floors.length === 0) {
        refresh.disabled = true;
        refresh.title = '暂无已完成回复';
        if (!notice.textContent) notice.textContent = '暂无已完成回复';
      } else if (!cred.ready) {
        refresh.disabled = true;
        refresh.title = `缺少辅助模型凭证（${cred.label}）`;
        if (!notice.textContent) notice.textContent = `缺少辅助模型凭证（${cred.label}）`;
      } else if (generating) {
        refresh.disabled = true;
        refresh.title = '请等待角色完成回复';
        if (!notice.textContent) notice.textContent = '请等待角色完成回复';
      } else {
        refresh.disabled = false;
        refresh.title = '使用当前辅助渠道手动更新实时状态表';
        if (!notice.textContent) notice.textContent = '手动更新仅写入本机';
      }
    } catch {
      if (!valid()) return;
      clear();
      refresh.title = '暂时无法读取，重新打开后再试';
      notice.textContent = '暂时无法读取，重新打开后再试';
    }
  }

  function selectView(/** @type {string} */ next) {
    view = next;
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.getAttribute('data-view') === view));
    body.scrollTop = 0;
    void render();
  }

  dock.addEventListener('click', () => {
    generating = false;
    syncSession();
    if (!id || dialog.open) return;
    dialog.showModal();
    dock.setAttribute('aria-expanded', 'true');
    selectView('live');
  });
  for (const tab of tabs) tab.addEventListener('click', () => selectView(tab.getAttribute('data-view') || 'live'));
  root.querySelector('.sr-sit-close')?.addEventListener('click', close);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientY < rect.top ||
        event.clientX > rect.right || event.clientY > rect.bottom) close();
  });
  refresh.addEventListener('click', () => {
    void run(async (space, ctx, signal) => {
      const floors = getVisibleChatFloors(ctx);
      if (generating) return '请等待角色完成回复';
      if (floors.length === 0) return '暂无已完成回复';
      const cred = hasValidAuxiliaryCredentials(getConfig(() => ctx), ctx);
      if (!cred.ready) return `缺少辅助模型凭证（${cred.label}）`;
      const disabledEntityIds = new Set(space.entities
        .filter((e) => e.disableReason === 'user_disabled').map((e) => e.entityId));
      const result = await updateLiveStateForTurn(getHostContext, space.spaceId, {
        signal,
        disabledEntityIds,
        triggerSource: 'manual',
      });
      if (!result.ok) return result.userMessage || '更新失败，已保留上次状态';
      return result.skipped ? '已是最新状态' : '实时状态已更新';
    });
  });

  subscribeLiveState(() => { void render(); });
  subscribeMemoryState((spaceId) => { if (spaceId === id) void render(); });
  const sync = () => { syncSession(); void render(); };
  subscribeConfig(() => { clear(); sync(); });
  const ctx = getHostContext();
  const on = (/** @type {string} */ name, /** @type {(...args: any[]) => void} */ fn) => {
    if (ctx?.eventTypes?.[name]) ctx.eventSource?.on?.(ctx.eventTypes[name], fn);
  };
  on('CHAT_CHANGED', () => { generating = false; close(); syncSession(); });
  on('GENERATION_STARTED', (type, _opts, dryRun) => {
    if (dryRun === true || type === 'quiet') return;
    generating = true;
    clear();
    sync();
  });
  on('GENERATION_STOPPED', () => { generating = false; clear(); sync(); });
  on('GENERATION_ENDED', () => { generating = false; sync(); });
  on('MESSAGE_RECEIVED', () => { generating = false; sync(); });
  on('CHARACTER_MESSAGE_RENDERED', () => { generating = false; sync(); });
  on('APP_READY', sync);
  for (const event of ['MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED',
    'MESSAGE_SENT', 'SETTINGS_UPDATED']) {
    on(event, () => { clear(); sync(); });
  }
  syncSession();
}
