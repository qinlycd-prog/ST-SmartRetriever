// @ts-check
/**
 * ST-SmartRetriever v1.5 辅助模型 API 客户端与低频防风控跨渠道调度器 (apiClient.js)
 *
 * 核心能力：
 * 1. 五协议执行引擎：
 *    - follow_main（透传酒馆内置 generateQuietPrompt 或 /api/backends/chat-completions/generate，绝不前端读密钥直连）
 *    - vertex_ai（Google Vertex AI Service Account JWT RS256 鉴权，region 默认 global）
 *    - gemini（Google AI Studio / 自定义 Gemini 原生，显式 responseMimeType: "application/json" + maxOutputTokens）
 *    - claude（Anthropic Claude 原生 Messages API）
 *    - openai（DeepSeek / 硅基流动 / 智谱 / Kimi / 通义千问 / OpenAI / OpenRouter / 自定义 OpenAI）
 * 2. 模型列表自动拉取（按 {protocol}::{baseUrl} 缓存，支持手动刷新与无锁定手填回退）
 * 3. 低频防风控跨渠道故障转移（VPN 波动/网络断开/超时/503/429/502/504 触发，最小切换间隔 1500ms，失败冷却 5 分钟，单轮最多顺延 2 个备用渠道）
 * 4. 宽容 JSON 提取与全字段脱敏诊断（finishReason / rawPreview 120字 / provider / model / attemptInfo / httpStatus / elapsedMs）
 */

import {
  CHANNEL_PRESETS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEFAULT_VERTEX_REGION,
  FAILOVER_COOLDOWN_MS,
  FAILOVER_MIN_SWITCH_INTERVAL_MS,
  FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
  MIN_RETRY_REMAINING_MS,
  RETRY_BACKOFF_MS,
  VERTEX_COMMON_MODELS,
  isCustomChannel,
  normalizeProtocolName,
} from './constants.js';
import {
  extractNormalizedOrigin,
  getActiveProfile,
  parseAndValidateVertexServiceAccount,
  resolveChannelProfile,
} from './config.js';
import { abortableDelay } from './dataSources.js';
import {
  buildFailoverExecutionPlan,
  isFailoverTriggerError,
  markChannelCooldown,
} from './failover.js';
import {
  beginFollowMainQuietCall,
  endFollowMainQuietCall,
  getHostContext,
  resolveFollowMainConnection,
} from './hostAdapter.js';
import {
  buildSanitizedRawPreview,
  extractJsonPayload,
  extractTextAndFinishReason,
} from './parser.js';

// 保持对旧导出的向后兼容别名
export { extractJsonPayload as parseJsonFromModelText };

/**
 * @typedef {Object} RequestDiagnostics
 * @property {string | null} finishReason
 * @property {string} rawPreview
 * @property {string} provider
 * @property {string} model
 * @property {string} attemptInfo
 * @property {number | null} httpStatus
 * @property {number} elapsedMs
 */

/** @type {Map<string, string[]>} */
const modelsSessionCache = new Map();

/**
 * Vertex AI 内存 OAuth2 Access Token 缓存（严禁落盘、严禁入日志）
 * @type {Map<string, { accessToken: string; expiresAtMs: number }>}
 */
const vertexAccessTokenCache = new Map();

/**
 * 清空模型列表会话缓存
 */
export function clearModelsSessionCache() {
  modelsSessionCache.clear();
}

/**
 * 清空 Vertex AI 内存 OAuth2 Token 缓存（在清除或更换 Service Account JSON 时调用）
 */
export function clearVertexTokenCache() {
  vertexAccessTokenCache.clear();
}

/**
 * 规范化 Base URL（去首尾空白与尾部斜杠）
 * @param {string} rawBaseUrl
 * @returns {string}
 */
function normalizeBaseUrlKey(rawBaseUrl) {
  return String(rawBaseUrl || '').trim().replace(/\/+$/, '');
}

/**
 * 规范化构造各协议生成请求端点 URL
 * @param {'openai' | 'gemini' | 'claude'} protocol
 * @param {string} rawBaseUrl
 * @param {string} rawModel
 * @returns {string}
 */
export function resolveProtocolEndpointUrl(protocol, rawBaseUrl, rawModel) {
  const cleanBase = normalizeBaseUrlKey(rawBaseUrl);

  if (protocol === 'gemini') {
    const cleanModel = String(rawModel).trim().replace(/^models\//i, '');
    if (/:generateContent$/i.test(cleanBase)) {
      return cleanBase;
    }
    if (/\/models$/i.test(cleanBase)) {
      return `${cleanBase}/${encodeURIComponent(cleanModel)}:generateContent`;
    }
    if (/\/v1(beta|alpha)?$/i.test(cleanBase)) {
      return `${cleanBase}/models/${encodeURIComponent(cleanModel)}:generateContent`;
    }
    return `${cleanBase}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
  }

  if (protocol === 'claude') {
    if (/\/messages$/i.test(cleanBase)) {
      return cleanBase;
    }
    try {
      const parsed = new URL(cleanBase);
      if (!parsed.pathname || parsed.pathname === '/') {
        return `${cleanBase}/v1/messages`;
      }
    } catch {
      // fallback below
    }
    return `${cleanBase}/messages`;
  }

  // OpenAI Compatible API
  if (/\/chat\/completions$/i.test(cleanBase)) {
    return cleanBase;
  }
  try {
    const parsed = new URL(cleanBase);
    if (!parsed.pathname || parsed.pathname === '/') {
      return `${cleanBase}/v1/chat/completions`;
    }
  } catch {
    // fallback below
  }
  return `${cleanBase}/chat/completions`;
}

/**
 * 规范化构造各协议 /models 列表拉取端点 URL (v1.5 §2.5)
 * @param {'openai' | 'gemini' | 'claude'} protocol
 * @param {string} rawBaseUrl
 * @returns {string}
 */
export function resolveModelsEndpointUrl(protocol, rawBaseUrl) {
  let cleanBase = normalizeBaseUrlKey(rawBaseUrl)
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/messages$/i, '');

  if (protocol === 'gemini') {
    if (/\/models$/i.test(cleanBase)) {
      return cleanBase;
    }
    if (/\/v1(beta|alpha)?$/i.test(cleanBase)) {
      return `${cleanBase}/models`;
    }
    return `${cleanBase}/v1beta/models`;
  }

  if (/\/models$/i.test(cleanBase)) {
    return cleanBase;
  }
  try {
    const parsed = new URL(cleanBase);
    if (!parsed.pathname || parsed.pathname === '/') {
      return `${cleanBase}/v1/models`;
    }
  } catch {
    // fallback below
  }
  return `${cleanBase}/models`;
}

/**
 * 构造 Google Vertex AI Gemini 生成端点 URL（region 默认 global）
 * @param {string} projectId
 * @param {string} region
 * @param {string} rawModel
 * @returns {string}
 */
export function resolveVertexEndpointUrl(projectId, region, rawModel) {
  const safeRegion = String(region || DEFAULT_VERTEX_REGION).trim() || DEFAULT_VERTEX_REGION;
  const cleanModel = String(rawModel || 'gemini-2.5-flash').trim().replace(/^models\//i, '');
  const host =
    safeRegion === 'global'
      ? 'https://aiplatform.googleapis.com'
      : `https://${encodeURIComponent(safeRegion)}-aiplatform.googleapis.com`;
  return `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(safeRegion)}/publishers/google/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

/**
 * 创建与父级 AbortSignal 及 deadlineMs 绑定的独立请求控制器
 * @param {AbortSignal} [parentSignal]
 * @param {number} [deadlineMs]
 * @returns {{ controller: AbortController; cleanup: () => void; didTimeout: () => boolean }}
 */
function createLinkedAbortController(parentSignal, deadlineMs) {
  const controller = new AbortController();
  let timedOut = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason || new DOMException('Cancelled', 'AbortError'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (typeof deadlineMs === 'number' && Number.isFinite(deadlineMs)) {
    const remainingMs = Math.max(0, deadlineMs - performance.now());
    if (remainingMs <= 0) {
      timedOut = true;
      controller.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
    } else {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
      }, remainingMs);
    }
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  };

  return {
    controller,
    cleanup,
    didTimeout: () => timedOut,
  };
}

/**
 * 校验普通 API Key 渠道的端点与凭证域名一致性
 * @param {import('./config.js').ResolvedChannelProfile} profile
 * @param {{ requireModel?: boolean }} [opts]
 * @returns {{ valid: true; origin: string; apiKey: string; requiresKey: boolean } | { valid: false; reason: string }}
 */
function verifyChannelEndpointAndKey(profile, opts = {}) {
  const baseUrl = typeof profile?.baseUrl === 'string' ? profile.baseUrl.trim() : '';
  const origin = extractNormalizedOrigin(baseUrl);
  if (!origin) {
    return { valid: false, reason: 'invalid_base_url' };
  }

  const preset = CHANNEL_PRESETS[profile.provider];
  const requiresKey = preset ? Boolean(preset.requiresKey) : true;
  const apiKey = typeof profile?.apiKey === 'string' ? profile.apiKey.trim() : '';
  const keyOrigin = typeof profile?.apiKeyOrigin === 'string' ? profile.apiKeyOrigin.trim() : '';

  if (isCustomChannel(profile.provider) && apiKey && keyOrigin && keyOrigin !== origin) {
    return { valid: false, reason: 'key_origin_mismatch' };
  }
  if (requiresKey && !apiKey) {
    return { valid: false, reason: 'missing_api_key' };
  }
  if (opts.requireModel !== false && (!profile?.model || !String(profile.model).trim())) {
    return { valid: false, reason: 'missing_model' };
  }
  return { valid: true, origin, apiKey, requiresKey };
}

/**
 * 分类 HTTP 状态码为脱敏错误类别
 * @param {number} status
 * @returns {string}
 */
function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return 'http_auth_error';
  if (status === 429) return 'http_429';
  if (status === 502) return 'http_502';
  if (status === 503) return 'http_503';
  if (status === 504) return 'http_504';
  if (status === 408) return 'timeout';
  if (status >= 400 && status < 500) return `http_${status}`;
  if (status >= 500) return 'http_5xx';
  return 'http_error';
}

/**
 * 判断失败是否属于单渠道内可退避重试的瞬态错误
 * @param {string} reason
 * @param {number | null | undefined} httpStatus
 * @returns {boolean}
 */
function isRetryableTransientError(reason, httpStatus) {
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
    return false;
  }
  if (
    httpStatus === 503 ||
    httpStatus === 429 ||
    httpStatus === 502 ||
    httpStatus === 504 ||
    httpStatus === 408
  ) {
    return true;
  }
  return (
    reason === 'http_503' ||
    reason === 'http_429' ||
    reason === 'http_502' ||
    reason === 'http_504' ||
    reason === 'http_5xx' ||
    reason === 'network_error' ||
    reason === 'attempt_timeout'
  );
}

// ==================== Vertex AI Service Account JWT RS256 鉴权 ====================

/**
 * Base64URL 编码辅助
 * @param {Uint8Array | string} input
 * @returns {string}
 */
function base64UrlEncode(input) {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 将 PEM PKCS#8 私钥文本转为 ArrayBuffer（纯 WebCrypto 标准，严禁输出私钥内容）
 * @param {string} pem
 * @returns {Uint8Array}
 */
function pemToDerBytes(pem) {
  const cleaned = pem
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '')
    .replace(/-----END [A-Z ]*PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const bin = atob(cleaned);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      arr[i] = bin.charCodeAt(i);
    }
    return arr;
  }
  return new Uint8Array(Buffer.from(cleaned, 'base64'));
}

/**
 * 使用 Service Account JSON 生成短期 RS256 JWT 并换取 Google Cloud OAuth2 Access Token
 * @param {string} serviceAccountJson
 * @param {AbortSignal} signal
 * @returns {Promise<(
 *   | { ok: true; accessToken: string; projectId: string }
 *   | { ok: false; reason: string; httpStatus: number | null; rawPreview: string; userMessage?: string }
 * )>}
 */
async function obtainVertexAccessToken(serviceAccountJson, signal) {
  const parsed = parseAndValidateVertexServiceAccount(serviceAccountJson);
  if (!parsed.valid) {
    return {
      ok: false,
      reason: 'vertex_sa_invalid',
      httpStatus: null,
      rawPreview: '',
      userMessage: parsed.error,
    };
  }

  const cacheKey = `${parsed.projectId}::${parsed.clientEmail}`;
  const cached = vertexAccessTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - Date.now() > 120000) {
    return { ok: true, accessToken: cached.accessToken, projectId: parsed.projectId };
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return {
      ok: false,
      reason: 'vertex_webcrypto_unavailable',
      httpStatus: null,
      rawPreview: '',
      userMessage: '当前运行环境不支持 WebCrypto RS256 签名，无法直连 Vertex AI Service Account。',
    };
  }

  try {
    const der = pemToDerBytes(parsed.privateKey);
    const cryptoKey = await subtle.importKey(
      'pkcs8',
      der,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payloadB64 = base64UrlEncode(
      JSON.stringify({
        iss: parsed.clientEmail,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: parsed.tokenUri,
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    );
    const signingInput = `${headerB64}.${payloadB64}`;
    const signatureBuf = await subtle.sign(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      new TextEncoder().encode(signingInput),
    );
    const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(signatureBuf))}`;

    const tokenRes = await fetch(parsed.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(jwt)}`,
      signal,
    });

    const tokenRawText = await tokenRes.text();
    if (!tokenRes.ok) {
      return {
        ok: false,
        reason: classifyHttpStatus(tokenRes.status),
        httpStatus: tokenRes.status,
        rawPreview: buildSanitizedRawPreview(tokenRawText),
        userMessage: `Vertex AI OAuth 换取令牌失败 (HTTP ${tokenRes.status})，请检查服务账号权限或网络环境。`,
      };
    }

    let tokenBody = null;
    try {
      tokenBody = JSON.parse(tokenRawText);
    } catch {
      return {
        ok: false,
        reason: 'invalid_http_json',
        httpStatus: tokenRes.status,
        rawPreview: buildSanitizedRawPreview(tokenRawText),
      };
    }

    const accessToken = typeof tokenBody?.access_token === 'string' ? tokenBody.access_token.trim() : '';
    if (!accessToken) {
      return {
        ok: false,
        reason: 'vertex_token_missing',
        httpStatus: tokenRes.status,
        rawPreview: buildSanitizedRawPreview(tokenRawText),
      };
    }

    const expiresInSec = Math.max(300, Number(tokenBody?.expires_in) || 3600);
    vertexAccessTokenCache.set(cacheKey, {
      accessToken,
      expiresAtMs: Date.now() + expiresInSec * 1000,
    });

    return { ok: true, accessToken, projectId: parsed.projectId };
  } catch (err) {
    if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
      return { ok: false, reason: 'aborted', httpStatus: null, rawPreview: '' };
    }
    return {
      ok: false,
      reason: 'vertex_token_network_error',
      httpStatus: null,
      rawPreview: '',
      userMessage: 'Vertex AI 令牌换取遇到网络或跨域错误（若处于纯浏览器环境建议改用「跟随酒馆主 API」或启用国内直连备用渠道）。',
    };
  }
}

// ==================== 模型列表自动拉取 (v1.5 §2.5) ====================

/**
 * 解析并去重排序各协议返回的模型数组（严格保留原始大小写）
 * @param {any[]} rawItems
 * @param {'openai' | 'gemini' | 'claude'} protocol
 * @returns {string[]}
 */
function extractAndSortModelIds(rawItems, protocol) {
  /** @type {Set<string>} */
  const unique = new Set();

  for (const item of rawItems) {
    if (typeof item === 'string' && item.trim()) {
      const id = protocol === 'gemini' ? item.trim().replace(/^models\//, '') : item.trim();
      if (id) unique.add(id);
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    if (protocol === 'gemini') {
      // 过滤包含 generateContent 的模型
      if (
        Array.isArray(item.supportedGenerationMethods) &&
        !item.supportedGenerationMethods.includes('generateContent')
      ) {
        continue;
      }
      const rawName =
        typeof item.name === 'string'
          ? item.name.trim()
          : typeof item.id === 'string'
            ? item.id.trim()
            : '';
      const cleanName = rawName.replace(/^models\//, '');
      if (cleanName) unique.add(cleanName);
    } else {
      const rawId =
        typeof item.id === 'string'
          ? item.id.trim()
          : typeof item.name === 'string'
            ? item.name.trim()
            : '';
      if (rawId) unique.add(rawId);
    }
  }

  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}

/**
 * 自动拉取指定渠道的可用模型列表 (v1.5 §2.5)
 * - OpenAI 兼容协议：GET {baseUrl}/models (Authorization: Bearer {apiKey})
 * - Gemini 原生协议：GET {baseUrl}/models?key={apiKey}（过滤包含 generateContent 的模型）
 * - Anthropic Claude 原生协议：GET {baseUrl}/models (x-api-key + anthropic-version: 2023-06-01)
 * - 拉取成功后按 {protocol}::{baseUrl} 缓存；失败时友好提示且绝不锁定手动输入。
 *
 * @param {import('./config.js').ResolvedChannelProfile} profile
 * @param {{ forceRefresh?: boolean; timeoutMs?: number; ctx?: any }} [options]
 * @returns {Promise<{ ok: boolean; models: string[]; cached?: boolean; message: string; httpStatus?: number }>}
 */
export async function fetchModelsForProfile(profile, options = {}) {
  const timeoutMs = Math.max(2000, Number(options.timeoutMs) || 8000);
  const { controller, cleanup } = createLinkedAbortController(
    undefined,
    performance.now() + timeoutMs,
  );

  try {
    // 1. 「跟随酒馆主 API」无需独立拉取模型
    if (profile.provider === 'follow_main') {
      const conn = resolveFollowMainConnection(options.ctx ?? getHostContext());
      if (!conn.available) {
        return { ok: false, models: [], message: conn.userMessage };
      }
      const list = conn.activeModel ? [conn.activeModel] : [];
      return {
        ok: true,
        models: list,
        message: conn.activeModel
          ? `已绑定酒馆主通道（当前主模型：${conn.activeModel}）`
          : '已绑定酒馆主通道，发送时自动复用酒馆主 API。',
      };
    }

    // 2. Google Vertex AI (Service Account)
    if (profile.provider === 'vertex_ai') {
      const region = profile.vertexConfig?.region || DEFAULT_VERTEX_REGION;
      const cacheKey = `vertex::${region.toLowerCase()}`;
      if (!options.forceRefresh && modelsSessionCache.has(cacheKey)) {
        const cachedList = modelsSessionCache.get(cacheKey) || [];
        return {
          ok: true,
          models: cachedList,
          cached: true,
          message: `已加载缓存 Vertex 模型列表（共 ${cachedList.length} 个）`,
        };
      }

      if (profile.vertexConfig?.validated && profile.vertexConfig.serviceAccountJson) {
        const tokenRes = await obtainVertexAccessToken(
          profile.vertexConfig.serviceAccountJson,
          controller.signal,
        );
        if (tokenRes.ok) {
          const host =
            region === 'global'
              ? 'https://aiplatform.googleapis.com'
              : `https://${encodeURIComponent(region)}-aiplatform.googleapis.com`;
          try {
            const res = await fetch(`${host}/v1beta1/publishers/google/models`, {
              method: 'GET',
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${tokenRes.accessToken}`,
              },
              signal: controller.signal,
            });
            if (res.ok) {
              const body = await res.json();
              const rawList = Array.isArray(body?.publisherModels)
                ? body.publisherModels.map((/** @type {any} */ m) => {
                    const name = String(m?.name || '');
                    const segs = name.split('/');
                    return segs[segs.length - 1] || '';
                  })
                : [];
              const merged = Array.from(
                new Set([...rawList.filter((x) => /^gemini/i.test(x)), ...VERTEX_COMMON_MODELS]),
              ).sort((a, b) => a.localeCompare(b));
              if (merged.length > 0) {
                modelsSessionCache.set(cacheKey, merged);
                return {
                  ok: true,
                  models: merged,
                  httpStatus: res.status,
                  message: `成功拉取 ${merged.length} 个 Vertex 模型`,
                };
              }
            }
          } catch {
            // 回退内置常见 Vertex Gemini 模型列表
          }
        }
      }

      const fallbackModels = [...VERTEX_COMMON_MODELS];
      modelsSessionCache.set(cacheKey, fallbackModels);
      return {
        ok: true,
        models: fallbackModels,
        message: '已载入常见 Vertex Gemini 模型列表（也支持直接在下方手动输入任意模型 ID）。',
      };
    }

    // 3. 标准独立渠道（OpenAI 兼容 / Gemini 原生 / Claude 原生）
    const cred = verifyChannelEndpointAndKey(profile, { requireModel: false });
    if (!cred.valid) {
      const msgMap = {
        invalid_base_url: '请先填写合法的 HTTP(S) Base URL。',
        missing_api_key: '请先填写当前渠道 API 密钥后再刷新模型列表。',
        key_origin_mismatch: '检测到自定义渠道域名与密钥不匹配，请重新填写密钥。',
      };
      return {
        ok: false,
        models: [],
        message: msgMap[/** @type {keyof typeof msgMap} */ (cred.reason)] || `配置校验未通过 (${cred.reason})`,
      };
    }

    const normProto = normalizeProtocolName(profile.protocol);
    /** @type {'openai' | 'gemini' | 'claude'} */
    const protocol =
      normProto === 'gemini' || normProto === 'claude' ? normProto : 'openai';
    const normalizedBase = normalizeBaseUrlKey(profile.baseUrl);
    const endpointBase = resolveModelsEndpointUrl(protocol, normalizedBase);

    // 严格遵循 v1.5 §2.5：按 {protocol}::{baseUrl} 缓存
    const cacheKey = `${protocol}::${normalizedBase.toLowerCase()}`;

    if (!options.forceRefresh && modelsSessionCache.has(cacheKey)) {
      const cachedList = modelsSessionCache.get(cacheKey) || [];
      return {
        ok: true,
        models: cachedList,
        cached: true,
        message: `已读取缓存模型列表（共 ${cachedList.length} 个）`,
      };
    }

    let fetchUrl = endpointBase;
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json' };

    if (protocol === 'gemini') {
      const sep = fetchUrl.includes('?') ? '&' : '?';
      fetchUrl = `${fetchUrl}${sep}key=${encodeURIComponent(cred.apiKey)}`;
    } else if (protocol === 'claude') {
      headers['x-api-key'] = cred.apiKey;
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-dangerous-direct-browser-access'] = 'true';
    } else if (cred.apiKey) {
      headers.Authorization = `Bearer ${cred.apiKey}`;
    }

    const res = await fetch(fetchUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        ok: false,
        models: [],
        httpStatus: res.status,
        message: `拉取模型失败 (HTTP ${res.status})，该渠道可能未开放 /models 接口，您仍可直接手动输入模型 ID。`,
      };
    }

    let body = null;
    try {
      body = await res.json();
    } catch {
      return {
        ok: false,
        models: [],
        httpStatus: res.status,
        message: '拉取模型失败（服务端返回非 JSON 格式），您仍可直接手动输入模型 ID。',
      };
    }

    const rawItems =
      protocol === 'gemini'
        ? Array.isArray(body?.models)
          ? body.models
          : Array.isArray(body?.data)
            ? body.data
            : []
        : Array.isArray(body?.data)
          ? body.data
          : Array.isArray(body?.models)
            ? body.models
            : [];

    const models = extractAndSortModelIds(rawItems, protocol);
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        httpStatus: res.status,
        message: '接口连通但未解析到可用模型，请直接手动输入模型 ID。',
      };
    }

    modelsSessionCache.set(cacheKey, models);
    return {
      ok: true,
      models,
      httpStatus: res.status,
      message: `成功拉取 ${models.length} 个模型`,
    };
  } catch (err) {
    const isAbort = /** @type {any} */ (err)?.name === 'AbortError' || controller.signal.aborted;
    return {
      ok: false,
      models: [],
      message: isAbort
        ? '拉取模型超时，请检查网络或直接手动输入模型 ID。'
        : '拉取模型遇到网络或跨域错误，您仍可直接手动输入模型 ID。',
    };
  } finally {
    cleanup();
  }
}

// ==================== 离线 Mock 演练 ====================

/**
 * 执行离线 Mock 响应与故障降级演练
 * @param {Record<string, any>} mockCfg
 * @param {ReadonlyArray<string>} candidateIds
 * @param {AbortSignal} signal
 * @returns {Promise<{ ok: true; data: any; diagnostics: RequestDiagnostics } | { ok: false; reason: string; diagnostics: RequestDiagnostics }>}
 */
async function executeStage1MockRequest(mockCfg, candidateIds, signal) {
  const startedAt = performance.now();
  const scenario = mockCfg?.scenario || 'ok';
  const baseDelay = Math.max(0, Number(mockCfg?.delayMs) || 200);
  const modelName = `mock-${scenario}`;
  const attemptInfo = `provider=mock | model=${modelName} | attempt=1/1 | failover=false`;

  const waitMs =
    scenario === 'delay_slow'
      ? 3500
      : scenario === 'timeout'
        ? 60000
        : baseDelay;

  try {
    await abortableDelay(waitMs, signal);
  } catch {
    return {
      ok: false,
      reason: 'aborted',
      diagnostics: {
        finishReason: null,
        rawPreview: '',
        provider: 'mock',
        model: modelName,
        attemptInfo,
        httpStatus: null,
        elapsedMs: Math.round(performance.now() - startedAt),
      },
    };
  }

  const elapsedMs = Math.round(performance.now() - startedAt);

  switch (scenario) {
    case 'http_429':
      return {
        ok: false,
        reason: 'http_429',
        diagnostics: {
          finishReason: null,
          rawPreview: 'Mock 429 Rate Limit Exceeded',
          provider: 'mock',
          model: modelName,
          attemptInfo,
          httpStatus: 429,
          elapsedMs,
        },
      };

    case 'invalid_json': {
      const rawBad = '<<<NOT_VALID_JSON: {summary: unquoted>>>';
      const parsed = extractJsonPayload(rawBad);
      return parsed.ok
        ? {
            ok: true,
            data: parsed.data,
            diagnostics: {
              finishReason: 'stop',
              rawPreview: parsed.rawPreview,
              provider: 'mock',
              model: modelName,
              attemptInfo,
              httpStatus: 200,
              elapsedMs,
            },
          }
        : {
            ok: false,
            reason: parsed.reason,
            diagnostics: {
              finishReason: 'stop',
              rawPreview: parsed.rawPreview,
              provider: 'mock',
              model: modelName,
              attemptInfo,
              httpStatus: 200,
              elapsedMs,
            },
          };
    }

    case 'hallucinated_id': {
      const realId = candidateIds[0] || 'E001';
      return {
        ok: true,
        diagnostics: {
          finishReason: 'stop',
          rawPreview: '',
          provider: 'mock',
          model: modelName,
          attemptInfo,
          httpStatus: 200,
          elapsedMs,
        },
        data: {
          summary: '这段摘要伴随了未知短 ID E999，按照规范应当自动被本地校验器丢弃以防幻觉。',
          top_ids: [realId, 'E999'],
        },
      };
    }

    case 'empty':
      return {
        ok: true,
        diagnostics: {
          finishReason: 'stop',
          rawPreview: '{"summary":"","top_ids":[]}',
          provider: 'mock',
          model: modelName,
          attemptInfo,
          httpStatus: 200,
          elapsedMs,
        },
        data: {
          summary: '',
          top_ids: [],
        },
      };

    case 'delay_slow':
    case 'ok':
    default: {
      const picked = candidateIds.slice(0, Math.min(2, candidateIds.length));
      return {
        ok: true,
        diagnostics: {
          finishReason: 'stop',
          rawPreview: '',
          provider: 'mock',
          model: modelName,
          attemptInfo,
          httpStatus: 200,
          elapsedMs,
        },
        data: {
          summary:
            '当前处于王都夜间宵禁时段，白银议会狮鹫卫队正在内城区巡逻。主角随身携带有可逆转十二秒局势但伴随霜纹失温代价的星辉怀表，若需规避盘查或寻求炼金支援，可前往旧港“独眼海鸥”酒馆暗门后的地下黑市雾灯巷。',
          top_ids: picked,
        },
      };
    }
  }
}

// ==================== 单渠道协议执行器 ====================

/**
 * 分类宿主 generateQuietPrompt 抛出的异常（支持故障转移识别 503/429/502/504/网络断开）
 * @param {any} err
 * @returns {{ reason: string; httpStatus: number | null; rawPreview: string; userMessage?: string }}
 */
function classifyFollowMainError(err) {
  const msg =
    typeof err === 'string'
      ? err
      : typeof err?.message === 'string'
        ? err.message
        : '';
  const statusNum = Number(err?.status ?? err?.statusCode ?? err?.httpStatus);
  const hasStatus = Number.isFinite(statusNum) && statusNum >= 100;
  const preview = buildSanitizedRawPreview(msg);

  if (hasStatus) {
    return {
      reason: classifyHttpStatus(statusNum),
      httpStatus: statusNum,
      rawPreview: preview,
    };
  }
  if (/\b503\b|service unavailable|overloaded/i.test(msg)) {
    return { reason: 'http_503', httpStatus: 503, rawPreview: preview };
  }
  if (/\b429\b|rate limit|quota|too many requests/i.test(msg)) {
    return { reason: 'http_429', httpStatus: 429, rawPreview: preview };
  }
  if (/\b502\b|bad gateway/i.test(msg)) {
    return { reason: 'http_502', httpStatus: 502, rawPreview: preview };
  }
  if (/\b504\b|gateway timeout/i.test(msg)) {
    return { reason: 'http_504', httpStatus: 504, rawPreview: preview };
  }
  if (/no[_ ]connection|not connected|no api|missing api/i.test(msg)) {
    return {
      reason: 'follow_main_not_connected',
      httpStatus: null,
      rawPreview: preview,
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }
  if (/failed to fetch|network|econn|enotfound|etimedout|timeout|socket/i.test(msg)) {
    return { reason: 'network_error', httpStatus: null, rawPreview: preview };
  }
  return {
    reason: 'follow_main_generation_error',
    httpStatus: null,
    rawPreview: preview,
  };
}

/**
 * 在「跟随酒馆主 API」模式下，严格通过酒馆内置静默生成通道透传调用 (v1.5 §2.3)
 * 严禁读取主 API 密钥，严禁由插件前端向外部 API 拼接 fetch！
 *
 * @param {any} ctx
 * @param {{ systemPrompt: string; userPayload: string; maxOutputTokens: number }} payload
 * @param {AbortSignal} signal
 * @returns {Promise<(
 *   | { ok: true; text: string; httpStatus: number; finishReason: string | null; resolvedModel: string }
 *   | { ok: false; reason: string; httpStatus: number | null; finishReason: string | null; rawPreview: string; userMessage?: string; resolvedModel: string }
 * )>}
 */
async function executeFollowMainChannelAttempt(ctx, payload, signal) {
  const conn = resolveFollowMainConnection(ctx);
  if (!conn.available) {
    return {
      ok: false,
      reason: conn.reason,
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      userMessage: conn.userMessage,
      resolvedModel: 'main-disconnected',
    };
  }

  const resolvedModel = conn.activeModel || `main:${conn.source}`;

  // 路径 1（首选）：直接透传调用酒馆内置 generateQuietPrompt（无痛兼容 Vertex AI Service Account、反向代理与一切鉴权渠道）
  if (conn.canUseQuietPrompt && typeof ctx?.generateQuietPrompt === 'function') {
    const combinedQuietPrompt = [
      '【系统指令 - 必须严格遵守】',
      payload.systemPrompt,
      '',
      '【待处理输入】',
      payload.userPayload,
    ].join('\n');

    beginFollowMainQuietCall();
    /** @type {(() => void) | null} */
    let abortCleanup = null;
    try {
      const abortRace = new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        abortCleanup = () => signal.removeEventListener('abort', onAbort);
      });

      const quietResult = await Promise.race([
        Promise.resolve(
          ctx.generateQuietPrompt({
            quietPrompt: combinedQuietPrompt,
            quietToLoud: false,
            skipWIAN: true,
            responseLength: payload.maxOutputTokens,
            removeReasoning: true,
          }),
        ),
        abortRace,
      ]);

      const text =
        typeof quietResult === 'string'
          ? quietResult
          : typeof quietResult?.text === 'string'
            ? quietResult.text
            : typeof quietResult?.response === 'string'
              ? quietResult.response
              : '';

      if (text.trim()) {
        return {
          ok: true,
          text,
          httpStatus: 200,
          finishReason: 'stop',
          resolvedModel,
        };
      }

      // 若 generateQuietPrompt 返回空字符串且宿主后端接口可用，顺延尝试酒馆同源后端透传
      if (!conn.canUseHostBackend) {
        return {
          ok: false,
          reason: 'empty_response',
          httpStatus: 200,
          finishReason: null,
          rawPreview: buildSanitizedRawPreview(quietResult),
          resolvedModel,
        };
      }
    } catch (err) {
      if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
        return {
          ok: false,
          reason: 'aborted',
          httpStatus: null,
          finishReason: null,
          rawPreview: '',
          resolvedModel,
        };
      }
      const classified = classifyFollowMainError(err);
      // 若为明确的主 API 未连接或可故障转移错误（503/429/502/504/网络断开），直接上报触发故障转移或友好提示
      if (
        !conn.canUseHostBackend ||
        classified.reason === 'follow_main_not_connected' ||
        isFailoverTriggerError(classified.reason, classified.httpStatus)
      ) {
        return {
          ok: false,
          reason: classified.reason,
          httpStatus: classified.httpStatus,
          finishReason: null,
          rawPreview: classified.rawPreview,
          userMessage: classified.userMessage,
          resolvedModel,
        };
      }
      // 其余非网络类异常（如旧版 ST 签名差异）可继续尝试路径 2 宿主后端透传
    } finally {
      abortCleanup?.();
      endFollowMainQuietCall();
    }
  }

  // 路径 2（次选）：透传酒馆同源后端 /api/backends/chat-completions/generate（由酒馆后端自行挂载密钥/Vertex SA，绝不经前端）
  if (!conn.canUseHostBackend) {
    return {
      ok: false,
      reason: 'follow_main_not_connected',
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
      resolvedModel,
    };
  }

  try {
    /** @type {Record<string, any>} */
    const backendPayload = {
      chat_completion_source: conn.source,
      temperature: 0.1,
      max_tokens: payload.maxOutputTokens,
      stream: false,
      messages: [
        { role: 'system', content: payload.systemPrompt },
        { role: 'user', content: payload.userPayload },
      ],
    };

    if (conn.activeModel) {
      backendPayload.model = conn.activeModel;
    }
    if (conn.source === 'vertexai') {
      if (conn.vertexAuthMode) backendPayload.vertexai_auth_mode = conn.vertexAuthMode;
      backendPayload.vertexai_region = conn.vertexRegion || DEFAULT_VERTEX_REGION;
      if (conn.vertexExpressProjectId) {
        backendPayload.vertexai_express_project_id = conn.vertexExpressProjectId;
      }
    }
    if (conn.source === 'custom') {
      if (conn.customUrl) backendPayload.custom_url = conn.customUrl;
      if (conn.customApiFormat) backendPayload.custom_api_format = conn.customApiFormat;
    }
    if (conn.reverseProxy) backendPayload.reverse_proxy = conn.reverseProxy;
    if (conn.proxyPassword) backendPayload.proxy_password = conn.proxyPassword;

    const res = await fetch('/api/backends/chat-completions/generate', {
      method: 'POST',
      headers: conn.headers,
      body: JSON.stringify(backendPayload),
      signal,
    });

    const rawBodyText = await res.text();
    if (!res.ok) {
      const notConnected =
        res.status === 404 ||
        /no[_ ]connection|not connected|secret|api[_ -]?key|service account/i.test(rawBodyText);
      return {
        ok: false,
        reason: notConnected && res.status !== 503 && res.status !== 429 && res.status !== 502 && res.status !== 504
          ? 'follow_main_not_connected'
          : classifyHttpStatus(res.status),
        httpStatus: res.status,
        finishReason: null,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        userMessage: notConnected ? FOLLOW_MAIN_NOT_CONNECTED_MESSAGE : undefined,
        resolvedModel,
      };
    }

    let body = null;
    try {
      body = JSON.parse(rawBodyText);
    } catch {
      return {
        ok: false,
        reason: 'invalid_http_json',
        httpStatus: res.status,
        finishReason: null,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel,
      };
    }

    if (body?.error) {
      const errMsg = typeof body.error === 'string' ? body.error : JSON.stringify(body.error);
      const isNotConnected = /secret|api[_ -]?key|not connected|service account/i.test(errMsg);
      return {
        ok: false,
        reason: isNotConnected ? 'follow_main_not_connected' : 'upstream_error',
        httpStatus: res.status,
        finishReason: null,
        rawPreview: buildSanitizedRawPreview(errMsg),
        userMessage: isNotConnected ? FOLLOW_MAIN_NOT_CONNECTED_MESSAGE : undefined,
        resolvedModel,
      };
    }

    const extracted = extractTextAndFinishReason('auto', body);
    if (extracted.safetyBlocked && !extracted.text.trim()) {
      return {
        ok: false,
        reason: 'safety_blocked',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel,
      };
    }
    if (!extracted.text.trim()) {
      return {
        ok: false,
        reason: 'empty_response',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel,
      };
    }

    return {
      ok: true,
      text: extracted.text,
      httpStatus: res.status,
      finishReason: extracted.finishReason,
      resolvedModel,
    };
  } catch (err) {
    if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
      return {
        ok: false,
        reason: 'aborted',
        httpStatus: null,
        finishReason: null,
        rawPreview: '',
        resolvedModel,
      };
    }
    return {
      ok: false,
      reason: 'network_error',
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      resolvedModel,
    };
  }
}

/**
 * 执行单次指定渠道的协议调用（支持 follow_main / vertex_ai / gemini / claude / openai）
 *
 * @param {import('./config.js').ResolvedChannelProfile} profile
 * @param {{ systemPrompt: string; userPayload: string; maxOutputTokens: number; ctx?: any }} payload
 * @param {AbortSignal} signal
 * @returns {Promise<(
 *   | { ok: true; text: string; httpStatus: number; finishReason: string | null; resolvedModel: string }
 *   | { ok: false; reason: string; httpStatus: number | null; finishReason: string | null; rawPreview: string; userMessage?: string; resolvedModel: string }
 * )>}
 */
async function executeSingleChannelProtocolAttempt(profile, payload, signal) {
  const maxTokens = Math.max(
    128,
    Number(payload.maxOutputTokens || profile.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS,
  );
  const targetModel = String(profile.model || CHANNEL_PRESETS[profile.provider]?.defaultModel || '').trim();

  // 1. 跟随酒馆主 API（严格静默透传，严禁读密钥/自建外部 fetch）
  if (profile.provider === 'follow_main') {
    return executeFollowMainChannelAttempt(
      payload.ctx ?? getHostContext(),
      { ...payload, maxOutputTokens: maxTokens },
      signal,
    );
  }

  // 2. Google Vertex AI (Service Account 完整版验证模式)
  if (profile.provider === 'vertex_ai') {
    const modelToUse = targetModel || 'gemini-2.5-flash';
    const saJson = profile.vertexConfig?.serviceAccountJson || '';
    const tokenRes = await obtainVertexAccessToken(saJson, signal);
    if (!tokenRes.ok) {
      return {
        ok: false,
        reason: tokenRes.reason,
        httpStatus: tokenRes.httpStatus,
        finishReason: null,
        rawPreview: tokenRes.rawPreview,
        userMessage: tokenRes.userMessage,
        resolvedModel: modelToUse,
      };
    }

    const region = profile.vertexConfig?.region || DEFAULT_VERTEX_REGION;
    const endpoint = resolveVertexEndpointUrl(tokenRes.projectId, region, modelToUse);

    /** @type {Record<string, any>} */
    const generationConfig = {
      temperature: 0.1,
      maxOutputTokens: maxTokens,
      responseMimeType: 'application/json',
    };
    if (
      profile.thinkingBudget !== null &&
      profile.thinkingBudget !== undefined &&
      Number.isFinite(Number(profile.thinkingBudget))
    ) {
      generationConfig.thinkingConfig = {
        thinkingBudget: Number(profile.thinkingBudget),
      };
    }

    const reqBody = {
      systemInstruction: {
        role: 'system',
        parts: [{ text: payload.systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: payload.userPayload }],
        },
      ],
      generationConfig,
    };

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenRes.accessToken}`,
        },
        body: JSON.stringify(reqBody),
        signal,
      });

      const rawBodyText = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          reason: classifyHttpStatus(res.status),
          httpStatus: res.status,
          finishReason: null,
          rawPreview: buildSanitizedRawPreview(rawBodyText),
          resolvedModel: modelToUse,
        };
      }

      let body = null;
      try {
        body = JSON.parse(rawBodyText);
      } catch {
        return {
          ok: false,
          reason: 'invalid_http_json',
          httpStatus: res.status,
          finishReason: null,
          rawPreview: buildSanitizedRawPreview(rawBodyText),
          resolvedModel: modelToUse,
        };
      }

      const extracted = extractTextAndFinishReason('vertex', body);
      if (extracted.safetyBlocked && !extracted.text.trim()) {
        return {
          ok: false,
          reason: 'safety_blocked',
          httpStatus: res.status,
          finishReason: extracted.finishReason,
          rawPreview: buildSanitizedRawPreview(rawBodyText),
          resolvedModel: modelToUse,
        };
      }
      if (!extracted.text.trim()) {
        return {
          ok: false,
          reason: 'empty_response',
          httpStatus: res.status,
          finishReason: extracted.finishReason,
          rawPreview: buildSanitizedRawPreview(rawBodyText),
          resolvedModel: modelToUse,
        };
      }
      return {
        ok: true,
        text: extracted.text,
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        resolvedModel: modelToUse,
      };
    } catch (err) {
      if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
        return {
          ok: false,
          reason: 'aborted',
          httpStatus: null,
          finishReason: null,
          rawPreview: '',
          resolvedModel: modelToUse,
        };
      }
      return {
        ok: false,
        reason: 'network_error',
        httpStatus: null,
        finishReason: null,
        rawPreview: '',
        resolvedModel: modelToUse,
      };
    }
  }

  // 3. 标准 API Key 渠道（Gemini 原生 / Claude 原生 / OpenAI 兼容）
  const cred = verifyChannelEndpointAndKey({ ...profile, model: targetModel });
  if (!cred.valid) {
    return {
      ok: false,
      reason: cred.reason,
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      resolvedModel: targetModel || 'unset',
    };
  }

  const normProto = normalizeProtocolName(profile.protocol);
  /** @type {'openai' | 'gemini' | 'claude'} */
  const protocol = normProto === 'gemini' || normProto === 'claude' ? normProto : 'openai';
  const preset = CHANNEL_PRESETS[profile.provider];
  const useOpenAiJsonFormat =
    typeof profile.forceJsonMode === 'boolean'
      ? profile.forceJsonMode
      : Boolean(preset?.supportsResponseFormat);

  try {
    let endpoint = '';
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/json' };
    /** @type {Record<string, any>} */
    let reqBody = {};

    if (protocol === 'gemini') {
      endpoint = resolveProtocolEndpointUrl('gemini', profile.baseUrl, targetModel);
      headers['x-goog-api-key'] = cred.apiKey;

      // v1.5 §2.6 #1：原生 Gemini 显式设置 responseMimeType 与 maxOutputTokens
      /** @type {Record<string, any>} */
      const generationConfig = {
        temperature: 0.1,
        maxOutputTokens: maxTokens,
        responseMimeType: 'application/json',
      };

      if (
        profile.thinkingBudget !== null &&
        profile.thinkingBudget !== undefined &&
        Number.isFinite(Number(profile.thinkingBudget))
      ) {
        generationConfig.thinkingConfig = {
          thinkingBudget: Number(profile.thinkingBudget),
        };
      }

      reqBody = {
        systemInstruction: {
          parts: [{ text: payload.systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: payload.userPayload }],
          },
        ],
        generationConfig,
      };
    } else if (protocol === 'claude') {
      endpoint = resolveProtocolEndpointUrl('claude', profile.baseUrl, targetModel);
      headers['x-api-key'] = cred.apiKey;
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-dangerous-direct-browser-access'] = 'true';

      reqBody = {
        model: targetModel,
        max_tokens: maxTokens,
        temperature: 0.1,
        system: payload.systemPrompt,
        messages: [{ role: 'user', content: payload.userPayload }],
      };
    } else {
      endpoint = resolveProtocolEndpointUrl('openai', profile.baseUrl, targetModel);
      if (cred.apiKey) {
        headers.Authorization = `Bearer ${cred.apiKey}`;
      }

      reqBody = {
        model: targetModel,
        temperature: 0.1,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: payload.systemPrompt },
          { role: 'user', content: payload.userPayload },
        ],
      };

      if (useOpenAiJsonFormat) {
        reqBody.response_format = { type: 'json_object' };
      }
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      signal,
    });

    const rawBodyText = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        reason: classifyHttpStatus(res.status),
        httpStatus: res.status,
        finishReason: null,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel: targetModel,
      };
    }

    let body = null;
    try {
      body = JSON.parse(rawBodyText);
    } catch {
      return {
        ok: false,
        reason: 'invalid_http_json',
        httpStatus: res.status,
        finishReason: null,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel: targetModel,
      };
    }

    const extracted = extractTextAndFinishReason(protocol, body);
    if (extracted.safetyBlocked && !extracted.text.trim()) {
      return {
        ok: false,
        reason: 'safety_blocked',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel: targetModel,
      };
    }
    if (!extracted.text.trim()) {
      return {
        ok: false,
        reason: 'empty_response',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
        resolvedModel: targetModel,
      };
    }

    return {
      ok: true,
      text: extracted.text,
      httpStatus: res.status,
      finishReason: extracted.finishReason,
      resolvedModel: targetModel,
    };
  } catch (err) {
    if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
      return {
        ok: false,
        reason: 'aborted',
        httpStatus: null,
        finishReason: null,
        rawPreview: '',
        resolvedModel: targetModel,
      };
    }
    return {
      ok: false,
      reason: 'network_error',
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      resolvedModel: targetModel,
    };
  }
}

// ==================== 低频防风控跨渠道故障转移调度器 ====================

/**
 * 带低频防风控故障转移（最小间隔 1500ms、5 分钟冷却熔断、单轮最多顺延 2 个备用渠道）的统一调度器 (v1.5 §2.4)
 *
 * @param {Record<string, any>} config
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   maxOutputTokens?: number;
 *   signal?: AbortSignal;
 *   deadlineMs: number;
 *   ctx?: any;
 *   disableFailover?: boolean;
 * }} params
 * @returns {Promise<(
 *   | { ok: true; data: { summary: string; top_ids: any[] }; diagnostics: RequestDiagnostics }
 *   | { ok: false; reason: string; diagnostics: RequestDiagnostics; userMessage?: string }
 * )>}
 */
async function executeWithFailoverAndRetry(config, params) {
  const startedAt = performance.now();
  const effectiveConfig = params.disableFailover
    ? { ...config, failover: { ...(config.failover || {}), enabled: false } }
    : config;

  const plan = buildFailoverExecutionPlan(effectiveConfig);
  const minSwitchIntervalMs = Math.max(
    500,
    Number(effectiveConfig.failover?.minSwitchIntervalMs) || FAILOVER_MIN_SWITCH_INTERVAL_MS,
  );
  const cooldownMs = Math.max(
    30000,
    Number(effectiveConfig.failover?.cooldownMs) || FAILOVER_COOLDOWN_MS,
  );
  const configuredRetries = Math.max(
    0,
    Math.min(3, Number(effectiveConfig.advanced?.maxRetries ?? effectiveConfig.api?.maxRetries ?? DEFAULT_MAX_RETRIES)),
  );

  // 所有候选渠道均处于冷却熔断期 -> 0 请求优雅降级放行主对话
  if (plan.candidates.length === 0) {
    const activeProf = getActiveProfile(effectiveConfig);
    return {
      ok: false,
      reason: 'all_channels_in_cooldown',
      userMessage: '当前主渠道及备用渠道均处于 5 分钟冷却期，可点击「重置渠道冷却状态」立即恢复。',
      diagnostics: {
        finishReason: null,
        rawPreview: '',
        provider: activeProf.provider,
        model: activeProf.model || 'auto',
        attemptInfo: `cooldown_skip=[${plan.skippedCooldown.join(',')}]`,
        httpStatus: null,
        elapsedMs: Math.round(performance.now() - startedAt),
      },
    };
  }

  const { controller: totalController, cleanup: cleanupTotal, didTimeout: didTotalTimeout } =
    createLinkedAbortController(params.signal, params.deadlineMs);

  /** @type {string[]} */
  const traceSteps = [];
  if (plan.skippedCooldown.length > 0) {
    traceSteps.push(`skip_cd(${plan.skippedCooldown.join(',')})`);
  }

  /** @type {RequestDiagnostics} */
  let lastDiagnostics = {
    finishReason: null,
    rawPreview: '',
    provider: plan.candidates[0].providerId,
    model: resolveChannelProfile(effectiveConfig, plan.candidates[0].providerId).model || 'auto',
    attemptInfo: '',
    httpStatus: null,
    elapsedMs: 0,
  };
  let lastReason = 'unknown_error';
  /** @type {string | undefined} */
  let lastUserMessage;

  try {
    for (let chIdx = 0; chIdx < plan.candidates.length; chIdx += 1) {
      if (totalController.signal.aborted) {
        lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
        break;
      }

      const candidate = plan.candidates[chIdx];
      const profile = resolveChannelProfile(effectiveConfig, candidate.providerId);
      const maxOutputTokens =
        Number(params.maxOutputTokens || profile.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS;
      const hasMoreChannels = chIdx < plan.candidates.length - 1;

      // 切换至下一个备用渠道前强制等待最小切换间隔 (1500ms)，防止短时间高频撞接口触发异常风控
      if (chIdx > 0) {
        const remainingBeforeSwitch = params.deadlineMs - performance.now();
        if (remainingBeforeSwitch < minSwitchIntervalMs + 1500) {
          traceSteps.push(`stop_switch_low_budget(${candidate.providerId})`);
          break;
        }
        try {
          await abortableDelay(minSwitchIntervalMs, totalController.signal);
        } catch {
          lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
          break;
        }
      }

      // 若还有后续备用渠道待命，本渠道仅执行 1 次主请求避免把全部时间耗死在断网 VPN 节点上；
      // 若为最后一个渠道（或未开启故障转移），则执行常规单渠道退避重试。
      const maxAttemptsForChannel = hasMoreChannels ? 1 : 1 + configuredRetries;
      let channelShouldFailover = false;

      for (let attempt = 1; attempt <= maxAttemptsForChannel; attempt += 1) {
        if (totalController.signal.aborted) {
          lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
          break;
        }

        const remainingNow = params.deadlineMs - performance.now();
        const channelsRemaining = plan.candidates.length - chIdx;
        const hasMoreAttemptsInChannel = attempt < maxAttemptsForChannel;

        // 为单次尝试分配子超时：多渠道时均分预算并预留切换间隔；单渠道多试时留足重试时间
        let perAttemptDeadline = params.deadlineMs;
        if (hasMoreChannels && remainingNow >= 6500) {
          const sliceMs = Math.max(
            3500,
            Math.floor((remainingNow - minSwitchIntervalMs) / channelsRemaining),
          );
          perAttemptDeadline = performance.now() + Math.min(sliceMs, 9000);
        } else if (hasMoreAttemptsInChannel && remainingNow >= 7000) {
          perAttemptDeadline = performance.now() + Math.max(3500, Math.floor(remainingNow * 0.55));
        }

        const {
          controller: attemptCtrl,
          cleanup: cleanupAttempt,
          didTimeout: didAttemptTimeout,
        } = createLinkedAbortController(totalController.signal, perAttemptDeadline);

        try {
          const attemptRes = await executeSingleChannelProtocolAttempt(
            profile,
            {
              systemPrompt: params.systemPrompt,
              userPayload: params.userPayload,
              maxOutputTokens,
              ctx: params.ctx,
            },
            attemptCtrl.signal,
          );

          const elapsedMs = Math.round(performance.now() - startedAt);
          const roleTag = candidate.isBackup ? `backup#${chIdx}` : 'primary';
          const modelLabel = attemptRes.resolvedModel || profile.model || 'auto';
          const stepLabel = `${roleTag}:${profile.provider}(${attempt}/${maxAttemptsForChannel})`;

          if (!attemptRes.ok) {
            let mappedReason = attemptRes.reason;
            if (mappedReason === 'aborted') {
              if (didTotalTimeout()) {
                mappedReason = 'timeout';
              } else if (didAttemptTimeout() && !totalController.signal.aborted) {
                mappedReason = 'attempt_timeout';
              }
            }

            traceSteps.push(`${stepLabel}->${mappedReason}`);
            lastReason = mappedReason;
            lastUserMessage = attemptRes.userMessage;
            lastDiagnostics = {
              finishReason: attemptRes.finishReason,
              rawPreview: attemptRes.rawPreview,
              provider: profile.provider,
              model: modelLabel,
              attemptInfo: traceSteps.join(' > '),
              httpStatus: attemptRes.httpStatus,
              elapsedMs,
            };

            if (isFailoverTriggerError(mappedReason, attemptRes.httpStatus)) {
              channelShouldFailover = true;
            }

            if (
              attempt < maxAttemptsForChannel &&
              isRetryableTransientError(mappedReason, attemptRes.httpStatus)
            ) {
              const remainingBeforeRetry = params.deadlineMs - performance.now();
              const backoffMs =
                RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)] || 1000;
              if (
                remainingBeforeRetry >= MIN_RETRY_REMAINING_MS &&
                remainingBeforeRetry - backoffMs > 250
              ) {
                try {
                  await abortableDelay(backoffMs, totalController.signal);
                  continue;
                } catch {
                  lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
                  break;
                }
              }
            }
            break;
          }

          // 收到正文 -> 宽容 JSON 提取器解析 (v1.5 §2.6)
          const parsed = extractJsonPayload(attemptRes.text);
          if (!parsed.ok) {
            traceSteps.push(`${stepLabel}->${parsed.reason}`);
            lastReason = parsed.reason;
            lastUserMessage = undefined;
            lastDiagnostics = {
              finishReason: attemptRes.finishReason,
              rawPreview: parsed.rawPreview,
              provider: profile.provider,
              model: modelLabel,
              attemptInfo: traceSteps.join(' > '),
              httpStatus: attemptRes.httpStatus,
              elapsedMs,
            };
            // JSON 格式错误不计入 VPN/503 冷却熔断，直接结束
            channelShouldFailover = false;
            break;
          }

          traceSteps.push(`${stepLabel}->ok`);
          return {
            ok: true,
            data: parsed.data,
            diagnostics: {
              finishReason: attemptRes.finishReason,
              rawPreview: parsed.rawPreview,
              provider: profile.provider,
              model: modelLabel,
              attemptInfo: traceSteps.join(' > '),
              httpStatus: attemptRes.httpStatus,
              elapsedMs,
            },
          };
        } finally {
          cleanupAttempt();
        }
      }

      // 若该渠道遇到 VPN 波动/网络断开/超时/503/429/502/504 且开启了故障转移 -> 写入 5 分钟冷却熔断
      if (plan.failoverEnabled && channelShouldFailover) {
        markChannelCooldown(profile.provider, {
          reason: lastReason === 'attempt_timeout' ? 'timeout' : lastReason,
          httpStatus: lastDiagnostics.httpStatus,
          cooldownMs,
        });
      }

      // 若不是触发故障转移的错误（例如 401/403 鉴权错、invalid_json、主 API 未连接或用户主动取消），停止顺延切换
      if (!channelShouldFailover) {
        break;
      }
    }

    const normalizedReason = lastReason === 'attempt_timeout' ? 'timeout' : lastReason;
    return {
      ok: false,
      reason: normalizedReason,
      userMessage: lastUserMessage,
      diagnostics: {
        ...lastDiagnostics,
        elapsedMs: Math.round(performance.now() - startedAt),
      },
    };
  } finally {
    cleanupTotal();
  }
}

/**
 * 请求辅助模型执行 JSON 检索浓缩（自动路由离线 Mock 或 v1.5 低频故障转移调度器）
 *
 * @param {Record<string, any>} config
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   candidateIds: ReadonlyArray<string>;
 *   signal: AbortSignal;
 *   deadlineMs: number;
 *   ctx?: any;
 * }} params
 * @returns {Promise<(
 *   | { ok: true; data: any; httpStatus?: number; diagnostics: RequestDiagnostics }
 *   | { ok: false; reason: string; httpStatus?: number; diagnostics: RequestDiagnostics; userMessage?: string }
 * )>}
 */
export async function requestAuxiliarySelection(config, params) {
  if (config.stage1Mock?.enabled) {
    const { controller, cleanup, didTimeout } = createLinkedAbortController(
      params.signal,
      params.deadlineMs,
    );
    try {
      const mockRes = await executeStage1MockRequest(
        config.stage1Mock,
        params.candidateIds,
        controller.signal,
      );
      if (!mockRes.ok && mockRes.reason === 'aborted' && didTimeout()) {
        return {
          ok: false,
          reason: 'timeout',
          httpStatus: undefined,
          diagnostics: mockRes.diagnostics,
        };
      }
      return {
        ...mockRes,
        httpStatus: mockRes.diagnostics.httpStatus ?? undefined,
      };
    } finally {
      cleanup();
    }
  }

  const res = await executeWithFailoverAndRetry(config, {
    systemPrompt: params.systemPrompt,
    userPayload: params.userPayload,
    signal: params.signal,
    deadlineMs: params.deadlineMs,
    ctx: params.ctx,
  });

  return {
    ...res,
    httpStatus: res.diagnostics.httpStatus ?? undefined,
  };
}

/**
 * UI「测试连接」功能：仅发送固定最小无隐私样例，失败时返回完整脱敏诊断摘要 (v1.5 §2.6 #3)
 * 包含：finishReason / rawPreview(120字) / provider / model / attemptInfo / httpStatus / elapsedMs
 *
 * @param {Record<string, any>} config
 * @param {{ ctx?: any }} [opts]
 * @returns {Promise<{
 *   ok: boolean;
 *   statusText: string;
 *   latencyMs: number;
 *   elapsedMs: number;
 *   httpStatus?: number;
 *   diagnostics?: RequestDiagnostics;
 * }>}
 */
export async function testAuxiliaryConnection(config, opts = {}) {
  const startedAt = performance.now();
  const totalTimeoutMs = Math.max(
    2000,
    Number(config.advanced?.totalTimeoutMs ?? config.api?.totalTimeoutMs) || DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const deadlineMs = startedAt + totalTimeoutMs;

  if (config.stage1Mock?.enabled) {
    const res = await requestAuxiliarySelection(config, {
      systemPrompt: '只返回 JSON: {"summary":"ok","top_ids":["E001"]}',
      userPayload: '固定连接自检样例',
      candidateIds: ['E001'],
      signal: new AbortController().signal,
      deadlineMs,
    });
    const elapsedMs = Math.round(performance.now() - startedAt);
    return res.ok
      ? {
          ok: true,
          statusText: 'Mock 闭环自检成功',
          latencyMs: elapsedMs,
          elapsedMs,
          httpStatus: res.httpStatus ?? 200,
          diagnostics: res.diagnostics,
        }
      : {
          ok: false,
          statusText: `Mock 演练失败 (${res.reason})`,
          latencyMs: elapsedMs,
          elapsedMs,
          httpStatus: res.httpStatus,
          diagnostics: res.diagnostics,
        };
  }

  // 测试连接直接探测当前选中的主渠道（不写入故障转移冷却表，避免测试污染运行态）
  const activeProf = getActiveProfile(config);
  const res = await executeWithFailoverAndRetry(config, {
    systemPrompt:
      'You are a connectivity check endpoint. Reply strictly with pure JSON: {"summary":"ok","top_ids":[]}',
    userPayload: 'ping',
    maxOutputTokens: Math.min(
      1024,
      Math.max(256, Number(activeProf.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS),
    ),
    deadlineMs,
    ctx: opts.ctx,
    disableFailover: true,
  });

  const elapsedMs = Math.round(performance.now() - startedAt);
  const diag = {
    ...res.diagnostics,
    elapsedMs,
  };

  if (!res.ok) {
    const extraParts = [];
    if (diag.provider) extraParts.push(`provider=${diag.provider}`);
    if (diag.model) extraParts.push(`model=${diag.model}`);
    if (diag.finishReason) extraParts.push(`finishReason=${diag.finishReason}`);
    if (diag.rawPreview) extraParts.push(`preview="${diag.rawPreview}"`);
    const extraSuffix = extraParts.length > 0 ? ` [${extraParts.join(', ')}]` : '';

    const baseMsg =
      res.userMessage ||
      (res.reason === 'empty_response' || res.reason === 'invalid_json'
        ? `连通但响应未通过 JSON 解析 (${res.reason})`
        : `连接失败 (${res.reason})`);

    return {
      ok: false,
      statusText: `${baseMsg}${extraSuffix}`,
      latencyMs: elapsedMs,
      elapsedMs,
      httpStatus: diag.httpStatus ?? undefined,
      diagnostics: diag,
    };
  }

  return {
    ok: true,
    statusText: `连接与 JSON 解析正常 (${diag.provider} / ${diag.model})`,
    latencyMs: elapsedMs,
    elapsedMs,
    httpStatus: diag.httpStatus ?? 200,
    diagnostics: diag,
  };
}
