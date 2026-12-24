// @ts-check
/**
 * ST-SmartRetriever 配置管理、版本迁移与凭证安全封装
 * 仅负责配置读写与纯数据派生，不直接触发网络请求或写入宿主提示词。
 */

export const EXT_FOLDER_NAME = 'ST-SmartRetriever';
export const EXT_FULL_NAME = `third-party/${EXT_FOLDER_NAME}`;
export const SETTINGS_KEY = 'st_smart_retriever';
export const EXT_PROMPT_KEY = 'st_smart_retriever_context';
export const CONFIG_SCHEMA_VERSION = 2;

export const DEFAULT_SYSTEM_PROMPT = [
  '你是角色扮演设定检索与局势浓缩助手。',
  '请根据【近期对话上下文】与【最新用户输入】，从【候选设定库】中挑选本轮回复最需要参考的词条短 ID，并生成一段 200~400 字的客观局势与设定浓缩摘要。',
  '严格要求：',
  '1. 只输出合法 JSON 对象，格式为：{"summary": "200~400字客观浓缩", "top_ids": ["E001", "E002"]}',
  '2. top_ids 只能填写候选设定库中真实存在的短 ID，按重要度从高到低排序，宁缺毋滥；无相关词条时返回 {"summary": "", "top_ids": []}。',
  '3. summary 必须客观忠于候选设定与对话事实，禁止编造未出现的设定，字数严格不超过 400 字。',
].join('\n');

/**
 * 提取 HTTP(S) URL 的规范化来源 (scheme://host:port)
 * @param {string} rawUrl
 * @returns {string} 规范化 origin；无效或非 http(s) 返回空字符串
 */
export function extractNormalizedOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return '';
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    // 拒绝在 URL 中夹带 userinfo 凭据 (https://user:pass@host)
    if (parsed.username || parsed.password) {
      return '';
    }
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 简单确定性字符串哈希（FNV-1a 32-bit），用于配置版本指纹与缓存键构建
 * @param {string} input
 * @returns {string}
 */
export function hashStringFNV1a(input) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 生成默认配置副本
 * @returns {Record<string, any>}
 */
export function createDefaultConfig() {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    enabled: true,
    reuseOnSwipe: true,
    strategy: 'full_context_a', // 'full_context_a' | 'fuzzy_search_b' | 'vector_hybrid_c'
    api: {
      protocol: 'openai', // 'openai' | 'gemini'
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      apiKeyOrigin: 'https://api.openai.com',
      model: 'gpt-4o-mini',
      auxContextLimit: 128000,
      auxOutputReserve: 1024,
      timeoutSec: 8,
    },
    // 预留给未来策略 C（Embedding 向量 + 模糊混合检索）
    embeddingConfig: {
      protocol: 'openai',
      baseUrl: '',
      apiKey: '',
      apiKeyOrigin: '',
      model: 'text-embedding-3-small',
      dimensions: 0,
    },
    dataSources: {
      lorebooks: [],
      nonConstantOnly: true,
      markdownDocsMeta: [], // [{ docId, name, version, chunkCount, charCount, updatedAt }]
    },
    retrieval: {
      historyFloors: 3,
      maxEntries: 8,
      mainInjectBudget: 3000,
      injectDepth: 1,
      injectRole: 'system', // 'system' | 'user'
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
    },
    // 离线 Mock 闭环与故障演练配置（生产环境默认关闭，可供无密钥离线自检）
    stage1Mock: {
      enabled: false,
      scenario: 'ok', // 'ok' | 'delay_slow' | 'timeout' | 'http_429' | 'invalid_json' | 'hallucinated_id' | 'empty'
      delayMs: 220,
      readDelayMs: 60,
    },
  };
}

/**
 * 识别常见辅助模型默认上下文容量，对未知模型给出核对提示 (§4.4)
 * @param {string} modelName
 * @returns {{ known: boolean; suggestedContext: number | null; message: string }}
 */
export function inferModelCapacityHint(modelName) {
  const m = String(modelName || '').trim().toLowerCase().replace(/^models\//, '');
  if (!m) {
    return {
      known: false,
      suggestedContext: null,
      message: '提示：请填写辅助模型名称，并核对下方辅助上下文上限与输出预留容量。',
    };
  }
  if (/gemini-(1\.5|2\.0|2\.5|3)/.test(m)) {
    return {
      known: true,
      suggestedContext: 1000000,
      message: '已识别 Gemini 系列模型（常见容量 1,000,000 Tokens，可按实际渠道调整）。',
    };
  }
  if (/gpt-4\.1/.test(m)) {
    return {
      known: true,
      suggestedContext: 1000000,
      message: '已识别 GPT-4.1 系列模型（常见容量 1,000,000 Tokens，可按实际渠道调整）。',
    };
  }
  if (/gpt-4o|o1|o3|o4|deepseek|qwen|glm-4|moonshot-v1-128k/.test(m)) {
    return {
      known: true,
      suggestedContext: 128000,
      message: '已识别常见 128K 级模型（参考容量 128,000 Tokens，可按实际渠道调整）。',
    };
  }
  if (/claude-3|claude-sonnet|claude-haiku|claude-opus/.test(m)) {
    return {
      known: true,
      suggestedContext: 200000,
      message: '已识别 Claude 系列模型（常见容量 200,000 Tokens，可按实际渠道调整）。',
    };
  }
  return {
    known: false,
    suggestedContext: null,
    message: '提示：未在内置列表识别该模型容量，请确认下方「辅助上下文上限」与「输出预留」符合服务端实际限制。',
  };
}

let memoryFallbackConfig = createDefaultConfig();
let configMutationVersion = 1;

/** @type {Set<(cfg: Record<string, any>, meta: { reason: string; version: number }) => void>} */
const configListeners = new Set();

/**
 * 获取当前配置修订版本号（每次检索相关设置变更自增，用于拦截期多点校验）
 * @returns {number}
 */
export function getConfigVersion() {
  return configMutationVersion;
}

/**
 * 订阅配置变更
 * @param {(cfg: Record<string, any>, meta: { reason: string; version: number }) => void} listener
 * @returns {() => void}
 */
export function subscribeConfig(listener) {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

/**
 * 规范化并迁移旧配置
 * @param {any} raw
 * @returns {Record<string, any>}
 */
export function migrateAndNormalizeConfig(raw) {
  const defaults = createDefaultConfig();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const apiRaw = raw.api && typeof raw.api === 'object' ? raw.api : {};
  const embRaw = raw.embeddingConfig && typeof raw.embeddingConfig === 'object' ? raw.embeddingConfig : {};
  const dsRaw = raw.dataSources && typeof raw.dataSources === 'object' ? raw.dataSources : {};
  const retRaw = raw.retrieval && typeof raw.retrieval === 'object' ? raw.retrieval : {};
  const mockRaw = raw.stage1Mock && typeof raw.stage1Mock === 'object' ? raw.stage1Mock : {};

  const baseUrl = typeof apiRaw.baseUrl === 'string' ? apiRaw.baseUrl.trim() : defaults.api.baseUrl;
  const currentOrigin = extractNormalizedOrigin(baseUrl);
  let apiKey = typeof apiRaw.apiKey === 'string' ? apiRaw.apiKey : '';
  let apiKeyOrigin = typeof apiRaw.apiKeyOrigin === 'string' ? apiRaw.apiKeyOrigin : '';

  // 凭证安全：若保存的 Key 绑定域名与当前 Base URL 域名不一致，拒绝沿用旧 Key
  if (apiKey) {
    if (!currentOrigin || (apiKeyOrigin && apiKeyOrigin !== currentOrigin)) {
      apiKey = '';
      apiKeyOrigin = currentOrigin;
    } else if (!apiKeyOrigin) {
      apiKeyOrigin = currentOrigin;
    }
  } else {
    apiKeyOrigin = currentOrigin;
  }

  const embBaseUrl = typeof embRaw.baseUrl === 'string' ? embRaw.baseUrl.trim() : '';
  const embOrigin = extractNormalizedOrigin(embBaseUrl);
  let embKey = typeof embRaw.apiKey === 'string' ? embRaw.apiKey : '';
  let embKeyOrigin = typeof embRaw.apiKeyOrigin === 'string' ? embRaw.apiKeyOrigin : '';
  if (embKey && (!embOrigin || (embKeyOrigin && embKeyOrigin !== embOrigin))) {
    embKey = '';
  }
  embKeyOrigin = embOrigin;

  const clampInt = (val, min, max, fallback) => {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  };

  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    reuseOnSwipe: typeof raw.reuseOnSwipe === 'boolean' ? raw.reuseOnSwipe : defaults.reuseOnSwipe,
    strategy: ['full_context_a', 'fuzzy_search_b', 'vector_hybrid_c'].includes(raw.strategy)
      ? raw.strategy
      : 'full_context_a',
    api: {
      protocol: apiRaw.protocol === 'gemini' ? 'gemini' : 'openai',
      baseUrl,
      apiKey,
      apiKeyOrigin,
      model: typeof apiRaw.model === 'string' && apiRaw.model.trim() ? apiRaw.model.trim() : defaults.api.model,
      auxContextLimit: clampInt(apiRaw.auxContextLimit, 1024, 2000000, defaults.api.auxContextLimit),
      auxOutputReserve: clampInt(apiRaw.auxOutputReserve, 128, 65536, defaults.api.auxOutputReserve),
      timeoutSec: clampInt(apiRaw.timeoutSec, 1, 120, defaults.api.timeoutSec),
    },
    embeddingConfig: {
      protocol: embRaw.protocol === 'gemini' ? 'gemini' : 'openai',
      baseUrl: embBaseUrl,
      apiKey: embKey,
      apiKeyOrigin: embKeyOrigin,
      model: typeof embRaw.model === 'string' ? embRaw.model.trim() : defaults.embeddingConfig.model,
      dimensions: clampInt(embRaw.dimensions, 0, 8192, 0),
    },
    dataSources: {
      lorebooks: Array.isArray(dsRaw.lorebooks)
        ? dsRaw.lorebooks.filter((x) => typeof x === 'string' && x.trim())
        : [],
      nonConstantOnly: typeof dsRaw.nonConstantOnly === 'boolean' ? dsRaw.nonConstantOnly : true,
      markdownDocsMeta: Array.isArray(dsRaw.markdownDocsMeta) ? dsRaw.markdownDocsMeta : [],
    },
    retrieval: {
      historyFloors: clampInt(retRaw.historyFloors, 0, 50, defaults.retrieval.historyFloors),
      maxEntries: clampInt(retRaw.maxEntries, 1, 30, defaults.retrieval.maxEntries),
      mainInjectBudget: clampInt(retRaw.mainInjectBudget, 100, 100000, defaults.retrieval.mainInjectBudget),
      injectDepth: clampInt(retRaw.injectDepth, 0, 999, defaults.retrieval.injectDepth),
      injectRole: retRaw.injectRole === 'user' ? 'user' : 'system',
      systemPrompt:
        typeof retRaw.systemPrompt === 'string' && retRaw.systemPrompt.trim()
          ? retRaw.systemPrompt
          : DEFAULT_SYSTEM_PROMPT,
    },
    stage1Mock: {
      // 从旧版 schemaVersion < 2 升级时自动关闭默认 Mock 开关，进入正式 API 模式
      enabled:
        Number(raw.schemaVersion) >= 2 && typeof mockRaw.enabled === 'boolean'
          ? mockRaw.enabled
          : false,
      scenario: [
        'ok',
        'delay_slow',
        'timeout',
        'http_429',
        'invalid_json',
        'hallucinated_id',
        'empty',
      ].includes(mockRaw.scenario)
        ? mockRaw.scenario
        : 'ok',
      delayMs: clampInt(mockRaw.delayMs, 0, 30000, defaults.stage1Mock.delayMs),
      readDelayMs: clampInt(mockRaw.readDelayMs, 0, 10000, defaults.stage1Mock.readDelayMs),
    },
  };
}

/**
 * 从宿主 extensionSettings 读取并确保配置对象初始化
 * @param {() => any} getContextFn
 * @returns {Record<string, any>}
 */
export function getConfig(getContextFn) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
  const extSettings = ctx?.extensionSettings;
  if (!extSettings || typeof extSettings !== 'object') {
    return memoryFallbackConfig;
  }
  const normalized = migrateAndNormalizeConfig(extSettings[SETTINGS_KEY]);
  extSettings[SETTINGS_KEY] = normalized;
  memoryFallbackConfig = normalized;
  return normalized;
}

/**
 * 更新配置并持久化（含 Base URL 域名变更自动清空旧 API Key 保护）
 * @param {() => any} getContextFn
 * @param {(draft: Record<string, any>) => void} mutator
 * @param {{ reason?: string; bumpVersion?: boolean }} [options]
 * @returns {{ config: Record<string, any>; keyClearedDueToOriginChange: boolean }}
 */
export function mutateConfig(getContextFn, mutator, options = {}) {
  const current = getConfig(getContextFn);
  const prevOrigin = extractNormalizedOrigin(current.api?.baseUrl || '');
  const hadApiKey = Boolean(current.api?.apiKey);

  const draft = JSON.parse(JSON.stringify(current));
  mutator(draft);

  const nextOrigin = extractNormalizedOrigin(draft.api?.baseUrl || '');
  let keyClearedDueToOriginChange = false;

  // 若用户修改了 Base URL 的域名/端口/协议：
  // - 若仍沿用旧域名的旧密钥（draft.api.apiKey === current.api.apiKey），立即清空旧密钥；
  // - 若在同一次提交中显式填写了全新的密钥（draft.api.apiKey !== current.api.apiKey），将新密钥绑定至新域名。
  if (draft.api && draft.api.baseUrl !== current.api.baseUrl) {
    if (prevOrigin !== nextOrigin) {
      if (hadApiKey && draft.api.apiKey === current.api.apiKey) {
        draft.api.apiKey = '';
        keyClearedDueToOriginChange = true;
      }
      draft.api.apiKeyOrigin = nextOrigin;
    }
  } else if (draft.api && draft.api.apiKey && draft.api.apiKey !== current.api.apiKey) {
    draft.api.apiKeyOrigin = nextOrigin;
  }

  const normalized = migrateAndNormalizeConfig(draft);
  const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
  if (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
    ctx.extensionSettings[SETTINGS_KEY] = normalized;
    if (typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
    }
  }
  memoryFallbackConfig = normalized;

  if (options.bumpVersion !== false) {
    configMutationVersion += 1;
  }

  const reason = options.reason || 'config_updated';
  for (const listener of configListeners) {
    try {
      listener(normalized, { reason, version: configMutationVersion });
    } catch {
      // 隔离监听器异常
    }
  }

  return { config: normalized, keyClearedDueToOriginChange };
}

/**
 * 清除已保存的 API Key
 * @param {() => any} getContextFn
 * @returns {Record<string, any>}
 */
export function clearSavedApiKey(getContextFn) {
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.api.apiKey = '';
      draft.api.apiKeyOrigin = extractNormalizedOrigin(draft.api.baseUrl || '');
      draft.embeddingConfig.apiKey = '';
      draft.embeddingConfig.apiKeyOrigin = extractNormalizedOrigin(draft.embeddingConfig.baseUrl || '');
    },
    { reason: 'api_key_cleared', bumpVersion: true },
  );
  return config;
}

/**
 * 计算影响“辅助模型检索结果”的配置指纹。
 * 注意：故意不包含 mainInjectBudget / injectDepth / injectRole，
 * 以支持 §4.3“仅调整主注入预算/深度/角色时复用同轮检索缓存并在本地重拼”。
 * @param {Record<string, any>} cfg
 * @returns {string}
 */
export function getRetrievalConfigFingerprint(cfg) {
  const payload = JSON.stringify({
    strategy: cfg.strategy,
    protocol: cfg.api?.protocol,
    baseUrl: cfg.api?.baseUrl,
    model: cfg.api?.model,
    auxContextLimit: cfg.api?.auxContextLimit,
    auxOutputReserve: cfg.api?.auxOutputReserve,
    historyFloors: cfg.retrieval?.historyFloors,
    maxEntries: cfg.retrieval?.maxEntries,
    systemPrompt: cfg.retrieval?.systemPrompt,
    nonConstantOnly: Boolean(cfg.dataSources?.nonConstantOnly),
    lorebooks: cfg.dataSources?.lorebooks || [],
    mockEnabled: Boolean(cfg.stage1Mock?.enabled),
    mockScenario: cfg.stage1Mock?.enabled ? cfg.stage1Mock?.scenario : 'off',
  });
  return hashStringFNV1a(payload);
}
