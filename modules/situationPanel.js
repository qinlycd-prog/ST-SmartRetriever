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
  loadLiveStateForSpace,
  reconcileLiveStateWithVisibleFloors,
  resolveMultiHopFactValue,
  setLiveStateFactDisabled,
  subscribeLiveState,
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

/**
 * @typedef {'hub' | 'status' | 'items' | 'quests' | 'characters' | 'factions' | 'summaries'} ArchiveView
 */

const DETAIL_TITLES = Object.freeze({
  status: '实时状态',
  items: '关键物品',
  quests: '任务追踪',
  characters: '人物动态',
  factions: '势力局势',
  summaries: '前尘纪要',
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
  /** @type {'all' | 'active' | 'completed'} */
  let questFilter = 'all';
  /** @type {'desc' | 'asc'} */
  let summarySort = 'desc';
  let generating = false;
  /** @type {AbortController | null} */
  let operation = null;
  /** @type {'live' | 'extract' | null} */
  let operationKind = null;
  /** @type {any} */
  let latestPendingProposal = null;

  function clear() {
    generation++;
    operation?.abort();
    operation = null;
    operationKind = null;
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
    contentInput.rows = 3;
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

  /** @param {string} spaceId @param {any} entry */
  function toggleMemoryEntry(spaceId, entry) {
    const nextDisabled = !entry.disableReason;
    void run(async () => {
      const res = await setManagedMemoryBookEntryDisabled(spaceId, entry.entryId, nextDisabled);
      return res.ok ? (nextDisabled ? '已停用' : '已重新启用') : res.userMessage || '操作失败';
    }, 'live');
  }

  // ==================== 3×2 纯净入口总览页 ====================
  function renderHub(space, rec, ctx) {
    const cfg = getConfig(() => ctx);
    const enableFactions = Boolean(cfg.memoryConfig?.enableFactionCards);
    const s = rec.currentState || {};
    const liveFloor = Number(rec.checkedFloor || 0);

    const activeItems = (s.keyItems || []).filter((it) => !it.userDisabled && !it.needsReverify);
    const activeQuests = (s.activeQuests || []).filter((q) => !q.userDisabled && !q.needsReverify);
    const entities = Array.isArray(space.entities) ? space.entities : [];
    const activeChars = entities.filter(
      (e) => e.kind === 'character' && e.status === 'confirmed' && !e.disableReason && !e.needsReverify,
    );
    const activeFactions = entities.filter(
      (e) => e.kind === 'faction' && e.status === 'confirmed' && !e.disableReason && !e.needsReverify,
    );
    const activeSummaries = (space.entries || []).filter(
      (e) => e && e.status === 'confirmed' && !e.noNewFacts && !e.disableReason,
    );
    const rangesLabel = formatConfirmedRangesLabel(space.confirmedRanges);
    const latestSum = activeSummaries.at(-1);

    const cards = [
      {
        id: 'status',
        title: '状态',
        badge: liveFloor > 0 ? `${liveFloor}F` : '未核对',
        preview: text(s.situationFocus) || '暂无实时状态',
      },
      {
        id: 'items',
        title: '物品',
        badge: `${activeItems.length} 件`,
        preview:
          activeItems.length > 0
            ? activeItems
                .slice(0, 2)
                .map((it) => text(it.name))
                .filter(Boolean)
                .join(' · ')
            : '暂无关键物品',
      },
      {
        id: 'quests',
        title: '任务',
        badge: `${activeQuests.length} 进行`,
        preview:
          activeQuests.length > 0
            ? text(activeQuests[0].title) || '进行中任务'
            : '暂无进行中任务',
      },
      {
        id: 'characters',
        title: '人物',
        badge: `${activeChars.length} 人`,
        preview:
          activeChars.length > 0
            ? activeChars
                .slice(0, 3)
                .map((c) => text(c.name || c.title))
                .filter(Boolean)
                .join(' · ')
            : '暂无登场人物',
      },
      ...(enableFactions
        ? [
            {
              id: 'factions',
              title: '势力',
              badge: `${activeFactions.length} 个`,
              preview:
                activeFactions.length > 0
                  ? activeFactions
                      .slice(0, 2)
                      .map((f) => text(f.name || f.title))
                      .filter(Boolean)
                      .join(' · ')
                  : '暂无势力记录',
            },
          ]
        : []),
      {
        id: 'summaries',
        title: '纪要',
        badge: `${activeSummaries.length} 篇`,
        preview:
          activeSummaries.length > 0
            ? `已落盘 ${rangesLabel}${latestSum ? ` · 最新 ${latestSum.startFloor}–${latestSum.endFloor}楼` : ''}`
            : '尚无已落盘纪要',
      },
    ];

    const grid = element('div', 'sr-sit-hub-grid');
    for (const c of cards) {
      const cardBtn = document.createElement('button');
      cardBtn.type = 'button';
      cardBtn.className = 'sr-sit-hub-card';
      cardBtn.dataset.archiveTarget = c.id;
      const head = element('div', 'sr-sit-hub-card-head');
      head.append(element('span', 'sr-sit-hub-card-title', c.title));
      head.append(element('span', 'sr-sit-hub-card-badge', c.badge));
      const preview = element('p', 'sr-sit-hub-card-preview', c.preview);
      cardBtn.append(head, preview);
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

  // ==================== 6 张全高详情页 ====================
  function renderStatusDetail(rec) {
    const s = rec.currentState || {};
    section(body, '当前焦点', text(s.situationFocus) || '暂无已核对的局势');
    section(body, '时间与地点', describeLiveBlock(s.timeAndPlace, 'timeAndPlace') || '待补充');
    section(body, '主角状态', describeLiveBlock(s.protagonist, 'protagonist') || '待补充');
  }

  function renderItemsDetail(rec) {
    const s = rec.currentState || {};
    const disabled = new Set(rec.disabledFactIds || []);
    const group = section(body, '关键物品');
    const facts = s.keyItems || [];
    if (!facts.length) {
      group.append(element('p', 'sr-sit-muted', '暂无关键物品记录'));
      return;
    }
    for (const fact of facts) {
      const target = fact.itemId;
      const row = element('article', 'sr-sit-row');
      const held = fact.needsReverify || fact.userDisabled;
      const value = [fact.holder, fact.status];
      row.append(
        element('strong', '', text(fact.name)),
        element(
          'p',
          '',
          held
            ? fact.needsReverify
              ? '未知 · 待重核'
              : '未知 · 已停用'
            : value.map(text).filter(Boolean).join(' · ') || '未知',
        ),
      );
      const actions = element('div', 'sr-sit-actions');
      if (!held) actions.append(button('改持有者', () => editHolder(row, fact)));
      if (!held || disabled.has(target)) {
        actions.append(
          button(disabled.has(target) ? '重新启用' : '停用', () =>
            toggleLiveFact(target, disabled.has(target)),
          ),
        );
      }
      if (!fact.needsReverify && !disabled.has(target)) {
        const event = resolveMultiHopFactValue(rec, target, 'holder');
        if (event.eventId && (!held || disabled.has(event.eventId))) {
          actions.append(
            button(disabled.has(event.eventId) ? '启用本次交接' : '停用本次交接', () =>
              toggleLiveFact(event.eventId, disabled.has(event.eventId)),
            ),
          );
        }
      }
      row.append(actions);
      group.append(row);
    }
  }

  function renderQuestsDetail(space, rec) {
    const filterBar = element('div', 'sr-sit-subfilter');
    for (const [key, label] of [
      ['all', '全部'],
      ['active', '进行中'],
      ['completed', '已完成'],
    ]) {
      const btn = button(
        label,
        () => {
          questFilter = /** @type {any} */ (key);
          void render();
        },
        questFilter === key ? 'is-active' : '',
      );
      filterBar.append(btn);
    }
    body.append(filterBar);

    const liveQuests = Array.isArray(rec.currentState?.activeQuests)
      ? rec.currentState.activeQuests
      : [];
    const disabledLive = new Set(rec.disabledFactIds || []);
    if (questFilter !== 'completed') {
      const liveGroup = section(body, '实时进行中任务');
      if (!liveQuests.length) {
        liveGroup.append(element('p', 'sr-sit-muted', '暂无实时进行中任务'));
      }
      for (const q of liveQuests) {
        const row = element('article', 'sr-sit-row');
        const held = q.needsReverify || q.userDisabled;
        row.append(
          element('strong', '', text(q.title)),
          element(
            'p',
            '',
            held
              ? q.needsReverify
                ? '未知 · 待重核'
                : '未知 · 已停用'
              : [q.progress, q.deadline, q.evidenceLevel].map(text).filter(Boolean).join(' · ') ||
                  '进行中',
          ),
        );
        const actions = element('div', 'sr-sit-actions');
        if (!held || disabledLive.has(q.entityId)) {
          actions.append(
            button(disabledLive.has(q.entityId) ? '重新启用' : '停用', () =>
              toggleLiveFact(q.entityId, disabledLive.has(q.entityId)),
            ),
          );
        }
        row.append(actions);
        liveGroup.append(row);
      }
    }

    const storedQuests = (space.entities || []).filter(
      (e) => e.kind === 'quest' && e.status === 'confirmed',
    );
    const filtered = storedQuests.filter((q) => {
      if (questFilter === 'active') return q.questStatus === 'active' || !q.questStatus;
      if (questFilter === 'completed') {
        return q.questStatus === 'completed' || q.questStatus === 'failed';
      }
      return true;
    });
    const bookGroup = section(body, '前尘任务档案');
    if (!filtered.length) {
      bookGroup.append(element('p', 'sr-sit-muted', '暂无已落盘任务卡'));
      return;
    }
    for (const q of filtered) {
      const row = element('article', 'sr-sit-row');
      const statusLabel =
        q.questStatus === 'completed'
          ? '已完成'
          : q.questStatus === 'failed'
            ? '已失效'
            : '进行中';
      const head = element('div', 'sr-sit-row-head');
      head.append(
        element('strong', '', text(q.title || q.name)),
        element(
          'span',
          'sr-sit-muted',
          `${statusLabel}${q.disableReason ? ' · 已停用' : ''}${q.userEdited ? ' · 已手改' : ''}`,
        ),
      );
      row.append(head, element('p', '', text(q.content)));
      const actions = element('div', 'sr-sit-actions');
      actions.append(
        button('手改', () => openMemoryEntryEditor(row, space.spaceId, q)),
        button(q.disableReason ? '恢复' : '停用', () => toggleMemoryEntry(space.spaceId, q)),
      );
      row.append(actions);
      bookGroup.append(row);
    }
  }

  function renderEntitiesDetail(space, ctx, kind) {
    const floors = getVisibleChatFloors(ctx);
    const list = (space.entities || []).filter(
      (e) => e.kind === kind && e.status === 'confirmed' && !e.needsReverify,
    );
    const group = section(body, kind === 'character' ? '人物动态' : '势力局势');
    if (!list.length) {
      group.append(
        element('p', 'sr-sit-muted', kind === 'character' ? '暂无已落盘人物卡' : '暂无已落盘势力卡'),
      );
      return;
    }
    for (const ent of list) {
      const last = ent.snapshots?.at(-1);
      if (last && !verifyBatchSourceIntegrity(last, floors).valid) continue;
      const row = element('article', 'sr-sit-row');
      const head = element('div', 'sr-sit-row-head');
      head.append(
        element('strong', '', text(ent.title || ent.name)),
        element(
          'span',
          'sr-sit-muted',
          `${ent.disableReason ? '已停用' : '有效'}${ent.userEdited ? ' · 已手改' : ''}`,
        ),
      );
      row.append(head, element('p', '', text(ent.content)));
      if (kind === 'character') {
        const quotes = Array.isArray(ent.fields?.quotes) ? ent.fields.quotes : [];
        row.append(
          element(
            'p',
            'sr-sit-muted',
            quotes.length > 0 ? `近期原话：${quotes.map(text).join(' / ')}` : '近期原话：暂无原话',
          ),
        );
      }
      const actions = element('div', 'sr-sit-actions');
      actions.append(
        button('手改', () => openMemoryEntryEditor(row, space.spaceId, ent)),
        button(ent.disableReason ? '恢复' : '停用', () => toggleMemoryEntry(space.spaceId, ent)),
      );
      row.append(actions);
      group.append(row);
    }
  }

  function renderSummariesDetail(space) {
    const sortBar = element('div', 'sr-sit-subfilter');
    sortBar.append(
      button(
        '最新在前 ↓',
        () => {
          summarySort = 'desc';
          void render();
        },
        summarySort === 'desc' ? 'is-active' : '',
      ),
      button(
        '时间正序 ↑',
        () => {
          summarySort = 'asc';
          void render();
        },
        summarySort === 'asc' ? 'is-active' : '',
      ),
    );
    body.append(sortBar);

    const list = (space.entries || [])
      .filter((e) => e && e.status === 'confirmed' && !e.noNewFacts)
      .slice()
      .sort((a, b) =>
        summarySort === 'desc'
          ? (b.endFloor || 0) - (a.endFloor || 0)
          : (a.endFloor || 0) - (b.endFloor || 0),
      );
    const group = section(body, '前尘纪要');
    if (!list.length) {
      group.append(element('p', 'sr-sit-muted', '尚无已落盘纪要'));
      return;
    }
    for (const entry of list) {
      const row = element('article', 'sr-sit-row');
      const head = element('div', 'sr-sit-row-head');
      head.append(
        element('strong', '', `${text(entry.title)}（${entry.startFloor}–${entry.endFloor}楼）`),
        element(
          'span',
          'sr-sit-muted',
          `${entry.disableReason ? '已停用' : '有效'}${entry.userEdited ? ' · 已手改' : ''}`,
        ),
      );
      row.append(head, element('p', '', text(entry.content)));
      const actions = element('div', 'sr-sit-actions');
      actions.append(
        button('手改', () => openMemoryEntryEditor(row, space.spaceId, entry)),
        button(entry.disableReason ? '恢复' : '停用', () => toggleMemoryEntry(space.spaceId, entry)),
      );
      row.append(actions);
      group.append(row);
    }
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

      // 头部渲染
      const isHub = view === 'hub';
      if (backBtn) backBtn.hidden = isHub;
      if (titleEl) titleEl.textContent = isHub ? '本局档案' : DETAIL_TITLES[view] || '本局档案';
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
        } else if (view === 'status' || view === 'items') {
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
      if (view === 'hub') renderHub(space, rec, ctx);
      else if (view === 'status') renderStatusDetail(rec);
      else if (view === 'items') renderItemsDetail(rec);
      else if (view === 'quests') renderQuestsDetail(space, rec);
      else if (view === 'characters') renderEntitiesDetail(space, ctx, 'character');
      else if (view === 'factions') renderEntitiesDetail(space, ctx, 'faction');
      else if (view === 'summaries') renderSummariesDetail(space);
      body.scrollTop = scroll;

      // 底部联动操作栏
      const showLiveBtn = isHub || view === 'status' || view === 'items';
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
    view = next;
    body.scrollTop = 0;
    void render();
  }

  dock.addEventListener('click', () => {
    // 打开「本局档案」时严格继承当前宿主生成中状态，绝不重置 generating（R08）
    syncSession();
    if (!id || dialog.open) return;
    dialog.showModal();
    dock.setAttribute('aria-expanded', 'true');
    selectView('hub');
  });

  backBtn?.addEventListener('click', () => {
    if (view !== 'hub') selectView('hub');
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
   * 校验聊天中是否存在至少 1 条非开场白、已完成的角色回复（v2.0.6 R08）
   * @param {any[]} floors
   * @returns {boolean}
   */
  function hasCompletedAssistantReply(floors) {
    if (!Array.isArray(floors) || floors.length === 0) return false;
    const hasAssistant = floors.some((f) => f && f.role === 'assistant');
    if (!hasAssistant) return false;
    const hasUser = floors.some((f) => f && f.role === 'user');
    return hasUser || floors.length > 1;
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
