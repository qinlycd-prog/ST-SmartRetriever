// @ts-check
/**
 * ST-SmartRetriever v1.3 全渠道预设表与全局默认常量 (constants.js)
 * 覆盖快捷复用、海外官方、国内主流、聚合与推理、本地部署及自定义反代共 22 个预设。
 */

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_AUX_CONTEXT_LIMIT = 128000;
export const DEFAULT_TIMEOUT_SEC = 8;
export const DEFAULT_MAX_RETRIES = 2;
export const MIN_RETRY_REMAINING_MS = 3000;
export const RETRY_BACKOFF_MS = Object.freeze([1000, 2000, 3000]);

export const DOMAIN_CHANGED_KEY_CLEARED_MESSAGE =
  '检测到 Base URL 域名已变更，为防止密钥泄露，已自动清空当前 API Key，请重新填写或切换至其他配置槽位。';

export const FOLLOW_MAIN_KEY_UNAVAILABLE_MESSAGE =
  '当前环境无法自动读取主 API 密钥，请切换为独立渠道模式';

/**
 * @typedef {'gemini' | 'openai' | 'anthropic' | 'auto'} RetrieverProtocol
 */

/**
 * @typedef {Object} ProviderPresetItem
 * @property {string} group
 * @property {string} label
 * @property {RetrieverProtocol} protocol
 * @property {string} baseUrl
 * @property {boolean} requiresKey
 * @property {boolean} supportsResponseFormat
 * @property {string} [defaultModel]
 */

/** @type {Readonly<Record<string, Readonly<ProviderPresetItem>>>} */
export const PROVIDER_PRESETS = Object.freeze({
  // === 快捷复用 ===
  follow_main: Object.freeze({
    group: '快捷复用',
    label: '跟随主 API（复用酒馆当前配置）',
    protocol: 'auto',
    baseUrl: '',
    requiresKey: false,
    supportsResponseFormat: false,
    defaultModel: '',
  }),

  // === 海外主流官方 ===
  gemini_native: Object.freeze({
    group: '海外官方',
    label: 'Google AI Studio (Gemini 原生)',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gemini-2.5-flash',
  }),
  gemini_openai: Object.freeze({
    group: '海外官方',
    label: 'Google AI Studio (OpenAI 兼容)',
    protocol: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gemini-2.5-flash',
  }),
  openai: Object.freeze({
    group: '海外官方',
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gpt-4o-mini',
  }),
  anthropic: Object.freeze({
    group: '海外官方',
    label: 'Anthropic (Claude 原生)',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: 'claude-3-5-haiku-latest',
  }),
  xai: Object.freeze({
    group: '海外官方',
    label: 'xAI (Grok)',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'grok-3-mini',
  }),
  mistral: Object.freeze({
    group: '海外官方',
    label: 'Mistral AI',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'mistral-small-latest',
  }),
  groq: Object.freeze({
    group: '海外官方',
    label: 'Groq (超高速推理)',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'llama-3.3-70b-versatile',
  }),

  // === 国内主流大模型 ===
  deepseek: Object.freeze({
    group: '国内主流',
    label: 'DeepSeek (深度求索)',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'deepseek-chat',
  }),
  zhipu: Object.freeze({
    group: '国内主流',
    label: '智谱清言 (GLM)',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'glm-4-flash',
  }),
  moonshot: Object.freeze({
    group: '国内主流',
    label: 'Moonshot (Kimi)',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'moonshot-v1-128k',
  }),
  dashscope: Object.freeze({
    group: '国内主流',
    label: '通义千问 (阿里云百炼 / Qwen)',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'qwen-plus',
  }),
  volcengine: Object.freeze({
    group: '国内主流',
    label: '字节火山方舟 (豆包 / DeepSeek)',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: '',
  }),
  minimax: Object.freeze({
    group: '国内主流',
    label: 'MiniMax (海螺)',
    protocol: 'openai',
    baseUrl: 'https://api.minimax.chat/v1',
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: 'MiniMax-Text-01',
  }),

  // === 聚合与推理 ===
  siliconflow: Object.freeze({
    group: '聚合与推理',
    label: 'SiliconFlow (硅基流动)',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'deepseek-ai/DeepSeek-V3',
  }),
  openrouter: Object.freeze({
    group: '聚合与推理',
    label: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'google/gemini-2.5-flash',
  }),
  together: Object.freeze({
    group: '聚合与推理',
    label: 'Together AI',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: '',
  }),

  // === 本地部署 ===
  ollama: Object.freeze({
    group: '本地部署',
    label: 'Ollama (本地)',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    requiresKey: false,
    supportsResponseFormat: true,
    defaultModel: '',
  }),
  lmstudio: Object.freeze({
    group: '本地部署',
    label: 'LM Studio (本地)',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    requiresKey: false,
    supportsResponseFormat: false,
    defaultModel: '',
  }),

  // === 自定义 ===
  custom_openai: Object.freeze({
    group: '自定义',
    label: '自定义 (OpenAI 兼容 / OneAPI / NewAPI)',
    protocol: 'openai',
    baseUrl: '',
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: '',
  }),
  custom_gemini: Object.freeze({
    group: '自定义',
    label: '自定义 (Gemini 原生反代)',
    protocol: 'gemini',
    baseUrl: '',
    requiresKey: true,
    supportsResponseFormat: true,
    defaultModel: 'gemini-2.5-flash',
  }),
  custom_anthropic: Object.freeze({
    group: '自定义',
    label: '自定义 (Anthropic 原生反代)',
    protocol: 'anthropic',
    baseUrl: '',
    requiresKey: true,
    supportsResponseFormat: false,
    defaultModel: 'claude-3-5-haiku-latest',
  }),
});

/**
 * 所有内置预设的规范化默认 Base URL 集合（去尾部斜杠），
 * 用于判断切换预设/协议时是否可安全自动覆盖 Base URL（避免误删用户手填的反代地址）。
 */
const BUILTIN_DEFAULT_URLS = new Set(
  Object.values(PROVIDER_PRESETS)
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
 * 当用户单独手动切换协议下拉框时，给出对应协议的官方默认 Base URL
 * @param {'openai' | 'gemini' | 'anthropic'} protocol
 * @param {string} [previousUrl]
 * @returns {string}
 */
export function getDefaultBaseUrlForProtocol(protocol, previousUrl = '') {
  const prevClean = typeof previousUrl === 'string' ? previousUrl.trim().replace(/\/+$/, '').toLowerCase() : '';
  // Google AI Studio 同域名内协议互切优化：保留 generativelanguage.googleapis.com 域名，不触发清空 API Key！
  if (prevClean.includes('generativelanguage.googleapis.com')) {
    if (protocol === 'gemini') return PROVIDER_PRESETS.gemini_native.baseUrl;
    if (protocol === 'openai') return PROVIDER_PRESETS.gemini_openai.baseUrl;
  }
  if (protocol === 'gemini') return PROVIDER_PRESETS.gemini_native.baseUrl;
  if (protocol === 'anthropic') return PROVIDER_PRESETS.anthropic.baseUrl;
  return PROVIDER_PRESETS.openai.baseUrl;
}

/**
 * 按旧版 (protocol, baseUrl) 自动推断最匹配的预设 key（用于 v1.2 -> v1.3 平滑迁移）
 * @param {string} protocol
 * @param {string} baseUrl
 * @returns {string}
 */
export function inferProviderKeyFromLegacy(protocol, baseUrl) {
  const cleanUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '').toLowerCase() : '';
  for (const [key, preset] of Object.entries(PROVIDER_PRESETS)) {
    if (!preset.baseUrl) continue;
    if (
      preset.baseUrl.replace(/\/+$/, '').toLowerCase() === cleanUrl &&
      preset.protocol === protocol
    ) {
      return key;
    }
  }
  if (protocol === 'gemini') return cleanUrl ? 'custom_gemini' : 'gemini_native';
  if (protocol === 'anthropic') return cleanUrl ? 'custom_anthropic' : 'anthropic';
  return cleanUrl ? 'custom_openai' : 'openai';
}

/**
 * 按分组导出渠道预设列表，供 UI 渲染 <optgroup>
 * @returns {Array<{ group: string; items: Array<{ key: string; preset: ProviderPresetItem }> }>}
 */
export function getGroupedProviderPresets() {
  /** @type {Map<string, Array<{ key: string; preset: ProviderPresetItem }>>} */
  const groups = new Map();
  for (const [key, preset] of Object.entries(PROVIDER_PRESETS)) {
    if (!groups.has(preset.group)) {
      groups.set(preset.group, []);
    }
    groups.get(preset.group)?.push({ key, preset });
  }
  return Array.from(groups.entries()).map(([group, items]) => ({ group, items }));
}
