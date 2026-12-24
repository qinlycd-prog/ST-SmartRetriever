// @ts-check
/**
 * ST-SmartRetriever 辅助模型 API 客户端 (apiClient.js)
 * 职责：
 * 1. 使用完全独立的 AbortController 管理辅助请求生命周期（严禁触碰主模型生成的 abort 回调）
 * 2. 阶段 1 支持全套固定 Mock 响应与故障演练场景（ok / delay_slow / timeout / http_429 / invalid_json / hallucinated_id / empty）
 * 3. 支持 OpenAI Compatible 与 Gemini Native 双协议请求与“测试连接”最小固定样例
 * 4. 严格执行 Base URL 域名与 API Key 来源一致性复核，以及全脱敏错误分类（不记录 Key、响应原文或对话正文）
 */

import { extractNormalizedOrigin } from './config.js';
import { abortableDelay } from './dataSources.js';

/**
 * 从模型返回文本中提取 JSON 对象（兼容可能前置的 <think> 思考块与包裹的 ```json 代码块）
 * @param {string} rawText
 * @returns {{ ok: true; data: any } | { ok: false; reason: string }}
 */
export function parseJsonFromModelText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, reason: 'empty_response' };
  }
  // 先剥离部分推理模型可能前置输出的 <think>...</think> 块，防止其中的花括号干扰 JSON 定位
  let cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();

  if (!cleaned) {
    return { ok: false, reason: 'empty_response' };
  }

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  } else {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      cleaned = cleaned.slice(firstBrace, lastBrace + 1);
    }
  }

  try {
    const parsed = JSON.parse(cleaned);
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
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
 * 执行阶段 1 Mock 响应与故障降级演练
 * @param {Record<string, any>} mockCfg
 * @param {ReadonlyArray<string>} candidateIds
 * @param {AbortSignal} signal
 * @returns {Promise<{ ok: true; data: any; httpStatus: number } | { ok: false; reason: string; httpStatus?: number }>}
 */
async function executeStage1MockRequest(mockCfg, candidateIds, signal) {
  const scenario = mockCfg?.scenario || 'ok';
  const baseDelay = Math.max(0, Number(mockCfg?.delayMs) || 200);

  const waitMs =
    scenario === 'delay_slow'
      ? 3500
      : scenario === 'timeout'
        ? 60000
        : baseDelay;

  try {
    await abortableDelay(waitMs, signal);
  } catch {
    return { ok: false, reason: 'aborted' };
  }

  switch (scenario) {
    case 'http_429':
      return { ok: false, reason: 'http_429', httpStatus: 429 };

    case 'invalid_json': {
      const parsed = parseJsonFromModelText('<<<NOT_VALID_JSON: {summary: unquoted>>>');
      return parsed.ok
        ? { ok: true, data: parsed.data, httpStatus: 200 }
        : { ok: false, reason: parsed.reason, httpStatus: 200 };
    }

    case 'hallucinated_id': {
      // 返回 1 个真实短 ID + 1 个快照外幻觉短 ID "E999"，触发 §4.5“舍弃摘要但保留有效原文”保护
      const realId = candidateIds[0] || 'E001';
      return {
        ok: true,
        httpStatus: 200,
        data: {
          summary: '这段摘要伴随了未知短 ID E999，按照规范 §4.5 应当自动被本地校验器丢弃以防幻觉。',
          top_ids: [realId, 'E999'],
        },
      };
    }

    case 'empty':
      return {
        ok: true,
        httpStatus: 200,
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
        httpStatus: 200,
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
 * 校验 API 配置中的凭证域名一致性（防止修改域名后误发旧 Key）
 * @param {Record<string, any>} apiCfg
 * @returns {{ valid: true; origin: string; apiKey: string } | { valid: false; reason: string }}
 */
function verifyApiEndpointAndKey(apiCfg) {
  const baseUrl = typeof apiCfg?.baseUrl === 'string' ? apiCfg.baseUrl.trim() : '';
  const origin = extractNormalizedOrigin(baseUrl);
  if (!origin) {
    return { valid: false, reason: 'invalid_base_url' };
  }
  const apiKey = typeof apiCfg?.apiKey === 'string' ? apiCfg.apiKey.trim() : '';
  const keyOrigin = typeof apiCfg?.apiKeyOrigin === 'string' ? apiCfg.apiKeyOrigin.trim() : '';

  if (apiKey && keyOrigin && keyOrigin !== origin) {
    // 严格阻断向新域名发送旧域名绑定的 API Key
    return { valid: false, reason: 'key_origin_mismatch' };
  }
  if (!apiKey) {
    return { valid: false, reason: 'missing_api_key' };
  }
  if (!apiCfg?.model || !String(apiCfg.model).trim()) {
    return { valid: false, reason: 'missing_model' };
  }
  return { valid: true, origin, apiKey };
}

/**
 * 分类 HTTP 状态码为脱敏错误类别
 * @param {number} status
 * @returns {string}
 */
function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return 'http_auth_error';
  if (status === 429) return 'http_429';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 400 && status < 500) return `http_${status}`;
  if (status >= 500) return 'http_5xx';
  return 'http_error';
}

/**
 * 规范化构造双协议最终请求端点 URL
 * @param {'openai' | 'gemini'} protocol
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
 * 发起真实双协议（OpenAI 兼容 / Gemini Native）JSON 请求
 * @param {Record<string, any>} apiCfg
 * @param {{ systemPrompt: string; userPayload: string; maxOutputTokens?: number }} payload
 * @param {AbortSignal} signal
 * @returns {Promise<{ ok: true; text: string; httpStatus: number } | { ok: false; reason: string; httpStatus?: number }>}
 */
async function executeRealProtocolRequest(apiCfg, payload, signal) {
  const cred = verifyApiEndpointAndKey(apiCfg);
  if (!cred.valid) {
    return { ok: false, reason: cred.reason };
  }

  const model = String(apiCfg.model).trim();
  const maxTokens = Math.max(128, Number(payload.maxOutputTokens || apiCfg.auxOutputReserve) || 1024);

  try {
    if (apiCfg.protocol === 'gemini') {
      const endpoint = resolveProtocolEndpointUrl('gemini', apiCfg.baseUrl, model);

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cred.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: payload.systemPrompt }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: payload.userPayload }],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: maxTokens,
            responseMimeType: 'application/json',
          },
        }),
        signal,
      });

      if (!res.ok) {
        return { ok: false, reason: classifyHttpStatus(res.status), httpStatus: res.status };
      }

      let body = null;
      try {
        body = await res.json();
      } catch {
        return { ok: false, reason: 'invalid_http_json', httpStatus: res.status };
      }

      if (body?.promptFeedback?.blockReason) {
        return { ok: false, reason: 'safety_blocked', httpStatus: res.status };
      }

      const parts = body?.candidates?.[0]?.content?.parts;
      const text = Array.isArray(parts)
        ? parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
        : '';

      if (!text.trim()) {
        return { ok: false, reason: 'empty_response', httpStatus: res.status };
      }
      return { ok: true, text, httpStatus: res.status };
    }

    // OpenAI Compatible API
    const endpoint = resolveProtocolEndpointUrl('openai', apiCfg.baseUrl, model);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cred.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: payload.systemPrompt },
          { role: 'user', content: payload.userPayload },
        ],
      }),
      signal,
    });

    if (!res.ok) {
      return { ok: false, reason: classifyHttpStatus(res.status), httpStatus: res.status };
    }

    let body = null;
    try {
      body = await res.json();
    } catch {
      return { ok: false, reason: 'invalid_http_json', httpStatus: res.status };
    }

    const msgContent = body?.choices?.[0]?.message?.content;
    const text =
      typeof msgContent === 'string'
        ? msgContent
        : Array.isArray(msgContent)
          ? msgContent.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '';

    if (!text.trim()) {
      return { ok: false, reason: 'empty_response', httpStatus: res.status };
    }
    return { ok: true, text, httpStatus: res.status };
  } catch (err) {
    if (signal.aborted || (/** @type {any} */ (err)?.name === 'AbortError')) {
      return { ok: false, reason: 'aborted' };
    }
    return { ok: false, reason: 'network_error' };
  }
}

/**
 * 请求辅助模型执行 JSON 检索浓缩（自动按配置路由至 Stage 1 Mock 或真实双协议接口）
 *
 * @param {Record<string, any>} config
 * @param {{
 *   systemPrompt: string;
 *   userPayload: string;
 *   candidateIds: ReadonlyArray<string>;
 *   signal: AbortSignal;
 *   deadlineMs: number;
 * }} params
 * @returns {Promise<{ ok: true; data: any; httpStatus?: number } | { ok: false; reason: string; httpStatus?: number }>}
 */
export async function requestAuxiliarySelection(config, params) {
  const { controller, cleanup, didTimeout } = createLinkedAbortController(
    params.signal,
    params.deadlineMs,
  );

  try {
    if (config.stage1Mock?.enabled) {
      const mockRes = await executeStage1MockRequest(
        config.stage1Mock,
        params.candidateIds,
        controller.signal,
      );
      if (!mockRes.ok && mockRes.reason === 'aborted' && didTimeout()) {
        return { ok: false, reason: 'timeout' };
      }
      return mockRes;
    }

    const rawRes = await executeRealProtocolRequest(
      config.api,
      {
        systemPrompt: params.systemPrompt,
        userPayload: params.userPayload,
        maxOutputTokens: config.api?.auxOutputReserve,
      },
      controller.signal,
    );

    if (!rawRes.ok) {
      if (rawRes.reason === 'aborted' && didTimeout()) {
        return { ok: false, reason: 'timeout' };
      }
      return rawRes;
    }

    const parsed = parseJsonFromModelText(rawRes.text);
    if (!parsed.ok) {
      return { ok: false, reason: parsed.reason, httpStatus: rawRes.httpStatus };
    }
    return { ok: true, data: parsed.data, httpStatus: rawRes.httpStatus };
  } finally {
    cleanup();
  }
}

/**
 * UI“测试连接”功能：仅发送固定最小无隐私样例，不携带任何用户聊天或设定正文 (§5.2)
 * @param {Record<string, any>} config
 * @returns {Promise<{ ok: boolean; statusText: string; latencyMs: number; httpStatus?: number }>}
 */
export async function testAuxiliaryConnection(config) {
  const startedAt = performance.now();
  const timeoutMs = Math.max(1000, (Number(config.api?.timeoutSec) || 8) * 1000);
  const deadlineMs = startedAt + timeoutMs;

  if (config.stage1Mock?.enabled) {
    const res = await requestAuxiliarySelection(config, {
      systemPrompt: '只返回 JSON: {"summary":"","top_ids":["E001"]}',
      userPayload: '固定连接自检样例',
      candidateIds: ['E001'],
      signal: new AbortController().signal,
      deadlineMs,
    });
    const latencyMs = Math.round(performance.now() - startedAt);
    return res.ok
      ? { ok: true, statusText: 'Mock 闭环自检成功', latencyMs, httpStatus: res.httpStatus ?? 200 }
      : { ok: false, statusText: `Mock 演练失败 (${res.reason})`, latencyMs, httpStatus: res.httpStatus };
  }

  const { controller, cleanup, didTimeout } = createLinkedAbortController(undefined, deadlineMs);
  try {
    const res = await executeRealProtocolRequest(
      config.api,
      {
        systemPrompt: 'You are a connectivity check endpoint. Reply strictly with JSON: {"summary":"ok","top_ids":[]}',
        userPayload: 'ping',
        maxOutputTokens: 128,
      },
      controller.signal,
    );
    const latencyMs = Math.round(performance.now() - startedAt);
    if (!res.ok) {
      const reason = res.reason === 'aborted' && didTimeout() ? 'timeout' : res.reason;
      return { ok: false, statusText: `连接失败 (${reason})`, latencyMs, httpStatus: res.httpStatus };
    }
    const parsed = parseJsonFromModelText(res.text);
    if (!parsed.ok) {
      return {
        ok: false,
        statusText: `连通但响应非合法 JSON (${parsed.reason})`,
        latencyMs,
        httpStatus: res.httpStatus,
      };
    }
    return { ok: true, statusText: '连接与 JSON 解析正常', latencyMs, httpStatus: res.httpStatus };
  } finally {
    cleanup();
  }
}
