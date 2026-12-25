// @ts-check
/**
 * ST-SmartRetriever v1.5 配置管理、按渠道状态记忆、版本迁移与凭证安全封装 (config.js)
 *
 * 核心特性：
 * 1. 按渠道独立记忆 channelStates[providerId] = { apiKey, apiKeyOrigin, baseUrl, model, savedAt, vertexConfig }
 * 2. 切换预设渠道绝不清空其他渠道密钥；仅在自定义渠道修改不同域名(origin)且已有密钥时清空当前自定义渠道密钥
 * 3. 无条件支持 failover.enabled 持久化开关（绝不因主渠道为 follow_main / vertex_ai 或无明文 apiKey 而拦截）
 * 4. 完整向后兼容迁移 v1.1 / v1.2 单配置与 v1.3 多 Profile 配置
 */

import {
  CHANNEL_PRESETS,
  DEFAULT_AUX_CONTEXT_LIMIT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEFAULT_VERTEX_REGION,
  FAILOVER_COOLDOWN_MS,
  FAILOVER_MAX_BACKUP_ATTEMPTS,
  FAILOVER_MIN_SWITCH_INTERVAL_MS,
  getChannelPreset,
  inferProviderKeyFromLegacy,
  isCustomChannel,
  mapLegacyProviderId,
} from './constants.js';

export const EXT_FOLDER_NAME = 'ST-SmartRetriever';
export const EXT_FULL_NAME = `third-party/${EXT_FOLDER_NAME}`;
export const SETTINGS_KEY = 'st_smart_retriever';
export const EXT_PROMPT_KEY = 'st_smart_retriever_context';
export const CONFIG_SCHEMA_VERSION = 5;

export const DEFAULT_SYSTEM_PROMPT = [
  '你是角色扮演设定检索与局势浓缩助手。',
  '请根据【近期对话上下文】与【最新用户输入】，从【候选设定库】中挑选本轮回复最需要参考的词条短 ID，并生成一段 200~400 字的客观局势与设定浓缩摘要。',
  '严格要求：',
  '1. 只输出合法纯 JSON 对象，不要附加任何解释或代码块标记，格式为：{"summary": "200~400字客观浓缩", "top_ids": ["E001", "E002"]}',
  '2. top_ids 只能填写候选设定库中真实存在的短 ID，按重要度从高到低排序，宁缺毋滥；无相关词条时返回 {"summary": "", "top_ids": []}。',
  '3. summary 必须客观忠于候选设定与对话事实，禁止编造未出现的设定，字数严格不超过 400 字。',
].join('\n');

/**
 * @typedef {Object} VertexChannelConfig
 * @property {string} serviceAccountJson
 * @property {string} clientEmail
 * @property {string} projectId
 * @property {string} region
 * @property {boolean} validated
 */

/**
 * @typedef {Object} ChannelStateItem
 * @property {string} apiKey
 * @property {string} apiKeyOrigin
 * @property {string} baseUrl
 * @property {string} model
 * @property {number} savedAt
 * @property {VertexChannelConfig} vertexConfig
 */

/**
 * @typedef {Object} ResolvedChannelProfile
 * @property {string} id
 * @property {string} provider
 * @property {import('./constants.js').RetrieverProtocol} protocol
 * @property {import('./constants.js').ChannelAuthMode} authMode
 * @property {string} baseUrl
 * @property {string} apiKey
 * @property {string} apiKeyOrigin
 * @property {string} model
 * @property {number} savedAt
 * @property {VertexChannelConfig} vertexConfig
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
 * 脱敏展示 Google Service Account client_email 前缀（严禁泄露完整敏感标识或私钥）
 * @param {string} email
 * @returns {string}
 */
export function maskClientEmail(email) {
  const clean = typeof email === 'string' ? email.trim() : '';
  if (!clean) return '';
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) {
    return `${clean.slice(0, 3)}***`;
  }
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const prefix = local.length <= 4 ? local.slice(0, Math.max(1, local.length - 1)) : local.slice(0, 4);
  const domainHint = domain.length > 24 ? `${domain.slice(0, 12)}...` : domain;
  return `${prefix}***@${domainHint}`;
}

/**
 * 校验 Google Vertex AI Service Account JSON 内容（仅返回必要结构化字段，错误信息绝不包含私钥）
 * @param {string} rawJsonStr
 * @returns {(
 *   | {
 *       valid: true;
 *       projectId: string;
 *       clientEmail: string;
 *       maskedEmail: string;
 *       privateKey: string;
 *       tokenUri: string;
 *     }
 *   | { valid: false; error: string }
 * )}
 */
export function parseAndValidateVertexServiceAccount(rawJsonStr) {
  const text = typeof rawJsonStr === 'string' ? rawJsonStr.trim() : '';
  if (!text) {
    return { valid: false, error: '请先粘贴或导入 Google Service Account JSON 内容。' };
  }

  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { valid: false, error: '服务账号 JSON 格式无效，请确认粘贴了完整的 JSON 对象。' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: '服务账号 JSON 必须为合法的对象结构。' };
  }

  if (parsed.type && parsed.type !== 'service_account') {
    return { valid: false, error: 'JSON 中的 type 字段不是 "service_account"。' };
  }

  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key.trim() : '';
  const tokenUri =
    typeof parsed.token_uri === 'string' && parsed.token_uri.trim().startsWith('https://')
      ? parsed.token_uri.trim()
      : 'https://oauth2.googleapis.com/token';

  if (!projectId) {
    return { valid: false, error: '服务账号 JSON 缺少 project_id 字段。' };
  }
  if (!clientEmail || !clientEmail.includes('@')) {
    return { valid: false, error: '服务账号 JSON 缺少合法的 client_email 字段。' };
  }
  if (
    !privateKey ||
    !/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+-----END (?:RSA )?PRIVATE KEY-----/.test(privateKey)
  ) {
    return { valid: false, error: '服务账号 JSON 缺少合法的 PEM private_key 私钥块。' };
  }

  return {
    valid: true,
    projectId,
    clientEmail,
    maskedEmail: maskClientEmail(clientEmail),
    privateKey,
    tokenUri,
  };
}

/**
 * 创建标准化的 Vertex 配置子对象
 * @param {any} [rawVertex]
 * @returns {VertexChannelConfig}
 */
export function createVertexConfig(rawVertex) {
  const src = rawVertex && typeof rawVertex === 'object' ? rawVertex : {};
  const region =
    typeof src.region === 'string' && src.region.trim()
      ? src.region.trim()
      : DEFAULT_VERTEX_REGION;
  const rawJson = typeof src.serviceAccountJson === 'string' ? src.serviceAccountJson.trim() : '';

  if (rawJson) {
    const check = parseAndValidateVertexServiceAccount(rawJson);
    if (check.valid) {
      return {
        serviceAccountJson: rawJson,
        clientEmail: check.clientEmail,
        projectId: check.projectId,
        region,
        validated: true,
      };
    }
  }

  return {
    serviceAccountJson: '',
    clientEmail: '',
    projectId: '',
    region,
    validated: false,
  };
}

/**
 * 创建标准化的单渠道记忆状态
 * @param {string} providerId
 * @param {any} [rawState]
 * @returns {ChannelStateItem}
 */
export function createChannelState(providerId, rawState = {}) {
  const preset = getChannelPreset(providerId);
  const src = rawState && typeof rawState === 'object' ? rawState : {};
  const isCustom = Boolean(preset.isCustom);

  // 非自定义官方渠道始终使用内置官方地址；仅自定义渠道保留用户填写的 baseUrl
  const baseUrl = isCustom
    ? typeof src.baseUrl === 'string'
      ? src.baseUrl.trim()
      : ''
    : preset.baseUrl;

  const currentOrigin = extractNormalizedOrigin(baseUrl);
  let apiKey = typeof src.apiKey === 'string' ? src.apiKey.trim() : '';
  let apiKeyOrigin = typeof src.apiKeyOrigin === 'string' ? src.apiKeyOrigin.trim() : '';

  if (isCustom) {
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
  } else {
    apiKeyOrigin = currentOrigin;
  }

  const vertexConfig =
    providerId === 'vertex_ai'
      ? createVertexConfig(src.vertexConfig)
      : createVertexConfig({ region: DEFAULT_VERTEX_REGION });

  const hasSavedSecret =
    providerId === 'vertex_ai' ? Boolean(vertexConfig.validated) : Boolean(apiKey);
  const savedAt =
    hasSavedSecret && Number.isFinite(Number(src.savedAt)) && Number(src.savedAt) > 0
      ? Math.round(Number(src.savedAt))
      : hasSavedSecret
        ? Date.now()
        : 0;

  const model =
    typeof src.model === 'string'
      ? src.model.trim()
      : preset.defaultModel || '';

  return {
    apiKey: providerId === 'follow_main' || providerId === 'vertex_ai' ? '' : apiKey,
    apiKeyOrigin,
    baseUrl,
    model,
    savedAt,
    vertexConfig,
  };
}

/**
 * 构建包含所有预设渠道的完整 channelStates 映射
 * @param {Record<string, any>} [rawMap]
 * @returns {Record<string, ChannelStateItem>}
 */
function buildNormalizedChannelStates(rawMap) {
  const srcMap = rawMap && typeof rawMap === 'object' ? rawMap : {};
  /** @type {Record<string, ChannelStateItem>} */
  const out = {};
  for (const providerId of Object.keys(CHANNEL_PRESETS)) {
    out[providerId] = createChannelState(providerId, srcMap[providerId]);
  }
  return out;
}

/**
 * 生成默认配置副本 (v1.5)
 * @returns {Record<string, any>}
 */
export function createDefaultConfig() {
  const activeProvider = 'deepseek';
  const channelStates = buildNormalizedChannelStates();
  const activeState = channelStates[activeProvider];
  const activePreset = getChannelPreset(activeProvider);

  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    enabled: true,
    reuseOnSwipe: true,
    strategy: 'full_context_a',
    activeProvider,
    channelStates,
    advanced: {
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      totalTimeoutMs: DEFAULT_TOTAL_TIMEOUT_MS,
      auxContextLimit: DEFAULT_AUX_CONTEXT_LIMIT,
      maxRetries: DEFAULT_MAX_RETRIES,
      thinkingBudget: null,
      forceJsonMode: true,
    },
    failover: {
      enabled: false,
      backupProviders: [],
      minSwitchIntervalMs: FAILOVER_MIN_SWITCH_INTERVAL_MS,
      cooldownMs: FAILOVER_COOLDOWN_MS,
      maxBackupAttempts: FAILOVER_MAX_BACKUP_ATTEMPTS,
    },
    // 兼容投影字段，供依赖 config.api.* 的旧路径平滑读取
    api: {
      provider: activeProvider,
      protocol: activePreset.protocol,
      baseUrl: activeState.baseUrl,
      apiKey: activeState.apiKey,
      apiKeyOrigin: activeState.apiKeyOrigin,
      model: activeState.model,
      auxContextLimit: DEFAULT_AUX_CONTEXT_LIMIT,
      auxOutputReserve: DEFAULT_MAX_OUTPUT_TOKENS,
      totalTimeoutMs: DEFAULT_TOTAL_TIMEOUT_MS,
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
 * 读取指定渠道的独立状态对象（保证返回合法结构）
 * @param {Record<string, any>} cfg
 * @param {string} providerId
 * @returns {ChannelStateItem}
 */
export function getChannelState(cfg, providerId) {
  const safeId = CHANNEL_PRESETS[providerId] ? providerId : 'deepseek';
  const existing = cfg?.channelStates?.[safeId];
  return existing ? createChannelState(safeId, existing) : createChannelState(safeId);
}

/**
 * 构建指定渠道的可执行配置视图（用于主请求或备用故障转移渠道请求）
 * @param {Record<string, any>} cfg
 * @param {string} [providerId]
 * @returns {ResolvedChannelProfile}
 */
export function resolveChannelProfile(cfg, providerId) {
  const targetId =
    providerId && CHANNEL_PRESETS[providerId]
      ? providerId
      : cfg?.activeProvider && CHANNEL_PRESETS[cfg.activeProvider]
        ? cfg.activeProvider
        : 'deepseek';
  const preset = getChannelPreset(targetId);
  const state = getChannelState(cfg, targetId);
  const adv = cfg?.advanced && typeof cfg.advanced === 'object' ? cfg.advanced : {};

  const maxOutputTokens = clampInt(
    adv.maxOutputTokens ?? cfg?.api?.auxOutputReserve,
    128,
    65536,
    DEFAULT_MAX_OUTPUT_TOKENS,
  );

  let thinkingBudget = null;
  if (
    adv.thinkingBudget !== null &&
    adv.thinkingBudget !== undefined &&
    adv.thinkingBudget !== '' &&
    Number.isFinite(Number(adv.thinkingBudget))
  ) {
    thinkingBudget = clampInt(adv.thinkingBudget, 0, 65536, 0);
  }

  const forceJsonMode =
    typeof adv.forceJsonMode === 'boolean'
      ? adv.forceJsonMode
      : Boolean(preset.supportsResponseFormat);

  return {
    id: targetId,
    provider: targetId,
    protocol: preset.protocol,
    authMode: preset.authMode,
    baseUrl: preset.isCustom ? state.baseUrl : preset.baseUrl,
    apiKey: state.apiKey,
    apiKeyOrigin: state.apiKeyOrigin,
    model: state.model,
    savedAt: state.savedAt,
    vertexConfig: state.vertexConfig,
    maxOutputTokens,
    thinkingBudget,
    forceJsonMode,
  };
}

/**
 * 获取当前激活渠道的执行视图（向后兼容旧名 getActiveProfile）
 * @param {Record<string, any>} cfg
 * @returns {ResolvedChannelProfile}
 */
export function getActiveProfile(cfg) {
  return resolveChannelProfile(cfg, cfg?.activeProvider);
}

/**
 * 检查某个渠道当前凭证是否已就绪（用于 UI 状态标签与故障转移筛选）
 * 注意：绝不用于阻断 failover.enabled 开关本身！
 * @param {Record<string, any>} cfg
 * @param {string} providerId
 * @returns {{ ready: boolean; label: string }}
 */
export function getChannelReadiness(cfg, providerId) {
  const preset = CHANNEL_PRESETS[providerId];
  if (!preset) {
    return { ready: false, label: '未知渠道' };
  }
  const state = getChannelState(cfg, providerId);

  if (providerId === 'follow_main') {
    return { ready: true, label: '酒馆主通道' };
  }
  if (providerId === 'vertex_ai') {
    if (state.vertexConfig?.validated && state.vertexConfig.serviceAccountJson) {
      return { ready: true, label: `SA 就绪 (${maskClientEmail(state.vertexConfig.clientEmail)})` };
    }
    return { ready: false, label: '未配置 SA JSON' };
  }
  if (preset.isCustom) {
    const hasUrl = Boolean(extractNormalizedOrigin(state.baseUrl));
    const hasKey = Boolean(state.apiKey);
    if (hasUrl && hasKey) return { ready: true, label: '已配置 URL 与密钥' };
    if (!hasUrl) return { ready: false, label: '未配置 Base URL' };
    return { ready: false, label: '未配置密钥' };
  }
  if (state.apiKey) {
    return { ready: true, label: '密钥已保存' };
  }
  return { ready: false, label: '未配置密钥' };
}

/**
 * 识别常见辅助模型默认上下文容量，对未知模型给出核对提示
 * @param {string} modelName
 * @param {string} [provider]
 * @returns {{ known: boolean; suggestedContext: number | null; message: string }}
 */
export function inferModelCapacityHint(modelName, provider = '') {
  if (provider === 'follow_main') {
    return {
      known: true,
      suggestedContext: null,
      message: '已绑定酒馆主通道：自动复用酒馆当前主模型与鉴权方式。',
    };
  }
  const m = String(modelName || '').trim().toLowerCase().replace(/^models\//, '');
  if (!m) {
    return {
      known: false,
      suggestedContext: null,
      message: '提示：可点击「刷新列表」选择模型，或直接手动输入模型 ID。',
    };
  }
  if (/gemini-(1\.5|2\.0|2\.5|3)/.test(m)) {
    return {
      known: true,
      suggestedContext: 1000000,
      message: '已识别 Gemini 系列模型（参考容量 1,000,000 Tokens）。',
    };
  }
  if (/gpt-4\.1/.test(m)) {
    return {
      known: true,
      suggestedContext: 1000000,
      message: '已识别 GPT-4.1 系列模型（参考容量 1,000,000 Tokens）。',
    };
  }
  if (/claude-3|claude-4|claude-sonnet|claude-haiku|claude-opus/.test(m)) {
    return {
      known: true,
      suggestedContext: 200000,
      message: '已识别 Claude 系列模型（参考容量 200,000 Tokens）。',
    };
  }
  if (/gpt-4o|o1|o3|o4|deepseek|qwen|glm-4|kimi|moonshot|grok|mistral|llama-3\.3|minimax/.test(m)) {
    return {
      known: true,
      suggestedContext: 128000,
      message: '已识别常见 128K 级模型（参考容量 128,000 Tokens）。',
    };
  }
  return {
    known: false,
    suggestedContext: null,
    message: '提示：未在内置列表识别该模型容量，可在「高级参数」中核对辅助上下文上限。',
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
 * 规范化并迁移旧配置（兼容 v1.1 / v1.2 单配置 与 v1.3 多 Profile 平滑升级至 v1.5）
 * @param {any} raw
 * @returns {Record<string, any>}
 */
export function migrateAndNormalizeConfig(raw) {
  const defaults = createDefaultConfig();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const rawSchemaVersion = Number(raw.schemaVersion) || 0;
  const apiRaw = raw.api && typeof raw.api === 'object' ? raw.api : {};
  const advRaw = raw.advanced && typeof raw.advanced === 'object' ? raw.advanced : {};
  const failoverRaw = raw.failover && typeof raw.failover === 'object' ? raw.failover : {};
  const embRaw = raw.embeddingConfig && typeof raw.embeddingConfig === 'object' ? raw.embeddingConfig : {};
  const dsRaw = raw.dataSources && typeof raw.dataSources === 'object' ? raw.dataSources : {};
  const retRaw = raw.retrieval && typeof raw.retrieval === 'object' ? raw.retrieval : {};
  const mockRaw = raw.stage1Mock && typeof raw.stage1Mock === 'object' ? raw.stage1Mock : {};

  // 1. 构建按渠道记忆状态表 channelStates[providerId]
  /** @type {Record<string, any>} */
  const seedChannelMap =
    raw.channelStates && typeof raw.channelStates === 'object'
      ? { ...raw.channelStates }
      : {};

  let activeProvider =
    typeof raw.activeProvider === 'string' && CHANNEL_PRESETS[raw.activeProvider]
      ? raw.activeProvider
      : '';

  let migratedMaxOutputTokens = advRaw.maxOutputTokens;
  let migratedThinkingBudget = advRaw.thinkingBudget;
  let migratedForceJsonMode = advRaw.forceJsonMode;

  // 1A. 若存在 v1.3 profiles[] 且尚未写入 v1.5 channelStates，将所有旧槽位密钥完整迁移到对应渠道
  if (rawSchemaVersion < 5 && Array.isArray(raw.profiles) && raw.profiles.length > 0) {
    const activeLegacyId = raw.activeProfileId;
    const sortedProfiles = [...raw.profiles].sort((a, b) => {
      // 确保激活槽位最后写入，优先胜出
      const aActive = a?.id === activeLegacyId ? 1 : 0;
      const bActive = b?.id === activeLegacyId ? 1 : 0;
      return aActive - bActive;
    });

    for (const prof of sortedProfiles) {
      if (!prof || typeof prof !== 'object') continue;
      const mappedId = mapLegacyProviderId(prof.provider, prof.protocol, prof.baseUrl);
      const prevExisting = seedChannelMap[mappedId];
      const isCurrentActive = prof.id === activeLegacyId;

      if (!prevExisting || isCurrentActive || (prof.apiKey && !prevExisting.apiKey)) {
        seedChannelMap[mappedId] = {
          apiKey: typeof prof.apiKey === 'string' ? prof.apiKey : '',
          apiKeyOrigin: typeof prof.apiKeyOrigin === 'string' ? prof.apiKeyOrigin : '',
          baseUrl: typeof prof.baseUrl === 'string' ? prof.baseUrl : '',
          model: typeof prof.model === 'string' ? prof.model : '',
          savedAt: prof.apiKey ? Date.now() : 0,
          vertexConfig: prevExisting?.vertexConfig,
        };
      }

      if (isCurrentActive) {
        activeProvider = mappedId;
        if (migratedMaxOutputTokens === undefined && Number.isFinite(Number(prof.maxOutputTokens))) {
          migratedMaxOutputTokens = Number(prof.maxOutputTokens);
        }
        if (migratedThinkingBudget === undefined && prof.thinkingBudget !== undefined) {
          migratedThinkingBudget = prof.thinkingBudget;
        }
        if (migratedForceJsonMode === undefined && typeof prof.forceJsonMode === 'boolean') {
          migratedForceJsonMode = prof.forceJsonMode;
        }
      }
    }

    if (!activeProvider && sortedProfiles.length > 0) {
      const lastProf = sortedProfiles[sortedProfiles.length - 1];
      activeProvider = mapLegacyProviderId(lastProf.provider, lastProf.protocol, lastProf.baseUrl);
    }
  }

  // 1B. 若为 v1.1 / v1.2 旧版单一 api 配置（无 channelStates 且无 profiles）
  if (
    rawSchemaVersion < 5 &&
    !activeProvider &&
    (apiRaw.baseUrl || apiRaw.apiKey || apiRaw.model || apiRaw.protocol)
  ) {
    const inferred = inferProviderKeyFromLegacy(apiRaw.protocol || 'openai', apiRaw.baseUrl || '');
    activeProvider = inferred;
    if (!seedChannelMap[inferred]) {
      seedChannelMap[inferred] = {
        apiKey: typeof apiRaw.apiKey === 'string' ? apiRaw.apiKey : '',
        apiKeyOrigin: typeof apiRaw.apiKeyOrigin === 'string' ? apiRaw.apiKeyOrigin : '',
        baseUrl: typeof apiRaw.baseUrl === 'string' ? apiRaw.baseUrl : '',
        model: typeof apiRaw.model === 'string' ? apiRaw.model : '',
        savedAt: apiRaw.apiKey ? Date.now() : 0,
      };
    }
  }

  if (!activeProvider || !CHANNEL_PRESETS[activeProvider]) {
    activeProvider = defaults.activeProvider;
  }

  const channelStates = buildNormalizedChannelStates(seedChannelMap);
  const activeState = channelStates[activeProvider];
  const activePreset = getChannelPreset(activeProvider);

  // 2. 高级参数归一化（v1.5 §2.1 #4：maxOutputTokens 默认下调为 4096，totalTimeoutMs 默认 20000）
  let rawMaxOut = migratedMaxOutputTokens ?? apiRaw.auxOutputReserve;
  if (rawSchemaVersion < 5 && Number(rawMaxOut) >= 65536) {
    // 旧版 65536 易引发服务端重计算排队，升级至 v1.5 自动下调为 4096
    rawMaxOut = DEFAULT_MAX_OUTPUT_TOKENS;
  }
  const maxOutputTokens = clampInt(rawMaxOut, 128, 65536, DEFAULT_MAX_OUTPUT_TOKENS);

  let rawTotalTimeoutMs = advRaw.totalTimeoutMs ?? apiRaw.totalTimeoutMs;
  if (rawTotalTimeoutMs === undefined || rawTotalTimeoutMs === null) {
    if (Number.isFinite(Number(apiRaw.timeoutSec)) && Number(apiRaw.timeoutSec) > 0) {
      const legacySec = Number(apiRaw.timeoutSec);
      // 旧版默认值 8 秒平滑升级为 v1.5 默认 20000ms；用户自定义值保持兼容
      rawTotalTimeoutMs =
        rawSchemaVersion < 5 && legacySec === 8 ? DEFAULT_TOTAL_TIMEOUT_MS : legacySec * 1000;
    } else {
      rawTotalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS;
    }
  }
  const totalTimeoutMs = clampInt(rawTotalTimeoutMs, 2000, 120000, DEFAULT_TOTAL_TIMEOUT_MS);
  const timeoutSec = Math.max(1, Math.round(totalTimeoutMs / 1000));

  let thinkingBudget = null;
  if (
    migratedThinkingBudget !== null &&
    migratedThinkingBudget !== undefined &&
    migratedThinkingBudget !== '' &&
    Number.isFinite(Number(migratedThinkingBudget))
  ) {
    thinkingBudget = clampInt(migratedThinkingBudget, 0, 65536, 0);
  }

  const auxContextLimit = clampInt(
    advRaw.auxContextLimit ?? apiRaw.auxContextLimit,
    1024,
    2000000,
    DEFAULT_AUX_CONTEXT_LIMIT,
  );
  const maxRetries = clampInt(
    advRaw.maxRetries ?? apiRaw.maxRetries,
    0,
    3,
    DEFAULT_MAX_RETRIES,
  );
  const forceJsonMode =
    typeof migratedForceJsonMode === 'boolean' ? migratedForceJsonMode : true;

  // 3. 故障转移配置归一化（v1.5 §2.4：failover.enabled 无条件保留布尔值，绝不因主渠道或密钥状态强行改回 false！）
  const rawBackups = Array.isArray(failoverRaw.backupProviders) ? failoverRaw.backupProviders : [];
  /** @type {string[]} */
  const backupProviders = [];
  const seenBackups = new Set();
  for (const item of rawBackups) {
    if (typeof item !== 'string') continue;
    const mapped = mapLegacyProviderId(item);
    if (CHANNEL_PRESETS[mapped] && !seenBackups.has(mapped)) {
      seenBackups.add(mapped);
      backupProviders.push(mapped);
    }
  }

  const failover = {
    enabled: Boolean(failoverRaw.enabled),
    backupProviders,
    minSwitchIntervalMs: clampInt(
      failoverRaw.minSwitchIntervalMs,
      500,
      15000,
      FAILOVER_MIN_SWITCH_INTERVAL_MS,
    ),
    cooldownMs: clampInt(
      failoverRaw.cooldownMs,
      30000,
      3600000,
      FAILOVER_COOLDOWN_MS,
    ),
    maxBackupAttempts: clampInt(
      failoverRaw.maxBackupAttempts,
      1,
      5,
      FAILOVER_MAX_BACKUP_ATTEMPTS,
    ),
  };

  // 4. Embedding 预留配置校验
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
    activeProvider,
    channelStates,
    advanced: {
      maxOutputTokens,
      totalTimeoutMs,
      auxContextLimit,
      maxRetries,
      thinkingBudget,
      forceJsonMode,
    },
    failover,
    // 兼容投影字段，保证外部读取 config.api.* 始终与 activeProvider 同步
    api: {
      provider: activeProvider,
      protocol: activePreset.protocol,
      baseUrl: activeState.baseUrl,
      apiKey: activeState.apiKey,
      apiKeyOrigin: activeState.apiKeyOrigin,
      model: activeState.model,
      auxContextLimit,
      auxOutputReserve: maxOutputTokens,
      totalTimeoutMs,
      timeoutSec,
      maxRetries,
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
        rawSchemaVersion >= 2 && typeof mockRaw.enabled === 'boolean'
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
 * 更新配置并立即持久化（调用 saveSettingsDebounced()）
 *
 * 严格遵循 v1.5 §2.1 #3 密钥保护规则：
 * - 切换预设渠道绝不清空其他任何渠道已保存的密钥；
 * - 仅当用户在自定义渠道（custom_openai / custom_gemini / custom_claude）下修改了不同域名(origin)且已有密钥时，
 *   才清空当前自定义渠道密钥并返回 keyClearedDueToOriginChange: true。
 *
 * @param {() => any} getContextFn
 * @param {(draft: Record<string, any>, activeChannelState: ChannelStateItem) => void} mutator
 * @param {{ reason?: string; bumpVersion?: boolean }} [options]
 * @returns {{ config: Record<string, any>; keyClearedDueToOriginChange: boolean }}
 */
export function mutateConfig(getContextFn, mutator, options = {}) {
  const current = getConfig(getContextFn);
  const draft = JSON.parse(JSON.stringify(current));

  const prevStates = current.channelStates || {};
  const draftActiveId = CHANNEL_PRESETS[draft.activeProvider] ? draft.activeProvider : 'deepseek';
  if (!draft.channelStates[draftActiveId]) {
    draft.channelStates[draftActiveId] = createChannelState(draftActiveId);
  }
  const activeChannelBefore = draft.channelStates[draftActiveId];

  mutator(draft, activeChannelBefore);

  let keyClearedDueToOriginChange = false;

  // 仅检查自定义渠道的跨域名(origin)修改保护；官方预设渠道互切绝不清空密钥！
  for (const providerId of Object.keys(CHANNEL_PRESETS)) {
    const nextState = draft.channelStates?.[providerId];
    const prevState = prevStates[providerId];
    if (!nextState || typeof nextState !== 'object') continue;

    if (isCustomChannel(providerId)) {
      const nextOrigin = extractNormalizedOrigin(nextState.baseUrl || '');
      const prevOrigin = extractNormalizedOrigin(prevState?.baseUrl || '');
      const hadKey = Boolean(prevState?.apiKey);

      if (
        prevState &&
        nextState.baseUrl !== prevState.baseUrl &&
        prevOrigin &&
        nextOrigin !== prevOrigin
      ) {
        if (hadKey && nextState.apiKey === prevState.apiKey) {
          nextState.apiKey = '';
          nextState.savedAt = 0;
          keyClearedDueToOriginChange = true;
        }
        nextState.apiKeyOrigin = nextOrigin;
      } else if (nextState.apiKey && nextState.apiKey !== prevState?.apiKey) {
        nextState.apiKeyOrigin = nextOrigin;
        nextState.savedAt = Date.now();
      } else if (!nextState.apiKey) {
        nextState.apiKeyOrigin = nextOrigin;
        nextState.savedAt = 0;
      }
    } else if (providerId === 'vertex_ai') {
      const prevJson = prevState?.vertexConfig?.serviceAccountJson || '';
      const nextJson = nextState.vertexConfig?.serviceAccountJson || '';
      if (nextJson && nextJson !== prevJson) {
        nextState.savedAt = Date.now();
      } else if (!nextJson) {
        nextState.savedAt = 0;
      }
    } else if (providerId !== 'follow_main') {
      if (nextState.apiKey && nextState.apiKey !== prevState?.apiKey) {
        nextState.savedAt = Date.now();
      } else if (!nextState.apiKey) {
        nextState.savedAt = 0;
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
 * 切换当前激活模型来源（保留所有渠道独立状态，绝不清空其他渠道密钥）
 * @param {() => any} getContextFn
 * @param {string} nextProviderId
 * @returns {Record<string, any>}
 */
export function selectActiveProvider(getContextFn, nextProviderId) {
  if (!CHANNEL_PRESETS[nextProviderId]) {
    return getConfig(getContextFn);
  }
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.activeProvider = nextProviderId;
    },
    { reason: 'switch_active_provider', bumpVersion: true },
  );
  return config;
}

/**
 * 清除当前激活渠道已保存的 API 密钥或 Vertex 服务账号凭证
 * @param {() => any} getContextFn
 * @param {string} [targetProviderId]
 * @returns {Record<string, any>}
 */
export function clearSavedApiKey(getContextFn, targetProviderId) {
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      const pid = targetProviderId && CHANNEL_PRESETS[targetProviderId]
        ? targetProviderId
        : draft.activeProvider;
      const state = draft.channelStates[pid];
      if (!state) return;
      state.apiKey = '';
      state.savedAt = 0;
      state.apiKeyOrigin = extractNormalizedOrigin(state.baseUrl || '');
      if (pid === 'vertex_ai') {
        state.vertexConfig = createVertexConfig({ region: state.vertexConfig?.region || DEFAULT_VERTEX_REGION });
      }
    },
    { reason: 'api_key_cleared', bumpVersion: true },
  );
  return config;
}

/**
 * 无条件切换并持久化故障转移开关 (v1.5 §2.4 #1)
 * 严禁因主渠道类型或 API Key 为空而拦截开关或将其弹回 false！
 * @param {() => any} getContextFn
 * @param {boolean} enabled
 * @returns {Record<string, any>}
 */
export function setFailoverEnabled(getContextFn, enabled) {
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.failover.enabled = Boolean(enabled);
    },
    { reason: 'toggle_failover_enabled', bumpVersion: false },
  );
  return config;
}

/**
 * 计算影响“辅助模型检索结果”的配置指纹。
 * 注意：故意不包含 mainInjectBudget / injectDepth / injectRole，
 * 以支持仅调整主注入预算/深度/角色时复用同轮检索缓存并在本地重拼。
 * @param {Record<string, any>} cfg
 * @returns {string}
 */
export function getRetrievalConfigFingerprint(cfg) {
  const activeProf = getActiveProfile(cfg);
  const payload = JSON.stringify({
    strategy: cfg.strategy,
    provider: activeProf.provider,
    protocol: activeProf.protocol,
    baseUrl: activeProf.baseUrl,
    model: activeProf.model,
    vertexRegion: activeProf.provider === 'vertex_ai' ? activeProf.vertexConfig?.region : '',
    maxOutputTokens: activeProf.maxOutputTokens,
    thinkingBudget: activeProf.thinkingBudget,
    forceJsonMode: activeProf.forceJsonMode,
    auxContextLimit: cfg.advanced?.auxContextLimit ?? cfg.api?.auxContextLimit,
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
