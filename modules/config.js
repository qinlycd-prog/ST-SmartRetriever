// @ts-check
/**
 * ST-SmartRetriever v1.3 配置管理、多 Profile 槽位、版本迁移与凭证安全封装 (config.js)
 * 仅负责配置读写与纯数据派生，不直接触发网络请求或写入宿主提示词。
 */

import {
  DEFAULT_AUX_CONTEXT_LIMIT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_SEC,
  PROVIDER_PRESETS,
  getDefaultBaseUrlForProtocol,
  inferProviderKeyFromLegacy,
  isBlankOrBuiltinPresetUrl,
} from './constants.js';

export const EXT_FOLDER_NAME = 'ST-SmartRetriever';
export const EXT_FULL_NAME = `third-party/${EXT_FOLDER_NAME}`;
export const SETTINGS_KEY = 'st_smart_retriever';
export const EXT_PROMPT_KEY = 'st_smart_retriever_context';
export const CONFIG_SCHEMA_VERSION = 3;

export const DEFAULT_SYSTEM_PROMPT = [
  '你是角色扮演设定检索与局势浓缩助手。',
  '请根据【近期对话上下文】与【最新用户输入】，从【候选设定库】中挑选本轮回复最需要参考的词条短 ID，并生成一段 200~400 字的客观局势与设定浓缩摘要。',
  '严格要求：',
  '1. 只输出合法纯 JSON 对象，不要附加任何解释或代码块标记，格式为：{"summary": "200~400字客观浓缩", "top_ids": ["E001", "E002"]}',
  '2. top_ids 只能填写候选设定库中真实存在的短 ID，按重要度从高到低排序，宁缺毋滥；无相关词条时返回 {"summary": "", "top_ids": []}。',
  '3. summary 必须客观忠于候选设定与对话事实，禁止编造未出现的设定，字数严格不超过 400 字。',
].join('\n');

/**
 * @typedef {Object} RetrieverApiProfile
 * @property {string} id
 * @property {string} name
 * @property {string} provider
 * @property {'gemini' | 'openai' | 'anthropic' | 'auto'} protocol
 * @property {string} baseUrl
 * @property {string} apiKey
 * @property {string} apiKeyOrigin
 * @property {string} model
 * @property {string} fallbackModel
 * @property {number} maxOutputTokens
 * @property {number | null} thinkingBudget
 * @property {boolean} forceJsonMode
 */

/**
 * 提取 HTTP(S) URL 的规范化来源 (scheme://host:port)
 * @param {string} rawUrl
 * @returns {string} 规范化 origin；无效、含 userinfo 或非 http(s) 返回空字符串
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
 * 整数范围裁剪辅助
 * @param {any} val
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

/**
 * 生成唯一的 Profile 槽位 ID
 * @returns {string}
 */
export function generateProfileId() {
  const rand = Math.random().toString(36).slice(2, 8).replace(/[^A-Za-z0-9]/g, 'p');
  return `prof_${Date.now()}_${rand}`;
}

/**
 * 创建标准化的单个 API Profile 槽位
 * @param {Partial<RetrieverApiProfile>} [partial]
 * @returns {RetrieverApiProfile}
 */
export function createApiProfile(partial = {}) {
  const providerKey =
    typeof partial.provider === 'string' && PROVIDER_PRESETS[partial.provider]
      ? partial.provider
      : 'openai';
  const preset = PROVIDER_PRESETS[providerKey];

  /** @type {'gemini' | 'openai' | 'anthropic' | 'auto'} */
  const protocol =
    partial.protocol === 'gemini' ||
    partial.protocol === 'openai' ||
    partial.protocol === 'anthropic' ||
    partial.protocol === 'auto'
      ? partial.protocol
      : preset.protocol;

  const baseUrl =
    typeof partial.baseUrl === 'string' ? partial.baseUrl.trim() : preset.baseUrl;
  const currentOrigin = extractNormalizedOrigin(baseUrl);

  let apiKey = typeof partial.apiKey === 'string' ? partial.apiKey.trim() : '';
  let apiKeyOrigin = typeof partial.apiKeyOrigin === 'string' ? partial.apiKeyOrigin.trim() : '';

  if (providerKey !== 'follow_main') {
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
  }

  let thinkingBudget = null;
  if (
    partial.thinkingBudget !== null &&
    partial.thinkingBudget !== undefined &&
    /** @type {any} */ (partial.thinkingBudget) !== '' &&
    Number.isFinite(Number(partial.thinkingBudget))
  ) {
    thinkingBudget = clampInt(partial.thinkingBudget, 0, 65536, 0);
  }

  const forceJsonMode =
    typeof partial.forceJsonMode === 'boolean'
      ? partial.forceJsonMode
      : Boolean(preset.supportsResponseFormat);

  return {
    id: typeof partial.id === 'string' && partial.id.trim() ? partial.id.trim() : 'profile_default',
    name: typeof partial.name === 'string' && partial.name.trim() ? partial.name.trim() : '默认配置',
    provider: providerKey,
    protocol: providerKey === 'follow_main' ? 'auto' : protocol === 'auto' ? preset.protocol : protocol,
    baseUrl,
    apiKey,
    apiKeyOrigin,
    model:
      typeof partial.model === 'string'
        ? partial.model.trim()
        : preset.defaultModel || '',
    fallbackModel:
      typeof partial.fallbackModel === 'string' ? partial.fallbackModel.trim() : '',
    maxOutputTokens: clampInt(
      partial.maxOutputTokens,
      128,
      65536,
      DEFAULT_MAX_OUTPUT_TOKENS,
    ),
    thinkingBudget,
    forceJsonMode,
  };
}

/**
 * 生成默认配置副本 (v1.3)
 * @returns {Record<string, any>}
 */
export function createDefaultConfig() {
  const defaultProfile = createApiProfile({
    id: 'profile_default',
    name: '默认配置 (OpenAI)',
    provider: 'openai',
    protocol: 'openai',
    baseUrl: PROVIDER_PRESETS.openai.baseUrl,
    model: 'gpt-4o-mini',
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
  });

  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    enabled: true,
    reuseOnSwipe: true,
    strategy: 'full_context_a',
    activeProfileId: defaultProfile.id,
    profiles: [defaultProfile],
    api: {
      protocol: defaultProfile.protocol,
      baseUrl: defaultProfile.baseUrl,
      apiKey: defaultProfile.apiKey,
      apiKeyOrigin: defaultProfile.apiKeyOrigin,
      model: defaultProfile.model,
      auxContextLimit: DEFAULT_AUX_CONTEXT_LIMIT,
      auxOutputReserve: defaultProfile.maxOutputTokens,
      timeoutSec: DEFAULT_TIMEOUT_SEC,
      maxRetries: DEFAULT_MAX_RETRIES,
    },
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
      markdownDocsMeta: [],
    },
    retrieval: {
      historyFloors: 3,
      maxEntries: 8,
      mainInjectBudget: 3000,
      injectDepth: 1,
      injectRole: 'system',
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
    },
    stage1Mock: {
      enabled: false,
      scenario: 'ok',
      delayMs: 220,
      readDelayMs: 60,
    },
  };
}

/**
 * 获取配置对象中当前激活的 Profile（始终保证返回合法对象）
 * @param {Record<string, any>} cfg
 * @returns {RetrieverApiProfile}
 */
export function getActiveProfile(cfg) {
  const list = Array.isArray(cfg?.profiles) ? cfg.profiles : [];
  if (list.length === 0) {
    return createApiProfile();
  }
  const found = list.find((p) => p && p.id === cfg.activeProfileId);
  return found || list[0];
}

/**
 * 在配置草稿上对某个 Profile 应用渠道预设切换联动 (§2.1)
 * - 自动联动 protocol 与 forceJsonMode
 * - 仅在当前 baseUrl 为空或属于其他内置预设默认地址时自动覆盖 baseUrl（保护自定义反代地址）
 * @param {RetrieverApiProfile} profile
 * @param {string} nextProviderKey
 */
export function applyProviderPresetToProfileDraft(profile, nextProviderKey) {
  const preset = PROVIDER_PRESETS[nextProviderKey];
  if (!preset) return;

  const prevPreset = PROVIDER_PRESETS[profile.provider];
  profile.provider = nextProviderKey;
  profile.protocol = preset.protocol;
  profile.forceJsonMode = Boolean(preset.supportsResponseFormat);

  if (nextProviderKey === 'follow_main') {
    return;
  }

  if (isBlankOrBuiltinPresetUrl(profile.baseUrl)) {
    profile.baseUrl = preset.baseUrl;
  }

  // 若原模型为空或恰好等于旧预设的默认示例模型，联动预填新预设的常见模型名
  if (!profile.model || (prevPreset?.defaultModel && profile.model === prevPreset.defaultModel)) {
    if (preset.defaultModel) {
      profile.model = preset.defaultModel;
    }
  }
}

/**
 * 在配置草稿上手动切换协议类型联动 (§2.1 #1)
 * @param {RetrieverApiProfile} profile
 * @param {'openai' | 'gemini' | 'anthropic'} nextProtocol
 */
export function applyProtocolSwitchToProfileDraft(profile, nextProtocol) {
  if (!['openai', 'gemini', 'anthropic'].includes(nextProtocol)) {
    return;
  }
  const oldUrl = profile.baseUrl || '';
  profile.protocol = nextProtocol;

  if (profile.provider === 'follow_main' || isBlankOrBuiltinPresetUrl(oldUrl)) {
    profile.baseUrl = getDefaultBaseUrlForProtocol(nextProtocol, oldUrl);
  }

  // 同步校准 provider 标签，避免“选着 DeepSeek 渠道却切成 Gemini 原生协议”的认知混淆
  const inferred = inferProviderKeyFromLegacy(nextProtocol, profile.baseUrl);
  profile.provider = inferred;
  profile.forceJsonMode = Boolean(PROVIDER_PRESETS[inferred]?.supportsResponseFormat);
}

/**
 * 识别常见辅助模型默认上下文容量，对未知模型给出核对提示 (§4.4)
 * @param {string} modelName
 * @param {string} [provider]
 * @returns {{ known: boolean; suggestedContext: number | null; message: string }}
 */
export function inferModelCapacityHint(modelName, provider = '') {
  if (provider === 'follow_main' && !String(modelName || '').trim()) {
    return {
      known: true,
      suggestedContext: null,
      message: '跟随主 API 模式：模型留空时将自动复用酒馆当前选中的主对话模型。',
    };
  }
  const m = String(modelName || '').trim().toLowerCase().replace(/^models\//, '');
  if (!m) {
    return {
      known: false,
      suggestedContext: null,
      message: '提示：可点击「拉取模型」选择或手动填写模型 ID，并核对下方辅助上下文上限。',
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
  if (/claude-3|claude-4|claude-sonnet|claude-haiku|claude-opus/.test(m)) {
    return {
      known: true,
      suggestedContext: 200000,
      message: '已识别 Claude 系列模型（常见容量 200,000 Tokens，可按实际渠道调整）。',
    };
  }
  if (/gpt-4o|o1|o3|o4|deepseek|qwen|glm-4|kimi|moonshot|grok|mistral|llama-3\.3|minimax/.test(m)) {
    return {
      known: true,
      suggestedContext: 128000,
      message: '已识别常见 128K 级模型（参考容量 128,000 Tokens，可按实际渠道调整）。',
    };
  }
  return {
    known: false,
    suggestedContext: null,
    message: '提示：未在内置列表识别该模型容量，请确认下方「辅助上下文上限」符合服务端实际限制。',
  };
}

let memoryFallbackConfig = createDefaultConfig();
let configMutationVersion = 1;

/** @type {Set<(cfg: Record<string, any>, meta: { reason: string; version: number }) => void>} */
const configListeners = new Set();

/**
 * 获取当前配置修订版本号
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
 * 规范化并迁移旧配置（兼容 v1.1/v1.2 单配置平滑升级至 v1.3 多 Profile 结构）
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

  // 1. 解析或从旧版单 api 字段迁移 profiles[]
  /** @type {RetrieverApiProfile[]} */
  let profiles = [];

  if (Array.isArray(raw.profiles) && raw.profiles.length > 0) {
    const seenIds = new Set();
    for (const item of raw.profiles) {
      if (!item || typeof item !== 'object') continue;
      const normalizedProf = createApiProfile(item);
      if (seenIds.has(normalizedProf.id)) {
        normalizedProf.id = generateProfileId();
      }
      seenIds.add(normalizedProf.id);
      profiles.push(normalizedProf);
    }
  }

  if (profiles.length === 0) {
    // 从 v1.2 旧版单配置迁移
    const legacyProtocol =
      apiRaw.protocol === 'gemini' || apiRaw.protocol === 'anthropic' ? apiRaw.protocol : 'openai';
    const legacyBaseUrl =
      typeof apiRaw.baseUrl === 'string' ? apiRaw.baseUrl.trim() : defaults.api.baseUrl;
    const inferredProvider = inferProviderKeyFromLegacy(legacyProtocol, legacyBaseUrl);

    // v1.2 默认 auxOutputReserve 为 1024 或过高值；升级至 v1.3 时若未显式升级则提升为推荐默认值 4096
    const legacyMaxOut =
      Number(raw.schemaVersion) >= 3 && Number.isFinite(Number(apiRaw.auxOutputReserve))
        ? Number(apiRaw.auxOutputReserve)
        : DEFAULT_MAX_OUTPUT_TOKENS;

    profiles.push(
      createApiProfile({
        id: 'profile_default',
        name: PROVIDER_PRESETS[inferredProvider]?.label || '默认配置',
        provider: inferredProvider,
        protocol: legacyProtocol,
        baseUrl: legacyBaseUrl,
        apiKey: typeof apiRaw.apiKey === 'string' ? apiRaw.apiKey : '',
        apiKeyOrigin: typeof apiRaw.apiKeyOrigin === 'string' ? apiRaw.apiKeyOrigin : '',
        model: typeof apiRaw.model === 'string' ? apiRaw.model : '',
        maxOutputTokens: legacyMaxOut,
      }),
    );
  }

  const activeProfileId = profiles.some((p) => p.id === raw.activeProfileId)
    ? raw.activeProfileId
    : profiles[0].id;
  const activeProf = profiles.find((p) => p.id === activeProfileId) || profiles[0];

  // 2. Embedding 预留配置校验
  const embBaseUrl = typeof embRaw.baseUrl === 'string' ? embRaw.baseUrl.trim() : '';
  const embOrigin = extractNormalizedOrigin(embBaseUrl);
  let embKey = typeof embRaw.apiKey === 'string' ? embRaw.apiKey : '';
  let embKeyOrigin = typeof embRaw.apiKeyOrigin === 'string' ? embRaw.apiKeyOrigin : '';
  if (embKey && (!embOrigin || (embKeyOrigin && embKeyOrigin !== embOrigin))) {
    embKey = '';
  }
  embKeyOrigin = embOrigin;

  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    reuseOnSwipe: typeof raw.reuseOnSwipe === 'boolean' ? raw.reuseOnSwipe : defaults.reuseOnSwipe,
    strategy: ['full_context_a', 'fuzzy_search_b', 'vector_hybrid_c'].includes(raw.strategy)
      ? raw.strategy
      : 'full_context_a',
    activeProfileId,
    profiles,
    // 同步投影当前激活槽位的关键字段到 config.api，保持与旧读取路径完全兼容
    api: {
      protocol: activeProf.protocol,
      baseUrl: activeProf.baseUrl,
      apiKey: activeProf.apiKey,
      apiKeyOrigin: activeProf.apiKeyOrigin,
      model: activeProf.model,
      auxContextLimit: clampInt(
        apiRaw.auxContextLimit,
        1024,
        2000000,
        DEFAULT_AUX_CONTEXT_LIMIT,
      ),
      auxOutputReserve: activeProf.maxOutputTokens,
      timeoutSec: clampInt(apiRaw.timeoutSec, 1, 120, DEFAULT_TIMEOUT_SEC),
      maxRetries: clampInt(apiRaw.maxRetries, 0, 3, DEFAULT_MAX_RETRIES),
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
 * 更新配置并持久化（支持多 Profile 槽位级 Base URL 域名变更自动清旧 Key 保护，同时兼容直接写 draft.api.* 的旧调用）
 * @param {() => any} getContextFn
 * @param {(draft: Record<string, any>, activeProfileDraft: RetrieverApiProfile) => void} mutator
 * @param {{ reason?: string; bumpVersion?: boolean }} [options]
 * @returns {{ config: Record<string, any>; keyClearedDueToOriginChange: boolean }}
 */
export function mutateConfig(getContextFn, mutator, options = {}) {
  const current = getConfig(getContextFn);

  /** @type {Map<string, RetrieverApiProfile>} */
  const prevProfilesById = new Map();
  for (const p of current.profiles || []) {
    if (p && p.id) prevProfilesById.set(p.id, p);
  }
  const prevActive = getActiveProfile(current);

  const draft = JSON.parse(JSON.stringify(current));
  const draftActiveBefore = getActiveProfile(draft);
  const snapshotApiBefore = JSON.stringify(draft.api);

  mutator(draft, draftActiveBefore);

  // 兼容：若调用方直接修改了 draft.api.{protocol,baseUrl,apiKey,model,auxOutputReserve} 而未改 activeProfile，自动同步进当前激活槽位
  if (JSON.stringify(draft.api) !== snapshotApiBefore) {
    const activeNow = getActiveProfile(draft);
    if (draft.api.protocol !== current.api.protocol && activeNow.protocol === prevActive.protocol) {
      activeNow.protocol = draft.api.protocol;
    }
    if (draft.api.baseUrl !== current.api.baseUrl && activeNow.baseUrl === prevActive.baseUrl) {
      activeNow.baseUrl = draft.api.baseUrl;
    }
    if (draft.api.apiKey !== current.api.apiKey && activeNow.apiKey === prevActive.apiKey) {
      activeNow.apiKey = draft.api.apiKey;
    }
    if (draft.api.model !== current.api.model && activeNow.model === prevActive.model) {
      activeNow.model = draft.api.model;
    }
    if (
      draft.api.auxOutputReserve !== current.api.auxOutputReserve &&
      activeNow.maxOutputTokens === prevActive.maxOutputTokens
    ) {
      activeNow.maxOutputTokens = draft.api.auxOutputReserve;
    }
  }

  let keyClearedDueToOriginChange = false;

  // 逐个槽位核对自身 Base URL 域名是否发生跨源变更（切换 activeProfileId 绝不误清其他槽位密钥；同域名切协议保留密钥）
  if (Array.isArray(draft.profiles)) {
    for (const prof of draft.profiles) {
      if (!prof || typeof prof !== 'object') continue;
      if (prof.provider === 'follow_main') {
        continue;
      }
      const prevProf = prevProfilesById.get(prof.id);
      const nextOrigin = extractNormalizedOrigin(prof.baseUrl || '');

      if (prevProf) {
        const prevOrigin = extractNormalizedOrigin(prevProf.baseUrl || '');
        const hadKey = Boolean(prevProf.apiKey);

        if (prof.baseUrl !== prevProf.baseUrl && prevOrigin !== nextOrigin) {
          // 仅当域名实际发生变化，且当前槽位仍残留着旧密钥时，才清空并给出醒目提示
          if (hadKey && prof.apiKey === prevProf.apiKey) {
            prof.apiKey = '';
            keyClearedDueToOriginChange = true;
          }
          prof.apiKeyOrigin = nextOrigin;
        } else if (prof.apiKey && prof.apiKey !== prevProf.apiKey) {
          prof.apiKeyOrigin = nextOrigin;
        }
      } else {
        prof.apiKeyOrigin = nextOrigin;
      }
    }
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
 * 清除当前激活 Profile 已保存的 API Key
 * @param {() => any} getContextFn
 * @returns {Record<string, any>}
 */
export function clearSavedApiKey(getContextFn) {
  const { config } = mutateConfig(
    getContextFn,
    (draft, activeProf) => {
      activeProf.apiKey = '';
      activeProf.apiKeyOrigin = extractNormalizedOrigin(activeProf.baseUrl || '');
      draft.api.apiKey = '';
      draft.embeddingConfig.apiKey = '';
      draft.embeddingConfig.apiKeyOrigin = extractNormalizedOrigin(draft.embeddingConfig.baseUrl || '');
    },
    { reason: 'api_key_cleared', bumpVersion: true },
  );
  return config;
}

/**
 * 新增一个 API Profile 槽位并立即切换为激活状态
 * @param {() => any} getContextFn
 * @param {{ name?: string; provider?: string }} [init]
 * @returns {{ config: Record<string, any>; createdProfile: RetrieverApiProfile }}
 */
export function addAndActivateProfile(getContextFn, init = {}) {
  const current = getConfig(getContextFn);
  const providerKey = init.provider && PROVIDER_PRESETS[init.provider] ? init.provider : 'openai';
  const nextIndex = (current.profiles?.length || 1) + 1;
  const created = createApiProfile({
    id: generateProfileId(),
    name: init.name?.trim() || `配置槽位 ${nextIndex}`,
    provider: providerKey,
  });

  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.profiles.push(created);
      draft.activeProfileId = created.id;
    },
    { reason: 'profile_added', bumpVersion: true },
  );

  return { config, createdProfile: getActiveProfile(config) };
}

/**
 * 切换当前激活的 API Profile 槽位
 * @param {() => any} getContextFn
 * @param {string} profileId
 * @returns {Record<string, any>}
 */
export function selectActiveProfile(getContextFn, profileId) {
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      if (draft.profiles.some((/** @type {any} */ p) => p.id === profileId)) {
        draft.activeProfileId = profileId;
      }
    },
    { reason: 'profile_switched', bumpVersion: true },
  );
  return config;
}

/**
 * 重命名当前激活的 API Profile 槽位
 * @param {() => any} getContextFn
 * @param {string} newName
 * @returns {Record<string, any>}
 */
export function renameActiveProfile(getContextFn, newName) {
  const trimmed = String(newName || '').trim();
  if (!trimmed) return getConfig(getContextFn);

  const { config } = mutateConfig(
    getContextFn,
    (_draft, activeProf) => {
      activeProf.name = trimmed;
    },
    { reason: 'profile_renamed', bumpVersion: false },
  );
  return config;
}

/**
 * 删除当前激活的 API Profile 槽位（至少保留 1 个槽位）
 * @param {() => any} getContextFn
 * @returns {{ config: Record<string, any>; deleted: boolean }}
 */
export function deleteActiveProfile(getContextFn) {
  const current = getConfig(getContextFn);
  if (!Array.isArray(current.profiles) || current.profiles.length <= 1) {
    return { config: current, deleted: false };
  }

  const targetId = current.activeProfileId;
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.profiles = draft.profiles.filter((/** @type {any} */ p) => p.id !== targetId);
      draft.activeProfileId = draft.profiles[0].id;
    },
    { reason: 'profile_deleted', bumpVersion: true },
  );
  return { config, deleted: true };
}

/**
 * 计算影响“辅助模型检索结果”的配置指纹。
 * 注意：故意不包含 mainInjectBudget / injectDepth / injectRole，
 * 以支持 §4.3“仅调整主注入预算/深度/角色时复用同轮检索缓存并在本地重拼”。
 * @param {Record<string, any>} cfg
 * @returns {string}
 */
export function getRetrievalConfigFingerprint(cfg) {
  const activeProf = getActiveProfile(cfg);
  const payload = JSON.stringify({
    strategy: cfg.strategy,
    profileId: activeProf.id,
    provider: activeProf.provider,
    protocol: activeProf.protocol,
    baseUrl: activeProf.baseUrl,
    model: activeProf.model,
    fallbackModel: activeProf.fallbackModel,
    maxOutputTokens: activeProf.maxOutputTokens,
    thinkingBudget: activeProf.thinkingBudget,
    forceJsonMode: activeProf.forceJsonMode,
    auxContextLimit: cfg.api?.auxContextLimit,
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
