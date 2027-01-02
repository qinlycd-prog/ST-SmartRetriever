/**
 * ST-SmartRetriever 运行时发包透视镜缓存（v2.0.11 P3）
 *
 * 设计红线：
 * 1. 纯内存缓存，绝不落盘、绝不写入配置或世界书。
 * 2. 按会话 spaceId 严格隔离，切会话立即清空上一会话快照，防止私密正文串聊泄露。
 * 3. 写入前强制脱敏，绝不记录或显示任何 API Key、Authorization 头、私钥 PEM 或 Token。
 */

import { estimateTokensConservative } from './promptBuilder.js';

/**
 * 防御性脱敏：剥离可能误入文本的 API Key / Bearer / 私钥片段
 * @param {any} input
 * @returns {string}
 */
export function redactInspectorSecrets(input) {
  let str = String(input ?? '');
  if (!str) return '';
  str = str.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]');
  str = str.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED_PRIVATE_KEY]');
  str = str.replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  str = str.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  str = str.replace(/\b(Authorization\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  str = str.replace(/\b(x-api-key\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  str = str.replace(/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
  str = str.replace(/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{10,})\b/g, '[REDACTED_API_KEY]');
  str = str.replace(/\b(AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED_API_KEY]');
  str = str.replace(/\b(ya29\.[0-9A-Za-z._-]{10,})\b/g, '[REDACTED_TOKEN]');
  str = str.replace(/\b(gh[pousr]_[A-Za-z0-9_]{12,})\b/g, '[REDACTED_TOKEN]');
  str = str.replace(/("(?:private_key|api_key|apiKey|access_token|refresh_token|authorization|cookie)"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2');
  str = str.replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  return str;
}

/** @type {string} */
let activeSessionKey = '';

/**
 * @typedef {{
 *   sessionKey: string;
 *   mainInjection: Record<string, any> | null;
 *   liveStateCall: Record<string, any> | null;
 *   extractionCall: Record<string, any> | null;
 * }} InspectorSessionBundle
 */

/** @type {InspectorSessionBundle} */
let currentBundle = {
  sessionKey: '',
  mainInjection: null,
  liveStateCall: null,
  extractionCall: null,
};

/** @type {Set<() => void>} */
const inspectorListeners = new Set();

function notifyInspectorListeners() {
  for (const fn of inspectorListeners) {
    try {
      fn();
    } catch {
      // 忽略单个监听异常
    }
  }
}

/**
 * @param {string} sessionKey
 */
function ensureSessionBucket(sessionKey) {
  const cleanKey = String(sessionKey || '').trim();
  if (cleanKey !== activeSessionKey) {
    activeSessionKey = cleanKey;
    currentBundle = {
      sessionKey: cleanKey,
      mainInjection: null,
      liveStateCall: null,
      extractionCall: null,
    };
  }
}

/**
 * 切换会话时立即清空上一会话的透视快照（防止跨会话串显私密正文）
 * @param {string} nextSessionKey
 */
export function switchInspectorSession(nextSessionKey) {
  const cleanKey = String(nextSessionKey || '').trim();
  if (cleanKey === activeSessionKey) return;
  activeSessionKey = cleanKey;
  currentBundle = {
    sessionKey: cleanKey,
    mainInjection: null,
    liveStateCall: null,
    extractionCall: null,
  };
  notifyInspectorListeners();
}

/**
 * 主动清空当前内存透视快照
 */
export function clearInspectorSnapshots() {
  currentBundle = {
    sessionKey: activeSessionKey,
    mainInjection: null,
    liveStateCall: null,
    extractionCall: null,
  };
  notifyInspectorListeners();
}

/**
 * 订阅透视镜变更
 * @param {() => void} listener
 * @returns {() => void}
 */
export function subscribeInspector(listener) {
  if (typeof listener === 'function') {
    inspectorListeners.add(listener);
  }
  return () => inspectorListeners.delete(listener);
}

/**
 * 记录最近一次主 AI 实际注入快照
 * @param {string} sessionKey
 * @param {{
 *   promptText?: string;
 *   triggerPromptText?: string;
 *   hitItems?: Array<{ type: string; code?: string; title: string; source?: string }>;
 *   liveStateIncluded?: boolean;
 *   estimatedTokens?: number;
 *   injectionMode?: string;
 *   note?: string;
 * }} payload
 */
export function recordMainInjectionSnapshot(sessionKey, payload) {
  ensureSessionBucket(sessionKey);
  const promptText = redactInspectorSecrets(payload?.promptText || '');
  const triggerPromptText = redactInspectorSecrets(payload?.triggerPromptText || '');
  const fullText = [promptText, triggerPromptText].filter(Boolean).join('\n\n---\n\n');
  const charCount = fullText.length;
  const estimatedTokens = Number.isFinite(Number(payload?.estimatedTokens))
    ? Number(payload.estimatedTokens)
    : estimateTokensConservative(fullText);
  const hitItems = Array.isArray(payload?.hitItems)
    ? payload.hitItems.map((it) => ({
        type: String(it?.type || '条目'),
        code: String(it?.code || ''),
        title: redactInspectorSecrets(it?.title || ''),
        source: String(it?.source || ''),
      }))
    : [];

  currentBundle.mainInjection = {
    sessionKey: activeSessionKey,
    timestamp: new Date().toISOString(),
    promptText,
    triggerPromptText,
    fullText,
    charCount,
    estimatedTokens,
    hitItems,
    liveStateIncluded: Boolean(payload?.liveStateIncluded),
    injectionMode: String(payload?.injectionMode || ''),
    note: redactInspectorSecrets(payload?.note || ''),
  };
  notifyInspectorListeners();
}

/**
 * 归一化并脱敏多角色发包消息数组（v2.0.12 M1）
 * @param {any} rawMessages
 * @returns {Array<{ role: string; name: string; content: string }>}
 */
function normalizeInspectorMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages
    .filter((m) => m && typeof m === 'object' && typeof m.content === 'string')
    .map((m) => ({
      role: String(m.role || 'user').toLowerCase(),
      name: redactInspectorSecrets(m.name || ''),
      content: redactInspectorSecrets(m.content || ''),
    }));
}

/**
 * 记录最近一次高频实时状态 / AR 辅助 AI 调用快照（含多段 messages 与 <thought> 思考要点）
 * @param {string} sessionKey
 * @param {{
 *   triggerSource?: string;
 *   systemPrompt?: string;
 *   userPayload?: string;
 *   messages?: Array<{ role: string; name?: string; content: string }>;
 *   thought?: string;
 *   rawResponse?: string;
 *   elapsedMs?: number;
 *   parseOk?: boolean;
 *   parseReason?: string;
 *   provider?: string;
 *   model?: string;
 *   arCode?: string;
 * }} payload
 */
export function recordLiveStateCallSnapshot(sessionKey, payload) {
  ensureSessionBucket(sessionKey);
  const messages = normalizeInspectorMessages(payload?.messages);
  const systemPrompt = redactInspectorSecrets(payload?.systemPrompt || '');
  const userPayload = redactInspectorSecrets(payload?.userPayload || '');
  const thought = redactInspectorSecrets(payload?.thought || '');
  const rawResponse = redactInspectorSecrets(payload?.rawResponse || '');
  const msgCombined =
    messages.length > 0
      ? messages.map((m) => `[${m.role.toUpperCase()}${m.name ? ` · ${m.name}` : ''}]\n${m.content}`).join('\n\n')
      : `${systemPrompt}\n${userPayload}`;
  const totalText = `${msgCombined}\n${rawResponse}`;
  currentBundle.liveStateCall = {
    sessionKey: activeSessionKey,
    timestamp: new Date().toISOString(),
    triggerSource: String(payload?.triggerSource || 'manual'),
    systemPrompt,
    userPayload,
    messages,
    thought,
    rawResponse,
    elapsedMs: Math.round(Number(payload?.elapsedMs) || 0),
    parseOk: Boolean(payload?.parseOk),
    parseReason: String(payload?.parseReason || ''),
    provider: String(payload?.provider || ''),
    model: String(payload?.model || ''),
    arCode: String(payload?.arCode || ''),
    charCount: totalText.length,
    estimatedTokens: estimateTokensConservative(totalText),
  };
  notifyInspectorListeners();
}

/**
 * 记录最近一次前尘提炼 / AM 辅助 AI 调用快照（含多段 messages 与 <thought> 思考要点）
 * @param {string} sessionKey
 * @param {{
 *   triggerSource?: string;
 *   rangeLabel?: string;
 *   systemPrompt?: string;
 *   userPayload?: string;
 *   messages?: Array<{ role: string; name?: string; content: string }>;
 *   thought?: string;
 *   rawResponse?: string;
 *   elapsedMs?: number;
 *   parseOk?: boolean;
 *   parseReason?: string;
 *   provider?: string;
 *   model?: string;
 *   summaryBrief?: string;
 * }} payload
 */
export function recordExtractionCallSnapshot(sessionKey, payload) {
  ensureSessionBucket(sessionKey);
  const messages = normalizeInspectorMessages(payload?.messages);
  const systemPrompt = redactInspectorSecrets(payload?.systemPrompt || '');
  const userPayload = redactInspectorSecrets(payload?.userPayload || '');
  const thought = redactInspectorSecrets(payload?.thought || '');
  const rawResponse = redactInspectorSecrets(payload?.rawResponse || '');
  const msgCombined =
    messages.length > 0
      ? messages.map((m) => `[${m.role.toUpperCase()}${m.name ? ` · ${m.name}` : ''}]\n${m.content}`).join('\n\n')
      : `${systemPrompt}\n${userPayload}`;
  const totalText = `${msgCombined}\n${rawResponse}`;
  currentBundle.extractionCall = {
    sessionKey: activeSessionKey,
    timestamp: new Date().toISOString(),
    triggerSource: String(payload?.triggerSource || 'manual'),
    rangeLabel: String(payload?.rangeLabel || ''),
    systemPrompt,
    userPayload,
    messages,
    thought,
    rawResponse,
    elapsedMs: Math.round(Number(payload?.elapsedMs) || 0),
    parseOk: Boolean(payload?.parseOk),
    parseReason: String(payload?.parseReason || ''),
    provider: String(payload?.provider || ''),
    model: String(payload?.model || ''),
    summaryBrief: redactInspectorSecrets(payload?.summaryBrief || ''),
    charCount: totalText.length,
    estimatedTokens: estimateTokensConservative(totalText),
  };
  notifyInspectorListeners();
}

/**
 * 读取指定会话的透视快照（若会话不匹配，立即返回空包绝不串显）
 * @param {string} sessionKey
 * @returns {InspectorSessionBundle}
 */
export function getInspectorSnapshotForSession(sessionKey) {
  const cleanKey = String(sessionKey || '').trim();
  if (!cleanKey || cleanKey !== activeSessionKey) {
    return {
      sessionKey: cleanKey,
      mainInjection: null,
      liveStateCall: null,
      extractionCall: null,
    };
  }
  return {
    sessionKey: currentBundle.sessionKey,
    mainInjection: currentBundle.mainInjection,
    liveStateCall: currentBundle.liveStateCall,
    extractionCall: currentBundle.extractionCall,
  };
}
