// @ts-check
/**
 * ST-SmartRetriever v1.3 辅助模型 API 客户端与请求调度器 (apiClient.js)
 *
 * 核心能力：
 * 1. 独立 AbortController 生命周期管理（严禁调用宿主主生成的 abort 回调）
 * 2. 四模式协议支持：OpenAI Compatible / Gemini Native / Anthropic Native / 跟随主 API (follow_main)
 * 3. 多协议模型列表自动拉取 fetchModelsForProfile() + 会话内存缓存
 * 4. 退避重试（503 / 429 / 网络波动 / 单次超时，默认最多 2 次重试，剩余时间 < 3000ms 停止重试）
 * 5. 备用模型自动回退（主模型失败且剩余时间 >= 3000ms 时自动切换 fallbackModel 尝试 1 次）
 * 6. 宽容 JSON 提取器 extractJsonPayload() + 脱敏诊断字段（finishReason / rawPreview 120字 / attemptInfo）
 */

import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRIES,
  FOLLOW_MAIN_KEY_UNAVAILABLE_MESSAGE,
  MIN_RETRY_REMAINING_MS,
  PROVIDER_PRESETS,
  RETRY_BACKOFF_MS,
} from './constants.js';
import {
  extractNormalizedOrigin,
  getActiveProfile,
  hashStringFNV1a,
} from './config.js';
import { abortableDelay } from './dataSources.js';
import { getHostContext, resolveFollowMainConnection } from './hostAdapter.js';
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
 * @property {string} attemptInfo
 * @property {number | null} httpStatus
 */

/** @type {Map<string, string[]>} */
const modelsSessionCache = new Map();

/**
 * 清空模型列表会话缓存（供测试或强制重置使用）
 */
export function clearModelsSessionCache() {
  modelsSessionCache.clear();
}

/**
 * 规范化构造各协议生成请求端点 URL
 * @param {'openai' | 'gemini' | 'anthropic'} protocol
 * @param {string} rawBaseUrl
 * @param {string} rawModel
 * @returns {string}
 */
export function resolveProtocolEndpointUrl(protocol, rawBaseUrl, rawModel) {
  const cleanBase = rawBaseUrl.trim().replace(/\/+$/, '');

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

  if (protocol === 'anthropic') {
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
 * 规范化构造各协议 /models 列表拉取端点 URL (§3.1)
 * @param {'openai' | 'gemini' | 'anthropic'} protocol
 * @param {string} rawBaseUrl
 * @returns {string}
 */
export function resolveModelsEndpointUrl(protocol, rawBaseUrl) {
  let cleanBase = rawBaseUrl.trim().replace(/\/+$/, '');
  cleanBase = cleanBase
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
 * 校验独立渠道 Profile 的端点与凭证域名一致性（严防向新域名发送旧域名绑定的 API Key）
 * @param {import('./config.js').RetrieverApiProfile} profile
 * @param {{ requireModel?: boolean }} [opts]
 * @returns {{ valid: true; origin: string; apiKey: string; requiresKey: boolean } | { valid: false; reason: string }}
 */
function verifyProfileEndpointAndKey(profile, opts = {}) {
  const baseUrl = typeof profile?.baseUrl === 'string' ? profile.baseUrl.trim() : '';
  const origin = extractNormalizedOrigin(baseUrl);
  if (!origin) {
    return { valid: false, reason: 'invalid_base_url' };
  }

  const preset = PROVIDER_PRESETS[profile.provider];
  const requiresKey = preset ? Boolean(preset.requiresKey) : true;

  const apiKey = typeof profile?.apiKey === 'string' ? profile.apiKey.trim() : '';
  const keyOrigin = typeof profile?.apiKeyOrigin === 'string' ? profile.apiKeyOrigin.trim() : '';

  if (apiKey && keyOrigin && keyOrigin !== origin) {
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
  if (status === 503) return 'http_503';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 400 && status < 500) return `http_${status}`;
  if (status >= 500) return 'http_5xx';
  return 'http_error';
}

/**
 * 判断失败是否属于可退避重试的瞬态错误 (§4.1)
 * - 可重试：HTTP 503、HTTP 429、其他 5xx、网络异常、单次请求超时
 * - 不可重试：HTTP 400/401/403/404、missing_api_key、invalid_base_url、key_origin_mismatch 等
 * @param {string} reason
 * @param {number | null | undefined} httpStatus
 * @returns {boolean}
 */
function isRetryableTransientError(reason, httpStatus) {
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
    return false;
  }
  if (httpStatus === 503 || httpStatus === 429 || httpStatus === 502 || httpStatus === 504 || httpStatus === 408) {
    return true;
  }
  return (
    reason === 'http_503' ||
    reason === 'http_429' ||
    reason === 'http_5xx' ||
    reason === 'network_error' ||
    reason === 'attempt_timeout'
  );
}

/**
 * 判断主模型失败后是否允许尝试切换同一渠道下的备用模型 (§4.2)
 * （凭证缺失、401/403 鉴权失败或 URL 无效时不浪费备用模型请求）
 * @param {string} reason
 * @param {number | null | undefined} httpStatus
 * @returns {boolean}
 */
function canFallbackToSecondaryModel(reason, httpStatus) {
  if (httpStatus === 401 || httpStatus === 403) {
    return false;
  }
  if (
    [
      'missing_api_key',
      'invalid_base_url',
      'key_origin_mismatch',
      'follow_main_key_unavailable',
      'follow_main_context_unavailable',
      'follow_main_not_configured',
      'follow_main_unsupported_main_api',
      'aborted',
    ].includes(reason)
  ) {
    return false;
  }
  return true;
}

/**
 * 自动拉取指定 Profile 的可用模型列表 (§3.1 & §3.2)
 * 支持 OpenAI 兼容、Gemini 原生、Anthropic 原生与「跟随主 API」四种模式，严格保留原始大小写并按会话缓存。
 *
 * @param {import('./config.js').RetrieverApiProfile} profile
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
    // 1. 「跟随主 API」模式
    if (profile.provider === 'follow_main') {
      const conn = resolveFollowMainConnection(options.ctx ?? getHostContext());
      if (!conn.available) {
        return { ok: false, models: [], message: conn.userMessage };
      }

      if (conn.mode === 'direct_exposed' && conn.directProtocol && conn.directBaseUrl) {
        return fetchModelsForProfile(
          {
            ...profile,
            provider: conn.directProtocol === 'gemini' ? 'gemini_native' : conn.directProtocol,
            protocol: conn.directProtocol,
            baseUrl: conn.directBaseUrl,
            apiKey: conn.directApiKey || '',
            apiKeyOrigin: extractNormalizedOrigin(conn.directBaseUrl),
          },
          options,
        );
      }

      const cacheKey = `follow_main::${conn.source}::${conn.customUrl || ''}`;
      if (!options.forceRefresh && modelsSessionCache.has(cacheKey)) {
        const cachedList = modelsSessionCache.get(cacheKey) || [];
        return {
          ok: true,
          models: cachedList,
          cached: true,
          message: `已加载缓存模型列表（共 ${cachedList.length} 个）`,
        };
      }

      try {
        const res = await fetch('/api/backends/chat-completions/status', {
          method: 'POST',
          headers: conn.headers,
          body: JSON.stringify({
            chat_completion_source: conn.source,
            ...(conn.customUrl ? { custom_url: conn.customUrl } : {}),
            ...(conn.customApiFormat ? { custom_api_format: conn.customApiFormat } : {}),
            ...(conn.reverseProxy ? { reverse_proxy: conn.reverseProxy } : {}),
            ...(conn.proxyPassword ? { proxy_password: conn.proxyPassword } : {}),
          }),
          signal: controller.signal,
        });

        if (res.ok) {
          const body = await res.json();
          const rawArr = Array.isArray(body?.data)
            ? body.data
            : Array.isArray(body?.models)
              ? body.models
              : [];
          const list = extractAndSortModelIds(rawArr, conn.source === 'makersuite' ? 'gemini' : 'openai');
          if (conn.activeModel && !list.includes(conn.activeModel)) {
            list.unshift(conn.activeModel);
          }
          if (list.length > 0) {
            modelsSessionCache.set(cacheKey, list);
            return { ok: true, models: list, message: `成功从主 API 拉取 ${list.length} 个模型` };
          }
        }
      } catch {
        // 回退读取当前已选中的主模型
      }

      if (conn.activeModel) {
        return {
          ok: true,
          models: [conn.activeModel],
          message: `已获取当前主对话模型：${conn.activeModel}（也可手动填写同渠道其他模型）`,
        };
      }
      return {
        ok: false,
        models: [],
        message: '主 API 未返回模型列表，可直接留空（自动使用主模型）或手动填写模型 ID。',
      };
    }

    // 2. 独立渠道模式（OpenAI / Gemini / Anthropic）
    const cred = verifyProfileEndpointAndKey(profile, { requireModel: false });
    if (!cred.valid) {
      const msgMap = {
        invalid_base_url: '请先填写合法的 HTTP(S) Base URL。',
        missing_api_key: '请先填写当前渠道的 API Key 后再拉取模型。',
        key_origin_mismatch: '检测到 Base URL 域名与密钥不匹配，请重新输入 API Key。',
      };
      return {
        ok: false,
        models: [],
        message: msgMap[/** @type {keyof typeof msgMap} */ (cred.reason)] || `配置校验未通过 (${cred.reason})`,
      };
    }

    /** @type {'openai' | 'gemini' | 'anthropic'} */
    const protocol =
      profile.protocol === 'gemini' || profile.protocol === 'anthropic' ? profile.protocol : 'openai';
    const endpointBase = resolveModelsEndpointUrl(protocol, profile.baseUrl);
    const cacheKey = `${protocol}::${endpointBase.toLowerCase()}::${hashStringFNV1a(cred.apiKey)}`;

    if (!options.forceRefresh && modelsSessionCache.has(cacheKey)) {
      const cachedList = modelsSessionCache.get(cacheKey) || [];
      return {
        ok: true,
        models: cachedList,
        cached: true,
        message: `已读取缓存模型（共 ${cachedList.length} 个）`,
      };
    }

    let fetchUrl = endpointBase;
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json' };

    if (protocol === 'gemini') {
      const sep = fetchUrl.includes('?') ? '&' : '?';
      fetchUrl = `${fetchUrl}${sep}key=${encodeURIComponent(cred.apiKey)}`;
      headers['x-goog-api-key'] = cred.apiKey;
    } else if (protocol === 'anthropic') {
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
        message: `拉取模型失败 (HTTP ${res.status})，该渠道可能未开放 /models 接口，请直接手动输入模型 ID。`,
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
        message: '拉取模型失败（服务端返回非 JSON 格式），请手动输入模型 ID。',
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
        message: '接口连通但未解析到可用生成模型，请手动输入模型 ID。',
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
        ? '拉取模型超时，请检查网络或手动填写模型 ID。'
        : '拉取模型遇到网络或跨域错误，可直接手动填写模型 ID。',
    };
  } finally {
    cleanup();
  }
}

/**
 * 解析并去重排序各协议返回的模型数组（严格保留原始大小写）
 * @param {any[]} rawItems
 * @param {'openai' | 'gemini' | 'anthropic'} protocol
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
      // 仅保留支持 generateContent 的模型（若服务端返回了 supportedGenerationMethods 字段）
      if (
        Array.isArray(item.supportedGenerationMethods) &&
        !item.supportedGenerationMethods.includes('generateContent')
      ) {
        continue;
      }
      const rawName = typeof item.name === 'string' ? item.name.trim() : typeof item.id === 'string' ? item.id.trim() : '';
      const cleanName = rawName.replace(/^models\//, '');
      if (cleanName) unique.add(cleanName);
    } else {
      const rawId = typeof item.id === 'string' ? item.id.trim() : typeof item.name === 'string' ? item.name.trim() : '';
      if (rawId) unique.add(rawId);
    }
  }

  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}

/**
 * 执行离线 Mock 响应与故障降级演练
 * @param {Record<string, any>} mockCfg
 * @param {ReadonlyArray<string>} candidateIds
 * @param {AbortSignal} signal
 * @returns {Promise<{ ok: true; data: any; diagnostics: RequestDiagnostics } | { ok: false; reason: string; diagnostics: RequestDiagnostics }>}
 */
async function executeStage1MockRequest(mockCfg, candidateIds, signal) {
  const scenario = mockCfg?.scenario || 'ok';
  const baseDelay = Math.max(0, Number(mockCfg?.delayMs) || 200);
  const attemptInfo = `provider=mock | model=mock-${scenario} | attempt=1/1 | fallback=false`;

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
      diagnostics: { finishReason: null, rawPreview: '', attemptInfo, httpStatus: null },
    };
  }

  switch (scenario) {
    case 'http_429':
      return {
        ok: false,
        reason: 'http_429',
        diagnostics: {
          finishReason: null,
          rawPreview: 'Mock 429 Rate Limit Exceeded',
          attemptInfo,
          httpStatus: 429,
        },
      };

    case 'invalid_json': {
      const rawBad = '<<<NOT_VALID_JSON: {summary: unquoted>>>';
      const parsed = extractJsonPayload(rawBad);
      return parsed.ok
        ? {
            ok: true,
            data: parsed.data,
            diagnostics: { finishReason: 'stop', rawPreview: parsed.rawPreview, attemptInfo, httpStatus: 200 },
          }
        : {
            ok: false,
            reason: parsed.reason,
            diagnostics: { finishReason: 'stop', rawPreview: parsed.rawPreview, attemptInfo, httpStatus: 200 },
          };
    }

    case 'hallucinated_id': {
      const realId = candidateIds[0] || 'E001';
      return {
        ok: true,
        diagnostics: { finishReason: 'stop', rawPreview: '', attemptInfo, httpStatus: 200 },
        data: {
          summary: '这段摘要伴随了未知短 ID E999，按照规范 §4.5 应当自动被本地校验器丢弃以防幻觉。',
          top_ids: [realId, 'E999'],
        },
      };
    }

    case 'empty':
      return {
        ok: true,
        diagnostics: { finishReason: 'stop', rawPreview: '{"summary":"","top_ids":[]}', attemptInfo, httpStatus: 200 },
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
        diagnostics: { finishReason: 'stop', rawPreview: '', attemptInfo, httpStatus: 200 },
        data: {
          summary:
            '当前处于王都夜间宵禁时段，白银议会狮鹫卫队正在内城区巡逻。主角随身携带有可逆转十二秒局势但伴随霜纹失温代价的星辉怀表，若需规避盘查或寻求炼金支援，可前往旧港“独眼海鸥”酒馆暗门后的地下黑市雾灯巷。',
          top_ids: picked,
        },
      };
    }
  }
}

/**
 * 执行单次指定模型的 HTTP 协议调用（不含重试循环，返回原始文本、HTTP 状态码与 finishReason）
 *
 * @param {import('./config.js').RetrieverApiProfile} profile
 * @param {string} targetModel
 * @param {{ systemPrompt: string; userPayload: string; maxOutputTokens: number; ctx?: any }} payload
 * @param {AbortSignal} signal
 * @returns {Promise<(
 *   | { ok: true; text: string; httpStatus: number; finishReason: string | null }
 *   | { ok: false; reason: string; httpStatus: number | null; finishReason: string | null; rawPreview: string; userMessage?: string }
 * )>}
 */
async function executeSingleProtocolAttempt(profile, targetModel, payload, signal) {
  const maxTokens = Math.max(128, Number(payload.maxOutputTokens || profile.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS);

  // 1. 「跟随主 API」模式 (§2.3)
  if (profile.provider === 'follow_main') {
    const conn = resolveFollowMainConnection(payload.ctx ?? getHostContext());
    if (!conn.available) {
      return {
        ok: false,
        reason: 'follow_main_key_unavailable',
        httpStatus: null,
        finishReason: null,
        rawPreview: '',
        userMessage: conn.userMessage,
      };
    }

    const effectiveModel = targetModel || conn.activeModel;
    if (!effectiveModel) {
      return {
        ok: false,
        reason: 'missing_model',
        httpStatus: null,
        finishReason: null,
        rawPreview: '',
        userMessage: '主 API 当前未选择模型，请先在酒馆连接主模型或在扩展中指定模型 ID。',
      };
    }

    // 若宿主在无后端桥接场景直接暴露了协议/密钥，则转入对应协议直连
    if (conn.mode === 'direct_exposed' && conn.directProtocol && conn.directBaseUrl) {
      const syntheticProfile = {
        ...profile,
        provider: conn.directProtocol === 'gemini' ? 'gemini_native' : conn.directProtocol,
        protocol: conn.directProtocol,
        baseUrl: conn.directBaseUrl,
        apiKey: conn.directApiKey || '',
        apiKeyOrigin: extractNormalizedOrigin(conn.directBaseUrl),
      };
      return executeSingleProtocolAttempt(syntheticProfile, effectiveModel, payload, signal);
    }

    try {
      const res = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: conn.headers,
        body: JSON.stringify({
          chat_completion_source: conn.source,
          model: effectiveModel,
          temperature: 0.1,
          max_tokens: maxTokens,
          stream: false,
          messages: [
            { role: 'system', content: payload.systemPrompt },
            { role: 'user', content: payload.userPayload },
          ],
          ...(conn.source === 'custom' && conn.customUrl ? { custom_url: conn.customUrl } : {}),
          ...(conn.source === 'custom' && conn.customApiFormat
            ? { custom_api_format: conn.customApiFormat }
            : {}),
          ...(conn.reverseProxy ? { reverse_proxy: conn.reverseProxy } : {}),
          ...(conn.proxyPassword ? { proxy_password: conn.proxyPassword } : {}),
        }),
        signal,
      });

      const rawBodyText = await res.text();
      if (!res.ok) {
        const isMissingSecretOrUnsupported =
          res.status === 404 ||
          /secret|api[_ -]?key|unauthorized|unsupported endpoint/i.test(rawBodyText);
        return {
          ok: false,
          reason:
            res.status === 404
              ? 'follow_main_key_unavailable'
              : classifyHttpStatus(res.status),
          httpStatus: res.status,
          finishReason: null,
          rawPreview: '',
          userMessage: isMissingSecretOrUnsupported
            ? FOLLOW_MAIN_KEY_UNAVAILABLE_MESSAGE
            : undefined,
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
        };
      }

      if (body?.error) {
        const errMsg = typeof body.error === 'string' ? body.error : JSON.stringify(body.error);
        return {
          ok: false,
          reason: /secret|api[_ -]?key/i.test(errMsg) ? 'follow_main_key_unavailable' : 'upstream_error',
          httpStatus: res.status,
          finishReason: null,
          rawPreview: buildSanitizedRawPreview(errMsg),
          userMessage: /secret|api[_ -]?key/i.test(errMsg) ? FOLLOW_MAIN_KEY_UNAVAILABLE_MESSAGE : undefined,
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
        };
      }
      if (!extracted.text.trim()) {
        return {
          ok: false,
          reason: 'empty_response',
          httpStatus: res.status,
          finishReason: extracted.finishReason,
          rawPreview: buildSanitizedRawPreview(rawBodyText),
        };
      }
      return {
        ok: true,
        text: extracted.text,
        httpStatus: res.status,
        finishReason: extracted.finishReason,
      };
    } catch (err) {
      if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
        return { ok: false, reason: 'aborted', httpStatus: null, finishReason: null, rawPreview: '' };
      }
      return { ok: false, reason: 'network_error', httpStatus: null, finishReason: null, rawPreview: '' };
    }
  }

  // 2. 独立渠道模式（OpenAI / Gemini / Anthropic）
  const cred = verifyProfileEndpointAndKey({ ...profile, model: targetModel });
  if (!cred.valid) {
    return {
      ok: false,
      reason: cred.reason,
      httpStatus: null,
      finishReason: null,
      rawPreview: '',
    };
  }

  /** @type {'openai' | 'gemini' | 'anthropic'} */
  const protocol =
    profile.protocol === 'gemini' || profile.protocol === 'anthropic' ? profile.protocol : 'openai';
  const preset = PROVIDER_PRESETS[profile.provider];
  const useJsonFormat =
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

      // 原生 Gemini 可选 thinkingBudget（如设为 0 关闭思考避免挤占输出预算）(§5.1)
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
    } else if (protocol === 'anthropic') {
      // Anthropic (Claude) 原生 Messages API (§5.1)
      endpoint = resolveProtocolEndpointUrl('anthropic', profile.baseUrl, targetModel);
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
      // OpenAI Compatible API (§5.1)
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

      if (useJsonFormat) {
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
        rawPreview: '',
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
      };
    }

    if (!extracted.text.trim()) {
      return {
        ok: false,
        reason: 'empty_response',
        httpStatus: res.status,
        finishReason: extracted.finishReason,
        rawPreview: buildSanitizedRawPreview(rawBodyText),
      };
    }

    return {
      ok: true,
      text: extracted.text,
      httpStatus: res.status,
      finishReason: extracted.finishReason,
    };
  } catch (err) {
    if (signal.aborted || /** @type {any} */ (err)?.name === 'AbortError') {
      return { ok: false, reason: 'aborted', httpStatus: null, finishReason: null, rawPreview: '' };
    }
    return { ok: false, reason: 'network_error', httpStatus: null, finishReason: null, rawPreview: '' };
  }
}

/**
 * 带退避重试（受总等待上限与 3000ms 剩余阈值约束）与备用模型自动回退的统一请求调度器 (§4.1 & §4.2)
 *
 * @param {Record<string, any>} config
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   maxOutputTokens?: number;
 *   signal?: AbortSignal;
 *   deadlineMs: number;
 *   ctx?: any;
 * }} params
 * @returns {Promise<(
 *   | { ok: true; data: { summary: string; top_ids: any[] }; diagnostics: RequestDiagnostics }
 *   | { ok: false; reason: string; diagnostics: RequestDiagnostics; userMessage?: string }
 * )>}
 */
async function executeWithRetryAndFallback(config, params) {
  const baseProf = getActiveProfile(config);
  const profile =
    config?.api &&
    typeof config.api === 'object' &&
    baseProf.provider !== 'follow_main' &&
    (config.api.baseUrl !== baseProf.baseUrl ||
      config.api.apiKey !== baseProf.apiKey ||
      config.api.apiKeyOrigin !== baseProf.apiKeyOrigin)
      ? {
          ...baseProf,
          protocol: config.api.protocol || baseProf.protocol,
          baseUrl: config.api.baseUrl ?? baseProf.baseUrl,
          apiKey: config.api.apiKey ?? baseProf.apiKey,
          apiKeyOrigin: config.api.apiKeyOrigin ?? baseProf.apiKeyOrigin,
          model: config.api.model ?? baseProf.model,
        }
      : baseProf;
  const maxRetries = Math.max(0, Math.min(3, Number(config.api?.maxRetries ?? DEFAULT_MAX_RETRIES)));
  const maxPrimaryAttempts = 1 + maxRetries;
  const maxOutputTokens = Number(params.maxOutputTokens || profile.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS;

  const { controller: totalController, cleanup: cleanupTotal, didTimeout: didTotalTimeout } =
    createLinkedAbortController(params.signal, params.deadlineMs);

  const primaryModel = String(profile.model || '').trim();
  const fallbackModel = String(profile.fallbackModel || '').trim();
  const hasDistinctFallback = Boolean(fallbackModel && fallbackModel !== primaryModel);

  /** @type {RequestDiagnostics} */
  let lastDiagnostics = {
    finishReason: null,
    rawPreview: '',
    attemptInfo: `provider=${profile.provider} | model=${primaryModel || 'auto'} | attempt=1/${maxPrimaryAttempts} | fallback=false`,
    httpStatus: null,
  };
  let lastReason = 'unknown_error';
  /** @type {string | undefined} */
  let lastUserMessage;

  /**
   * 运行单次尝试并完成宽容 JSON 解析
   * @param {string} modelToUse
   * @param {number} attemptIndex 1-based
   * @param {number} totalAttemptsForStage
   * @param {boolean} isFallback
   */
  const runOneAttempt = async (modelToUse, attemptIndex, totalAttemptsForStage, isFallback) => {
    const labelModel = modelToUse || (profile.provider === 'follow_main' ? 'main-auto' : 'unset');
    const attemptInfo = `provider=${profile.provider} | model=${labelModel} | attempt=${attemptIndex}/${totalAttemptsForStage} | fallback=${isFallback}`;

    const remainingNow = params.deadlineMs - performance.now();
    const hasSubsequentChance =
      (!isFallback && attemptIndex < totalAttemptsForStage) || (!isFallback && hasDistinctFallback);

    // 若总剩余时间充裕 (>= 7000ms) 且仍有后续重试/备用模型机会，为单次请求分配子超时，避免单次死连接耗尽全部预算
    const perAttemptDeadline =
      hasSubsequentChance && remainingNow >= 7000
        ? performance.now() + Math.max(3500, Math.floor(remainingNow * 0.55))
        : params.deadlineMs;

    const { controller: attemptCtrl, cleanup: cleanupAttempt, didTimeout: didAttemptTimeout } =
      createLinkedAbortController(totalController.signal, perAttemptDeadline);

    try {
      const res = await executeSingleProtocolAttempt(
        profile,
        modelToUse,
        {
          systemPrompt: params.systemPrompt,
          userPayload: params.userPayload,
          maxOutputTokens,
          ctx: params.ctx,
        },
        attemptCtrl.signal,
      );

      if (!res.ok) {
        let mappedReason = res.reason;
        if (mappedReason === 'aborted') {
          if (didTotalTimeout()) {
            mappedReason = 'timeout';
          } else if (didAttemptTimeout() && !totalController.signal.aborted) {
            mappedReason = 'attempt_timeout';
          }
        }
        return {
          ok: /** @type {const} */ (false),
          reason: mappedReason,
          userMessage: res.userMessage,
          diagnostics: {
            finishReason: res.finishReason,
            rawPreview: res.rawPreview,
            attemptInfo,
            httpStatus: res.httpStatus,
          },
        };
      }

      const parsed = extractJsonPayload(res.text);
      if (!parsed.ok) {
        return {
          ok: /** @type {const} */ (false),
          reason: parsed.reason,
          diagnostics: {
            finishReason: res.finishReason,
            rawPreview: parsed.rawPreview,
            attemptInfo,
            httpStatus: res.httpStatus,
          },
        };
      }

      return {
        ok: /** @type {const} */ (true),
        data: parsed.data,
        diagnostics: {
          finishReason: res.finishReason,
          rawPreview: parsed.rawPreview,
          attemptInfo,
          httpStatus: res.httpStatus,
        },
      };
    } finally {
      cleanupAttempt();
    }
  };

  try {
    // ================= 阶段 1：主模型尝试 + 指数退避重试 =================
    for (let attempt = 1; attempt <= maxPrimaryAttempts; attempt += 1) {
      if (totalController.signal.aborted) {
        lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
        break;
      }

      const attemptRes = await runOneAttempt(primaryModel, attempt, maxPrimaryAttempts, false);
      lastDiagnostics = attemptRes.diagnostics;

      if (attemptRes.ok) {
        return attemptRes;
      }

      lastReason = attemptRes.reason;
      lastUserMessage = attemptRes.userMessage;

      if (attempt >= maxPrimaryAttempts) {
        break;
      }
      if (!isRetryableTransientError(attemptRes.reason, attemptRes.diagnostics.httpStatus)) {
        break;
      }

      // 每次发起重试前检查剩余时间：不足 3000ms 不再重试 (§4.1)
      const remainingBeforeRetry = params.deadlineMs - performance.now();
      if (remainingBeforeRetry < MIN_RETRY_REMAINING_MS) {
        break;
      }

      const backoffMs = RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)] || 1000;
      if (remainingBeforeRetry - backoffMs <= 250) {
        break;
      }

      try {
        await abortableDelay(backoffMs, totalController.signal);
      } catch {
        lastReason = didTotalTimeout() ? 'timeout' : 'aborted';
        break;
      }

      // 退避等待结束后再次核对剩余时间
      if (params.deadlineMs - performance.now() < 500) {
        break;
      }
    }

    // 若单次尝试超时退出重试循环，将其归类为标准 timeout
    if (lastReason === 'attempt_timeout') {
      lastReason = 'timeout';
    }

    // ================= 阶段 2：备用模型回退 (§4.2) =================
    const remainingForFallback = params.deadlineMs - performance.now();
    if (
      hasDistinctFallback &&
      !totalController.signal.aborted &&
      remainingForFallback >= MIN_RETRY_REMAINING_MS &&
      canFallbackToSecondaryModel(lastReason, lastDiagnostics.httpStatus)
    ) {
      const fbRes = await runOneAttempt(fallbackModel, 1, 1, true);
      lastDiagnostics = fbRes.diagnostics;
      if (fbRes.ok) {
        return fbRes;
      }
      lastReason = fbRes.reason === 'attempt_timeout' ? 'timeout' : fbRes.reason;
      lastUserMessage = fbRes.userMessage;
    }

    return {
      ok: false,
      reason: lastReason,
      diagnostics: lastDiagnostics,
      userMessage: lastUserMessage,
    };
  } finally {
    cleanupTotal();
  }
}

/**
 * 请求辅助模型执行 JSON 检索浓缩（自动路由离线 Mock 或 v1.3 多协议重试/回退调度器）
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

  const res = await executeWithRetryAndFallback(config, {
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
 * UI「测试连接」功能：仅发送固定最小无隐私样例，返回含脱敏诊断摘要的完整状态 (§5.2 & §5.3)
 * @param {Record<string, any>} config
 * @param {{ ctx?: any }} [opts]
 * @returns {Promise<{
 *   ok: boolean;
 *   statusText: string;
 *   latencyMs: number;
 *   httpStatus?: number;
 *   diagnostics?: RequestDiagnostics;
 * }>}
 */
export async function testAuxiliaryConnection(config, opts = {}) {
  const startedAt = performance.now();
  const timeoutMs = Math.max(1000, (Number(config.api?.timeoutSec) || 8) * 1000);
  const deadlineMs = startedAt + timeoutMs;

  if (config.stage1Mock?.enabled) {
    const res = await requestAuxiliarySelection(config, {
      systemPrompt: '只返回 JSON: {"summary":"ok","top_ids":["E001"]}',
      userPayload: '固定连接自检样例',
      candidateIds: ['E001'],
      signal: new AbortController().signal,
      deadlineMs,
    });
    const latencyMs = Math.round(performance.now() - startedAt);
    return res.ok
      ? {
          ok: true,
          statusText: 'Mock 闭环自检成功',
          latencyMs,
          httpStatus: res.httpStatus ?? 200,
          diagnostics: res.diagnostics,
        }
      : {
          ok: false,
          statusText: `Mock 演练失败 (${res.reason})`,
          latencyMs,
          httpStatus: res.httpStatus,
          diagnostics: res.diagnostics,
        };
  }

  const res = await executeWithRetryAndFallback(config, {
    systemPrompt:
      'You are a connectivity check endpoint. Reply strictly with pure JSON: {"summary":"ok","top_ids":[]}',
    userPayload: 'ping',
    maxOutputTokens: Math.min(
      1024,
      Math.max(256, Number(getActiveProfile(config).maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS),
    ),
    deadlineMs,
    ctx: opts.ctx,
  });

  const latencyMs = Math.round(performance.now() - startedAt);
  if (!res.ok) {
    const diag = res.diagnostics;
    const extraParts = [];
    if (diag?.finishReason) extraParts.push(`finishReason=${diag.finishReason}`);
    if (diag?.rawPreview) extraParts.push(`preview="${diag.rawPreview}"`);
    const extraSuffix = extraParts.length > 0 ? ` [${extraParts.join(', ')}]` : '';

    const baseMsg =
      res.userMessage ||
      (res.reason === 'empty_response' || res.reason === 'invalid_json'
        ? `连通但响应未通过 JSON 解析 (${res.reason})`
        : `连接失败 (${res.reason})`);

    return {
      ok: false,
      statusText: `${baseMsg}${extraSuffix}`,
      latencyMs,
      httpStatus: diag?.httpStatus ?? undefined,
      diagnostics: diag,
    };
  }

  const usedFallback = res.diagnostics.attemptInfo.includes('fallback=true');
  return {
    ok: true,
    statusText: usedFallback
      ? `连接成功（已自动回退至备用模型 | ${res.diagnostics.attemptInfo}）`
      : '连接与 JSON 解析正常',
    latencyMs,
    httpStatus: res.diagnostics.httpStatus ?? 200,
    diagnostics: res.diagnostics,
  };
}
