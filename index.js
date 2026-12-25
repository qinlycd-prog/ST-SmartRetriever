// @ts-check
/**
 * ST-SmartRetriever v1.3 扩展入口 (index.js)
 * 职责：
 * 1. 在模块求值期立即将拦截器挂载至 globalThis.stSmartRetrieverInterceptor (§3.1)
 * 2. 绑定宿主事件清理钩子与预热提示词枚举
 * 3. 挂载并驱动 v1.3 响应式设置面板（多 Profile 槽位、分组全渠道预设、跟随主 API、模型自动拉取与搜索、域名变更 Toast+高亮警示、增强脱敏诊断面板）
 */

import {
  DOMAIN_CHANGED_KEY_CLEARED_MESSAGE,
  PROVIDER_PRESETS,
  getGroupedProviderPresets,
} from './modules/constants.js';
import {
  DEFAULT_SYSTEM_PROMPT,
  addAndActivateProfile,
  applyProtocolSwitchToProfileDraft,
  applyProviderPresetToProfileDraft,
  clearSavedApiKey,
  deleteActiveProfile,
  extractNormalizedOrigin,
  getActiveProfile,
  getConfig,
  inferModelCapacityHint,
  mutateConfig,
  renameActiveProfile,
  selectActiveProfile,
} from './modules/config.js';
import {
  detectNativeLorebookOverlaps,
  getHostContext,
  listAvailableLorebooks,
  preloadHostPromptEnums,
} from './modules/hostAdapter.js';
import {
  importAndPersistMarkdownDoc,
  removePersistedMarkdownDoc,
} from './modules/dataSources.js';
import {
  fetchModelsForProfile,
  testAuxiliaryConnection,
} from './modules/apiClient.js';
import {
  bindFlowLifecycleHandlers,
  clearMemoryDebugPreview,
  executeGenerateInterceptor,
  subscribeDebugState,
} from './modules/flowController.js';

/**
 * 宿主 generate_interceptor 全局入口函数
 * 严禁调用第三个入参 abort()（会中止主模型生成）
 *
 * @param {any[]} chat
 * @param {number} contextSize
 * @param {Function} abort
 * @param {string | undefined} type
 * @returns {Promise<void>}
 */
export async function stSmartRetrieverInterceptor(chat, contextSize, abort, type) {
  return executeGenerateInterceptor(chat, contextSize, abort, type);
}

// 必须挂载至 globalThis，不可仅做 ES 模块导出 (§3.1)
/** @type {any} */ (globalThis).stSmartRetrieverInterceptor = stSmartRetrieverInterceptor;

/** @type {HTMLElement | null} */
let mountedPanelRoot = null;
let mountInProgress = false;

/** @type {string[]} */
let currentFetchedModels = [];

const STATUS_LABEL_MAP = Object.freeze({
  idle: '待命',
  ok: '检索成功',
  cache_hit: '缓存复用',
  empty: '无命中',
  skipped: '已跳过',
  budget_skipped: '主预算跳过',
  aux_over_budget: '辅助超限',
  timeout: '等待超时',
  error: '降级跳过',
});

/**
 * 在已挂载的面板根节点内按选择器查找元素
 * @template {HTMLElement} T
 * @param {string} id
 * @returns {T | null}
 */
function queryPanelEl(id) {
  if (!mountedPanelRoot) return null;
  return /** @type {T | null} */ (mountedPanelRoot.querySelector(`#${id}`));
}

/**
 * 弹出非阻塞 Toast 提示（优先调用酒馆原生 toastr，缺失时使用轻量浮动通知条回退）
 * @param {'warning' | 'info' | 'success' | 'error'} level
 * @param {string} message
 */
function notifyToast(level, message) {
  const g = /** @type {any} */ (globalThis);
  if (g.toastr && typeof g.toastr[level] === 'function') {
    try {
      g.toastr[level](message, 'ST-SmartRetriever');
      return;
    } catch {
      // fallback below
    }
  }
  if (typeof document === 'undefined' || !document.body) return;
  const toastEl = document.createElement('div');
  toastEl.className = 'st-sr-floating-toast';
  toastEl.textContent = message;
  document.body.appendChild(toastEl);
  setTimeout(() => {
    toastEl.remove();
  }, 4500);
}

/**
 * 触发 Base URL 域名变更自动清空密钥时的 Toast + 高亮警示横幅 (§2.4 #4)
 * @param {string} [customMsg]
 */
function showOriginChangedKeyClearedAlert(customMsg = DOMAIN_CHANGED_KEY_CLEARED_MESSAGE) {
  const alertEl = queryPanelEl('st_sr_key_security_notice');
  if (alertEl) {
    alertEl.textContent = customMsg;
    alertEl.hidden = false;
  }
  notifyToast('warning', customMsg);
}

/**
 * 隐藏或设置密钥提示条
 * @param {string} [plainNotice]
 */
function setPlainKeyNotice(plainNotice = '') {
  const alertEl = queryPanelEl('st_sr_key_security_notice');
  if (!alertEl) return;
  if (!plainNotice) {
    alertEl.hidden = true;
    alertEl.textContent = '';
  } else {
    alertEl.textContent = plainNotice;
    alertEl.hidden = false;
  }
}

/**
 * 初始化带 <optgroup> 分组的全渠道预设下拉框 (§2.1)
 */
function populateGroupedProviderSelectUI() {
  const selectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_provider'));
  if (!selectEl) return;

  selectEl.replaceChildren();
  const groups = getGroupedProviderPresets();

  for (const { group, items } of groups) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = group;

    for (const { key, preset } of items) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = preset.label;
      optgroup.appendChild(opt);
    }

    selectEl.appendChild(optgroup);
  }
}

/**
 * 渲染多 API Profile 槽位下拉选项
 * @param {Record<string, any>} cfg
 */
function renderProfileSelectUI(cfg) {
  const selectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_profile_select'));
  const delBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_profile_del_btn'));
  if (!selectEl) return;

  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  selectEl.replaceChildren();

  for (const prof of profiles) {
    const opt = document.createElement('option');
    opt.value = prof.id;
    const presetLabel = PROVIDER_PRESETS[prof.provider]?.label || prof.provider;
    opt.textContent = `${prof.name} [${presetLabel}]`;
    opt.selected = prof.id === cfg.activeProfileId;
    selectEl.appendChild(opt);
  }

  if (delBtn) {
    delBtn.disabled = profiles.length <= 1;
  }
}

/**
 * 根据搜索词渲染已拉取的模型下拉列表与 datalist（严格保留服务端原始大小写 §3.2）
 * @param {string} [filterKeyword]
 */
function renderFetchedModelsPickerUI(filterKeyword = '') {
  const pickerBox = queryPanelEl('st_sr_model_picker_box');
  const selectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_model_select'));
  const datalistEl = queryPanelEl('st_sr_fetched_models_datalist');

  if (datalistEl) {
    datalistEl.replaceChildren();
    for (const id of currentFetchedModels) {
      const opt = document.createElement('option');
      opt.value = id;
      datalistEl.appendChild(opt);
    }
  }

  if (!pickerBox || !selectEl) return;

  if (currentFetchedModels.length === 0) {
    pickerBox.hidden = true;
    selectEl.replaceChildren();
    return;
  }

  pickerBox.hidden = false;
  const kw = String(filterKeyword || '').trim().toLowerCase();
  const filtered = kw
    ? currentFetchedModels.filter((m) => m.toLowerCase().includes(kw))
    : currentFetchedModels;

  const cfg = getConfig(getHostContext);
  const activeModel = getActiveProfile(cfg).model;

  selectEl.replaceChildren();
  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent =
    filtered.length > 0
      ? `-- 点击选择模型 (${filtered.length}/${currentFetchedModels.length}) --`
      : '-- 无匹配模型，请修改筛选词或手填 --';
  selectEl.appendChild(placeholderOpt);

  for (const id of filtered) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = id;
    if (id === activeModel) {
      opt.selected = true;
    }
    selectEl.appendChild(opt);
  }
}

/**
 * 更新辅助模型容量提示 (§4.4)
 * @param {string} modelName
 * @param {string} [provider]
 */
function updateModelCapacityHintUI(modelName, provider = '') {
  const hintEl = queryPanelEl('st_sr_model_capacity_hint');
  if (!hintEl) return;
  const info = inferModelCapacityHint(modelName, provider);
  hintEl.textContent = info.message;
}

/**
 * 刷新并渲染原生世界书绑定重叠预警条 (§4.1.1)
 */
async function refreshOverlapWarningUI() {
  const warningEl = queryPanelEl('st_sr_overlap_warning');
  if (!warningEl) return;

  const cfg = getConfig(getHostContext);
  const selected = cfg.dataSources?.lorebooks || [];
  const overlaps = await detectNativeLorebookOverlaps(selected, getHostContext());

  if (overlaps.length === 0) {
    warningEl.hidden = true;
    warningEl.textContent = '';
    return;
  }

  const detail = overlaps.map((o) => `「${o.book}」(${o.scopes.join('、')})`).join('；');
  warningEl.textContent = `原生重叠预警：所选世界书 ${detail} 同时处于宿主原生激活绑定状态，可能导致同一设定被原生激活与本扩展重复注入。建议将外挂检索设定放入未原生绑定的独立世界书（本扩展不会擅自修改你的原有配置）。`;
  warningEl.hidden = false;
}

/**
 * 刷新并纯文本渲染世界书多选列表
 * @param {{ forceHostRefresh?: boolean }} [opts]
 */
async function renderLorebookChecklistUI(opts = {}) {
  const listEl = queryPanelEl('st_sr_lorebook_list');
  if (!listEl) return;

  const cfg = getConfig(getHostContext);
  const checkedSet = new Set(cfg.dataSources?.lorebooks || []);
  const available = await listAvailableLorebooks({ refresh: Boolean(opts.forceHostRefresh) });

  const allNames = Array.from(new Set([...available, ...checkedSet]));
  const availableSet = new Set(available);

  listEl.replaceChildren();

  if (allNames.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'st-sr-hint';
    emptyMsg.textContent = '当前未发现可用世界书（可点击右上角“刷新世界书”重试）。';
    listEl.appendChild(emptyMsg);
    await refreshOverlapWarningUI();
    return;
  }

  for (const bookName of allNames) {
    const label = document.createElement('label');
    label.className = 'st-sr-book-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = checkedSet.has(bookName);
    checkbox.addEventListener('change', () => {
      mutateConfig(
        getHostContext,
        (draft) => {
          const cur = new Set(draft.dataSources.lorebooks || []);
          if (checkbox.checked) {
            cur.add(bookName);
          } else {
            cur.delete(bookName);
          }
          draft.dataSources.lorebooks = Array.from(cur);
        },
        { reason: 'change_selected_lorebooks' },
      );
      void refreshOverlapWarningUI();
    });

    const span = document.createElement('span');
    span.textContent = availableSet.has(bookName) ? bookName : `${bookName} (未找到，建议取消勾选)`;

    label.appendChild(checkbox);
    label.appendChild(span);
    listEl.appendChild(label);
  }

  await refreshOverlapWarningUI();
}

/**
 * 纯文本渲染已导入的 Markdown / TXT 文档列表
 */
function renderMarkdownDocsListUI() {
  const listEl = queryPanelEl('st_sr_md_doc_list');
  if (!listEl) return;

  const cfg = getConfig(getHostContext);
  const docs = Array.isArray(cfg.dataSources?.markdownDocsMeta)
    ? cfg.dataSources.markdownDocsMeta
    : [];

  listEl.replaceChildren();

  if (docs.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'st-sr-hint';
    emptyLi.textContent = '（尚未导入独立 Markdown / TXT 设定文档）';
    listEl.appendChild(emptyLi);
    return;
  }

  for (const doc of docs) {
    if (!doc || typeof doc.docId !== 'string') continue;

    const li = document.createElement('li');
    li.className = 'st-sr-doc-item';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'st-sr-doc-info';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'st-sr-doc-name';
    nameSpan.textContent = String(doc.name || doc.docId);

    const metaSpan = document.createElement('span');
    metaSpan.className = 'st-sr-doc-meta';
    metaSpan.textContent = `已拆分为 ${Number(doc.chunkCount) || 0} 条词条 · 共 ${Number(doc.charCount) || 0} 字`;

    infoDiv.appendChild(nameSpan);
    infoDiv.appendChild(metaSpan);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'menu_button st-sr-chip';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true;
      const statusEl = queryPanelEl('st_sr_md_status');
      try {
        await removePersistedMarkdownDoc(doc.docId, getHostContext);
        if (statusEl) {
          statusEl.textContent = `已删除文档：${doc.name}`;
        }
        renderMarkdownDocsListUI();
      } catch {
        if (statusEl) {
          statusEl.textContent = '删除文档时发生存储错误';
        }
        delBtn.disabled = false;
      }
    });

    li.appendChild(infoDiv);
    li.appendChild(delBtn);
    listEl.appendChild(li);
  }
}

/**
 * 将当前配置（含当前激活 Profile）同步填充至设置面板表单控件
 */
function syncFormFromConfig() {
  if (!mountedPanelRoot) return;
  const cfg = getConfig(getHostContext);
  const prof = getActiveProfile(cfg);

  const setCheck = (/** @type {string} */ id, /** @type {boolean} */ val) => {
    const el = queryPanelEl(id);
    if (el && 'checked' in el) /** @type {HTMLInputElement} */ (el).checked = Boolean(val);
  };
  const setVal = (/** @type {string} */ id, /** @type {string | number} */ val) => {
    const el = queryPanelEl(id);
    if (el && 'value' in el) /** @type {HTMLInputElement} */ (el).value = String(val ?? '');
  };

  setCheck('st_sr_enabled', cfg.enabled);
  setCheck('st_sr_reuse_on_swipe', cfg.reuseOnSwipe);

  renderProfileSelectUI(cfg);

  setVal('st_sr_provider', prof.provider || 'openai');
  const isFollowMain = prof.provider === 'follow_main';
  setVal('st_sr_api_protocol', isFollowMain ? 'auto' : prof.protocol || 'openai');

  const protoEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_api_protocol'));
  if (protoEl) {
    protoEl.disabled = isFollowMain;
  }

  const followBanner = queryPanelEl('st_sr_follow_main_banner');
  if (followBanner) {
    followBanner.hidden = !isFollowMain;
  }
  const standaloneBox = queryPanelEl('st_sr_standalone_cred_box');
  if (standaloneBox) {
    standaloneBox.hidden = isFollowMain;
  }

  const presetUrl = PROVIDER_PRESETS[prof.provider]?.baseUrl || '';
  const urlInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
  if (urlInput && presetUrl) {
    urlInput.placeholder = presetUrl;
  }

  setVal('st_sr_api_base_url', prof.baseUrl || '');
  setVal('st_sr_api_key', prof.apiKey || '');
  setVal('st_sr_api_model', prof.model || '');
  setVal('st_sr_fallback_model', prof.fallbackModel || '');

  setVal('st_sr_aux_context_limit', cfg.api?.auxContextLimit ?? 128000);
  setVal('st_sr_aux_output_reserve', prof.maxOutputTokens ?? 4096);
  setVal('st_sr_timeout_sec', cfg.api?.timeoutSec ?? 8);
  setVal('st_sr_max_retries', cfg.api?.maxRetries ?? 2);

  setVal(
    'st_sr_thinking_budget',
    prof.thinkingBudget !== null && prof.thinkingBudget !== undefined ? prof.thinkingBudget : '',
  );
  const geminiThinkingField = queryPanelEl('st_sr_gemini_thinking_field');
  if (geminiThinkingField) {
    geminiThinkingField.hidden = prof.protocol !== 'gemini';
  }

  setCheck('st_sr_force_json_mode', Boolean(prof.forceJsonMode));
  const forceJsonEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_force_json_mode'));
  if (forceJsonEl) {
    forceJsonEl.disabled = prof.protocol === 'anthropic' || isFollowMain;
  }

  updateModelCapacityHintUI(prof.model || '', prof.provider);

  setCheck('st_sr_non_constant_only', cfg.dataSources?.nonConstantOnly ?? true);

  setVal('st_sr_strategy', cfg.strategy || 'full_context_a');
  setVal('st_sr_history_floors', cfg.retrieval?.historyFloors ?? 3);
  setVal('st_sr_max_entries', cfg.retrieval?.maxEntries ?? 8);
  setVal('st_sr_main_inject_budget', cfg.retrieval?.mainInjectBudget ?? 3000);
  setVal('st_sr_inject_depth', cfg.retrieval?.injectDepth ?? 1);
  setVal('st_sr_inject_role', cfg.retrieval?.injectRole || 'system');
  setVal('st_sr_system_prompt', cfg.retrieval?.systemPrompt || DEFAULT_SYSTEM_PROMPT);

  setCheck('st_sr_mock_enabled', cfg.stage1Mock?.enabled);
  setVal('st_sr_mock_scenario', cfg.stage1Mock?.scenario || 'ok');
  setVal('st_sr_mock_read_delay', cfg.stage1Mock?.readDelayMs ?? 60);
  setVal('st_sr_mock_delay', cfg.stage1Mock?.delayMs ?? 220);

  const mockControls = queryPanelEl('st_sr_mock_controls');
  if (mockControls) {
    mockControls.hidden = !cfg.stage1Mock?.enabled;
  }

  renderMarkdownDocsListUI();
}

/**
 * 纯文本渲染增强版脱敏调试面板（含 finishReason、attemptInfo 与前 120 字符脱敏 rawPreview）
 * @param {ReturnType<import('./modules/flowController.js').getDebugStateSnapshot>} state
 */
function renderSanitizedDebugPanel(state) {
  if (!mountedPanelRoot) return;

  const badgeEl = queryPanelEl('st_sr_dbg_badge');
  if (badgeEl) {
    badgeEl.textContent = STATUS_LABEL_MAP[state.status] || state.status;
    badgeEl.dataset.state = state.status;
  }

  const setText = (/** @type {string} */ id, /** @type {string} */ text) => {
    const el = queryPanelEl(id);
    if (el) el.textContent = text;
  };

  setText('st_sr_dbg_seq', `#${state.seq}`);
  setText('st_sr_dbg_latency', `${state.latencyMs} ms`);
  setText('st_sr_dbg_tokens', `${state.estimatedTokens} tok`);
  setText('st_sr_dbg_key_state', state.promptKeyActive ? '已写入 (待消费)' : '已释放 (空)');
  setText(
    'st_sr_dbg_reason',
    state.httpStatus ? `${state.reason} (HTTP ${state.httpStatus})` : state.reason,
  );
  setText('st_sr_dbg_finish_reason', state.finishReason || '-');
  setText(
    'st_sr_dbg_req_count',
    `${state.skippedRestrictedCount ?? 0} / ${state.totalAuxRequests}`,
  );
  setText('st_sr_dbg_attempt_info', state.attemptInfo || '-');

  const rawPreviewBox = queryPanelEl('st_sr_dbg_raw_preview_box');
  const rawPreviewEl = queryPanelEl('st_sr_dbg_raw_preview');
  if (rawPreviewBox && rawPreviewEl) {
    const showRaw = Boolean(state.rawPreview && (state.status === 'error' || state.status === 'empty' || state.status === 'timeout'));
    rawPreviewBox.hidden = !showRaw;
    rawPreviewEl.textContent = showRaw ? state.rawPreview : '';
  }

  const titlesList = queryPanelEl('st_sr_dbg_titles');
  if (titlesList) {
    titlesList.replaceChildren();
    if (!state.matchedTitles || state.matchedTitles.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.textContent = '（无命中或未注入词条）';
      emptyLi.style.opacity = '0.7';
      titlesList.appendChild(emptyLi);
    } else {
      state.matchedTitles.forEach((title, idx) => {
        const li = document.createElement('li');
        li.textContent = `${idx + 1}. ${title}`;
        titlesList.appendChild(li);
      });
    }
  }

  setText('st_sr_dbg_summary', state.summaryPreview || '（暂无本轮浓缩摘要）');

  const logsList = queryPanelEl('st_sr_dbg_logs');
  if (logsList) {
    logsList.replaceChildren();
    if (!state.recentLogs || state.recentLogs.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.textContent = '（尚无拦截记录）';
      emptyLi.style.opacity = '0.7';
      logsList.appendChild(emptyLi);
    } else {
      for (const item of state.recentLogs) {
        const li = document.createElement('li');
        const codePart = item.httpStatus ? ` [HTTP ${item.httpStatus}]` : '';
        const finishPart = item.finishReason ? ` [finish:${item.finishReason}]` : '';
        const attemptPart = item.attemptInfo ? ` [${item.attemptInfo}]` : '';
        const filterPart =
          item.skippedRestrictedCount && item.skippedRestrictedCount > 0
            ? ` [条件过滤:${item.skippedRestrictedCount}]`
            : '';
        const previewPart =
          item.rawPreview && (item.status === 'error' || item.status === 'empty')
            ? ` | preview="${item.rawPreview}"`
            : '';
        li.textContent = `[${item.timestamp}] #${item.seq} | ${item.status} | ${item.reason}${codePart}${finishPart}${attemptPart}${filterPart} | ${item.latencyMs}ms${previewPart}`;
        logsList.appendChild(li);
      }
    }
  }
}

/**
 * 绑定设置面板全部交互事件
 */
function bindPanelControls() {
  if (!mountedPanelRoot) return;

  const resetModelPickerOnChannelSwitch = () => {
    currentFetchedModels = [];
    renderFetchedModelsPickerUI('');
    const fetchStatus = queryPanelEl('st_sr_model_fetch_status');
    if (fetchStatus) fetchStatus.textContent = '';
  };

  const bindCheckbox = (
    /** @type {string} */ id,
    /** @type {(draft: Record<string, any>, prof: import('./modules/config.js').RetrieverApiProfile, checked: boolean) => void} */ updater,
    /** @type {{ bumpVersion?: boolean; reason?: string }} */ opts = {},
  ) => {
    const el = /** @type {HTMLInputElement | null} */ (queryPanelEl(id));
    if (!el) return;
    el.addEventListener('change', () => {
      mutateConfig(getHostContext, (draft, prof) => updater(draft, prof, el.checked), opts);
      syncFormFromConfig();
    });
  };

  const bindValue = (
    /** @type {string} */ id,
    /** @type {(draft: Record<string, any>, prof: import('./modules/config.js').RetrieverApiProfile, val: string) => void} */ updater,
    /** @type {{ bumpVersion?: boolean; reason?: string }} */ opts = {},
  ) => {
    const el = /** @type {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null} */ (
      queryPanelEl(id)
    );
    if (!el) return;
    el.addEventListener('change', () => {
      const res = mutateConfig(getHostContext, (draft, prof) => updater(draft, prof, el.value), opts);
      if (res.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
      }
      syncFormFromConfig();
    });
  };

  // 1. 基础开关
  bindCheckbox('st_sr_enabled', (d, _p, v) => {
    d.enabled = v;
  }, { reason: 'toggle_enabled' });

  bindCheckbox('st_sr_reuse_on_swipe', (d, _p, v) => {
    d.reuseOnSwipe = v;
  }, { bumpVersion: false, reason: 'toggle_reuse_swipe' });

  // 2A. 多 Profile 槽位管理
  const profileSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_profile_select'));
  if (profileSelect) {
    profileSelect.addEventListener('change', () => {
      selectActiveProfile(getHostContext, profileSelect.value);
      setPlainKeyNotice('');
      resetModelPickerOnChannelSwitch();
      syncFormFromConfig();
    });
  }

  const addProfBtn = queryPanelEl('st_sr_profile_add_btn');
  if (addProfBtn) {
    addProfBtn.addEventListener('click', () => {
      const { createdProfile } = addAndActivateProfile(getHostContext);
      setPlainKeyNotice('');
      resetModelPickerOnChannelSwitch();
      syncFormFromConfig();
      notifyToast('info', `已新增并切换至槽位：${createdProfile.name}`);
    });
  }

  const renameBar = queryPanelEl('st_sr_profile_rename_bar');
  const renameInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_profile_rename_input'));
  const renameBtn = queryPanelEl('st_sr_profile_rename_btn');
  const renameSaveBtn = queryPanelEl('st_sr_profile_rename_save_btn');
  const renameCancelBtn = queryPanelEl('st_sr_profile_rename_cancel_btn');

  if (renameBtn && renameBar && renameInput) {
    renameBtn.addEventListener('click', () => {
      const prof = getActiveProfile(getConfig(getHostContext));
      renameInput.value = prof.name;
      renameBar.hidden = false;
      renameInput.focus();
    });
  }
  if (renameSaveBtn && renameBar && renameInput) {
    renameSaveBtn.addEventListener('click', () => {
      if (renameInput.value.trim()) {
        renameActiveProfile(getHostContext, renameInput.value.trim());
        syncFormFromConfig();
      }
      renameBar.hidden = true;
    });
  }
  if (renameCancelBtn && renameBar) {
    renameCancelBtn.addEventListener('click', () => {
      renameBar.hidden = true;
    });
  }

  const delProfBtn = queryPanelEl('st_sr_profile_del_btn');
  if (delProfBtn) {
    delProfBtn.addEventListener('click', () => {
      const res = deleteActiveProfile(getHostContext);
      if (res.deleted) {
        setPlainKeyNotice('');
        resetModelPickerOnChannelSwitch();
        syncFormFromConfig();
        notifyToast('info', '已删除原配置槽位并切换至剩余槽位。');
      }
    });
  }

  // 2B. 渠道预设切换与协议手动切换联动 (#1, #8, #9)
  const providerSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_provider'));
  if (providerSelect) {
    providerSelect.addEventListener('change', () => {
      const nextProvider = providerSelect.value;
      const res = mutateConfig(
        getHostContext,
        (_d, prof) => {
          applyProviderPresetToProfileDraft(prof, nextProvider);
        },
        { reason: 'switch_provider_preset' },
      );
      resetModelPickerOnChannelSwitch();
      if (res.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
      } else {
        setPlainKeyNotice('');
      }
      syncFormFromConfig();
    });
  }

  const protoSelect = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_api_protocol'));
  if (protoSelect) {
    protoSelect.addEventListener('change', () => {
      const nextProto = /** @type {'openai' | 'gemini' | 'anthropic'} */ (protoSelect.value);
      const res = mutateConfig(
        getHostContext,
        (_d, prof) => {
          applyProtocolSwitchToProfileDraft(prof, nextProto);
        },
        { reason: 'switch_protocol' },
      );
      resetModelPickerOnChannelSwitch();
      if (res.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
      } else {
        setPlainKeyNotice('');
      }
      syncFormFromConfig();
    });
  }

  // 重置默认 URL 按钮 (§2.1)
  const resetUrlBtn = queryPanelEl('st_sr_reset_url_btn');
  if (resetUrlBtn) {
    resetUrlBtn.addEventListener('click', () => {
      const res = mutateConfig(
        getHostContext,
        (_d, prof) => {
          const preset = PROVIDER_PRESETS[prof.provider];
          if (preset && preset.baseUrl) {
            prof.baseUrl = preset.baseUrl;
          }
        },
        { reason: 'reset_default_base_url' },
      );
      if (res.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
      } else {
        setPlainKeyNotice('');
      }
      syncFormFromConfig();
    });
  }

  // Base URL 修改与实时跨源密钥保护 (#4)
  bindValue('st_sr_api_base_url', (_d, prof, v) => {
    prof.baseUrl = v.trim();
  }, { reason: 'change_base_url' });

  const baseUrlInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
  if (baseUrlInput) {
    baseUrlInput.addEventListener('input', () => {
      const cfg = getConfig(getHostContext);
      const prof = getActiveProfile(cfg);
      if (!prof.apiKey || prof.provider === 'follow_main') return;
      const savedOrigin = extractNormalizedOrigin(prof.baseUrl || '');
      const typingOrigin = extractNormalizedOrigin(baseUrlInput.value || '');
      if (typingOrigin && typingOrigin !== savedOrigin) {
        const res = mutateConfig(
          getHostContext,
          (_d, activeP) => {
            activeP.baseUrl = baseUrlInput.value.trim();
          },
          { reason: 'change_base_url_live' },
        );
        if (res.keyClearedDueToOriginChange) {
          const keyInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
          if (keyInput) keyInput.value = '';
          showOriginChangedKeyClearedAlert();
        }
      }
    });
  }

  bindValue('st_sr_api_key', (_d, prof, v) => {
    prof.apiKey = v.trim();
    if (prof.apiKey) {
      setPlainKeyNotice('');
    }
  }, { reason: 'change_api_key' });

  // 清除密钥按钮
  const clearKeyBtn = queryPanelEl('st_sr_clear_key_btn');
  if (clearKeyBtn) {
    clearKeyBtn.addEventListener('click', () => {
      clearSavedApiKey(getHostContext);
      setPlainKeyNotice('已清除当前槽位保存的 API Key。');
      syncFormFromConfig();
    });
  }

  // 2C. 模型输入、拉取、搜索筛选与备用模型 (#3, #7)
  bindValue('st_sr_api_model', (_d, prof, v) => {
    prof.model = v.trim();
  });

  const modelInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_model'));
  if (modelInput) {
    modelInput.addEventListener('input', () => {
      const prof = getActiveProfile(getConfig(getHostContext));
      updateModelCapacityHintUI(modelInput.value, prof.provider);
    });
  }

  bindValue('st_sr_fallback_model', (_d, prof, v) => {
    prof.fallbackModel = v.trim();
  });

  const fetchModelsBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_fetch_models_btn'));
  if (fetchModelsBtn) {
    fetchModelsBtn.addEventListener('click', async () => {
      // 先将表单中尚未失焦的 URL / Key 同步进配置
      const urlEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
      const keyEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
      const flushRes = mutateConfig(
        getHostContext,
        (_d, prof) => {
          if (prof.provider !== 'follow_main') {
            if (urlEl) prof.baseUrl = urlEl.value.trim();
            if (keyEl) prof.apiKey = keyEl.value.trim();
          }
        },
        { reason: 'flush_before_fetch_models' },
      );
      if (flushRes.keyClearedDueToOriginChange) {
        showOriginChangedKeyClearedAlert();
        syncFormFromConfig();
        return;
      }

      const statusEl = queryPanelEl('st_sr_model_fetch_status');
      fetchModelsBtn.disabled = true;
      if (statusEl) statusEl.textContent = '正在拉取模型列表...';

      try {
        const prof = getActiveProfile(getConfig(getHostContext));
        const res = await fetchModelsForProfile(prof, { ctx: getHostContext() });
        if (res.ok && res.models.length > 0) {
          currentFetchedModels = res.models;
          const searchEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_model_search'));
          if (searchEl) searchEl.value = '';
          renderFetchedModelsPickerUI('');
          if (statusEl) {
            statusEl.textContent = `${res.message}（可在下方搜索选择，或继续在输入框手填）`;
          }
        } else {
          if (statusEl) statusEl.textContent = res.message;
        }
      } catch {
        if (statusEl) {
          statusEl.textContent = '拉取模型发生未知异常，请直接手动输入模型 ID。';
        }
      } finally {
        fetchModelsBtn.disabled = false;
      }
    });
  }

  const modelSearchInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_model_search'));
  if (modelSearchInput) {
    modelSearchInput.addEventListener('input', () => {
      renderFetchedModelsPickerUI(modelSearchInput.value);
    });
  }

  const modelSelectEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_model_select'));
  if (modelSelectEl) {
    modelSelectEl.addEventListener('change', () => {
      const picked = modelSelectEl.value.trim();
      if (!picked) return;
      mutateConfig(getHostContext, (_d, prof) => {
        prof.model = picked;
      });
      syncFormFromConfig();
    });
  }

  const setFallbackBtn = queryPanelEl('st_sr_set_fallback_btn');
  if (setFallbackBtn && modelSelectEl) {
    setFallbackBtn.addEventListener('click', () => {
      const picked = modelSelectEl.value.trim();
      if (!picked) return;
      mutateConfig(getHostContext, (_d, prof) => {
        prof.fallbackModel = picked;
      });
      syncFormFromConfig();
      notifyToast('info', `已将备用模型设为：${picked}`);
    });
  }

  // 2D. 容量、重试、超时与协议参数
  const presetChips = mountedPanelRoot.querySelectorAll('.st-sr-chip[data-ctx]');
  presetChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const ctxVal = Number(/** @type {HTMLElement} */ (chip).dataset.ctx);
      const resVal = Number(/** @type {HTMLElement} */ (chip).dataset.res);
      mutateConfig(getHostContext, (d, prof) => {
        if (ctxVal > 0) d.api.auxContextLimit = ctxVal;
        if (resVal > 0) prof.maxOutputTokens = resVal;
      });
      syncFormFromConfig();
    });
  });

  bindValue('st_sr_aux_context_limit', (d, _p, v) => {
    d.api.auxContextLimit = Number(v);
  });

  bindValue('st_sr_aux_output_reserve', (_d, prof, v) => {
    prof.maxOutputTokens = Number(v);
  });

  bindValue('st_sr_timeout_sec', (d, _p, v) => {
    d.api.timeoutSec = Number(v);
  }, { bumpVersion: false });

  bindValue('st_sr_max_retries', (d, _p, v) => {
    d.api.maxRetries = Number(v);
  }, { bumpVersion: false });

  bindValue('st_sr_thinking_budget', (_d, prof, v) => {
    prof.thinkingBudget = v.trim() === '' ? null : Number(v);
  });

  bindCheckbox('st_sr_force_json_mode', (_d, prof, v) => {
    prof.forceJsonMode = v;
  });

  // 测试连接按钮
  const testConnBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_test_conn_btn'));
  if (testConnBtn) {
    testConnBtn.addEventListener('click', async () => {
      const urlEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
      const keyEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
      const modEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_model'));
      const fbModEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_fallback_model'));

      const flushRes = mutateConfig(
        getHostContext,
        (_d, prof) => {
          if (prof.provider !== 'follow_main') {
            if (urlEl) prof.baseUrl = urlEl.value.trim();
            if (keyEl) prof.apiKey = keyEl.value.trim();
          }
          if (modEl) prof.model = modEl.value.trim();
          if (fbModEl) prof.fallbackModel = fbModEl.value.trim();
        },
        { reason: 'flush_before_test_connection' },
      );

      if (flushRes.keyClearedDueToOriginChange) {
        syncFormFromConfig();
        showOriginChangedKeyClearedAlert();
        return;
      }

      const statusEl = queryPanelEl('st_sr_test_conn_status');
      testConnBtn.disabled = true;
      if (statusEl) statusEl.textContent = '正在测试连接...';
      try {
        const cfg = getConfig(getHostContext);
        const result = await testAuxiliaryConnection(cfg, { ctx: getHostContext() });
        if (statusEl) {
          const codeStr = result.httpStatus ? ` [HTTP ${result.httpStatus}]` : '';
          statusEl.textContent = `${result.statusText}${codeStr} (${result.latencyMs} ms)`;
        }
      } catch {
        if (statusEl) statusEl.textContent = '测试连接异常结束';
      } finally {
        testConnBtn.disabled = false;
      }
    });
  }

  // 3. 数据源管理
  bindCheckbox('st_sr_non_constant_only', (d, _p, v) => {
    d.dataSources.nonConstantOnly = v;
  });

  const refreshBooksBtn = /** @type {HTMLButtonElement | null} */ (
    queryPanelEl('st_sr_refresh_lorebooks_btn')
  );
  if (refreshBooksBtn) {
    refreshBooksBtn.addEventListener('click', async () => {
      refreshBooksBtn.disabled = true;
      try {
        await renderLorebookChecklistUI({ forceHostRefresh: true });
      } finally {
        refreshBooksBtn.disabled = false;
      }
    });
  }

  const mdFileInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_file_input'));
  if (mdFileInput) {
    mdFileInput.addEventListener('change', async () => {
      const files = mdFileInput.files ? Array.from(mdFileInput.files) : [];
      if (files.length === 0) return;

      const statusEl = queryPanelEl('st_sr_md_status');
      if (statusEl) statusEl.textContent = `正在拆分并导入 ${files.length} 个文件...`;

      let importedCount = 0;
      for (const file of files) {
        try {
          const rawText = await file.text();
          const res = await importAndPersistMarkdownDoc(
            { name: file.name, rawText },
            getHostContext,
          );
          if (res.ok) importedCount += 1;
        } catch {
          // 单个文件异常不中断其余文件
        }
      }

      mdFileInput.value = '';
      renderMarkdownDocsListUI();
      if (statusEl) {
        statusEl.textContent =
          importedCount > 0
            ? `成功导入 ${importedCount} 个文档。`
            : '导入失败：文件内容为空或存储不可用。';
      }
    });
  }

  const mdPasteBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_md_paste_btn'));
  if (mdPasteBtn) {
    mdPasteBtn.addEventListener('click', async () => {
      const nameEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_md_paste_name'));
      const contentEl = /** @type {HTMLTextAreaElement | null} */ (
        queryPanelEl('st_sr_md_paste_content')
      );
      const statusEl = queryPanelEl('st_sr_md_status');

      const rawText = contentEl?.value ?? '';
      if (!rawText.trim()) {
        if (statusEl) statusEl.textContent = '请先粘贴非空的设定文本内容。';
        return;
      }

      const docName = nameEl?.value?.trim() || `粘贴设定_${new Date().toLocaleTimeString()}.md`;
      mdPasteBtn.disabled = true;
      try {
        const res = await importAndPersistMarkdownDoc({ name: docName, rawText }, getHostContext);
        if (res.ok) {
          if (nameEl) nameEl.value = '';
          if (contentEl) contentEl.value = '';
          if (statusEl) {
            statusEl.textContent = `已保存「${res.meta.name}」（拆分为 ${res.meta.chunkCount} 条词条）。`;
          }
          renderMarkdownDocsListUI();
        } else if (statusEl) {
          statusEl.textContent = `保存失败 (${res.reason})`;
        }
      } catch {
        if (statusEl) statusEl.textContent = '保存文档时发生持久化错误。';
      } finally {
        mdPasteBtn.disabled = false;
      }
    });
  }

  // 4. 检索与注入参数
  bindValue('st_sr_strategy', (d, _p, v) => {
    d.strategy = v;
  });

  bindValue('st_sr_history_floors', (d, _p, v) => {
    d.retrieval.historyFloors = Number(v);
  });

  bindValue('st_sr_max_entries', (d, _p, v) => {
    d.retrieval.maxEntries = Number(v);
  });

  bindValue('st_sr_main_inject_budget', (d, _p, v) => {
    d.retrieval.mainInjectBudget = Number(v);
  }, { reason: 'change_main_budget' });

  bindValue('st_sr_inject_depth', (d, _p, v) => {
    d.retrieval.injectDepth = Number(v);
  }, { reason: 'change_inject_depth' });

  bindValue('st_sr_inject_role', (d, _p, v) => {
    d.retrieval.injectRole = v === 'user' ? 'user' : 'system';
  }, { reason: 'change_inject_role' });

  bindValue('st_sr_system_prompt', (d, _p, v) => {
    d.retrieval.systemPrompt = v;
  });

  const resetPromptBtn = queryPanelEl('st_sr_reset_prompt_btn');
  if (resetPromptBtn) {
    resetPromptBtn.addEventListener('click', () => {
      mutateConfig(getHostContext, (d) => {
        d.retrieval.systemPrompt = DEFAULT_SYSTEM_PROMPT;
      });
      syncFormFromConfig();
    });
  }

  // 5. 调试预览与离线 Mock
  const clearDbgBtn = queryPanelEl('st_sr_dbg_clear_btn');
  if (clearDbgBtn) {
    clearDbgBtn.addEventListener('click', () => {
      clearMemoryDebugPreview({ resetLogs: true });
    });
  }

  bindCheckbox('st_sr_mock_enabled', (d, _p, v) => {
    d.stage1Mock.enabled = v;
  }, { reason: 'toggle_mock_mode' });

  bindValue('st_sr_mock_scenario', (d, _p, v) => {
    d.stage1Mock.scenario = v;
  }, { reason: 'change_mock_scenario' });

  bindValue('st_sr_mock_read_delay', (d, _p, v) => {
    d.stage1Mock.readDelayMs = Number(v);
  }, { bumpVersion: false });

  bindValue('st_sr_mock_delay', (d, _p, v) => {
    d.stage1Mock.delayMs = Number(v);
  }, { bumpVersion: false });
}

/**
 * 加载并挂载 settings.html 至宿主扩展设置面板
 */
async function mountSettingsPanelIfPossible() {
  if (typeof document === 'undefined') return;
  if (mountedPanelRoot || mountInProgress) return;
  if (document.getElementById('st_smart_retriever_settings')) return;

  const container =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');

  if (!container) return;

  mountInProgress = true;
  try {
    const templateUrl = new URL('./settings.html', import.meta.url).href;
    const res = await fetch(templateUrl);
    if (!res.ok) {
      return;
    }
    const html = await res.text();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html.trim();
    const rootEl = /** @type {HTMLElement | null} */ (wrapper.firstElementChild);
    if (!rootEl) return;

    container.appendChild(rootEl);
    mountedPanelRoot = rootEl;

    populateGroupedProviderSelectUI();
    syncFormFromConfig();
    bindPanelControls();
    await renderLorebookChecklistUI({ forceHostRefresh: false });
    subscribeDebugState(renderSanitizedDebugPanel);
  } catch {
    // 静默隔离 UI 面板加载错误，不影响拦截器核心功能
  } finally {
    mountInProgress = false;
  }
}

/**
 * 初始化扩展运行时
 */
async function initExtension() {
  await preloadHostPromptEnums();
  bindFlowLifecycleHandlers();

  if (typeof document === 'undefined') {
    return;
  }

  await mountSettingsPanelIfPossible();

  const ctx = getHostContext();
  const evSrc = ctx?.eventSource;
  const evTypes = ctx?.eventTypes;

  if (evSrc && typeof evSrc.on === 'function' && evTypes) {
    if (evTypes.APP_READY) {
      evSrc.on(evTypes.APP_READY, () => {
        bindFlowLifecycleHandlers();
        void mountSettingsPanelIfPossible();
        void renderLorebookChecklistUI({ forceHostRefresh: false });
      });
    }
    if (evTypes.CHAT_CHANGED) {
      evSrc.on(evTypes.CHAT_CHANGED, () => {
        void refreshOverlapWarningUI();
      });
    }
    if (evTypes.SETTINGS_UPDATED) {
      evSrc.on(evTypes.SETTINGS_UPDATED, () => {
        void refreshOverlapWarningUI();
      });
    }
    if (evTypes.WORLDINFO_UPDATED) {
      evSrc.on(evTypes.WORLDINFO_UPDATED, () => {
        void renderLorebookChecklistUI({ forceHostRefresh: false });
      });
    }
  }

  if (!mountedPanelRoot && typeof MutationObserver !== 'undefined' && document.body) {
    const observer = new MutationObserver(() => {
      if (mountedPanelRoot) {
        observer.disconnect();
        return;
      }
      if (
        document.getElementById('extensions_settings2') ||
        document.getElementById('extensions_settings')
      ) {
        observer.disconnect();
        void mountSettingsPanelIfPossible();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

void initExtension();
