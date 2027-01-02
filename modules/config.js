// @ts-check
/**
 * ST-SmartRetriever v1.5.1 配置管理、按渠道状态记忆、版本迁移与凭证安全封装 (config.js)
 *
 * v1.5.1 核心加固：
 * 1. P0-02：精确计算凭证撤销、关闭备用、移除备用渠道与数据源变更事件，通知全部订阅者立即中止在途任务
 * 2. P1-08：迁移旧版同协议多 Profile 时在 migratedLegacyProfiles[] 中完整保留冲突副本（幂等去重、纯读取不覆盖旧配置、提供逐条恢复且显式清除后绝不复活）
 * 3. P1-10：Vertex AI 支持「仅本次会话有效（不写入持久化设置）」纯内存模式，私钥从一开始即隔离于 extension_settings 之外
 * 4. P2-11：getRetrievalConfigFingerprint 纳入不含密钥的 follow_main 实际路由（source + activeModel）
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
export const EXT_TRIGGER_KEY = 'st_smart_retriever_triggers';
export const CONFIG_SCHEMA_VERSION = 6;

export const DEFAULT_SYSTEM_PROMPT_NO_SUMMARY = [
  '你是角色扮演设定检索助手。',
  '请根据【近期对话上下文】与【最新用户输入】，从【候选设定目录】或【候选设定库】（可能是带关键词与预览的紧凑目录，也可能是完整原文）中挑选本轮回复最需要参考的词条短 ID。',
  '严格要求：',
  '1. 只输出合法纯 JSON 对象，不要附加任何解释或代码块标记，格式为：{"top_ids": ["E001", "E002"]}',
  '2. top_ids 只能填写候选列表中真实存在的短 ID，按重要度从高到低排序，宁缺毋滥；无相关词条时返回 {"top_ids": []}。',
  '3. 本模式无需生成摘要字段，只需精准筛选词条短 ID。',
].join('\n');

export const DEFAULT_SYSTEM_PROMPT_WITH_SUMMARY = [
  '你是角色扮演设定检索与局势浓缩助手。',
  '请根据【近期对话上下文】与【最新用户输入】，从【候选设定目录】或【候选设定库】（可能是带关键词与预览的紧凑目录，也可能是完整原文）中挑选本轮回复最需要参考的词条短 ID，并生成一段 200~400 字的客观局势与设定浓缩摘要。',
  '严格要求：',
  '1. 只输出合法纯 JSON 对象，不要附加任何解释或代码块标记，格式为：{"summary": "200~400字客观浓缩", "top_ids": ["E001", "E002"]}',
  '2. top_ids 只能填写候选列表中真实存在的短 ID，按重要度从高到低排序，宁缺毋滥；无相关词条时返回 {"summary": "", "top_ids": []}。',
  '3. summary 必须客观忠于候选设定与对话事实，禁止编造未出现的设定，字数严格不超过 400 字。',
].join('\n');

const LEGACY_BUILTIN_SYSTEM_PROMPTS = new Set([
  DEFAULT_SYSTEM_PROMPT_NO_SUMMARY.trim(),
  DEFAULT_SYSTEM_PROMPT_WITH_SUMMARY.trim(),
  [
    '你是角色扮演设定检索与局势浓缩助手。',
    '请根据【近期对话上下文】与【最新用户输入】，从【候选设定库】中挑选本轮回复最需要参考的词条短 ID，并生成一段 200~400 字的客观局势与设定浓缩摘要。',
    '严格要求：',
    '1. 只输出合法纯 JSON 对象，不要附加任何解释或代码块标记，格式为：{"summary": "200~400字客观浓缩", "top_ids": ["E001", "E002"]}',
    '2. top_ids 只能填写候选列表中真实存在的短 ID，按重要度从高到低排序，宁缺毋滥；无相关词条时返回 {"summary": "", "top_ids": []}。',
    '3. summary 必须客观忠于候选设定与对话事实，禁止编造未出现的设定，字数严格不超过 400 字。',
  ]
    .join('\n')
    .trim(),
]);

export const DEFAULT_SYSTEM_PROMPT = DEFAULT_SYSTEM_PROMPT_NO_SUMMARY;

/**
 * 判断提示词是否属于插件内置默认模板（用于随 enableSummary 开关自动切换而不覆盖用户自定义模板 v1.6.1 §2.3）
 * @param {string} text
 * @returns {boolean}
 */
export function isBuiltinSystemPrompt(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return true;
  }
  return LEGACY_BUILTIN_SYSTEM_PROMPTS.has(text.trim());
}

/**
 * 按摘要开关返回对应的内置默认系统提示词模板
 * @param {boolean} enableSummary
 * @returns {string}
 */
export function getDefaultSystemPromptForSummaryMode(enableSummary) {
  return enableSummary ? DEFAULT_SYSTEM_PROMPT_WITH_SUMMARY : DEFAULT_SYSTEM_PROMPT_NO_SUMMARY;
}

/**
 * 解析当前配置实际生效的系统提示词（自定义模板原样保留，内置模板随 enableSummary 自动切换）
 * @param {Record<string, any>} cfg
 * @returns {string}
 */
export function resolveEffectiveSystemPrompt(cfg) {
  const enableSummary = Boolean(cfg?.retrieval?.enableSummary);
  const raw = typeof cfg?.retrieval?.systemPrompt === 'string' ? cfg.retrieval.systemPrompt : '';
  if (isBuiltinSystemPrompt(raw)) {
    return getDefaultSystemPromptForSummaryMode(enableSummary);
  }
  return raw;
}

/**
 * @typedef {Object} VertexChannelConfig
 * @property {string} serviceAccountJson
 * @property {string} clientEmail
 * @property {string} projectId
 * @property {string} region
 * @property {boolean} validated
 * @property {boolean} sessionOnly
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
 * @typedef {Object} MigratedLegacyProfileItem
 * @property {string} id
 * @property {string} name
 * @property {string} provider
 * @property {string} protocol
 * @property {string} baseUrl
 * @property {string} apiKey
 * @property {string} apiKeyOrigin
 * @property {string} model
 * @property {number} maxOutputTokens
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
 * @typedef {Object} ConfigMutationMeta
 * @property {string} reason
 * @property {number} version
 * @property {string[]} revokedProviders
 * @property {boolean} failoverDisabled
 * @property {string[]} backupProvidersRemoved
 * @property {boolean} dataSourcesChanged
 */

// ==================== Vertex AI 纯内存会话凭证区 (P1-10) ====================
// 当用户开启「仅本次会话有效」时，私钥仅存于此模块私有内存，绝不写入 extension_settings！
let sessionOnlyVertexMemory = {
  serviceAccountJson: '',
  clientEmail: '',
  projectId: '',
  validated: false,
  accountHandle: '',
  savedAt: 0,
};

let vertexCredentialEpoch = 1;

/**
 * 获取当前 Vertex 凭证世代号（用于防止旧 OAuth 换取令牌回写缓存 P0-02）
 * @returns {number}
 */
export function getVertexCredentialEpoch() {
  return vertexCredentialEpoch;
}

/**
 * 递增 Vertex 凭证世代号
 */
export function bumpVertexCredentialEpoch() {
  vertexCredentialEpoch += 1;
}

/**
 * 将 Vertex Service Account JSON 写入纯内存会话区（绝不落盘至 extension_settings P1-10）
 * @param {string} rawJson
 * @param {string} [accountHandle]
 * @returns {{ ok: true; maskedEmail: string; projectId: string } | { ok: false; error: string }}
 */
export function setVertexSessionCredentials(rawJson, accountHandle = '') {
  const check = parseAndValidateVertexServiceAccount(rawJson);
  if (!check.valid) {
    return { ok: false, error: check.error };
  }
  vertexCredentialEpoch += 1;
  sessionOnlyVertexMemory = {
    serviceAccountJson: rawJson.trim(),
    clientEmail: check.clientEmail,
    projectId: check.projectId,
    validated: true,
    accountHandle: String(accountHandle || ''),
    savedAt: Date.now(),
  };
  return { ok: true, maskedEmail: check.maskedEmail, projectId: check.projectId };
}

/**
 * 立即清空纯内存会话区的 Vertex 服务账号凭证（清除凭证、切账户或卸载页面时调用 P1-10）
 */
export function clearVertexSessionCredentials() {
  vertexCredentialEpoch += 1;
  sessionOnlyVertexMemory = {
    serviceAccountJson: '',
    clientEmail: '',
    projectId: '',
    validated: false,
    accountHandle: '',
    savedAt: 0,
  };
}

/**
 * 读取当前生效的 Vertex 配置视图（若开启仅会话模式，从纯内存区合并；若宿主账户已切换，自动清空旧内存凭证 P1-10）
 * @param {Record<string, any>} cfg
 * @param {string} [currentAccountHandle]
 * @returns {VertexChannelConfig}
 */
export function getEffectiveVertexConfig(cfg, currentAccountHandle = '') {
  const stored = cfg?.channelStates?.vertex_ai?.vertexConfig;
  const region =
    typeof stored?.region === 'string' && stored.region.trim()
      ? stored.region.trim()
      : DEFAULT_VERTEX_REGION;
  const sessionOnly = Boolean(stored?.sessionOnly);

  if (sessionOnly) {
    // 切换账户时立即清空纯内存会话凭证
    if (
      currentAccountHandle &&
      sessionOnlyVertexMemory.accountHandle &&
      sessionOnlyVertexMemory.accountHandle !== currentAccountHandle
    ) {
      clearVertexSessionCredentials();
    }
    return {
      serviceAccountJson: sessionOnlyVertexMemory.serviceAccountJson,
      clientEmail: sessionOnlyVertexMemory.clientEmail,
      projectId: sessionOnlyVertexMemory.projectId,
      region,
      validated: Boolean(sessionOnlyVertexMemory.validated && sessionOnlyVertexMemory.serviceAccountJson),
      sessionOnly: true,
    };
  }

  return createVertexConfig(stored);
}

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
  /** @type {any} */
  let parsed = null;
  if (rawJsonStr && typeof rawJsonStr === 'object' && !Array.isArray(rawJsonStr)) {
    parsed = rawJsonStr;
  } else {
    const text = typeof rawJsonStr === 'string' ? rawJsonStr.trim() : '';
    if (!text) {
      return { valid: false, error: '请先粘贴或导入 Google Service Account JSON 内容。' };
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      return { valid: false, error: '服务账号 JSON 格式无效，请确认粘贴了完整的 JSON 对象。' };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: '服务账号 JSON 必须为合法的对象结构。' };
  }

  if (parsed.type && parsed.type !== 'service_account') {
    return { valid: false, error: 'JSON 中的 type 字段不是 "service_account"。' };
  }

  const projectId =
    typeof parsed.project_id === 'string'
      ? parsed.project_id.trim()
      : typeof parsed.projectId === 'string'
        ? parsed.projectId.trim()
        : '';
  const clientEmail =
    typeof parsed.client_email === 'string'
      ? parsed.client_email.trim()
      : typeof parsed.clientEmail === 'string'
        ? parsed.clientEmail.trim()
        : '';
  const privateKey =
    typeof parsed.private_key === 'string'
      ? parsed.private_key.trim()
      : typeof parsed.privateKey === 'string'
        ? parsed.privateKey.trim()
        : '';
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
 * 创建标准化的持久化 Vertex 配置子对象（sessionOnly=true 时强制不持久化任何私钥字段 P1-10）
 * @param {any} [rawVertex]
 * @returns {VertexChannelConfig}
 */
export function createVertexConfig(rawVertex) {
  const src = rawVertex && typeof rawVertex === 'object' ? rawVertex : {};
  const region =
    typeof src.region === 'string' && src.region.trim()
      ? src.region.trim()
      : DEFAULT_VERTEX_REGION;
  const sessionOnly = Boolean(src.sessionOnly);

  if (sessionOnly) {
    return {
      serviceAccountJson: '',
      clientEmail: '',
      projectId: '',
      region,
      validated: false,
      sessionOnly: true,
    };
  }

  let rawJson = '';
  if (typeof src.serviceAccountJson === 'string' && src.serviceAccountJson.trim()) {
    rawJson = src.serviceAccountJson.trim();
  } else if (src.serviceAccountJson && typeof src.serviceAccountJson === 'object') {
    try {
      rawJson = JSON.stringify(src.serviceAccountJson);
    } catch {
      rawJson = '';
    }
  } else if (
    (typeof src.project_id === 'string' || typeof src.projectId === 'string') &&
    (typeof src.client_email === 'string' || typeof src.clientEmail === 'string') &&
    (typeof src.private_key === 'string' || typeof src.privateKey === 'string')
  ) {
    rawJson = JSON.stringify({
      type: 'service_account',
      project_id: (src.project_id || src.projectId || '').trim(),
      client_email: (src.client_email || src.clientEmail || '').trim(),
      private_key: (src.private_key || src.privateKey || '').trim(),
    });
  }
  if (rawJson) {
    const check = parseAndValidateVertexServiceAccount(rawJson);
    if (check.valid) {
      return {
        serviceAccountJson: rawJson,
        clientEmail: check.clientEmail,
        projectId: check.projectId,
        region,
        validated: true,
        sessionOnly: false,
      };
    }
  }

  return {
    serviceAccountJson: '',
    clientEmail: '',
    projectId: '',
    region,
    validated: false,
    sessionOnly: false,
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
 * 规范化单个迁移保留的旧版 Profile 副本 (P1-08)
 * @param {any} rawItem
 * @param {string} mappedProvider
 * @returns {MigratedLegacyProfileItem | null}
 */
function normalizeLegacyProfileCopy(rawItem, mappedProvider) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const preset = getChannelPreset(mappedProvider);
  const baseUrl = preset.isCustom
    ? typeof rawItem.baseUrl === 'string'
      ? rawItem.baseUrl.trim()
      : ''
    : preset.baseUrl;
  const origin = extractNormalizedOrigin(baseUrl);
  let apiKey = typeof rawItem.apiKey === 'string' ? rawItem.apiKey.trim() : '';
  let apiKeyOrigin = typeof rawItem.apiKeyOrigin === 'string' ? rawItem.apiKeyOrigin.trim() : '';
  if (preset.isCustom && apiKey) {
    if (!origin || (apiKeyOrigin && apiKeyOrigin !== origin)) {
      apiKey = '';
    }
    apiKeyOrigin = origin;
  } else {
    apiKeyOrigin = origin;
  }

  const stableId =
    typeof rawItem.id === 'string' && rawItem.id.trim()
      ? rawItem.id.trim()
      : `legacy_${mappedProvider}_${hashStringFNV1a(`${baseUrl}|${rawItem.model || ''}|${rawItem.name || ''}`)}`;

  return {
    id: stableId,
    name: typeof rawItem.name === 'string' && rawItem.name.trim() ? rawItem.name.trim() : stableId,
    provider: mappedProvider,
    protocol: preset.protocol,
    baseUrl,
    apiKey,
    apiKeyOrigin,
    model: typeof rawItem.model === 'string' ? rawItem.model.trim() : '',
    maxOutputTokens: clampInt(rawItem.maxOutputTokens, 128, 65536, DEFAULT_MAX_OUTPUT_TOKENS),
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
 * 规范化单条独立 Markdown 文档元数据 (v1.6.1 §2.1)
 * - 仅对明确属于旧版 schema（0 < rawSchemaVersion < 6）且缺乏新作用域字段的普通文档默认迁移为 global + enabled: true
 * - schema >= 6 中缺省/非法 scope、非布尔 enabled、或 scope==='chat' 缺失 charScopeKey/chatScopeKey 时，
 *   保留记录但强制停用（enabled: false）并标记 needsRebind: true，绝不自动按全局激活或自动认领当前角色/聊天
 *
 * @param {any} raw
 * @param {{ rawSchemaVersion?: number }} [opts]
 * @returns {{
 *   docId: string;
 *   name: string;
 *   version: string;
 *   revision: number;
 *   chunkCount: number;
 *   charCount: number;
 *   updatedAt: string;
 *   enabled: boolean;
 *   scope: 'chat' | 'character' | 'global' | 'invalid';
 *   chatScopeKey: string;
 *   charScopeKey: string;
 *   charScopeKeys: string[];
 *   accountScopeKey: string;
 *   needsRebind: boolean;
 * } | null}
 */
export function normalizeMarkdownDocMeta(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || typeof raw.docId !== 'string' || !raw.docId.trim()) {
    return null;
  }

  const rawSchemaVersion =
    typeof opts.rawSchemaVersion === 'number' && Number.isFinite(opts.rawSchemaVersion)
      ? opts.rawSchemaVersion
      : CONFIG_SCHEMA_VERSION;
  const isLegacySchema = rawSchemaVersion > 0 && rawSchemaVersion < CONFIG_SCHEMA_VERSION;

  const hasRawScope = raw.scope !== undefined && raw.scope !== null && raw.scope !== '';
  const hasRawEnabled = raw.enabled !== undefined && raw.enabled !== null;
  const hasAnyNewScopeField =
    hasRawScope ||
    hasRawEnabled ||
    (typeof raw.chatScopeKey === 'string' && raw.chatScopeKey.trim() !== '') ||
    (typeof raw.charScopeKey === 'string' && raw.charScopeKey.trim() !== '') ||
    (Array.isArray(raw.charScopeKeys) && raw.charScopeKeys.length > 0);

  const rawScopeStr = typeof raw.scope === 'string' ? raw.scope.trim() : '';
  const isValidScopeStr =
    rawScopeStr === 'chat' || rawScopeStr === 'character' || rawScopeStr === 'global';

  let needsRebind = Boolean(raw.needsRebind);
  /** @type {'chat' | 'character' | 'global' | 'invalid'} */
  let scope = 'invalid';
  let enabled = false;

  if (isLegacySchema && !hasAnyNewScopeField) {
    // 明确来自 schema < 6 且不含新字段的旧版普通文档：兼容迁移为 global + enabled: true
    scope = 'global';
    enabled = true;
  } else {
    if (isValidScopeStr) {
      scope = rawScopeStr;
    } else {
      scope = 'invalid';
      needsRebind = true;
    }

    if (typeof raw.enabled === 'boolean') {
      enabled = raw.enabled;
    } else if (isLegacySchema && !hasRawEnabled && isValidScopeStr) {
      enabled = true;
    } else {
      enabled = false;
      needsRebind = true;
    }
  }

  const rawChatKey = typeof raw.chatScopeKey === 'string' ? raw.chatScopeKey.trim() : '';
  const rawCharKey = typeof raw.charScopeKey === 'string' ? raw.charScopeKey.trim() : '';
  /** @type {string[]} */
  const parsedCharKeys = [];
  const seenCharKeys = new Set();
  if (Array.isArray(raw.charScopeKeys)) {
    for (const k of raw.charScopeKeys) {
      const cleanK = typeof k === 'string' ? k.trim() : '';
      if (cleanK && !seenCharKeys.has(cleanK)) {
        seenCharKeys.add(cleanK);
        parsedCharKeys.push(cleanK);
      }
    }
  }
  if (rawCharKey && !seenCharKeys.has(rawCharKey)) {
    seenCharKeys.add(rawCharKey);
    parsedCharKeys.unshift(rawCharKey);
  }
  const accountScopeKey =
    typeof raw.accountScopeKey === 'string' ? raw.accountScopeKey.trim() : '';

  let chatScopeKey = '';
  let charScopeKey = '';
  /** @type {string[]} */
  let charScopeKeys = [];

  if (scope === 'chat') {
    chatScopeKey = rawChatKey;
    charScopeKey = rawCharKey || parsedCharKeys[0] || '';
    charScopeKeys = charScopeKey ? [charScopeKey] : [];
    if (!chatScopeKey || !charScopeKey) {
      needsRebind = true;
    }
  } else if (scope === 'character') {
    charScopeKeys = parsedCharKeys;
    charScopeKey = charScopeKeys[0] || '';
    if (charScopeKeys.length === 0) {
      needsRebind = true;
    }
  } else if (scope === 'invalid') {
    chatScopeKey = rawChatKey;
    charScopeKey = rawCharKey;
    charScopeKeys = parsedCharKeys;
  }

  if (needsRebind) {
    enabled = false;
  }

  const rawRevision = Number(raw.revision);
  const revision = Number.isInteger(rawRevision) && rawRevision >= 1 ? rawRevision : 1;
  const rawChunkCount = Number(raw.chunkCount);
  const chunkCount = Number.isInteger(rawChunkCount) ? rawChunkCount : 0;
  const rawCharCount = Number(raw.charCount);
  const charCount = Number.isFinite(rawCharCount) && rawCharCount >= 0 ? Math.round(rawCharCount) : 0;

  return {
    docId: raw.docId.trim(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.docId.trim(),
    version: typeof raw.version === 'string' ? raw.version : '',
    revision,
    chunkCount,
    charCount,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    enabled,
    scope,
    chatScopeKey,
    charScopeKey,
    charScopeKeys,
    accountScopeKey,
    needsRebind,
  };
}

/**
 * 生成默认配置副本 (v1.6.1)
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
    migratedLegacyProfiles: [],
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
    funnelConfig: {
      enabled: false,
      mode: 'none',
      autoThreshold: 250,
      preFilterTopK: 40,
    },
    memoryConfig: {
      enabled: false,
      defaultScope: 'chat',
      recentWindowFloors: 10,
      memoryBudgetCap: 1500,
      lorebookBudgetCap: 2500,
      maxRecentSummaries: 3,
      maxOnDemandSummaries: 3,
      maxOnDemandEntities: 4,
      liveStateTriggerMode: 'off',
      autoMemoryTriggerMode: 'off',
      beforeSendTimeoutMs: 7000,
      afterReplyDebounceMs: 3500,
      autoSummarizeEveryNTurns: 6,
      autoSummarizeMinChars: 600,
      autoMemoryBatchMaxFloors: 6,
      questMaxMain: 3,
      questMaxSide: 6,
      archiveRecordEveryNTurns: 1,
      customSanitizeRegex: '',
      customLiveStatePrompt: '',
      customSummaryPrompt: '',
      customPromptBlocks: {
        liveState: null,
        summary: null,
        retrieval: null,
      },
      enableFactionCards: false,
      knownSpaceBooks: {},
    },
    dataSources: {
      lorebooks: [],
      globalSelectedWorldbooks: [],
      characterWorldbookBindings: {},
      chatWorldbookBindings: {},
      constantPassthroughBooks: {},
      legacyGlobalMigrated: false,
      nonConstantOnly: true,
      markdownDocsMeta: [],
    },
    retrieval: {
      historyFloors: 3,
      maxEntries: 8,
      mainInjectBudget: 3000,
      injectDepth: 1,
      injectRole: 'system',
      retrievalInputMode: 'index',
      indexPreviewChars: 80,
      injectionMode: 'cache_first',
      enableSummary: false,
      systemPrompt: DEFAULT_SYSTEM_PROMPT_NO_SUMMARY,
    },
    ui: {
      showInlineCard: true,
      showErrorToast: true,
      showLiveStatusToast: true,
      showChatArchiveFab: true,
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
 * 读取指定渠道的独立状态对象（保证返回合法结构；对 vertex_ai 自动合并会话内存模式）
 * @param {Record<string, any>} cfg
 * @param {string} providerId
 * @param {string} [accountHandle]
 * @returns {ChannelStateItem}
 */
export function getChannelState(cfg, providerId, accountHandle = '') {
  const safeId = CHANNEL_PRESETS[providerId] ? providerId : 'deepseek';
  const existing = cfg?.channelStates?.[safeId];
  const baseState = existing ? createChannelState(safeId, existing) : createChannelState(safeId);
  if (safeId === 'vertex_ai') {
    const effVertex = getEffectiveVertexConfig(cfg, accountHandle);
    return {
      ...baseState,
      vertexConfig: effVertex,
      savedAt: effVertex.validated ? baseState.savedAt || sessionOnlyVertexMemory.savedAt : 0,
    };
  }
  return baseState;
}

/**
 * 构建指定渠道的可执行配置视图（用于主请求或备用故障转移渠道请求）
 * @param {Record<string, any>} cfg
 * @param {string} [providerId]
 * @param {string} [accountHandle]
 * @returns {ResolvedChannelProfile}
 */
export function resolveChannelProfile(cfg, providerId, accountHandle = '') {
  const targetId =
    providerId && CHANNEL_PRESETS[providerId]
      ? providerId
      : cfg?.activeProvider && CHANNEL_PRESETS[cfg.activeProvider]
        ? cfg.activeProvider
        : 'deepseek';
  const preset = getChannelPreset(targetId);
  const state = getChannelState(cfg, targetId, accountHandle);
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
 * @param {string} [accountHandle]
 * @returns {ResolvedChannelProfile}
 */
export function getActiveProfile(cfg, accountHandle = '') {
  return resolveChannelProfile(cfg, cfg?.activeProvider, accountHandle);
}

/**
 * 检查某个渠道当前凭证是否已就绪（用于 UI 状态标签与故障转移筛选）
 * 注意：绝不用于阻断 failover.enabled 开关本身！
 * @param {Record<string, any>} cfg
 * @param {string} providerId
 * @param {string} [accountHandle]
 * @returns {{ ready: boolean; label: string }}
 */
export function getChannelReadiness(cfg, providerId, accountHandle = '') {
  const preset = CHANNEL_PRESETS[providerId];
  if (!preset) {
    return { ready: false, label: '未知渠道' };
  }
  const state = getChannelState(cfg, providerId, accountHandle);

  if (providerId === 'follow_main') {
    return { ready: true, label: '酒馆主通道' };
  }
  if (providerId === 'vertex_ai') {
    if (state.vertexConfig?.validated && state.vertexConfig.serviceAccountJson) {
      const modeTag = state.vertexConfig.sessionOnly ? '仅会话' : 'SA 就绪';
      return { ready: true, label: `${modeTag} (${maskClientEmail(state.vertexConfig.clientEmail)})` };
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
 * 统一检查当前配置是否具备可用的辅助模型渠道凭证（主检索、高频实时状态、低频自动整理与局势面板手动更新共用 v2.0.1 §1.2.1）
 * - 严禁仅检查 apiKey 非空：完整支持 vertex_ai（服务账号 JSON / 仅会话内存凭证）、follow_main、各预设渠道及自定义渠道；
 * - 若主渠道未就绪但已开启故障转移且存在已就绪备用渠道，同样视为可用。
 *
 * @param {Record<string, any>} [cfg]
 * @param {any} [ctx]
 * @returns {{ ready: boolean; provider: string; label: string; reason: string }}
 */
export function hasValidAuxiliaryCredentials(cfg, ctx = null) {
  const effectiveCfg = cfg && typeof cfg === 'object' ? cfg : getConfig(() => ctx);
  if (effectiveCfg?.stage1Mock?.enabled) {
    return { ready: true, provider: 'mock', label: '离线演练 Mock', reason: 'ok' };
  }
  const accountHandle =
    typeof ctx?.accountStorage?.handle === 'string' && ctx.accountStorage.handle.trim()
      ? ctx.accountStorage.handle.trim()
      : typeof ctx?.currentUser?.handle === 'string' && ctx.currentUser.handle.trim()
        ? ctx.currentUser.handle.trim()
        : typeof ctx?.userHandle === 'string' && ctx.userHandle.trim()
          ? ctx.userHandle.trim()
          : globalThis.__TAURITAVERN__?.api?.extension?.store
            ? 'tauri-local'
            : '';

  const primaryId =
    effectiveCfg?.activeProvider && CHANNEL_PRESETS[effectiveCfg.activeProvider]
      ? effectiveCfg.activeProvider
      : 'deepseek';
  const primaryCheck = getChannelReadiness(effectiveCfg, primaryId, accountHandle);
  if (primaryCheck.ready) {
    return { ready: true, provider: primaryId, label: primaryCheck.label, reason: 'ok' };
  }

  if (effectiveCfg?.failover?.enabled && Array.isArray(effectiveCfg.failover.backupProviders)) {
    for (const backupId of effectiveCfg.failover.backupProviders) {
      if (typeof backupId !== 'string' || !CHANNEL_PRESETS[backupId]) continue;
      const bCheck = getChannelReadiness(effectiveCfg, backupId, accountHandle);
      if (bCheck.ready) {
        return { ready: true, provider: backupId, label: bCheck.label, reason: 'ok' };
      }
    }
  }

  return {
    ready: false,
    provider: primaryId,
    label: primaryCheck.label || '缺少辅助模型凭证',
    reason: 'missing_auxiliary_credentials',
  };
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
      message: '已绑定酒馆主通道：使用宿主同源显式聊天补全接口并复用当前激活主模型。',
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

/** @type {Set<(cfg: Record<string, any>, meta: ConfigMutationMeta) => void>} */
const configListeners = new Set();

/**
 * 获取当前配置修订版本号
 * @returns {number}
 */
export function getConfigVersion() {
  return configMutationVersion;
}

/**
 * 订阅配置变更（包含精确的撤销、关闭备用与数据源变更元数据 P0-02）
 * @param {(cfg: Record<string, any>, meta: ConfigMutationMeta) => void} listener
 * @returns {() => void}
 */
export function subscribeConfig(listener) {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

/**
 * 规范化并迁移旧配置（兼容 v1.1 / v1.2 单配置 与 v1.3 多 Profile 平滑升级至 v1.5.1）
 * 严格遵循 P1-08：多个同协议旧 Profile 全部保留可恢复副本，重复执行幂等不产生重复项。
 *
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

  // 1. 构建按渠道记忆状态表 channelStates[providerId] 与迁移保留的同协议旧 Profile 副本表
  /** @type {Record<string, any>} */
  const seedChannelMap =
    raw.channelStates && typeof raw.channelStates === 'object'
      ? { ...raw.channelStates }
      : {};

  /** @type {Map<string, MigratedLegacyProfileItem>} */
  const migratedLegacyMap = new Map();
  if (Array.isArray(raw.migratedLegacyProfiles)) {
    for (const item of raw.migratedLegacyProfiles) {
      if (!item || typeof item !== 'object') continue;
      const mappedId = mapLegacyProviderId(item.provider, item.protocol, item.baseUrl);
      const copy = normalizeLegacyProfileCopy(item, mappedId);
      if (copy && !migratedLegacyMap.has(copy.id)) {
        migratedLegacyMap.set(copy.id, copy);
      }
    }
  }

  let activeProvider =
    typeof raw.activeProvider === 'string' && CHANNEL_PRESETS[raw.activeProvider]
      ? raw.activeProvider
      : '';

  let migratedMaxOutputTokens = advRaw.maxOutputTokens;
  let migratedThinkingBudget = advRaw.thinkingBudget;
  let migratedForceJsonMode = advRaw.forceJsonMode;

  // 1A. 若存在 v1.3 profiles[]，迁移至 channelStates，同时保留所有因同 providerId 碰撞被覆盖的独立 Profile 副本 (P1-08)
  if (rawSchemaVersion < 5 && Array.isArray(raw.profiles) && raw.profiles.length > 0) {
    const activeLegacyId = raw.activeProfileId;

    // 按 mappedProvider 分组检查是否存在同协议/同渠道多个 Profile
    /** @type {Map<string, any[]>} */
    const groupedByProvider = new Map();
    for (const prof of raw.profiles) {
      if (!prof || typeof prof !== 'object') continue;
      const mappedId = mapLegacyProviderId(prof.provider, prof.protocol, prof.baseUrl);
      if (!groupedByProvider.has(mappedId)) {
        groupedByProvider.set(mappedId, []);
      }
      groupedByProvider.get(mappedId)?.push(prof);
    }

    for (const [mappedId, profGroup] of groupedByProvider.entries()) {
      // 选出该渠道的主胜出项（优先激活槽位，否则优先含密钥项）
      const sorted = [...profGroup].sort((a, b) => {
        const aAct = a.id === activeLegacyId ? 2 : a.apiKey ? 1 : 0;
        const bAct = b.id === activeLegacyId ? 2 : b.apiKey ? 1 : 0;
        return bAct - aAct;
      });
      const primaryProf = sorted[0];

      if (!seedChannelMap[mappedId] || primaryProf.id === activeLegacyId) {
        seedChannelMap[mappedId] = {
          apiKey: typeof primaryProf.apiKey === 'string' ? primaryProf.apiKey : '',
          apiKeyOrigin: typeof primaryProf.apiKeyOrigin === 'string' ? primaryProf.apiKeyOrigin : '',
          baseUrl: typeof primaryProf.baseUrl === 'string' ? primaryProf.baseUrl : '',
          model: typeof primaryProf.model === 'string' ? primaryProf.model : '',
          savedAt: primaryProf.apiKey ? Date.now() : 0,
          vertexConfig: seedChannelMap[mappedId]?.vertexConfig,
        };
      }

      // 若同一 providerId 下有多个 Profile，全部保留稳定标识副本以供用户逐条恢复（绝不覆盖丢失！）
      if (profGroup.length > 1) {
        for (const prof of profGroup) {
          const copy = normalizeLegacyProfileCopy(prof, mappedId);
          if (copy && !migratedLegacyMap.has(copy.id)) {
            migratedLegacyMap.set(copy.id, copy);
          }
        }
      }

      for (const prof of profGroup) {
        if (prof.id === activeLegacyId) {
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
    }

    if (!activeProvider && raw.profiles.length > 0) {
      const firstValid = raw.profiles.find((/** @type {any} */ p) => p && typeof p === 'object');
      if (firstValid) {
        activeProvider = mapLegacyProviderId(firstValid.provider, firstValid.protocol, firstValid.baseUrl);
      }
    }
  }

  // 1B. 若为 v1.1 / v1.2 旧版单一 api 配置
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

  // 2. 高级参数归一化
  let rawMaxOut = migratedMaxOutputTokens ?? apiRaw.auxOutputReserve;
  if (rawSchemaVersion < 5 && Number(rawMaxOut) >= 65536) {
    rawMaxOut = DEFAULT_MAX_OUTPUT_TOKENS;
  }
  const maxOutputTokens = clampInt(rawMaxOut, 128, 65536, DEFAULT_MAX_OUTPUT_TOKENS);

  let rawTotalTimeoutMs = advRaw.totalTimeoutMs ?? apiRaw.totalTimeoutMs;
  if (rawTotalTimeoutMs === undefined || rawTotalTimeoutMs === null) {
    if (Number.isFinite(Number(apiRaw.timeoutSec)) && Number(apiRaw.timeoutSec) > 0) {
      const legacySec = Number(apiRaw.timeoutSec);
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

  // 3. 故障转移配置归一化（failover.enabled 无条件保留布尔值）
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

  // 4. Embedding / 粗召回漏斗 / 记忆模块预留配置校验 (v1.6 §2.4)
  const embBaseUrl = typeof embRaw.baseUrl === 'string' ? embRaw.baseUrl.trim() : '';
  const embOrigin = extractNormalizedOrigin(embBaseUrl);
  let embKey = typeof embRaw.apiKey === 'string' ? embRaw.apiKey : '';
  let embKeyOrigin = typeof embRaw.apiKeyOrigin === 'string' ? embRaw.apiKeyOrigin : '';
  if (embKey && (!embOrigin || (embKeyOrigin && embKeyOrigin !== embOrigin))) {
    embKey = '';
  }
  embKeyOrigin = embOrigin;

  const funnelRaw = raw.funnelConfig && typeof raw.funnelConfig === 'object' ? raw.funnelConfig : {};
  const memRaw = raw.memoryConfig && typeof raw.memoryConfig === 'object' ? raw.memoryConfig : {};

  // 5. 独立 Markdown 文档元数据迁移与规范化 (v1.6.1 §2.1)
  const normalizedDocsMeta = Array.isArray(dsRaw.markdownDocsMeta)
    ? dsRaw.markdownDocsMeta
        .map((item) => normalizeMarkdownDocMeta(item, { rawSchemaVersion }))
        .filter((item) => item !== null)
    : [];

  // 5B. v1.7.0 外挂世界书分层绑定与按书蓝灯直通无损迁移 (§2.1 & §2.3)
  /**
   * @param {any} list
   * @returns {string[]}
   */
  const normalizeBookList = (list) => {
    if (!Array.isArray(list)) return [];
    /** @type {string[]} */
    const out = [];
    const seen = new Set();
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const clean = item.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  };

  const hasExplicitGlobalField = Array.isArray(dsRaw.globalSelectedWorldbooks);
  const hasExplicitLegacyField = Array.isArray(dsRaw.lorebooks);
  const normalizedLegacyBooks = normalizeBookList(dsRaw.lorebooks);
  const normalizedGlobalRaw = normalizeBookList(dsRaw.globalSelectedWorldbooks);

  /** @type {string[]} */
  let globalSelectedWorldbooks;
  let legacyGlobalMigrated = false;

  if (!hasExplicitGlobalField) {
    // 从 v1.6.5 及更早版本升级：原全局 dataSources.lorebooks 无损保留为通用选择（全局），绝不自动塞给首个打开的角色
    globalSelectedWorldbooks = normalizedLegacyBooks;
    legacyGlobalMigrated =
      typeof dsRaw.legacyGlobalMigrated === 'boolean'
        ? dsRaw.legacyGlobalMigrated && globalSelectedWorldbooks.length > 0
        : globalSelectedWorldbooks.length > 0;
  } else {
    // 若旧调用方直接就地改写了 dsRaw.lorebooks（未同步 globalSelectedWorldbooks），兼容以最新变更值对齐
    if (
      hasExplicitLegacyField &&
      JSON.stringify(normalizedLegacyBooks) !== JSON.stringify(normalizedGlobalRaw)
    ) {
      globalSelectedWorldbooks = normalizedLegacyBooks;
    } else {
      globalSelectedWorldbooks = normalizedGlobalRaw;
    }
    legacyGlobalMigrated = Boolean(dsRaw.legacyGlobalMigrated) && globalSelectedWorldbooks.length > 0;
  }

  /** @type {Record<string, string[]>} */
  const characterWorldbookBindings = {};
  if (
    dsRaw.characterWorldbookBindings &&
    typeof dsRaw.characterWorldbookBindings === 'object' &&
    !Array.isArray(dsRaw.characterWorldbookBindings)
  ) {
    for (const [rawKey, rawBooks] of Object.entries(dsRaw.characterWorldbookBindings)) {
      const cleanKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!cleanKey) continue;
      const books = normalizeBookList(rawBooks);
      if (books.length > 0) {
        characterWorldbookBindings[cleanKey] = books;
      }
    }
  }

  /** @type {Record<string, string[]>} */
  const chatWorldbookBindings = {};
  if (
    dsRaw.chatWorldbookBindings &&
    typeof dsRaw.chatWorldbookBindings === 'object' &&
    !Array.isArray(dsRaw.chatWorldbookBindings)
  ) {
    for (const [rawKey, rawBooks] of Object.entries(dsRaw.chatWorldbookBindings)) {
      const cleanKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!cleanKey) continue;
      const books = normalizeBookList(rawBooks);
      if (books.length > 0) {
        chatWorldbookBindings[cleanKey] = books;
      }
    }
  }

  /** @type {Record<string, boolean>} */
  const constantPassthroughBooks = {};
  if (
    dsRaw.constantPassthroughBooks &&
    typeof dsRaw.constantPassthroughBooks === 'object' &&
    !Array.isArray(dsRaw.constantPassthroughBooks)
  ) {
    for (const [rawBook, rawEnabled] of Object.entries(dsRaw.constantPassthroughBooks)) {
      const cleanBook = typeof rawBook === 'string' ? rawBook.trim() : '';
      if (cleanBook && rawEnabled === true) {
        constantPassthroughBooks[cleanBook] = true;
      }
    }
  }

  // 6. v1.6.1 轻量目录路由、双轨注入模式与可选摘要开关
  const rawInputMode = retRaw.retrievalInputMode ?? raw.retrievalInputMode;
  const retrievalInputMode = rawInputMode === 'full' ? 'full' : 'index';
  const indexPreviewChars = clampInt(
    retRaw.indexPreviewChars ?? raw.indexPreviewChars,
    40,
    160,
    defaults.retrieval.indexPreviewChars,
  );
  const rawInjectionMode = retRaw.injectionMode ?? raw.injectionMode;
  const injectionMode = rawInjectionMode === 'native_trigger' ? 'native_trigger' : 'cache_first';
  const enableSummary = typeof retRaw.enableSummary === 'boolean' ? retRaw.enableSummary : false;
  const rawSystemPrompt = typeof retRaw.systemPrompt === 'string' ? retRaw.systemPrompt.trim() : '';
  const hasLegacyCustomRetrievalPrompt = Boolean(rawSystemPrompt && !isBuiltinSystemPrompt(rawSystemPrompt));

  const sanitizePromptBlocks = (/** @type {any} */ arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const out = [];
    for (let i = 0; i < arr.length && out.length < 30; i += 1) {
      const b = arr[i];
      if (!b || typeof b !== 'object') return null;
      const role = String(b.role || '').trim().toLowerCase();
      if (role !== 'system' && role !== 'user' && role !== 'assistant') return null;
      out.push({
        id: String(b.id || `blk_${i + 1}`).trim().slice(0, 64) || `blk_${i + 1}`,
        name: String(b.name || `段落 #${i + 1}`).trim().slice(0, 80) || `段落 #${i + 1}`,
        role,
        enabled: b.enabled !== false,
        content: typeof b.content === 'string' ? b.content.slice(0, 24000) : '',
        ...(b.isContract ? { isContract: true } : {}),
      });
    }
    return out.length > 0 ? out : null;
  };

  const rawPromptBlocksMap =
    memRaw.customPromptBlocks && typeof memRaw.customPromptBlocks === 'object'
      ? memRaw.customPromptBlocks
      : {};
  let customRetrievalBlocks = sanitizePromptBlocks(rawPromptBlocksMap.retrieval);
  // v2.1.0 R3：若旧版「检索与预算」含自定义 retrieval.systemPrompt 且提示词管理尚未自定义动态检索段，无损迁移为单一事实源
  if (!customRetrievalBlocks && hasLegacyCustomRetrievalPrompt) {
    customRetrievalBlocks = [
      {
        id: 'ret_legacy_system',
        name: '自定义检索提示词（迁移）',
        role: 'system',
        enabled: true,
        content: rawSystemPrompt.slice(0, 24000),
      },
      {
        id: 'ret_payload',
        name: '动态检索上下文载荷',
        role: 'user',
        enabled: true,
        content: '{{cleanMessages}}',
      },
    ];
  }
  // 迁移收口后，retrieval.systemPrompt 始终保持默认占位，避免双份配置互相覆盖
  const systemPrompt = getDefaultSystemPromptForSummaryMode(enableSummary);

  /**
   * R5 防废档护栏：透传保留升级/回滚期间的未知扩展字段（剔除原型链污染键）
   * @param {any} source
   * @param {Set<string>} knownKeys
   * @returns {Record<string, any>}
   */
  const pickUnknownExtras = (source, knownKeys) => {
    /** @type {Record<string, any>} */
    const extras = {};
    if (!source || typeof source !== 'object' || Array.isArray(source)) return extras;
    for (const [k, v] of Object.entries(source)) {
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (knownKeys.has(k)) continue;
      extras[k] = v;
    }
    return extras;
  };

  const knownTopKeys = new Set([
    'schemaVersion',
    'enabled',
    'reuseOnSwipe',
    'strategy',
    'activeProvider',
    'channelStates',
    'migratedLegacyProfiles',
    'advanced',
    'failover',
    'api',
    'embeddingConfig',
    'funnelConfig',
    'memoryConfig',
    'dataSources',
    'retrieval',
    'ui',
    'stage1Mock',
    // 已迁移旧版顶层扁平键不再透传
    'retrievalInputMode',
    'indexPreviewChars',
    'injectionMode',
  ]);
  const knownMemKeys = new Set([
    'enabled',
    'defaultScope',
    'recentWindowFloors',
    'memoryBudgetCap',
    'lorebookBudgetCap',
    'maxRecentSummaries',
    'maxOnDemandSummaries',
    'maxOnDemandEntities',
    'liveStateTriggerMode',
    'autoMemoryTriggerMode',
    'beforeSendTimeoutMs',
    'afterReplyDebounceMs',
    'autoSummarizeEveryNTurns',
    'autoSummarizeMinChars',
    'autoMemoryBatchMaxFloors',
    'autoMemoryBatchSize',
    'questMaxMain',
    'questMaxSide',
    'archiveRecordEveryNTurns',
    'customSanitizeRegex',
    'customLiveStatePrompt',
    'customSummaryPrompt',
    'customPromptBlocks',
    'enableFactionCards',
    'knownSpaceBooks',
  ]);
  const knownRetKeys = new Set([
    'historyFloors',
    'maxEntries',
    'mainInjectBudget',
    'injectDepth',
    'injectRole',
    'retrievalInputMode',
    'indexPreviewChars',
    'injectionMode',
    'enableSummary',
    'systemPrompt',
  ]);

  return {
    ...pickUnknownExtras(raw, knownTopKeys),
    schemaVersion: CONFIG_SCHEMA_VERSION,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    reuseOnSwipe: typeof raw.reuseOnSwipe === 'boolean' ? raw.reuseOnSwipe : defaults.reuseOnSwipe,
    strategy: ['full_context_a', 'fuzzy_search_b', 'vector_hybrid_c'].includes(raw.strategy)
      ? raw.strategy
      : 'full_context_a',
    activeProvider,
    channelStates,
    migratedLegacyProfiles: Array.from(migratedLegacyMap.values()),
    advanced: {
      maxOutputTokens,
      totalTimeoutMs,
      auxContextLimit,
      maxRetries,
      thinkingBudget,
      forceJsonMode,
    },
    failover,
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
    funnelConfig: {
      enabled: Boolean(funnelRaw.enabled),
      mode: ['none', 'bm25', 'embedding', 'hybrid'].includes(funnelRaw.mode)
        ? funnelRaw.mode
        : 'none',
      autoThreshold: clampInt(funnelRaw.autoThreshold, 20, 5000, defaults.funnelConfig.autoThreshold),
      preFilterTopK: clampInt(funnelRaw.preFilterTopK, 5, 200, defaults.funnelConfig.preFilterTopK),
    },
    memoryConfig: {
      ...pickUnknownExtras(memRaw, knownMemKeys),
      enabled: Boolean(memRaw.enabled),
      defaultScope: ['chat', 'character', 'global'].includes(memRaw.defaultScope)
        ? memRaw.defaultScope
        : 'chat',
      recentWindowFloors: clampInt(
        memRaw.recentWindowFloors,
        0,
        100,
        defaults.memoryConfig.recentWindowFloors,
      ),
      memoryBudgetCap: clampInt(
        memRaw.memoryBudgetCap,
        100,
        50000,
        defaults.memoryConfig.memoryBudgetCap,
      ),
      lorebookBudgetCap: clampInt(
        memRaw.lorebookBudgetCap,
        100,
        100000,
        defaults.memoryConfig.lorebookBudgetCap,
      ),
      maxRecentSummaries: clampInt(
        memRaw.maxRecentSummaries,
        0,
        3,
        defaults.memoryConfig.maxRecentSummaries,
      ),
      maxOnDemandSummaries: clampInt(
        memRaw.maxOnDemandSummaries,
        0,
        3,
        defaults.memoryConfig.maxOnDemandSummaries,
      ),
      maxOnDemandEntities: clampInt(
        memRaw.maxOnDemandEntities,
        0,
        4,
        defaults.memoryConfig.maxOnDemandEntities,
      ),
      liveStateTriggerMode: ['off', 'before_send', 'after_reply'].includes(memRaw.liveStateTriggerMode)
        ? memRaw.liveStateTriggerMode
        : defaults.memoryConfig.liveStateTriggerMode,
      autoMemoryTriggerMode: ['off', 'before_send', 'after_reply'].includes(memRaw.autoMemoryTriggerMode)
        ? memRaw.autoMemoryTriggerMode
        : defaults.memoryConfig.autoMemoryTriggerMode,
      beforeSendTimeoutMs: clampInt(
        memRaw.beforeSendTimeoutMs,
        3000,
        15000,
        defaults.memoryConfig.beforeSendTimeoutMs,
      ),
      afterReplyDebounceMs: clampInt(
        memRaw.afterReplyDebounceMs,
        2000,
        15000,
        defaults.memoryConfig.afterReplyDebounceMs,
      ),
      autoSummarizeEveryNTurns: clampInt(
        memRaw.autoSummarizeEveryNTurns,
        3,
        20,
        defaults.memoryConfig.autoSummarizeEveryNTurns,
      ),
      autoSummarizeMinChars: clampInt(
        memRaw.autoSummarizeMinChars,
        100,
        5000,
        defaults.memoryConfig.autoSummarizeMinChars,
      ),
      autoMemoryBatchMaxFloors: clampInt(
        memRaw.autoMemoryBatchMaxFloors ?? memRaw.autoMemoryBatchSize,
        4,
        8,
        defaults.memoryConfig.autoMemoryBatchMaxFloors,
      ),
      questMaxMain: clampInt(
        memRaw.questMaxMain,
        1,
        20,
        defaults.memoryConfig.questMaxMain,
      ),
      questMaxSide: clampInt(
        memRaw.questMaxSide,
        0,
        50,
        defaults.memoryConfig.questMaxSide,
      ),
      archiveRecordEveryNTurns: clampInt(
        memRaw.archiveRecordEveryNTurns,
        0,
        20,
        defaults.memoryConfig.archiveRecordEveryNTurns,
      ),
      customSanitizeRegex:
        typeof memRaw.customSanitizeRegex === 'string'
          ? memRaw.customSanitizeRegex.slice(0, 2000)
          : '',
      customLiveStatePrompt:
        typeof memRaw.customLiveStatePrompt === 'string' && memRaw.customLiveStatePrompt.trim()
          ? memRaw.customLiveStatePrompt.slice(0, 24000)
          : '',
      customSummaryPrompt:
        typeof memRaw.customSummaryPrompt === 'string' && memRaw.customSummaryPrompt.trim()
          ? memRaw.customSummaryPrompt.slice(0, 24000)
          : '',
      customPromptBlocks: {
        liveState: sanitizePromptBlocks(rawPromptBlocksMap.liveState),
        summary: sanitizePromptBlocks(rawPromptBlocksMap.summary),
        retrieval: customRetrievalBlocks,
      },
      enableFactionCards: Boolean(memRaw.enableFactionCards),
      knownSpaceBooks: (() => {
        /** @type {Record<string, string>} */
        const out = {};
        if (memRaw.knownSpaceBooks && typeof memRaw.knownSpaceBooks === 'object' && !Array.isArray(memRaw.knownSpaceBooks)) {
          for (const [bookName, spaceId] of Object.entries(memRaw.knownSpaceBooks)) {
            const cleanBook = typeof bookName === 'string' ? bookName.trim() : '';
            const cleanSpace = typeof spaceId === 'string' ? spaceId.trim() : '';
            if (cleanBook && cleanSpace) {
              out[cleanBook] = cleanSpace;
            }
          }
        }
        return out;
      })(),
    },
    dataSources: {
      lorebooks: [...globalSelectedWorldbooks],
      globalSelectedWorldbooks,
      characterWorldbookBindings,
      chatWorldbookBindings,
      constantPassthroughBooks,
      legacyGlobalMigrated,
      nonConstantOnly: typeof dsRaw.nonConstantOnly === 'boolean' ? dsRaw.nonConstantOnly : true,
      markdownDocsMeta: normalizedDocsMeta,
    },
    retrieval: {
      ...pickUnknownExtras(retRaw, knownRetKeys),
      historyFloors: clampInt(retRaw.historyFloors, 0, 50, defaults.retrieval.historyFloors),
      maxEntries: clampInt(retRaw.maxEntries, 1, 30, defaults.retrieval.maxEntries),
      mainInjectBudget: clampInt(retRaw.mainInjectBudget, 100, 100000, defaults.retrieval.mainInjectBudget),
      injectDepth: clampInt(retRaw.injectDepth, 0, 999, defaults.retrieval.injectDepth),
      injectRole: retRaw.injectRole === 'user' ? 'user' : 'system',
      retrievalInputMode,
      indexPreviewChars,
      injectionMode,
      enableSummary,
      systemPrompt,
    },
    ui: {
      showInlineCard:
        typeof raw?.ui?.showInlineCard === 'boolean' ? raw.ui.showInlineCard : true,
      showErrorToast:
        typeof raw?.ui?.showErrorToast === 'boolean' ? raw.ui.showErrorToast : true,
      showLiveStatusToast:
        typeof raw?.ui?.showLiveStatusToast === 'boolean' ? raw.ui.showLiveStatusToast : true,
      showChatArchiveFab:
        typeof raw?.ui?.showChatArchiveFab === 'boolean' ? raw.ui.showChatArchiveFab : true,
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
 * 从宿主 extensionSettings 读取当前规范化配置视图（P1-08：纯读取不直接覆盖旧版配置落盘）
 * @param {() => any} getContextFn
 * @returns {Record<string, any>}
 */
export function getConfig(getContextFn) {
  const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
  const extSettings = ctx?.extensionSettings;
  if (!extSettings || typeof extSettings !== 'object') {
    return memoryFallbackConfig;
  }
  const raw = extSettings[SETTINGS_KEY];
  const normalized = migrateAndNormalizeConfig(raw);
  // 仅当宿主尚无配置对象时做初始占位；若存在旧版配置（schemaVersion < 5），不在纯读取时覆盖旧数据
  if (!raw || typeof raw !== 'object') {
    extSettings[SETTINGS_KEY] = normalized;
  }
  memoryFallbackConfig = normalized;
  return normalized;
}

/**
 * 计算配置变更前后的撤销/安全影响差异 (P0-02)
 * @param {Record<string, any>} beforeCfg
 * @param {Record<string, any>} afterCfg
 * @returns {{ revokedProviders: string[]; failoverDisabled: boolean; backupProvidersRemoved: string[]; dataSourcesChanged: boolean }}
 */
function computeMutationImpact(beforeCfg, afterCfg) {
  /** @type {string[]} */
  const revokedProviders = [];
  for (const pid of Object.keys(CHANNEL_PRESETS)) {
    const prev = beforeCfg.channelStates?.[pid];
    const next = afterCfg.channelStates?.[pid];
    if (!prev || !next) continue;
    if (pid === 'vertex_ai') {
      const prevJson = prev.vertexConfig?.serviceAccountJson || '';
      const nextJson = next.vertexConfig?.serviceAccountJson || '';
      if (prevJson && prevJson !== nextJson) {
        revokedProviders.push('vertex_ai');
      }
    } else if (pid !== 'follow_main') {
      const prevKey = prev.apiKey || '';
      const nextKey = next.apiKey || '';
      const prevOrigin = extractNormalizedOrigin(prev.baseUrl || '');
      const nextOrigin = extractNormalizedOrigin(next.baseUrl || '');
      if ((prevKey && prevKey !== nextKey) || (isCustomChannel(pid) && prevOrigin && prevOrigin !== nextOrigin)) {
        revokedProviders.push(pid);
      }
    }
  }

  const failoverDisabled = Boolean(beforeCfg.failover?.enabled) && !Boolean(afterCfg.failover?.enabled);
  const nextBackups = new Set(Array.isArray(afterCfg.failover?.backupProviders) ? afterCfg.failover.backupProviders : []);
  const backupProvidersRemoved = (Array.isArray(beforeCfg.failover?.backupProviders) ? beforeCfg.failover.backupProviders : [])
    .filter((/** @type {string} */ pid) => !nextBackups.has(pid));

  const dataSourcesChanged =
    JSON.stringify(beforeCfg.dataSources?.lorebooks || []) !==
      JSON.stringify(afterCfg.dataSources?.lorebooks || []) ||
    JSON.stringify(beforeCfg.dataSources?.globalSelectedWorldbooks || []) !==
      JSON.stringify(afterCfg.dataSources?.globalSelectedWorldbooks || []) ||
    JSON.stringify(beforeCfg.dataSources?.characterWorldbookBindings || {}) !==
      JSON.stringify(afterCfg.dataSources?.characterWorldbookBindings || {}) ||
    JSON.stringify(beforeCfg.dataSources?.constantPassthroughBooks || {}) !==
      JSON.stringify(afterCfg.dataSources?.constantPassthroughBooks || {}) ||
    JSON.stringify(beforeCfg.dataSources?.markdownDocsMeta || []) !==
      JSON.stringify(afterCfg.dataSources?.markdownDocsMeta || []) ||
    Boolean(beforeCfg.dataSources?.nonConstantOnly) !== Boolean(afterCfg.dataSources?.nonConstantOnly);

  return {
    revokedProviders,
    failoverDisabled,
    backupProvidersRemoved,
    dataSourcesChanged,
  };
}

/**
 * 更新配置并立即持久化（调用 saveSettingsDebounced()）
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

  // 双向同步 dataSources.globalSelectedWorldbooks 与兼容镜像 dataSources.lorebooks (v1.7.0 §2.1)
  if (draft.dataSources && typeof draft.dataSources === 'object') {
    const prevGlobalJson = JSON.stringify(current.dataSources?.globalSelectedWorldbooks || []);
    const prevLegacyJson = JSON.stringify(current.dataSources?.lorebooks || []);
    const nextGlobalJson = JSON.stringify(draft.dataSources.globalSelectedWorldbooks || []);
    const nextLegacyJson = JSON.stringify(draft.dataSources.lorebooks || []);
    const globalChanged = nextGlobalJson !== prevGlobalJson;
    const legacyChanged = nextLegacyJson !== prevLegacyJson;
    if (globalChanged && !legacyChanged) {
      draft.dataSources.lorebooks = Array.isArray(draft.dataSources.globalSelectedWorldbooks)
        ? [...draft.dataSources.globalSelectedWorldbooks]
        : [];
    } else if (legacyChanged && !globalChanged) {
      draft.dataSources.globalSelectedWorldbooks = Array.isArray(draft.dataSources.lorebooks)
        ? [...draft.dataSources.lorebooks]
        : [];
    } else if (globalChanged && legacyChanged) {
      draft.dataSources.lorebooks = Array.isArray(draft.dataSources.globalSelectedWorldbooks)
        ? [...draft.dataSources.globalSelectedWorldbooks]
        : [];
    }
  }

  let keyClearedDueToOriginChange = false;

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
        vertexCredentialEpoch += 1;
      } else if (!nextJson) {
        nextState.savedAt = 0;
        if (prevJson) {
          vertexCredentialEpoch += 1;
        }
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
  const impact = computeMutationImpact(current, normalized);

  const ctx = typeof getContextFn === 'function' ? getContextFn() : null;
  if (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
    ctx.extensionSettings[SETTINGS_KEY] = normalized;
    if (typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
    }
  }
  memoryFallbackConfig = normalized;

  const hasSecurityRevocation =
    impact.revokedProviders.length > 0 ||
    impact.failoverDisabled ||
    impact.backupProvidersRemoved.length > 0 ||
    impact.dataSourcesChanged;

  if (options.bumpVersion !== false || hasSecurityRevocation) {
    configMutationVersion += 1;
  }

  const reason = options.reason || 'config_updated';
  /** @type {ConfigMutationMeta} */
  const meta = {
    reason,
    version: configMutationVersion,
    ...impact,
  };

  for (const listener of configListeners) {
    try {
      listener(normalized, meta);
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
 * 清除指定渠道已保存的 API 密钥或 Vertex 服务账号凭证（含纯内存会话凭证与旧版迁移副本去重 P0-02/P1-08/P1-10）
 * @param {() => any} getContextFn
 * @param {string} [targetProviderId]
 * @returns {Record<string, any>}
 */
export function clearSavedApiKey(getContextFn, targetProviderId) {
  const current = getConfig(getContextFn);
  const pid =
    targetProviderId && CHANNEL_PRESETS[targetProviderId]
      ? targetProviderId
      : current.activeProvider;

  if (pid === 'vertex_ai') {
    clearVertexSessionCredentials();
  }

  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      const state = draft.channelStates[pid];
      if (!state) return;
      const clearedKey = state.apiKey;
      const clearedOrigin = extractNormalizedOrigin(state.baseUrl || '');

      state.apiKey = '';
      state.savedAt = 0;
      state.apiKeyOrigin = clearedOrigin;

      if (pid === 'vertex_ai') {
        state.vertexConfig = createVertexConfig({
          region: state.vertexConfig?.region || DEFAULT_VERTEX_REGION,
          sessionOnly: Boolean(state.vertexConfig?.sessionOnly),
        });
      }

      // P1-08：显式清除凭证后，同步抹除迁移保留副本中同一渠道/同源或同密钥项，绝不自动复活已清除密钥
      if (Array.isArray(draft.migratedLegacyProfiles)) {
        for (const legacy of draft.migratedLegacyProfiles) {
          if (!legacy || legacy.provider !== pid) continue;
          const legacyOrigin = extractNormalizedOrigin(legacy.baseUrl || '');
          if (
            (clearedKey && legacy.apiKey === clearedKey) ||
            (isCustomChannel(pid) && clearedOrigin && legacyOrigin === clearedOrigin) ||
            !isCustomChannel(pid)
          ) {
            legacy.apiKey = '';
          }
        }
      }
    },
    { reason: 'api_key_cleared', bumpVersion: true },
  );
  return config;
}

/**
 * 切换 Vertex AI「仅本次会话有效」模式 (P1-10)
 * - 从持久化切到仅会话：同步删除 extension_settings 中的持久化私钥，并可将已有凭证转入纯内存区（绝不落盘）
 * - 从仅会话切到持久化：仅在用户明确保存时持久化，不自动把空值覆盖
 *
 * @param {() => any} getContextFn
 * @param {boolean} sessionOnly
 * @param {string} [accountHandle]
 * @returns {{ config: Record<string, any>; movedFromPersisted: boolean }}
 */
export function setVertexSessionOnlyMode(getContextFn, sessionOnly, accountHandle = '') {
  const current = getConfig(getContextFn);
  const prevVertex = current.channelStates?.vertex_ai?.vertexConfig;
  let movedFromPersisted = false;

  if (sessionOnly) {
    // 若原先有持久化的服务账号 JSON，转入纯内存区并彻底从持久化设置中删除
    if (prevVertex?.serviceAccountJson && !prevVertex.sessionOnly) {
      const moved = setVertexSessionCredentials(prevVertex.serviceAccountJson, accountHandle);
      movedFromPersisted = moved.ok;
    }
  } else {
    // 切回持久化模式时，清空仅会话临时区（需用户显式保存才会写入持久化）
    clearVertexSessionCredentials();
  }

  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      const region = draft.channelStates.vertex_ai.vertexConfig?.region || DEFAULT_VERTEX_REGION;
      draft.channelStates.vertex_ai.vertexConfig = createVertexConfig({
        region,
        sessionOnly: Boolean(sessionOnly),
      });
      draft.channelStates.vertex_ai.savedAt = 0;
    },
    { reason: sessionOnly ? 'vertex_switch_session_only' : 'vertex_switch_persisted', bumpVersion: true },
  );

  return { config, movedFromPersisted };
}

/**
 * 逐条恢复旧版迁移保留的同协议 Profile 副本 (P1-08)
 * @param {() => any} getContextFn
 * @param {string} legacyProfileId
 * @returns {{ ok: boolean; config: Record<string, any>; restored?: MigratedLegacyProfileItem }}
 */
export function restoreMigratedLegacyProfile(getContextFn, legacyProfileId) {
  const current = getConfig(getContextFn);
  const target = (current.migratedLegacyProfiles || []).find(
    (/** @type {MigratedLegacyProfileItem} */ p) => p && p.id === legacyProfileId,
  );
  if (!target || !CHANNEL_PRESETS[target.provider]) {
    return { ok: false, config: current };
  }

  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.activeProvider = target.provider;
      const dest = draft.channelStates[target.provider];
      if (isCustomChannel(target.provider)) {
        dest.baseUrl = target.baseUrl;
        dest.apiKeyOrigin = extractNormalizedOrigin(target.baseUrl);
      }
      dest.apiKey = target.apiKey;
      dest.model = target.model;
      dest.savedAt = target.apiKey ? Date.now() : 0;
      if (target.maxOutputTokens) {
        draft.advanced.maxOutputTokens = target.maxOutputTokens;
      }
    },
    { reason: 'restore_migrated_legacy_profile', bumpVersion: true },
  );

  return { ok: true, config, restored: target };
}

/**
 * 删除单条迁移保留的旧版 Profile 副本 (P1-08)
 * @param {() => any} getContextFn
 * @param {string} legacyProfileId
 * @returns {Record<string, any>}
 */
export function discardMigratedLegacyProfile(getContextFn, legacyProfileId) {
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.migratedLegacyProfiles = (draft.migratedLegacyProfiles || []).filter(
        (/** @type {MigratedLegacyProfileItem} */ p) => p && p.id !== legacyProfileId,
      );
    },
    { reason: 'discard_migrated_legacy_profile', bumpVersion: false },
  );
  return config;
}

/**
 * 无条件切换并持久化故障转移开关 (v1.5 §2.4 & v1.5.1 P0-02)
 * 严禁因主渠道类型或 API Key 为空而拦截开关或将其弹回 false；
 * 关闭备用时立即触发配置版本递增与撤销通知，中止在途备用切换！
 *
 * @param {() => any} getContextFn
 * @param {boolean} enabled
 * @returns {Record<string, any>}
 */
export function setFailoverEnabled(getContextFn, enabled) {
  const nextVal = Boolean(enabled);
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      draft.failover.enabled = nextVal;
    },
    { reason: 'toggle_failover_enabled', bumpVersion: !nextVal },
  );
  return config;
}

/**
 * 构建插件侧角色专属外挂世界书绑定键（遵循 accountScopeKey + charScopeKey 隔离约定，绝不依赖易变角色显示名 v1.7.0 §2.1）
 * @param {string} accountScopeKey
 * @param {string} charScopeKey
 * @returns {string}
 */
export function buildCharacterWorldbookBindingKey(accountScopeKey, charScopeKey) {
  const cleanChar = typeof charScopeKey === 'string' ? charScopeKey.trim() : '';
  if (!cleanChar) return '';
  const cleanAcc =
    typeof accountScopeKey === 'string' && accountScopeKey.trim()
      ? accountScopeKey.trim()
      : 'default-user';
  return `${cleanAcc}::${cleanChar}`;
}

/**
 * 构建插件侧当前聊天专属外挂世界书绑定键 (v2.0.1 §2.1)
 * @param {string} accountScopeKey
 * @param {string} charScopeKey
 * @param {string} chatScopeKey
 * @returns {string}
 */
export function buildChatWorldbookBindingKey(accountScopeKey, charScopeKey, chatScopeKey) {
  const cleanChat = typeof chatScopeKey === 'string' ? chatScopeKey.trim() : '';
  if (!cleanChat) return '';
  const cleanAcc =
    typeof accountScopeKey === 'string' && accountScopeKey.trim()
      ? accountScopeKey.trim()
      : 'default-user';
  const cleanChar = typeof charScopeKey === 'string' && charScopeKey.trim() ? charScopeKey.trim() : '_';
  return `${cleanAcc}::chat::${cleanChar}::${cleanChat}`;
}

/**
 * 计算当前会话/角色下实际生效的插件外挂世界书去重并集（全局通用 + 当前角色专属 v1.7.0 §2.1）
 * - 角色身份无法确认或群聊时，不启用任何角色专属世界书，仅按全局通用列表生效
 * - 每本世界书在 effectiveBooks 中最多出现一次
 *
 * @param {Record<string, any>} cfg
 * @param {{ accountScopeKey?: string; charScopeKey?: string; chatScopeKey?: string; isGroup?: boolean }} [scopeCtx]
 * @returns {{
 *   bindingKey: string;
 *   chatBindingKey: string;
 *   globalBooks: string[];
 *   characterBooks: string[];
 *   chatBooks: string[];
 *   effectiveBooks: string[];
 *   sourcesByBook: Record<string, Array<'global' | 'character' | 'chat'>>;
 * }}
 */
export function resolveEffectiveWorldbooks(cfg, scopeCtx = {}) {
  const rawGlobal = Array.isArray(cfg?.dataSources?.globalSelectedWorldbooks)
    ? cfg.dataSources.globalSelectedWorldbooks
    : Array.isArray(cfg?.dataSources?.lorebooks)
      ? cfg.dataSources.lorebooks
      : [];

  /** @type {string[]} */
  const globalBooks = [];
  const globalSeen = new Set();
  for (const item of rawGlobal) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || globalSeen.has(clean)) continue;
    globalSeen.add(clean);
    globalBooks.push(clean);
  }

  const bindingKey =
    !scopeCtx?.isGroup && scopeCtx?.charScopeKey
      ? buildCharacterWorldbookBindingKey(
          scopeCtx.accountScopeKey || 'default-user',
          scopeCtx.charScopeKey,
        )
      : '';

  const chatBindingKey =
    !scopeCtx?.isGroup && scopeCtx?.chatScopeKey
      ? buildChatWorldbookBindingKey(
          scopeCtx.accountScopeKey || 'default-user',
          scopeCtx.charScopeKey || '',
          scopeCtx.chatScopeKey,
        )
      : '';

  const rawChar =
    bindingKey && Array.isArray(cfg?.dataSources?.characterWorldbookBindings?.[bindingKey])
      ? cfg.dataSources.characterWorldbookBindings[bindingKey]
      : [];

  /** @type {string[]} */
  const characterBooks = [];
  const charSeen = new Set();
  for (const item of rawChar) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || charSeen.has(clean)) continue;
    charSeen.add(clean);
    characterBooks.push(clean);
  }

  const rawChat =
    chatBindingKey && Array.isArray(cfg?.dataSources?.chatWorldbookBindings?.[chatBindingKey])
      ? cfg.dataSources.chatWorldbookBindings[chatBindingKey]
      : [];

  /** @type {string[]} */
  const chatBooks = [];
  const chatSeen = new Set();
  for (const item of rawChat) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || chatSeen.has(clean)) continue;
    chatSeen.add(clean);
    chatBooks.push(clean);
  }

  /** @type {string[]} */
  const effectiveBooks = [];
  /** @type {Record<string, Array<'global' | 'character' | 'chat'>>} */
  const sourcesByBook = {};

  for (const book of characterBooks) {
    if (!sourcesByBook[book]) {
      sourcesByBook[book] = [];
      effectiveBooks.push(book);
    }
    sourcesByBook[book].push('character');
  }
  for (const book of chatBooks) {
    if (!sourcesByBook[book]) {
      sourcesByBook[book] = [];
      effectiveBooks.push(book);
    }
    sourcesByBook[book].push('chat');
  }
  for (const book of globalBooks) {
    if (!sourcesByBook[book]) {
      sourcesByBook[book] = [];
      effectiveBooks.push(book);
    }
    sourcesByBook[book].push('global');
  }

  return {
    bindingKey,
    chatBindingKey,
    globalBooks,
    characterBooks,
    chatBooks,
    effectiveBooks,
    sourcesByBook,
  };
}

/**
 * 判断某本插件外挂世界书是否显式开启了「蓝灯直通」（默认关闭，按书显式开启 v1.7.0 §2.3）
 * @param {Record<string, any>} cfg
 * @param {string} bookName
 * @returns {boolean}
 */
export function isBookConstantPassthroughEnabled(cfg, bookName) {
  const clean = typeof bookName === 'string' ? bookName.trim() : '';
  if (!clean) return false;
  return cfg?.dataSources?.constantPassthroughBooks?.[clean] === true;
}

/**
 * 切换单本外挂世界书的「蓝灯直通」开关并立即落盘 (v1.7.0 §2.3)
 * @param {() => any} getContextFn
 * @param {string} bookName
 * @param {boolean} enabled
 * @returns {Record<string, any>}
 */
export function setBookConstantPassthrough(getContextFn, bookName, enabled) {
  const clean = typeof bookName === 'string' ? bookName.trim() : '';
  if (!clean) return getConfig(getContextFn);
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      if (!draft.dataSources.constantPassthroughBooks || typeof draft.dataSources.constantPassthroughBooks !== 'object') {
        draft.dataSources.constantPassthroughBooks = {};
      }
      if (enabled) {
        draft.dataSources.constantPassthroughBooks[clean] = true;
      } else {
        delete draft.dataSources.constantPassthroughBooks[clean];
      }
    },
    { reason: 'toggle_book_constant_passthrough', bumpVersion: true },
  );
  return config;
}

/**
 * 更新插件侧世界书分层绑定（全局 / 当前角色专属 / 快捷改绑 / 确认保留全局 v1.7.0 §2.1）
 * 严禁修改宿主角色卡或世界书原文件。
 *
 * @param {() => any} getContextFn
 * @param {(
 *   | { mode: 'toggle_global'; book: string; selected: boolean }
 *   | { mode: 'toggle_character'; book: string; bindingKey: string; selected: boolean }
 *   | { mode: 'toggle_characters'; book: string; bindingKeys?: string[]; charScopeKeys?: string[]; accountScopeKey?: string; selected: boolean }
 *   | { mode: 'set_characters_books'; books: string[]; charScopeKeys: string[]; accountScopeKey?: string }
 *   | { mode: 'toggle_chat'; book: string; chatBindingKey: string; selected: boolean }
 *   | { mode: 'move_global_to_character'; book: string; bindingKey: string }
 *   | { mode: 'move_character_to_global'; book: string; bindingKey: string }
 *   | { mode: 'keep_all_legacy_global' }
 * )} action
 * @returns {Record<string, any>}
 */
export function updateWorldbookBinding(getContextFn, action) {
  if (!action || typeof action !== 'object') {
    return getConfig(getContextFn);
  }
  const { config } = mutateConfig(
    getContextFn,
    (draft) => {
      if (!draft.dataSources || typeof draft.dataSources !== 'object') {
        draft.dataSources = createDefaultConfig().dataSources;
      }
      if (!Array.isArray(draft.dataSources.globalSelectedWorldbooks)) {
        draft.dataSources.globalSelectedWorldbooks = [];
      }
      if (
        !draft.dataSources.characterWorldbookBindings ||
        typeof draft.dataSources.characterWorldbookBindings !== 'object'
      ) {
        draft.dataSources.characterWorldbookBindings = {};
      }
      if (
        !draft.dataSources.chatWorldbookBindings ||
        typeof draft.dataSources.chatWorldbookBindings !== 'object'
      ) {
        draft.dataSources.chatWorldbookBindings = {};
      }

      if (action.mode === 'keep_all_legacy_global') {
        draft.dataSources.legacyGlobalMigrated = false;
        return;
      }

      if (action.mode === 'set_characters_books') {
        const acc =
          typeof action.accountScopeKey === 'string' && action.accountScopeKey.trim()
            ? action.accountScopeKey.trim()
            : 'default-user';
        const cleanBooks = Array.from(
          new Set(
            (Array.isArray(action.books) ? action.books : [])
              .map((b) => (typeof b === 'string' ? b.trim() : ''))
              .filter(Boolean),
          ),
        );
        const charKeys = Array.isArray(action.charScopeKeys) ? action.charScopeKeys : [];
        for (const rawChar of charKeys) {
          const bKey = buildCharacterWorldbookBindingKey(acc, rawChar);
          if (!bKey) continue;
          if (cleanBooks.length > 0) {
            draft.dataSources.characterWorldbookBindings[bKey] = [...cleanBooks];
          } else {
            delete draft.dataSources.characterWorldbookBindings[bKey];
          }
        }
        return;
      }

      const book = typeof action.book === 'string' ? action.book.trim() : '';
      if (!book) return;

      if (action.mode === 'toggle_global') {
        const next = draft.dataSources.globalSelectedWorldbooks.filter((/** @type {string} */ b) => b !== book);
        if (action.selected) next.push(book);
        draft.dataSources.globalSelectedWorldbooks = next;
        draft.dataSources.lorebooks = [...next];
        if (next.length === 0) {
          draft.dataSources.legacyGlobalMigrated = false;
        }
        return;
      }

      if (action.mode === 'toggle_chat') {
        const chatKey = typeof action.chatBindingKey === 'string' ? action.chatBindingKey.trim() : '';
        if (!chatKey) return;
        const curChatList = Array.isArray(draft.dataSources.chatWorldbookBindings[chatKey])
          ? draft.dataSources.chatWorldbookBindings[chatKey]
          : [];
        const nextChat = curChatList.filter((/** @type {string} */ b) => b !== book);
        if (action.selected) nextChat.push(book);
        if (nextChat.length > 0) {
          draft.dataSources.chatWorldbookBindings[chatKey] = nextChat;
        } else {
          delete draft.dataSources.chatWorldbookBindings[chatKey];
        }
        return;
      }

      if (action.mode === 'toggle_characters') {
        const acc =
          typeof action.accountScopeKey === 'string' && action.accountScopeKey.trim()
            ? action.accountScopeKey.trim()
            : 'default-user';
        /** @type {string[]} */
        const targetBindingKeys = [];
        if (Array.isArray(action.bindingKeys)) {
          for (const bk of action.bindingKeys) {
            if (typeof bk === 'string' && bk.trim()) targetBindingKeys.push(bk.trim());
          }
        }
        if (Array.isArray(action.charScopeKeys)) {
          for (const ck of action.charScopeKeys) {
            const bk = buildCharacterWorldbookBindingKey(acc, ck);
            if (bk && !targetBindingKeys.includes(bk)) targetBindingKeys.push(bk);
          }
        }
        for (const bk of targetBindingKeys) {
          const curList = Array.isArray(draft.dataSources.characterWorldbookBindings[bk])
            ? draft.dataSources.characterWorldbookBindings[bk]
            : [];
          const nextList = curList.filter((/** @type {string} */ b) => b !== book);
          if (action.selected) nextList.push(book);
          if (nextList.length > 0) {
            draft.dataSources.characterWorldbookBindings[bk] = nextList;
          } else {
            delete draft.dataSources.characterWorldbookBindings[bk];
          }
        }
        return;
      }

      const bindingKey = typeof action.bindingKey === 'string' ? action.bindingKey.trim() : '';
      if (!bindingKey) return;

      const currentCharList = Array.isArray(draft.dataSources.characterWorldbookBindings[bindingKey])
        ? draft.dataSources.characterWorldbookBindings[bindingKey]
        : [];

      if (action.mode === 'toggle_character') {
        const nextChar = currentCharList.filter((/** @type {string} */ b) => b !== book);
        if (action.selected) nextChar.push(book);
        if (nextChar.length > 0) {
          draft.dataSources.characterWorldbookBindings[bindingKey] = nextChar;
        } else {
          delete draft.dataSources.characterWorldbookBindings[bindingKey];
        }
        return;
      }

      if (action.mode === 'move_global_to_character') {
        const nextGlobal = draft.dataSources.globalSelectedWorldbooks.filter(
          (/** @type {string} */ b) => b !== book,
        );
        draft.dataSources.globalSelectedWorldbooks = nextGlobal;
        draft.dataSources.lorebooks = [...nextGlobal];
        const nextChar = currentCharList.includes(book) ? [...currentCharList] : [...currentCharList, book];
        draft.dataSources.characterWorldbookBindings[bindingKey] = nextChar;
        if (nextGlobal.length === 0) {
          draft.dataSources.legacyGlobalMigrated = false;
        }
        return;
      }

      if (action.mode === 'move_character_to_global') {
        const nextChar = currentCharList.filter((/** @type {string} */ b) => b !== book);
        if (nextChar.length > 0) {
          draft.dataSources.characterWorldbookBindings[bindingKey] = nextChar;
        } else {
          delete draft.dataSources.characterWorldbookBindings[bindingKey];
        }
        if (!draft.dataSources.globalSelectedWorldbooks.includes(book)) {
          draft.dataSources.globalSelectedWorldbooks = [...draft.dataSources.globalSelectedWorldbooks, book];
          draft.dataSources.lorebooks = [...draft.dataSources.globalSelectedWorldbooks];
        }
      }
    },
    { reason: `worldbook_binding_${action.mode}`, bumpVersion: true },
  );
  return config;
}

/**
 * 计算影响“辅助模型检索结果”的配置指纹（不含任何密钥 P2-11 / v1.6.1 §2.3 & §2.5 / v1.7.0 §2.1–§2.3）。
 * 注意：故意不包含 mainInjectBudget / injectDepth / injectRole / injectionMode，
 * 以支持仅调整主注入预算/深度/角色或切换注入模式时复用同轮检索缓存并在本地重拼。
 *
 * @param {Record<string, any>} cfg
 * @param {{
 *   followMainSource?: string;
 *   followMainModel?: string;
 *   followMainRouteSig?: string;
 *   effectiveWorldbooks?: ReadonlyArray<string>;
 *   passthroughBooks?: ReadonlyArray<string>;
 *   yieldedDualBoundBooks?: ReadonlyArray<string>;
 * }} [runtimeRoute]
 * @returns {string}
 */
export function getRetrievalConfigFingerprint(cfg, runtimeRoute = {}) {
  const activeProf = getActiveProfile(cfg);
  const effectiveBooks = Array.isArray(runtimeRoute.effectiveWorldbooks)
    ? [...runtimeRoute.effectiveWorldbooks]
    : cfg.dataSources?.globalSelectedWorldbooks || cfg.dataSources?.lorebooks || [];
  const passthroughBooks = Array.isArray(runtimeRoute.passthroughBooks)
    ? [...runtimeRoute.passthroughBooks].sort()
    : effectiveBooks
        .filter((/** @type {string} */ b) => isBookConstantPassthroughEnabled(cfg, b))
        .sort();
  const yieldedDualBoundBooks = Array.isArray(runtimeRoute.yieldedDualBoundBooks)
    ? [...runtimeRoute.yieldedDualBoundBooks].sort()
    : [];

  const payload = JSON.stringify({
    strategy: cfg.strategy,
    provider: activeProf.provider,
    protocol: activeProf.protocol,
    baseUrl: activeProf.baseUrl,
    model:
      activeProf.provider === 'follow_main'
        ? runtimeRoute.followMainRouteSig ||
          `${runtimeRoute.followMainSource || ''}::${runtimeRoute.followMainModel || ''}`
        : activeProf.model,
    vertexRegion: activeProf.provider === 'vertex_ai' ? activeProf.vertexConfig?.region : '',
    maxOutputTokens: activeProf.maxOutputTokens,
    thinkingBudget: activeProf.thinkingBudget,
    forceJsonMode: activeProf.forceJsonMode,
    auxContextLimit: cfg.advanced?.auxContextLimit ?? cfg.api?.auxContextLimit,
    historyFloors: cfg.retrieval?.historyFloors,
    maxEntries: cfg.retrieval?.maxEntries,
    retrievalInputMode: cfg.retrieval?.retrievalInputMode ?? 'index',
    indexPreviewChars: cfg.retrieval?.indexPreviewChars ?? 80,
    enableSummary: Boolean(cfg.retrieval?.enableSummary),
    systemPrompt: resolveEffectiveSystemPrompt(cfg),
    customRetrievalPromptBlocks: cfg.memoryConfig?.customPromptBlocks?.retrieval || null,
    nonConstantOnly: Boolean(cfg.dataSources?.nonConstantOnly),
    lorebooks: effectiveBooks,
    passthroughBooks,
    yieldedDualBoundBooks,
    memoryEnabled: Boolean(cfg.memoryConfig?.enabled),
    memoryRecentWindowFloors: Number(cfg.memoryConfig?.recentWindowFloors ?? 10),
    memoryMaxRecent: Number(cfg.memoryConfig?.maxRecentSummaries ?? 3),
    memoryMaxOnDemand: Number(cfg.memoryConfig?.maxOnDemandSummaries ?? 3),
    memoryMaxEntities: Number(cfg.memoryConfig?.maxOnDemandEntities ?? 4),
    memoryEnableFactionCards: Boolean(cfg.memoryConfig?.enableFactionCards),
    memorySpaceSig: typeof runtimeRoute.memorySpaceSig === 'string' ? runtimeRoute.memorySpaceSig : '',
    mockEnabled: Boolean(cfg.stage1Mock?.enabled),
    mockScenario: cfg.stage1Mock?.enabled ? cfg.stage1Mock?.scenario : 'off',
  });
  return hashStringFNV1a(payload);
}

/**
 * 登记已知的专属前尘记忆世界书名称映射（用于普通外挂书 UI 与 dataSources 候选加载双处同步排除，v2.0 Batch 1A §2.1）
 * 绝不把专属记忆书加入全局或角色普通外挂列表。
 *
 * @param {() => any} getContextFn
 * @param {string} bookName
 * @param {string} spaceId
 * @returns {Record<string, any>}
 */
export function registerKnownMemorySpaceBook(getContextFn, bookName, spaceId) {
  const cleanBook = typeof bookName === 'string' ? bookName.trim() : '';
  const cleanSpace = typeof spaceId === 'string' ? spaceId.trim() : '';
  if (!cleanBook || !cleanSpace) {
    return getConfig(getContextFn);
  }
  return mutateConfig(
    getContextFn,
    (draft) => {
      if (!draft.memoryConfig || typeof draft.memoryConfig !== 'object') {
        draft.memoryConfig = createDefaultConfig().memoryConfig;
      }
      if (!draft.memoryConfig.knownSpaceBooks || typeof draft.memoryConfig.knownSpaceBooks !== 'object') {
        draft.memoryConfig.knownSpaceBooks = {};
      }
      draft.memoryConfig.knownSpaceBooks[cleanBook] = cleanSpace;
      // 同步确保该专属记忆书不会残留于普通外挂列表或蓝灯直通映射中
      if (Array.isArray(draft.dataSources?.globalSelectedWorldbooks)) {
        draft.dataSources.globalSelectedWorldbooks =
          draft.dataSources.globalSelectedWorldbooks.filter((/** @type {string} */ b) => b !== cleanBook);
      }
      if (Array.isArray(draft.dataSources?.lorebooks)) {
        draft.dataSources.lorebooks = draft.dataSources.lorebooks.filter(
          (/** @type {string} */ b) => b !== cleanBook,
        );
      }
      if (
        draft.dataSources?.characterWorldbookBindings &&
        typeof draft.dataSources.characterWorldbookBindings === 'object'
      ) {
        for (const [k, arr] of Object.entries(draft.dataSources.characterWorldbookBindings)) {
          if (Array.isArray(arr) && arr.includes(cleanBook)) {
            draft.dataSources.characterWorldbookBindings[k] = arr.filter((b) => b !== cleanBook);
          }
        }
      }
      if (draft.dataSources?.constantPassthroughBooks?.[cleanBook]) {
        delete draft.dataSources.constantPassthroughBooks[cleanBook];
      }
    },
    { bumpVersion: false, reason: 'register_memory_space_book' },
  );
}
