// @ts-check
/**
 * ST-SmartRetriever 扩展入口 (index.js)
 * 职责：
 * 1. 在模块求值期立即将拦截器挂载至 globalThis.stSmartRetrieverInterceptor (§3.1)
 * 2. 绑定宿主事件清理钩子与预热提示词枚举
 * 3. 加载并初始化响应式设置面板、双模数据源管理（世界书多选+重叠预警、Markdown 导入删除）与纯文本脱敏调试面板
 */

import {
  DEFAULT_SYSTEM_PROMPT,
  clearSavedApiKey,
  extractNormalizedOrigin,
  getConfig,
  inferModelCapacityHint,
  mutateConfig,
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
import { testAuxiliaryConnection } from './modules/apiClient.js';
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
 * 在已挂载的面板根节点内按选择器查找元素（即使外层抽屉被 TauriTavern Panel Runtime 卸载也能安全访问）
 * @template {HTMLElement} T
 * @param {string} id
 * @returns {T | null}
 */
function queryPanelEl(id) {
  if (!mountedPanelRoot) return null;
  return /** @type {T | null} */ (mountedPanelRoot.querySelector(`#${id}`));
}

/**
 * 更新辅助模型容量提示（对未知模型给出配置核对提示 §4.4）
 * @param {string} modelName
 */
function updateModelCapacityHintUI(modelName) {
  const hintEl = queryPanelEl('st_sr_model_capacity_hint');
  if (!hintEl) return;
  const info = inferModelCapacityHint(modelName);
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

  // 合并当前已勾选但可能暂时未出现在列表中的名称，便于用户取消勾选避免 source_unavailable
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
 * 纯文本渲染已导入的 Markdown / TXT 文档列表（显示文件名、拆分词条数、字符数与单文件删除按钮）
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
 * 将当前配置同步填充至设置面板表单控件
 */
function syncFormFromConfig() {
  if (!mountedPanelRoot) return;
  const cfg = getConfig(getHostContext);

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

  setCheck('st_sr_mock_enabled', cfg.stage1Mock?.enabled);
  setVal('st_sr_mock_scenario', cfg.stage1Mock?.scenario || 'ok');
  setVal('st_sr_mock_read_delay', cfg.stage1Mock?.readDelayMs ?? 60);
  setVal('st_sr_mock_delay', cfg.stage1Mock?.delayMs ?? 220);

  const mockControls = queryPanelEl('st_sr_mock_controls');
  if (mockControls) {
    mockControls.hidden = !cfg.stage1Mock?.enabled;
  }

  setVal('st_sr_api_protocol', cfg.api?.protocol || 'openai');
  setVal('st_sr_timeout_sec', cfg.api?.timeoutSec ?? 8);
  setVal('st_sr_api_base_url', cfg.api?.baseUrl || '');
  setVal('st_sr_api_key', cfg.api?.apiKey || '');
  setVal('st_sr_api_model', cfg.api?.model || '');
  setVal('st_sr_aux_context_limit', cfg.api?.auxContextLimit ?? 128000);
  setVal('st_sr_aux_output_reserve', cfg.api?.auxOutputReserve ?? 1024);
  updateModelCapacityHintUI(cfg.api?.model || '');

  setCheck('st_sr_non_constant_only', cfg.dataSources?.nonConstantOnly ?? true);

  setVal('st_sr_strategy', cfg.strategy || 'full_context_a');
  setVal('st_sr_history_floors', cfg.retrieval?.historyFloors ?? 3);
  setVal('st_sr_max_entries', cfg.retrieval?.maxEntries ?? 8);
  setVal('st_sr_main_inject_budget', cfg.retrieval?.mainInjectBudget ?? 3000);
  setVal('st_sr_inject_depth', cfg.retrieval?.injectDepth ?? 1);
  setVal('st_sr_inject_role', cfg.retrieval?.injectRole || 'system');
  setVal('st_sr_system_prompt', cfg.retrieval?.systemPrompt || DEFAULT_SYSTEM_PROMPT);

  renderMarkdownDocsListUI();
}

/**
 * 纯文本渲染脱敏调试面板（严禁使用 innerHTML 渲染任何动态内容，防 XSS）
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
  setText(
    'st_sr_dbg_req_count',
    `${state.skippedRestrictedCount ?? 0} / ${state.totalAuxRequests}`,
  );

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
        const filterPart =
          item.skippedRestrictedCount && item.skippedRestrictedCount > 0
            ? ` [条件过滤:${item.skippedRestrictedCount}]`
            : '';
        li.textContent = `[${item.timestamp}] #${item.seq} | ${item.status} | ${item.reason}${codePart}${filterPart} | ${item.latencyMs}ms`;
        logsList.appendChild(li);
      }
    }
  }
}

/**
 * 绑定设置面板表单交互事件
 */
function bindPanelControls() {
  if (!mountedPanelRoot) return;

  const bindCheckbox = (
    /** @type {string} */ id,
    /** @type {(draft: Record<string, any>, checked: boolean) => void} */ updater,
    /** @type {{ bumpVersion?: boolean; reason?: string }} */ opts = {},
  ) => {
    const el = /** @type {HTMLInputElement | null} */ (queryPanelEl(id));
    if (!el) return;
    el.addEventListener('change', () => {
      mutateConfig(getHostContext, (draft) => updater(draft, el.checked), opts);
      syncFormFromConfig();
    });
  };

  const bindValue = (
    /** @type {string} */ id,
    /** @type {(draft: Record<string, any>, val: string) => void} */ updater,
    /** @type {{ bumpVersion?: boolean; reason?: string }} */ opts = {},
  ) => {
    const el = /** @type {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null} */ (
      queryPanelEl(id)
    );
    if (!el) return;
    el.addEventListener('change', () => {
      const res = mutateConfig(getHostContext, (draft) => updater(draft, el.value), opts);
      if (id === 'st_sr_api_base_url') {
        const noticeEl = queryPanelEl('st_sr_key_security_notice');
        if (noticeEl) {
          noticeEl.textContent = res.keyClearedDueToOriginChange
            ? '检测到 Base URL 域名变更，出于安全保护已自动清空旧 API Key，请重新填写。'
            : '';
        }
      }
      syncFormFromConfig();
    });
  };

  // 基础开关
  bindCheckbox('st_sr_enabled', (d, v) => {
    d.enabled = v;
  }, { reason: 'toggle_enabled' });

  bindCheckbox('st_sr_reuse_on_swipe', (d, v) => {
    d.reuseOnSwipe = v;
  }, { bumpVersion: false, reason: 'toggle_reuse_swipe' });

  // 离线 Mock 演练面板
  bindCheckbox('st_sr_mock_enabled', (d, v) => {
    d.stage1Mock.enabled = v;
  }, { reason: 'toggle_mock_mode' });

  bindValue('st_sr_mock_scenario', (d, v) => {
    d.stage1Mock.scenario = v;
  }, { reason: 'change_mock_scenario' });

  bindValue('st_sr_mock_read_delay', (d, v) => {
    d.stage1Mock.readDelayMs = Number(v);
  }, { bumpVersion: false });

  bindValue('st_sr_mock_delay', (d, v) => {
    d.stage1Mock.delayMs = Number(v);
  }, { bumpVersion: false });

  // 辅助 API 配置
  bindValue('st_sr_api_protocol', (d, v) => {
    d.api.protocol = v === 'gemini' ? 'gemini' : 'openai';
  });

  bindValue('st_sr_timeout_sec', (d, v) => {
    d.api.timeoutSec = Number(v);
  }, { bumpVersion: false });

  bindValue('st_sr_api_base_url', (d, v) => {
    d.api.baseUrl = v.trim();
  }, { reason: 'change_base_url' });

  // 移动端软键盘防竞态：在输入 Base URL 过程中一旦域名改变立即清空密码框与存储中的旧密钥，防止未失焦直接点“测试连接”泄漏旧密钥
  const baseUrlInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
  if (baseUrlInput) {
    baseUrlInput.addEventListener('input', () => {
      const cfg = getConfig(getHostContext);
      if (!cfg.api?.apiKey) return;
      const savedOrigin = extractNormalizedOrigin(cfg.api.baseUrl || '');
      const typingOrigin = extractNormalizedOrigin(baseUrlInput.value || '');
      if (typingOrigin !== savedOrigin) {
        const res = mutateConfig(
          getHostContext,
          (d) => {
            d.api.baseUrl = baseUrlInput.value.trim();
          },
          { reason: 'change_base_url_live' },
        );
        if (res.keyClearedDueToOriginChange) {
          const keyInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
          if (keyInput) keyInput.value = '';
          const noticeEl = queryPanelEl('st_sr_key_security_notice');
          if (noticeEl) {
            noticeEl.textContent = '检测到 Base URL 域名变更，出于安全保护已自动清空旧 API Key，请重新填写。';
          }
        }
      }
    });
  }

  bindValue('st_sr_api_key', (d, v) => {
    d.api.apiKey = v.trim();
  }, { reason: 'change_api_key' });

  bindValue('st_sr_api_model', (d, v) => {
    d.api.model = v.trim();
  });

  const modelInput = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_model'));
  if (modelInput) {
    modelInput.addEventListener('input', () => {
      updateModelCapacityHintUI(modelInput.value);
    });
  }

  bindValue('st_sr_aux_context_limit', (d, v) => {
    d.api.auxContextLimit = Number(v);
  });

  bindValue('st_sr_aux_output_reserve', (d, v) => {
    d.api.auxOutputReserve = Number(v);
  });

  // 清除密钥按钮
  const clearKeyBtn = queryPanelEl('st_sr_clear_key_btn');
  if (clearKeyBtn) {
    clearKeyBtn.addEventListener('click', () => {
      clearSavedApiKey(getHostContext);
      const noticeEl = queryPanelEl('st_sr_key_security_notice');
      if (noticeEl) {
        noticeEl.textContent = '已清除本地保存的 API Key。';
      }
      syncFormFromConfig();
    });
  }

  // 容量快捷预填按钮
  const presetChips = mountedPanelRoot.querySelectorAll('.st-sr-chip[data-ctx]');
  presetChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const ctxVal = Number(/** @type {HTMLElement} */ (chip).dataset.ctx);
      const resVal = Number(/** @type {HTMLElement} */ (chip).dataset.res);
      mutateConfig(getHostContext, (d) => {
        if (ctxVal > 0) d.api.auxContextLimit = ctxVal;
        if (resVal > 0) d.api.auxOutputReserve = resVal;
      });
      syncFormFromConfig();
    });
  });

  // 测试连接按钮（点击前先强制提交当前表单中的 URL / Model / Key，严防未失焦状态旧配置不一致）
  const testConnBtn = /** @type {HTMLButtonElement | null} */ (queryPanelEl('st_sr_test_conn_btn'));
  if (testConnBtn) {
    testConnBtn.addEventListener('click', async () => {
      const urlEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_base_url'));
      const keyEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_key'));
      const modEl = /** @type {HTMLInputElement | null} */ (queryPanelEl('st_sr_api_model'));
      const protoEl = /** @type {HTMLSelectElement | null} */ (queryPanelEl('st_sr_api_protocol'));

      const flushRes = mutateConfig(
        getHostContext,
        (d) => {
          if (protoEl) d.api.protocol = protoEl.value === 'gemini' ? 'gemini' : 'openai';
          if (urlEl) d.api.baseUrl = urlEl.value.trim();
          if (keyEl) d.api.apiKey = keyEl.value.trim();
          if (modEl) d.api.model = modEl.value.trim();
        },
        { reason: 'flush_before_test_connection' },
      );

      if (flushRes.keyClearedDueToOriginChange) {
        syncFormFromConfig();
        const noticeEl = queryPanelEl('st_sr_key_security_notice');
        if (noticeEl) {
          noticeEl.textContent = '检测到 Base URL 域名变更，已自动清空旧密钥，请填写新域名密钥后再测试连接。';
        }
      }

      const statusEl = queryPanelEl('st_sr_test_conn_status');
      testConnBtn.disabled = true;
      if (statusEl) statusEl.textContent = '正在测试连接...';
      try {
        const cfg = getConfig(getHostContext);
        const result = await testAuxiliaryConnection(cfg);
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

  // 数据源 1：世界书刷新与非蓝灯过滤
  bindCheckbox('st_sr_non_constant_only', (d, v) => {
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

  // 数据源 2：Markdown / TXT 文件上传与粘贴导入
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

  // 检索与注入参数
  bindValue('st_sr_strategy', (d, v) => {
    d.strategy = v;
  });

  bindValue('st_sr_history_floors', (d, v) => {
    d.retrieval.historyFloors = Number(v);
  });

  bindValue('st_sr_max_entries', (d, v) => {
    d.retrieval.maxEntries = Number(v);
  });

  bindValue('st_sr_main_inject_budget', (d, v) => {
    d.retrieval.mainInjectBudget = Number(v);
  }, { reason: 'change_main_budget' });

  bindValue('st_sr_inject_depth', (d, v) => {
    d.retrieval.injectDepth = Number(v);
  }, { reason: 'change_inject_depth' });

  bindValue('st_sr_inject_role', (d, v) => {
    d.retrieval.injectRole = v === 'user' ? 'user' : 'system';
  }, { reason: 'change_inject_role' });

  bindValue('st_sr_system_prompt', (d, v) => {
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

  const clearDbgBtn = queryPanelEl('st_sr_dbg_clear_btn');
  if (clearDbgBtn) {
    clearDbgBtn.addEventListener('click', () => {
      clearMemoryDebugPreview({ resetLogs: true });
    });
  }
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
    // 切换角色/聊天或更新设置后，重新核验原生世界书绑定重叠预警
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
