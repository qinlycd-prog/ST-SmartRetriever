// @ts-check
/**
 * ST-SmartRetriever v1.5 渠道预设表与全局默认常量 (constants.js)
 * 覆盖快捷复用、Google 系列（含 Vertex AI Service Account）、国内直连主流、海外官方与聚合及自定义反代。
 */

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_TOTAL_TIMEOUT_MS = 20000;
export const DEFAULT_TIMEOUT_SEC = Math.round(DEFAULT_TOTAL_TIMEOUT_MS / 1000);
export const DEFAULT_AUX_CONTEXT_LIMIT = 128000;
export const DEFAULT_MAX_RETRIES = 2;
export const MIN_RETRY_REMAINING_MS = 3000;
export const RETRY_BACKOFF_MS = Object.freeze([1000, 2000, 3000]);

// 低频防风控故障转移默认常量 (v1.5 §2.4)
export const FAILOVER_MIN_SWITCH_INTERVAL_MS = 1500;
export const FAILOVER_COOLDOWN_MS = 300000; // 5 分钟冷却熔断
export const FAILOVER_MAX_BACKUP_ATTEMPTS = 2; // 单轮最多顺延尝试 2 个备用渠道

// 原生触发模式（实验项）触发词上限常量 (v1.6.1 §2.2)
export const MAX_NATIVE_TRIGGER_KEYS = 8;
export const MAX_NATIVE_TRIGGER_CODEPOINTS = 160;

export const DEFAULT_VERTEX_REGION = 'global';
export const VERTEX_COMMON_MODELS = Object.freeze([
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-1.5-pro',
  'gemini-1.5-flash',
]);

export const DOMAIN_CHANGED_KEY_CLEARED_MESSAGE =
  '检测到自定义渠道 Base URL 域名已变更，为防止密钥泄露，已自动清空当前自定义渠道 API 密钥，请重新填写。';

export const FOLLOW_MAIN_NOT_CONNECTED_MESSAGE =
  '酒馆主 API 当前未建立连接，请先连接主 API 或启用备用故障转移渠道';

// 保留旧常量名以兼容既有引用
export const FOLLOW_MAIN_KEY_UNAVAILABLE_MESSAGE = FOLLOW_MAIN_NOT_CONNECTED_MESSAGE;

/**
 * @typedef {'openai' | 'gemini' | 'claude' | 'vertex' | 'auto'} RetrieverProtocol
 */

/**
 * @typedef {'follow_main' | 'api_key' | 'vertex_service_account'} ChannelAuthMode
 */

/**
 * @typedef {Object} ChannelPresetItem
 * @property {string} id
 * @property {string} group
 * @property {string} shortName
 * @property {string} label
 * @property {RetrieverProtocol} protocol
 * @property {ChannelAuthMode} authMode
 * @property {string} baseUrl
 * @property {boolean} showBaseUrl
 * @property {boolean} isCustom
 * @property {boolean} requiresKey
 * @property {boolean} supportsResponseFormat
 * @property {string} defaultModel
 * @property {string} [defaultRegion]
 */

/** @type {Readonly<Record<string, Readonly<ChannelPresetItem>>>} */
export const CHANNEL_PRESETS = Object.freeze({
  // === 快捷复用 ===
  follow_main: Object.freeze({
    id: 'follow_main',
    group: '快捷复用',
    shortName: '主 API',
    label: '跟随酒馆主 API（同源显式主通道）',
    protocol: 'auto',
    authMode: 'follow_main',
    baseUrl: '',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: false,
    supportsResponseFormat: false,
    defaultModel: '',
  }),

  // === Google 系列 ===
  gemini_aistudio: Object.freeze({
    id: 'gemini_aistudio',
    group: 'Google 系列',
    shortName: 'Google AI Studio',
    label: 'Google AI Studio (Gemini 原生)',
    protocol: 'gemini',
    authMode: 'api_key',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gemini-2.5-flash',
  }),
  vertex_ai: Object.freeze({
    id: 'vertex_ai',
    group: 'Google 系列',
    shortName: 'Vertex AI',
    label: 'Google Vertex AI (Service Account)',
    protocol: 'vertex',
    authMode: 'vertex_service_account',
    baseUrl: '',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: false,
    supportsResponseFormat: true,
    defaultModel: 'gemini-2.5-flash',
    defaultRegion: DEFAULT_VERTEX_REGION,
  }),

  // === 国内直连主流（VPN 波动核心兜底） ===
  deepseek: Object.freeze({
    id: 'deepseek',
    group: '国内直连主流',
    shortName: 'DeepSeek',
    label: 'DeepSeek (深度求索)',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://api.deepseek.com/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'deepseek-chat',
  }),
  siliconflow: Object.freeze({
    id: 'siliconflow',
    group: '国内直连主流',
    shortName: '硅基流动',
    label: '硅基流动 (SiliconFlow)',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://api.siliconflow.cn/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'deepseek-ai/DeepSeek-V3',
  }),
  zhipu: Object.freeze({
    id: 'zhipu',
    group: '国内直连主流',
    shortName: '智谱 GLM',
    label: '智谱清言 (GLM)',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'glm-4-flash',
  }),
  moonshot: Object.freeze({
    id: 'moonshot',
    group: '国内直连主流',
    shortName: 'Moonshot Kimi',
    label: 'Moonshot (Kimi)',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://api.moonshot.cn/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'moonshot-v1-128k',
  }),
  qwen: Object.freeze({
    id: 'qwen',
    group: '国内直连主流',
    shortName: '通义千问',
    label: '通义千问 (Qwen / 阿里云百炼)',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'qwen-plus',
  }),

  // === 海外官方与聚合 ===
  openai: Object.freeze({
    id: 'openai',
    group: '海外官方与聚合',
    shortName: 'OpenAI',
    label: 'OpenAI',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://api.openai.com/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gpt-4o-mini',
  }),
  claude: Object.freeze({
    id: 'claude',
    group: '海外官方与聚合',
    shortName: 'Claude',
    label: 'Anthropic (Claude)',
    protocol: 'claude',
    authMode: 'api_key',
    baseUrl: 'https://api.anthropic.com/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: 'claude-3-5-haiku-latest',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    group: '海外官方与聚合',
    shortName: 'OpenRouter',
    label: 'OpenRouter',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: 'https://openrouter.ai/api/v1',
    showBaseUrl: false,
    isCustom: false,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'google/gemini-2.5-flash',
  }),

  // === 自定义（仅此类显示 Base URL） ===
  custom_openai: Object.freeze({
    id: 'custom_openai',
    group: '自定义',
    shortName: '自定义 OpenAI',
    label: '自定义（兼容 OpenAI）',
    protocol: 'openai',
    authMode: 'api_key',
    baseUrl: '',
    showBaseUrl: true,
    isCustom: true,
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: '',
  }),
  custom_gemini: Object.freeze({
    id: 'custom_gemini',
    group: '自定义',
    shortName: '自定义 Gemini',
    label: '自定义（兼容 Gemini）',
    protocol: 'gemini',
    authMode: 'api_key',
    baseUrl: '',
    showBaseUrl: true,
    isCustom: true,
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gemini-2.5-flash',
  }),
  custom_claude: Object.freeze({
    id: 'custom_claude',
    group: '自定义',
    shortName: '自定义 Claude',
    label: '自定义（兼容 Claude）',
    protocol: 'claude',
    authMode: 'api_key',
    baseUrl: '',
    showBaseUrl: true,
    isCustom: true,
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: 'claude-3-5-haiku-latest',
  }),
});

// 向后兼容别名（v1.3 使用 PROVIDER_PRESETS）
export const PROVIDER_PRESETS = CHANNEL_PRESETS;

/**
 * 判断某个渠道 ID 是否为自定义渠道（仅自定义渠道显示 Base URL 并触发跨域名清 Key 保护）
 * @param {string} providerId
 * @returns {boolean}
 */
export function isCustomChannel(providerId) {
  return Boolean(CHANNEL_PRESETS[providerId]?.isCustom);
}

/**
 * 获取渠道预设（非法 ID 安全回退至 deepseek）
 * @param {string} providerId
 * @returns {Readonly<ChannelPresetItem>}
 */
export function getChannelPreset(providerId) {
  return CHANNEL_PRESETS[providerId] || CHANNEL_PRESETS.deepseek;
}

/**
 * 规范化协议名称（兼容旧版 'anthropic' -> 'claude'）
 * @param {string} rawProtocol
 * @returns {RetrieverProtocol}
 */
export function normalizeProtocolName(rawProtocol) {
  if (rawProtocol === 'anthropic' || rawProtocol === 'claude') return 'claude';
  if (rawProtocol === 'gemini') return 'gemini';
  if (rawProtocol === 'vertex') return 'vertex';
  if (rawProtocol === 'auto') return 'auto';
  return 'openai';
}

/**
 * 将 v1.2 / v1.3 旧版 providerId 映射至 v1.5 规范化渠道 ID
 * @param {string} legacyProvider
 * @param {string} [legacyProtocol]
 * @param {string} [legacyBaseUrl]
 * @returns {string}
 */
export function mapLegacyProviderId(legacyProvider, legacyProtocol = '', legacyBaseUrl = '') {
  if (typeof legacyProvider === 'string' && CHANNEL_PRESETS[legacyProvider]) {
    return legacyProvider;
  }

  /** @type {Record<string, string>} */
  const directAliases = {
    gemini_native: 'gemini_aistudio',
    anthropic: 'claude',
    custom_anthropic: 'custom_claude',
    dashscope: 'qwen',
  };

  if (typeof legacyProvider === 'string' && directAliases[legacyProvider]) {
    return directAliases[legacyProvider];
  }

  return inferProviderKeyFromLegacy(legacyProtocol, legacyBaseUrl);
}

/**
 * 按旧版 (protocol, baseUrl) 自动推断最匹配的 v1.5 渠道 ID
 * @param {string} protocol
 * @param {string} baseUrl
 * @returns {string}
 */
export function inferProviderKeyFromLegacy(protocol, baseUrl) {
  const normProto = normalizeProtocolName(protocol);
  const cleanUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '').toLowerCase() : '';

  if (cleanUrl) {
    for (const [key, preset] of Object.entries(CHANNEL_PRESETS)) {
      if (!preset.baseUrl) continue;
      if (
        preset.baseUrl.replace(/\/+$/, '').toLowerCase() === cleanUrl &&
        preset.protocol === normProto
      ) {
        return key;
      }
    }
  }

  if (normProto === 'auto') return 'follow_main';
  if (normProto === 'vertex') return 'vertex_ai';
  if (normProto === 'gemini') return cleanUrl ? 'custom_gemini' : 'gemini_aistudio';
  if (normProto === 'claude') return cleanUrl ? 'custom_claude' : 'claude';
  return cleanUrl ? 'custom_openai' : 'openai';
}

/**
 * 所有内置预设的规范化默认 Base URL 集合
 */
const BUILTIN_DEFAULT_URLS = new Set(
  Object.values(CHANNEL_PRESETS)
    .map((p) => p.baseUrl.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean),
);

/**
 * 判断某个 URL 是否为空或属于任一内置预设的默认官方地址
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isBlankOrBuiltinPresetUrl(rawUrl) {
  const clean = typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '').toLowerCase() : '';
  if (!clean) return true;
  return BUILTIN_DEFAULT_URLS.has(clean);
}

/**
 * 按分组导出渠道预设列表，供 UI 渲染 <optgroup>
 * @returns {Array<{ group: string; items: Array<{ key: string; preset: Readonly<ChannelPresetItem> }> }>}
 */
export function getGroupedChannelPresets() {
  /** @type {Map<string, Array<{ key: string; preset: Readonly<ChannelPresetItem> }>>} */
  const groups = new Map();
  for (const [key, preset] of Object.entries(CHANNEL_PRESETS)) {
    if (!groups.has(preset.group)) {
      groups.set(preset.group, []);
    }
    groups.get(preset.group)?.push({ key, preset });
  }
  return Array.from(groups.entries()).map(([group, items]) => ({ group, items }));
}

// 向后兼容旧导出名
export const getGroupedProviderPresets = getGroupedChannelPresets;

/**
 * 获取可作为故障转移备用渠道的候选列表（排除当前主渠道）
 * @param {string} [excludeProviderId]
 * @returns {Array<Readonly<ChannelPresetItem>>}
 */
export function getFailoverCandidatePresets(excludeProviderId = '') {
  return Object.values(CHANNEL_PRESETS).filter((p) => p.id !== excludeProviderId);
}
