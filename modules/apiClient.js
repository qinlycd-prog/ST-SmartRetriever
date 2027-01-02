// @ts-check
/**
 * ST-SmartRetriever v1.6.1 辅助模型 API 客户端与低频防风控跨渠道调度器 (apiClient.js)
 *
 * v1.5.1 / v1.6.1 安全与稳定性加固：
 * 1. P0-03：全面禁用任何隐式补全接口；follow_main 仅通过严格核验的同源显式消息接口
 *    POST /api/backends/chat-completions/generate 透传，并将 AbortSignal 直接透传至底层 fetch，
 *    且与连接测试完全解耦互不阻塞
 * 2. P0-02 & v1.6.1 §2.5：普通检索、连接测试与模型刷新各自维护独立任务与 AbortController，共享撤销监听；
 *    每次实际 fetch 前（含 OAuth 换令牌前后、503 退避后、切备用前、模型拉取前）重新读取最新宿主并逐次复核授权与 follow_main 路由签名；
 *    旧世代 OAuth 令牌绝不回写缓存
 * 3. P1-05 & v1.6.1 §2.5：常规日志、即时诊断与测试连接 statusText 严禁拼接任意模型原始返回片段，且 finishReason 经白名单归一化
 */

import {
  CHANNEL_PRESETS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEFAULT_VERTEX_REGION,
  FAILOVER_COOLDOWN_MS,
  FAILOVER_MIN_SWITCH_INTERVAL_MS,
  MIN_RETRY_REMAINING_MS,
  RETRY_BACKOFF_MS,
  VERTEX_COMMON_MODELS,
  isCustomChannel,
  normalizeProtocolName,
} from './constants.js';
import {
  extractNormalizedOrigin,
  getActiveProfile,
  getChannelState,
  getConfig,
  getEffectiveVertexConfig,
  getVertexCredentialEpoch,
  parseAndValidateVertexServiceAccount,
  resolveChannelProfile,
  subscribeConfig,
} from './config.js';
import { abortableDelay } from './dataSources.js';
import {
  buildFailoverExecutionPlan,
  isFailoverTriggerError,
  markChannelCooldown,
} from './failover.js';
import {
  computeFollowMainRouteSignature,
  getHostAccountHandle,
  getHostContext,
  resolveFollowMainConnection,
} from './hostAdapter.js';
import {
  ERROR_RAW_SNIPPET_MAX_CHARS,
  extractJsonPayload,
  extractTextAndFinishReason,
  sanitizeDiagnosticText,
  sanitizeFinishReason,
} from './parser.js';

// 保持对旧导出的向后兼容别名
export { extractJsonPayload as parseJsonFromModelText };

/**
 * @typedef {Object} RequestDiagnostics
 * @property {string | null} finishReason
 * @property {string} rawPreview
 * @property {string} [rawSnippet]
 * @property {string} provider
 * @property {string} model
 * @property {string} attemptInfo
 * @property {number | null} httpStatus
 * @property {number} elapsedMs
 * @property {boolean} [usedBackup]
 * @property {string} [followMainRouteSig]
 */

/** @type {Map<string, string[]>} */
const modelsSessionCache = new Map();

/**
 * Vertex AI 内存 OAuth2 Access Token 缓存（严禁落盘、严禁入日志）
 * @type {Map<string, { accessToken: string; expiresAtMs: number; credEpoch: number }>}
 */
const vertexAccessTokenCache = new Map();

/** 独立的连接测试与模型刷新在途任务注册表（与普通检索完全隔离，共享凭证撤销中止 P0-02/P0-03） */
let auxTaskSeq = 0;
/** @type {Set<{ taskId: number; kind: 'test' | 'models'; providerId: string; controller: AbortController }>} */
const isolatedNonRetrievalTasks = new Set();

subscribeConfig((_cfg, meta) => {
  if (meta.revokedProviders.includes('vertex_ai')) {
    vertexAccessTokenCache.clear();
  }
  if (meta.revokedProviders.length > 0) {
    const revokedSet = new Set(meta.revokedProviders);
    for (const task of isolatedNonRetrievalTasks) {
      if (revokedSet.has(task.providerId)) {
        try {
          task.controller.abort(new DOMException('Credentials revoked', 'AbortError'));
        } catch {
          // ignore
        }
      }
    }
  }
});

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
 * 规范化构造各协议 /models 列表拉取端点 URL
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
 * 每次实际网络请求前实时复核目标渠道凭证、备用授权、follow_main 路由签名与调用方守卫（P0-02 & v1.6.1 §2.5）
 * @param {{
 *   ctx?: any;
 *   getLiveCtx?: () => any;
 *   profile: import('./config.js').ResolvedChannelProfile;
 *   isBackup: boolean;
 *   signal: AbortSignal;
 *   pinnedFollowMainRouteSig?: string;
 *   beforeNetworkSend?: (target: { providerId: string; isBackup: boolean }) => boolean;
 * }} checkParams
 * @returns {{ authorized: true } | { authorized: false; reason: string }}
 */
function verifyLiveAuthorizationBeforeFetch(checkParams) {
  const { profile, isBackup, signal, beforeNetworkSend, pinnedFollowMainRouteSig } = checkParams;
  if (signal.aborted) {
    return { authorized: false, reason: 'aborted' };
  }

  if (typeof beforeNetworkSend === 'function') {
    let guardOk = false;
    try {
      guardOk = Boolean(beforeNetworkSend({ providerId: profile.provider, isBackup }));
    } catch {
      guardOk = false;
    }
    if (!guardOk) {
      return { authorized: false, reason: 'revoked_before_send' };
    }
  }

  const freshCtx =
    typeof checkParams.getLiveCtx === 'function'
      ? checkParams.getLiveCtx()
      : getHostContext() ?? checkParams.ctx ?? null;

  // 若宿主上下文携带实时 extensionSettings，核验该渠道的密钥/备用开关未被撤销
  if (freshCtx?.extensionSettings && typeof freshCtx.extensionSettings === 'object') {
    const liveCfg = getConfig(() => freshCtx);
    const accountHandle = getHostAccountHandle(freshCtx);

    if (isBackup) {
      if (!liveCfg.failover?.enabled) {
        return { authorized: false, reason: 'failover_revoked' };
      }
      const allowedBackups = Array.isArray(liveCfg.failover.backupProviders)
        ? liveCfg.failover.backupProviders
        : [];
      if (!allowedBackups.includes(profile.provider)) {
        return { authorized: false, reason: 'backup_provider_revoked' };
      }
    }

    if (profile.provider === 'vertex_ai') {
      const liveVertex = getEffectiveVertexConfig(liveCfg, accountHandle);
      if (
        !liveVertex.validated ||
        !liveVertex.serviceAccountJson ||
        liveVertex.serviceAccountJson !== profile.vertexConfig?.serviceAccountJson
      ) {
        return { authorized: false, reason: 'credentials_revoked' };
      }
    } else if (profile.provider !== 'follow_main') {
      const liveState = getChannelState(liveCfg, profile.provider, accountHandle);
      if (profile.apiKey && liveState.apiKey !== profile.apiKey) {
        return { authorized: false, reason: 'credentials_revoked' };
      }
      if (isCustomChannel(profile.provider)) {
        const snapOrigin = extractNormalizedOrigin(profile.baseUrl || '');
        const liveOrigin = extractNormalizedOrigin(liveState.baseUrl || '');
        if (snapOrigin !== liveOrigin) {
          return { authorized: false, reason: 'credentials_revoked' };
        }
      }
    }
  }

  // v1.6.1 §2.5：若目标渠道为 follow_main 且任务开始时已固定路由签名，发送前必须实时复核路由未发生变更
  if (profile.provider === 'follow_main' && pinnedFollowMainRouteSig) {
    const liveSig = computeFollowMainRouteSignature(freshCtx);
    if (liveSig !== pinnedFollowMainRouteSig || liveSig.startsWith('unavailable:')) {
      return { authorized: false, reason: 'follow_main_route_changed' };
    }
  }

  return { authorized: true };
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
 * 将 PEM PKCS#8 私钥文本转为 Uint8Array（纯 WebCrypto 标准，严禁输出私钥内容）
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
 * 严格遵循 P0-02：换令牌前后均复核取消与凭证世代，旧鉴权结果绝不写回缓存！
 *
 * @param {string} serviceAccountJson
 * @param {AbortSignal} signal
 * @param {() => { authorized: true } | { authorized: false; reason: string }} [authCheckFn]
 * @returns {Promise<(
 *   | { ok: true; accessToken: string; projectId: string }
 *   | { ok: false; reason: string; httpStatus: number | null; rawPreview: string; userMessage?: string }
 * )>}
 */
async function obtainVertexAccessToken(serviceAccountJson, signal, authCheckFn) {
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

  const credEpoch = getVertexCredentialEpoch();
  const cacheKey = `${parsed.projectId}::${parsed.clientEmail}`;
  const cached = vertexAccessTokenCache.get(cacheKey);
  if (
    cached &&
    cached.credEpoch === credEpoch &&
    cached.expiresAtMs - Date.now() > 120000
  ) {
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

    // P0-02：OAuth 换取令牌网络请求前复核授权与取消状态
    if (signal.aborted || getVertexCredentialEpoch() !== credEpoch) {
      return { ok: false, reason: 'aborted', httpStatus: null, rawPreview: '' };
    }
    if (typeof authCheckFn === 'function') {
      const auth = authCheckFn();
      if (!auth.authorized) {
        return { ok: false, reason: auth.reason, httpStatus: null, rawPreview: '' };
      }
    }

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
        rawPreview: '',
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
        rawPreview: '',
      };
    }

    const accessToken = typeof tokenBody?.access_token === 'string' ? tokenBody.access_token.trim() : '';
    if (!accessToken) {
      return {
        ok: false,
        reason: 'vertex_token_missing',
        httpStatus: tokenRes.status,
        rawPreview: '',
      };
    }

    // P0-02：OAuth 返回后再次核验凭证世代与授权，旧鉴权结果绝不写回缓存！
    if (signal.aborted || getVertexCredentialEpoch() !== credEpoch) {
      return { ok: false, reason: 'credentials_revoked', httpStatus: null, rawPreview: '' };
    }
    if (typeof authCheckFn === 'function') {
      const authAfter = authCheckFn();
      if (!authAfter.authorized) {
        return { ok: false, reason: authAfter.reason, httpStatus: null, rawPreview: '' };
      }
    }

    const expiresInSec = Math.max(300, Number(tokenBody?.expires_in) || 3600);
    vertexAccessTokenCache.set(cacheKey, {
      accessToken,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      credEpoch,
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

// ==================== 模型列表自动拉取 ====================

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
 * 自动拉取指定渠道的可用模型列表（独立 AbortController + 共享凭证撤销复核 P0-02）
 *
 * @param {import('./config.js').ResolvedChannelProfile} profile
 * @param {{ forceRefresh?: boolean; timeoutMs?: number; ctx?: any; signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean; models: string[]; cached?: boolean; message: string; httpStatus?: number }>}
 */
export async function fetchModelsForProfile(profile, options = {}) {
  const timeoutMs = Math.max(2000, Number(options.timeoutMs) || 8000);
  const { controller, cleanup } = createLinkedAbortController(
    options.signal,
    performance.now() + timeoutMs,
  );
  const taskRecord = {
    taskId: ++auxTaskSeq,
    kind: /** @type {'models'} */ ('models'),
    providerId: profile.provider,
    controller,
  };
  isolatedNonRetrievalTasks.add(taskRecord);

  const liveCtx = options.ctx ?? getHostContext();
  const checkAuth = () =>
    verifyLiveAuthorizationBeforeFetch({
      ctx: liveCtx,
      profile,
      isBackup: false,
      signal: controller.signal,
    });

  try {
    // 1. 「跟随酒馆主 API」无需独立拉取模型
    if (profile.provider === 'follow_main') {
      const conn = resolveFollowMainConnection(liveCtx);
      if (!conn.available) {
        return { ok: false, models: [], message: conn.userMessage };
      }
      const list = conn.activeModel ? [conn.activeModel] : [];
      return {
        ok: true,
        models: list,
        message: conn.activeModel
          ? `已绑定酒馆主通道（当前主模型：${conn.activeModel}）`
          : '已绑定酒馆主通道，发送时自动复用酒馆当前主 API。',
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
          checkAuth,
        );
        if (tokenRes.ok && checkAuth().authorized) {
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

    const preAuth = checkAuth();
    if (!preAuth.authorized) {
      return { ok: false, models: [], message: '拉取模型已中止（当前渠道凭证已变更或撤销）。' };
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
        ? '拉取模型已取消或超时，请检查网络或直接手动输入模型 ID。'
        : '拉取模型遇到网络或跨域错误，您仍可直接手动输入模型 ID。',
    };
  } finally {
    isolatedNonRetrievalTasks.delete(taskRecord);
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
          rawPreview: '',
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
              rawPreview: '',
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
              rawPreview: '',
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
          topIdsIsArray: true,
          summaryCharLength: 42,
        },
      };
    }

    case 'empty':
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
          summary: '',
          top_ids: [],
          topIdsIsArray: true,
          summaryCharLength: 0,
        },
      };

    case 'delay_slow':
    case 'ok':
    default: {
      const picked = candidateIds.slice(0, Math.min(2, candidateIds.length));
      const summary =
        '当前处于王都夜间宵禁时段，白银议会狮鹫卫队正在内城区巡逻。主角随身携带有可逆转十二秒局势但伴随霜纹失温代价的星辉怀表，若需规避盘查或寻求炼金支援，可前往旧港“独眼海鸥”酒馆暗门后的地下黑市雾灯巷。';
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
          summary,
          top_ids: picked,
          topIdsIsArray: true,
          summaryCharLength: Array.from(summary).length,
        },
      };
    }
  }
}

// ==================== 单渠道协议执行器 ====================

const NON_EMPTY_USER_FALLBACK = '请严格按系统指令处理并输出合法 JSON。';

/**
 * 将可选多角色 messages 归一化为标准 OpenAI 角色数组（若未传则回退为 systemPrompt + userPayload，并保证非空兜底，v2.0.12 审计 P0 加固）
 * @param {{ systemPrompt?: string; userPayload?: string; messages?: ReadonlyArray<{ role: string; content: string }> }} payload
 * @returns {Array<{ role: 'system' | 'user' | 'assistant'; content: string }>}
 */
export function resolvePayloadMessages(payload) {
  if (Array.isArray(payload?.messages) && payload.messages.length > 0) {
    /** @type {Array<{ role: 'system' | 'user' | 'assistant'; content: string }>} */
    const out = [];
    for (const m of payload.messages) {
      if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
      const role = String(m.role || '').trim().toLowerCase();
      if (role === 'system' || role === 'user' || role === 'assistant') {
        out.push({ role, content: m.content });
      }
    }
    if (out.length > 0) {
      const firstNonSystemIdx = out.findIndex((m) => m.role !== 'system');
      if (firstNonSystemIdx === -1) {
        out.push({
          role: 'user',
          content: String(payload?.userPayload || '').trim() || NON_EMPTY_USER_FALLBACK,
        });
      } else if (out[firstNonSystemIdx].role === 'assistant') {
        out.splice(firstNonSystemIdx, 0, {
          role: 'user',
          content: String(payload?.userPayload || '').trim() || NON_EMPTY_USER_FALLBACK,
        });
      }
      return out;
    }
  }
  /** @type {Array<{ role: 'system' | 'user' | 'assistant'; content: string }>} */
  const fallback = [];
  if (typeof payload?.systemPrompt === 'string' && payload.systemPrompt.trim()) {
    fallback.push({ role: 'system', content: payload.systemPrompt });
  }
  fallback.push({
    role: 'user',
    content: String(payload?.userPayload ?? '').trim() || NON_EMPTY_USER_FALLBACK,
  });
  return fallback;
}

/**
 * 将多角色消息转换为 Gemini / Vertex AI 的 systemInstruction + contents
 * 严格合并连续同角色、保证首条为 user、杜绝空文本导致 HTTP 400 INVALID_ARGUMENT（v2.0.12 审计 P0 加固）
 * @param {ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>} msgs
 */
export function buildGeminiPayloadParts(msgs) {
  const sysParts = [];
  /** @type {Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>} */
  const contents = [];
  for (const m of msgs || []) {
    if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
    if (m.role === 'system') {
      sysParts.push(m.content);
      continue;
    }
    const targetRole = m.role === 'assistant' ? 'model' : 'user';
    const prev = contents[contents.length - 1];
    if (prev && prev.role === targetRole) {
      prev.parts[0].text = `${prev.parts[0].text}\n\n${m.content}`;
    } else {
      contents.push({
        role: targetRole,
        parts: [{ text: m.content }],
      });
    }
  }
  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: NON_EMPTY_USER_FALLBACK }] });
  } else if (contents[0].role !== 'user') {
    contents.unshift({ role: 'user', parts: [{ text: NON_EMPTY_USER_FALLBACK }] });
  }
  return {
    systemText: sysParts.join('\n\n'),
    contents,
  };
}

/**
 * 将多角色消息转换为 Claude 的 system + messages
 * 严格合并连续同角色、保证首条为 user、杜绝空文本导致 HTTP 400 Bad Request（v2.0.12 审计 P0 加固）
 * @param {ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>} msgs
 */
export function buildClaudePayloadParts(msgs) {
  const sysParts = [];
  /** @type {Array<{ role: 'user' | 'assistant'; content: string }>} */
  const claudeMsgs = [];
  for (const m of msgs || []) {
    if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
    if (m.role === 'system') {
      sysParts.push(m.content);
      continue;
    }
    const targetRole = m.role === 'assistant' ? 'assistant' : 'user';
    const prev = claudeMsgs[claudeMsgs.length - 1];
    if (prev && prev.role === targetRole) {
      prev.content = `${prev.content}\n\n${m.content}`;
    } else {
      claudeMsgs.push({
        role: targetRole,
        content: m.content,
      });
    }
  }
  if (claudeMsgs.length === 0) {
    claudeMsgs.push({ role: 'user', content: NON_EMPTY_USER_FALLBACK });
  } else if (claudeMsgs[0].role !== 'user') {
    claudeMsgs.unshift({ role: 'user', content: NON_EMPTY_USER_FALLBACK });
  }
  return {
    systemText: sysParts.join('\n\n'),
    messages: claudeMsgs,
  };
}

/**
 * 在「跟随酒馆主 API」模式下，严格通过同源显式消息通道 POST /api/backends/chat-completions/generate 透传 (v1.5.1 P0-03 & v1.6.1 §2.5)
 * - 全面禁用任何会拼入聊天历史或附件正文且不可传递 AbortSignal 的隐式补全接口
 * - 绝不前端读密钥或向外部直连
 * - 严格核验当前激活的 mainApi 为聊天补全模式且存在可信显式路由，否则明确不可用并零请求
 *
 * @param {() => any} getLiveCtx
 * @param {{ systemPrompt: string; userPayload: string; messages?: ReadonlyArray<{ role: string; content: string }>; maxOutputTokens: number }} payload
 * @param {AbortSignal} signal
 * @param {() => { authorized: true } | { authorized: false; reason: string }} authCheckFn
 * @returns {Promise<(
 *   | { ok: true; text: string; httpStatus: number; finishReason: string | null; resolvedModel: string }
 *   | { ok: false; reason: string; httpStatus: number | null; finishReason: string | null; rawPreview: string; userMessage?: string; resolvedModel: string }
 * )>}
 */
async function executeFollowMainChannelAttempt(getLiveCtx, payload, signal, authCheckFn) {
  const preAuth = authCheckFn();
  if (!preAuth.authorized) {
    return {
      ok: false,
      reason: preAuth.reason,
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      resolvedModel: 'main-revoked',
    };
  }

  const freshCtx = getLiveCtx();
  const conn = resolveFollowMainConnection(freshCtx);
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
  const finalAuth = authCheckFn();
  if (!finalAuth.authorized) {
    return {
      ok: false,
      reason: finalAuth.reason,
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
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
      messages: resolvePayloadMessages(payload),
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
        reason:
          notConnected &&
          res.status !== 503 &&
          res.status !== 429 &&
          res.status !== 502 &&
          res.status !== 504
            ? 'follow_main_not_connected'
            : classifyHttpStatus(res.status),
        httpStatus: res.status,
        finishReason: null,
        rawPreview: '',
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
        rawPreview: '',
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
        rawPreview: '',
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
        rawPreview: '',
        resolvedModel,
      };
    }
    if (!extracted.text.trim()) {
      return {
        ok: false,
        reason: 'empty_response',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: '',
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
 * 判断 Gemini / Vertex 400 响应是否属于 thinkingConfig 字段不被当前模型支持
 * 仅在已经附带 thinkingConfig 时调用，避免对无关 400 盲目重试。
 * @param {number} status
 * @param {any} rawBodyText
 * @returns {boolean}
 */
function isThinkingConfigInvalidArgument(status, rawBodyText) {
  if (status !== 400) return false;
  const text = String(rawBodyText || '');
  if (/\b(thinkingConfig|thinkingBudget|thinking_config|thinking_budget)\b/i.test(text)) {
    return true;
  }
  return (
    /\bthinking\b/i.test(text) &&
    /(unsupported|not\s+supported|unknown|unrecognized|invalid|budget)/i.test(text)
  );
}

/**
 * 发送 Gemini / Vertex JSON 请求；若模型不接受 thinkingConfig 返回 400 且明确指向思考参数，
 * 先重新执行完整实时授权复核，再剥离 generationConfig.thinkingConfig 仅重试一次（v2.0.5 R03）。
 * @param {string} endpoint
 * @param {Record<string, string>} headers
 * @param {Record<string, any>} reqBody
 * @param {AbortSignal} signal
 * @param {() => ({ authorized: true } | { authorized: false; reason: string })} [authCheckFn]
 * @returns {Promise<{ res: any; rawBodyText: string; strippedThinkingConfig: boolean; abortedReason?: string }>}
 */
async function fetchGeminiJsonWithThinkingFallback(endpoint, headers, reqBody, signal, authCheckFn) {
  const firstRawBody = JSON.stringify(reqBody);
  let res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: firstRawBody,
    signal,
  });
  let rawBodyText = await res.text();
  let strippedThinkingConfig = false;

  if (
    reqBody?.generationConfig?.thinkingConfig &&
    isThinkingConfigInvalidArgument(res.status, rawBodyText)
  ) {
    if (signal?.aborted) {
      return { res, rawBodyText, strippedThinkingConfig: false, abortedReason: 'aborted' };
    }
    if (typeof authCheckFn === 'function') {
      const retryAuth = authCheckFn();
      if (!retryAuth?.authorized) {
        return {
          res,
          rawBodyText,
          strippedThinkingConfig: false,
          abortedReason: retryAuth?.reason || 'revoked_before_send',
        };
      }
    }
    strippedThinkingConfig = true;
    const generationConfig = { ...reqBody.generationConfig };
    delete generationConfig.thinkingConfig;
    const retryBody = {
      ...reqBody,
      generationConfig,
    };
    res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(retryBody),
      signal,
    });
    rawBodyText = await res.text();
  }

  return { res, rawBodyText, strippedThinkingConfig };
}

/**
 * 执行单次指定渠道的协议调用（支持 follow_main / vertex_ai / gemini / claude / openai）
 *
 * @param {import('./config.js').ResolvedChannelProfile} profile
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   maxOutputTokens: number;
 *   ctx?: any;
 *   getLiveCtx?: () => any;
 *   pinnedFollowMainRouteSig?: string;
 *   isBackup: boolean;
 *   beforeNetworkSend?: (target: { providerId: string; isBackup: boolean }) => boolean;
 * }} payload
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
  const hasExplicitThinkingBudget =
    profile.thinkingBudget !== null &&
    profile.thinkingBudget !== undefined &&
    Number.isFinite(Number(profile.thinkingBudget));
  const effectiveThinkingBudget = hasExplicitThinkingBudget
    ? Number(profile.thinkingBudget)
    : payload.structuredExtraction === true
      ? 0
      : null;
  const getLiveCtx =
    typeof payload.getLiveCtx === 'function'
      ? payload.getLiveCtx
      : () => getHostContext() ?? payload.ctx ?? null;

  const authCheckFn = () =>
    verifyLiveAuthorizationBeforeFetch({
      ctx: payload.ctx,
      getLiveCtx,
      profile,
      isBackup: payload.isBackup,
      signal,
      pinnedFollowMainRouteSig: payload.pinnedFollowMainRouteSig,
      beforeNetworkSend: payload.beforeNetworkSend,
    });

  // 1. 跟随酒馆主 API（严格显式同源通道）
  if (profile.provider === 'follow_main') {
    return executeFollowMainChannelAttempt(
      getLiveCtx,
      { ...payload, maxOutputTokens: maxTokens },
      signal,
      authCheckFn,
    );
  }

  // 2. Google Vertex AI (Service Account 完整版验证模式)
  if (profile.provider === 'vertex_ai') {
    const modelToUse = targetModel || 'gemini-2.5-flash';
    const saJson = profile.vertexConfig?.serviceAccountJson || '';
    const tokenRes = await obtainVertexAccessToken(saJson, signal, authCheckFn);
    if (!tokenRes.ok) {
      return {
        ok: false,
        reason: tokenRes.reason,
        httpStatus: tokenRes.httpStatus,
        finishReason: null,
        rawPreview: '',
        userMessage: tokenRes.userMessage,
        resolvedModel: modelToUse,
      };
    }

    // P0-02：OAuth 换取令牌完成后、发起 Vertex 生成请求前再次复核实时授权与取消状态
    const postTokenAuth = authCheckFn();
    if (!postTokenAuth.authorized) {
      return {
        ok: false,
        reason: postTokenAuth.reason,
        httpStatus: null,
        finishReason: null,
        rawPreview: '',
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
    if (effectiveThinkingBudget !== null) {
      generationConfig.thinkingConfig = {
        thinkingBudget: effectiveThinkingBudget,
      };
    }

    const vertexParts = buildGeminiPayloadParts(resolvePayloadMessages(payload));
    const reqBody = {
      ...(vertexParts.systemText
        ? {
            systemInstruction: {
              role: 'system',
              parts: [{ text: vertexParts.systemText }],
            },
          }
        : {}),
      contents: vertexParts.contents,
      generationConfig,
    };

    try {
      const { res, rawBodyText, abortedReason } = await fetchGeminiJsonWithThinkingFallback(
        endpoint,
        {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenRes.accessToken}`,
        },
        reqBody,
        signal,
        authCheckFn,
      );
      if (abortedReason) {
        return {
          ok: false,
          reason: abortedReason,
          httpStatus: null,
          finishReason: null,
          rawPreview: '',
          resolvedModel: modelToUse,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          reason: classifyHttpStatus(res.status),
          httpStatus: res.status,
          finishReason: null,
          rawPreview: '',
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
          rawPreview: '',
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
          rawPreview: '',
          resolvedModel: modelToUse,
        };
      }
      if (!extracted.text.trim()) {
        return {
          ok: false,
          reason: 'empty_response',
          httpStatus: res.status,
          finishReason: extracted.finishReason,
          rawPreview: '',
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

  // P0-02：发起网络请求前复核实时授权与取消状态
  const preAuth = authCheckFn();
  if (!preAuth.authorized) {
    return {
      ok: false,
      reason: preAuth.reason,
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
      resolvedModel: targetModel,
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

      /** @type {Record<string, any>} */
      const generationConfig = {
        temperature: 0.1,
        maxOutputTokens: maxTokens,
        responseMimeType: 'application/json',
      };

      if (effectiveThinkingBudget !== null) {
        generationConfig.thinkingConfig = {
          thinkingBudget: effectiveThinkingBudget,
        };
      }

      const geminiParts = buildGeminiPayloadParts(resolvePayloadMessages(payload));
      reqBody = {
        ...(geminiParts.systemText
          ? {
              systemInstruction: {
                parts: [{ text: geminiParts.systemText }],
              },
            }
          : {}),
        contents: geminiParts.contents,
        generationConfig,
      };
    } else if (protocol === 'claude') {
      endpoint = resolveProtocolEndpointUrl('claude', profile.baseUrl, targetModel);
      headers['x-api-key'] = cred.apiKey;
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-dangerous-direct-browser-access'] = 'true';

      const claudeParts = buildClaudePayloadParts(resolvePayloadMessages(payload));
      reqBody = {
        model: targetModel,
        max_tokens: maxTokens,
        temperature: 0.1,
        ...(claudeParts.systemText ? { system: claudeParts.systemText } : {}),
        messages: claudeParts.messages,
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
        messages: resolvePayloadMessages(payload),
      };

      if (useOpenAiJsonFormat) {
        reqBody.response_format = { type: 'json_object' };
      }
    }

    let res;
    let rawBodyText;
    if (protocol === 'gemini' && reqBody?.generationConfig?.thinkingConfig) {
      const fetched = await fetchGeminiJsonWithThinkingFallback(
        endpoint,
        headers,
        reqBody,
        signal,
        authCheckFn,
      );
      if (fetched.abortedReason) {
        return {
          ok: false,
          reason: fetched.abortedReason,
          httpStatus: null,
          finishReason: null,
          rawPreview: '',
          resolvedModel: targetModel,
        };
      }
      res = fetched.res;
      rawBodyText = fetched.rawBodyText;
    } else {
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqBody),
        signal,
      });
      rawBodyText = await res.text();
    }
    if (!res.ok) {
      return {
        ok: false,
        reason: classifyHttpStatus(res.status),
        httpStatus: res.status,
        finishReason: null,
        rawPreview: '',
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
        rawPreview: '',
        rawSnippet: sanitizeDiagnosticText(rawBodyText, {
          maxChars: ERROR_RAW_SNIPPET_MAX_CHARS,
          preserveNewlines: true,
        }),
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
        rawPreview: '',
        resolvedModel: targetModel,
      };
    }
    if (!extracted.text.trim()) {
      return {
        ok: false,
        reason: 'empty_response',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: '',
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
 * 带低频防风控故障转移与逐次发送前实时授权/路由复核的统一调度器 (v1.6.1 §2.5)
 *
 * @param {Record<string, any>} config
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   maxOutputTokens?: number;
 *   signal?: AbortSignal;
 *   deadlineMs: number;
 *   ctx?: any;
 *   getLiveCtx?: () => any;
 *   pinnedFollowMainRouteSig?: string;
 *   disableFailover?: boolean;
 *   perAttemptTimeoutMs?: number;
 *   maxRetriesOverride?: number;
 *   structuredExtraction?: boolean;
 *   beforeNetworkSend?: (target: { providerId: string; isBackup: boolean }) => boolean;
 * }} params
 * @returns {Promise<(
 *   | { ok: true; data: any; diagnostics: RequestDiagnostics }
 *   | { ok: false; reason: string; diagnostics: RequestDiagnostics; userMessage?: string }
 * )>}
 */
async function executeWithFailoverAndRetry(config, params) {
  const startedAt = performance.now();
  const getLiveCtx =
    typeof params.getLiveCtx === 'function'
      ? params.getLiveCtx
      : () => getHostContext() ?? params.ctx ?? null;
  const initialCtx = getLiveCtx();
  const accountHandle = getHostAccountHandle(initialCtx);

  const effectiveConfig = params.disableFailover
    ? { ...config, failover: { ...(config.failover || {}), enabled: false } }
    : config;

  const plan = buildFailoverExecutionPlan(effectiveConfig);
  const planUsesFollowMain = plan.candidates.some((c) => c.providerId === 'follow_main');
  const pinnedFollowMainRouteSig =
    typeof params.pinnedFollowMainRouteSig === 'string' && params.pinnedFollowMainRouteSig
      ? params.pinnedFollowMainRouteSig
      : planUsesFollowMain
        ? computeFollowMainRouteSignature(initialCtx)
        : '';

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
    Math.min(
      3,
      Number(
        params.maxRetriesOverride ??
          effectiveConfig.advanced?.maxRetries ??
          effectiveConfig.api?.maxRetries ??
          DEFAULT_MAX_RETRIES,
      ),
    ),
  );

  if (plan.candidates.length === 0) {
    const activeProf = getActiveProfile(effectiveConfig, accountHandle);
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
        usedBackup: false,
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

  const firstProf = resolveChannelProfile(effectiveConfig, plan.candidates[0].providerId, accountHandle);
  /** @type {RequestDiagnostics} */
  let lastDiagnostics = {
    finishReason: null,
    rawPreview: '',
    provider: plan.candidates[0].providerId,
    model: firstProf.model || 'auto',
    attemptInfo: '',
    httpStatus: null,
    elapsedMs: 0,
    usedBackup: plan.candidates[0].isBackup,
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
      const profile = resolveChannelProfile(effectiveConfig, candidate.providerId, accountHandle);
      const maxOutputTokens =
        Number(params.maxOutputTokens || profile.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS;
      const hasMoreChannels = chIdx < plan.candidates.length - 1;

      // 切换至备用渠道前强制等待最小切换间隔 (1500ms)，等待结束后重新读取宿主并复核实时授权与路由！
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

        // P0-02 & v1.6.1 §2.5：切至备用渠道前复核实时授权与 follow_main 路由一致性
        const authBeforeBackup = verifyLiveAuthorizationBeforeFetch({
          ctx: params.ctx,
          getLiveCtx,
          profile,
          isBackup: candidate.isBackup,
          signal: totalController.signal,
          pinnedFollowMainRouteSig,
          beforeNetworkSend: params.beforeNetworkSend,
        });
        if (!authBeforeBackup.authorized) {
          lastReason = authBeforeBackup.reason;
          traceSteps.push(`revoked_before_backup(${candidate.providerId})`);
          break;
        }
      }

      const maxAttemptsForChannel = hasMoreChannels ? 1 : 1 + configuredRetries;
      let channelShouldFailover = false;

      for (let attempt = 1; attempt <= maxAttemptsForChannel; attempt += 1) {
        if (totalController.signal.aborted) {
          lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
          break;
        }

        // P0-02 & v1.6.1 §2.5：每次发送及退避重试发起前重新读取最新宿主并复核实时授权与路由
        const authBeforeAttempt = verifyLiveAuthorizationBeforeFetch({
          ctx: params.ctx,
          getLiveCtx,
          profile,
          isBackup: candidate.isBackup,
          signal: totalController.signal,
          pinnedFollowMainRouteSig,
          beforeNetworkSend: params.beforeNetworkSend,
        });
        if (!authBeforeAttempt.authorized) {
          lastReason = authBeforeAttempt.reason;
          traceSteps.push(`revoked_before_attempt(${candidate.providerId})`);
          channelShouldFailover = false;
          break;
        }

        const remainingNow = params.deadlineMs - performance.now();
        const channelsRemaining = plan.candidates.length - chIdx;
        const hasMoreAttemptsInChannel = attempt < maxAttemptsForChannel;

        let perAttemptDeadline = params.deadlineMs;
        const overrideAttemptTimeoutMs = Number(params.perAttemptTimeoutMs);
        if (Number.isFinite(overrideAttemptTimeoutMs) && overrideAttemptTimeoutMs > 0) {
          perAttemptDeadline = Math.min(
            params.deadlineMs,
            performance.now() + overrideAttemptTimeoutMs,
          );
        } else if (hasMoreChannels && remainingNow >= 6500) {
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
          let attemptRes = await executeSingleChannelProtocolAttempt(
            profile,
            {
              systemPrompt: params.systemPrompt,
              userPayload: params.userPayload,
              messages: params.messages,
              maxOutputTokens,
              ctx: params.ctx,
              getLiveCtx,
              pinnedFollowMainRouteSig,
              isBackup: candidate.isBackup,
              structuredExtraction: Boolean(params.structuredExtraction),
              beforeNetworkSend: params.beforeNetworkSend,
            },
            attemptCtrl.signal,
          );

          // 宿主传输层可能在取消后才交付成功响应，计时回调也可能受主线程阻塞。
          // 在解析模型正文前复核总时限与本次尝试，沿用原有重试和切备策略。
          const receivedAt = performance.now();
          if (attemptRes.ok && (attemptCtrl.signal.aborted || receivedAt >= perAttemptDeadline)) {
            const reason = params.signal?.aborted ? 'aborted'
              : didTotalTimeout() || receivedAt >= params.deadlineMs ? 'timeout' : 'attempt_timeout';
            attemptRes = {
              ok: false, reason, httpStatus: null, finishReason: null,
              rawPreview: '', resolvedModel: attemptRes.resolvedModel,
            };
          }
          const elapsedMs = Math.round(receivedAt - startedAt);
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
              finishReason: sanitizeFinishReason(attemptRes.finishReason),
              rawPreview: '',
              ...(attemptRes.rawSnippet ? { rawSnippet: attemptRes.rawSnippet } : {}),
              provider: profile.provider,
              model: modelLabel,
              attemptInfo: traceSteps.join(' > '),
              httpStatus: attemptRes.httpStatus,
              elapsedMs,
              usedBackup: candidate.isBackup,
            };

            if (
              mappedReason === 'revoked_before_send' ||
              mappedReason === 'credentials_revoked' ||
              mappedReason === 'failover_revoked' ||
              mappedReason === 'backup_provider_revoked' ||
              mappedReason === 'follow_main_route_changed' ||
              mappedReason === 'aborted'
            ) {
              channelShouldFailover = false;
              break;
            }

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

          const parsed =
            typeof params.parseResponse === 'function'
              ? params.parseResponse(attemptRes.text)
              : extractJsonPayload(attemptRes.text);
          if (!parsed.ok) {
            traceSteps.push(`${stepLabel}->${parsed.reason}`);
            lastReason = parsed.reason;
            lastUserMessage = undefined;
            lastDiagnostics = {
              finishReason: sanitizeFinishReason(attemptRes.finishReason),
              rawPreview: '',
              rawSnippet: sanitizeDiagnosticText(attemptRes.text, {
                maxChars: ERROR_RAW_SNIPPET_MAX_CHARS,
                preserveNewlines: true,
              }),
              provider: profile.provider,
              model: modelLabel,
              attemptInfo: traceSteps.join(' > '),
              httpStatus: attemptRes.httpStatus,
              elapsedMs,
              usedBackup: candidate.isBackup,
            };
            channelShouldFailover = false;
            break;
          }

          traceSteps.push(`${stepLabel}->ok`);
          return {
            ok: true,
            data: parsed.data,
            diagnostics: {
              finishReason: sanitizeFinishReason(attemptRes.finishReason),
              rawPreview: '',
              provider: profile.provider,
              model: modelLabel,
              attemptInfo: traceSteps.join(' > '),
              httpStatus: attemptRes.httpStatus,
              elapsedMs,
              usedBackup: candidate.isBackup,
              followMainRouteSig:
                profile.provider === 'follow_main' ? pinnedFollowMainRouteSig : '',
            },
          };
        } finally {
          cleanupAttempt();
        }
      }

      if (plan.failoverEnabled && channelShouldFailover) {
        markChannelCooldown(profile.provider, {
          reason: lastReason === 'attempt_timeout' ? 'timeout' : lastReason,
          httpStatus: lastDiagnostics.httpStatus,
          cooldownMs,
        });
      }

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
 * 请求辅助模型执行 JSON 检索浓缩（自动路由离线 Mock 或 v1.6.1 低频故障转移调度器）
 *
 * @param {Record<string, any>} config
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   candidateIds: ReadonlyArray<string>;
 *   signal: AbortSignal;
 *   deadlineMs: number;
 *   maxOutputTokens?: number;
 *   perAttemptTimeoutMs?: number;
 *   maxRetries?: number;
 *   structuredExtraction?: boolean;
 *   parseResponse?: (rawText: string) => { ok: true; data: any } | { ok: false; reason: string };
 *   ctx?: any;
 *   getLiveCtx?: () => any;
 *   pinnedFollowMainRouteSig?: string;
 *   beforeNetworkSend?: (target: { providerId: string; isBackup: boolean }) => boolean;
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
    messages: params.messages,
    signal: params.signal,
    deadlineMs: params.deadlineMs,
    maxOutputTokens: params.maxOutputTokens,
    perAttemptTimeoutMs: params.perAttemptTimeoutMs,
    maxRetriesOverride: params.maxRetries,
    structuredExtraction: Boolean(params.structuredExtraction),
    parseResponse: params.parseResponse,
    ctx: params.ctx,
    getLiveCtx: params.getLiveCtx,
    pinnedFollowMainRouteSig: params.pinnedFollowMainRouteSig,
    beforeNetworkSend: params.beforeNetworkSend,
  });

  return {
    ...res,
    httpStatus: res.diagnostics.httpStatus ?? undefined,
  };
}

/**
 * UI「测试连接」功能：仅发送固定最小无隐私样例，与普通检索完全解耦互不阻塞 (P0-02 / P0-03 / P1-05 / v1.6.1 §2.5)
 * 失败时仅报告结构化错误码、HTTP 状态码、耗时、渠道/模型与白名单归一化 finishReason，严禁拼接模型原始返回文本！
 *
 * @param {Record<string, any>} config
 * @param {{ ctx?: any; signal?: AbortSignal }} [opts]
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
  const getLiveCtx = () => opts.ctx ?? getHostContext();
  const liveCtx = getLiveCtx();
  const accountHandle = getHostAccountHandle(liveCtx);

  if (config.stage1Mock?.enabled) {
    const res = await requestAuxiliarySelection(config, {
      systemPrompt: '只返回 JSON: {"summary":"ok","top_ids":["E001"]}',
      userPayload: '固定连接自检样例',
      candidateIds: ['E001'],
      signal: opts.signal || new AbortController().signal,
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

  const activeProf = getActiveProfile(config, accountHandle);
  const { controller: testController, cleanup: cleanupTestCtrl } = createLinkedAbortController(
    opts.signal,
    deadlineMs,
  );
  const taskRecord = {
    taskId: ++auxTaskSeq,
    kind: /** @type {'test'} */ ('test'),
    providerId: activeProf.provider,
    controller: testController,
  };
  isolatedNonRetrievalTasks.add(taskRecord);

  try {
    const res = await executeWithFailoverAndRetry(config, {
      systemPrompt:
        'You are a connectivity check endpoint. Reply strictly with pure JSON: {"summary":"ok","top_ids":[]}',
      userPayload: 'ping',
      maxOutputTokens: Math.min(
        1024,
        Math.max(256, Number(activeProf.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS),
      ),
      signal: testController.signal,
      deadlineMs,
      ctx: liveCtx,
      getLiveCtx,
      disableFailover: true,
    });

    const elapsedMs = Math.round(performance.now() - startedAt);
    const safeFinishReason = sanitizeFinishReason(res.diagnostics?.finishReason);
    const diag = {
      ...res.diagnostics,
      finishReason: safeFinishReason,
      rawPreview: '',
      elapsedMs,
    };

    if (!res.ok) {
      // P1-05 & v1.6.1 §2.5：严禁拼接模型原始返回文本或未受信任 finish_reason，仅包含白名单结构化诊断字段
      const extraParts = [];
      if (diag.provider) extraParts.push(`provider=${diag.provider}`);
      if (diag.model) extraParts.push(`model=${diag.model}`);
      if (diag.httpStatus) extraParts.push(`HTTP ${diag.httpStatus}`);
      if (diag.finishReason) extraParts.push(`finishReason=${diag.finishReason}`);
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
  } finally {
    isolatedNonRetrievalTasks.delete(taskRecord);
    cleanupTestCtrl();
  }
}
