// @ts-check
/**
 * ST-SmartRetriever 宿主适配层 (TauriTavern v2.5.1+ / SillyTavern 1.20.1+)
 * 职责：
 * 1. 统一封装 SillyTavern.getContext() 获取世界书列表、刷新、读取及异常兜底（兼容 ST 1.19.1 / 1.20.1+）
 * 2. 检测所选世界书与宿主原生绑定（全局、角色、聊天、人设）的重叠状态，供 UI 预警（绝不篡改用户配置）
 * 3. 识别生成类型，仅放行普通单聊发送、swipe 与 regenerate
 * 4. 在未经清洗的拦截器入参 chat 尾部检测工具续轮（TT role:'tool'/tool_calls、ST extra.tool_invocations）
 * 5. 可靠定位本轮用户消息（严禁盲删入参末条，无法定位时保守跳过，禁止退回更早用户发言）
 * 6. 从 getContext().chat 快照匹配提取干净可见正文（排除附件拼接、推理块、隐藏消息与工具结果）
 *
 * 权限边界：本模块绝不调用 setExtensionPrompt，宿主写入权仅归属 flowController.js。
 */

import { EXT_FULL_NAME } from './config.js';
import { FOLLOW_MAIN_NOT_CONNECTED_MESSAGE } from './constants.js';

const FALLBACK_PROMPT_TYPES = Object.freeze({
  NONE: -1,
  IN_PROMPT: 0,
  IN_CHAT: 1,
  BEFORE_PROMPT: 2,
});

const FALLBACK_PROMPT_ROLES = Object.freeze({
  SYSTEM: 0,
  USER: 1,
  ASSISTANT: 2,
});

/** @type {{ types: typeof FALLBACK_PROMPT_TYPES; roles: typeof FALLBACK_PROMPT_ROLES } | null} */
let cachedPromptEnums = null;

/** @type {any | null} */
let cachedWorldInfoModule = null;
let worldInfoModuleAttempted = false;

/** 防止 follow_main 调用酒馆 generateQuietPrompt 时触发拦截器重入或自取消 */
let activeFollowMainQuietCalls = 0;

export function beginFollowMainQuietCall() {
  activeFollowMainQuietCalls += 1;
}

export function endFollowMainQuietCall() {
  activeFollowMainQuietCalls = Math.max(0, activeFollowMainQuietCalls - 1);
}

export function isFollowMainQuietCallActive() {
  return activeFollowMainQuietCalls > 0;
}

/**
 * 安全获取宿主上下文
 * @returns {any | null}
 */
export function getHostContext() {
  try {
    const st = /** @type {any} */ (globalThis).SillyTavern;
    if (st && typeof st.getContext === 'function') {
      return st.getContext() ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 获取当前宿主账户标识（用于 SillyTavern IndexedDB 多账户隔离）
 * @param {any} [ctx]
 * @returns {string}
 */
export function getHostAccountHandle(ctx = getHostContext()) {
  const handle =
    ctx?.accountStorage?.handle ||
    ctx?.currentUser?.handle ||
    ctx?.userHandle ||
    (/** @type {any} */ (globalThis).currentUser?.handle) ||
    'default-user';
  return String(handle || 'default-user');
}

/**
 * 异步预热加载宿主 /scripts/extensions.js 中的精确枚举值（失败时自动回退标准常量）
 * @returns {Promise<{ types: typeof FALLBACK_PROMPT_TYPES; roles: typeof FALLBACK_PROMPT_ROLES }>}
 */
export async function preloadHostPromptEnums() {
  if (cachedPromptEnums) {
    return cachedPromptEnums;
  }
  try {
    if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
      const mod = await import('/scripts/extensions.js');
      const types = mod?.extension_prompt_types;
      const roles = mod?.extension_prompt_roles;
      if (types && typeof types.IN_CHAT === 'number' && roles && typeof roles.SYSTEM === 'number') {
        cachedPromptEnums = {
          types: Object.freeze({ ...FALLBACK_PROMPT_TYPES, ...types }),
          roles: Object.freeze({ ...FALLBACK_PROMPT_ROLES, ...roles }),
        };
        return cachedPromptEnums;
      }
    }
  } catch {
    // 非宿主浏览器环境或路径差异时静默使用标准常量
  }
  cachedPromptEnums = {
    types: FALLBACK_PROMPT_TYPES,
    roles: FALLBACK_PROMPT_ROLES,
  };
  return cachedPromptEnums;
}

/**
 * 按需加载宿主 /scripts/world-info.js 作为 SillyTavern 1.19.1 上下文缺失字段的只读回退
 * @returns {Promise<any | null>}
 */
async function ensureWorldInfoModuleFallback() {
  if (worldInfoModuleAttempted) {
    return cachedWorldInfoModule;
  }
  worldInfoModuleAttempted = true;
  try {
    if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
      cachedWorldInfoModule = await import('/scripts/world-info.js');
    }
  } catch {
    cachedWorldInfoModule = null;
  }
  return cachedWorldInfoModule;
}

/**
 * 刷新并获取可用世界书名称列表 (§3.1 & §4.1)
 * 优先通过 SillyTavern.getContext() 获取 getWorldInfoNames() / updateWorldInfoList()，并做好异常兜底。
 * @param {{ refresh?: boolean }} [options]
 * @returns {Promise<string[]>}
 */
export async function listAvailableLorebooks(options = {}) {
  const ctx = getHostContext();
  if (options.refresh) {
    try {
      if (typeof ctx?.updateWorldInfoList === 'function') {
        await ctx.updateWorldInfoList();
      } else {
        const wiMod = await ensureWorldInfoModuleFallback();
        if (typeof wiMod?.updateWorldInfoList === 'function') {
          await wiMod.updateWorldInfoList();
        }
      }
    } catch {
      // 刷新异常不中断列表获取
    }
  }

  /** @type {any} */
  let names = null;
  try {
    if (typeof ctx?.getWorldInfoNames === 'function') {
      names = await ctx.getWorldInfoNames();
    } else if (Array.isArray(ctx?.worldNames)) {
      names = ctx.worldNames;
    } else {
      const wiMod = await ensureWorldInfoModuleFallback();
      if (Array.isArray(wiMod?.world_names)) {
        names = wiMod.world_names;
      }
    }
  } catch {
    names = null;
  }

  if (!Array.isArray(names)) {
    return [];
  }
  return Array.from(
    new Set(names.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim())),
  );
}

/**
 * 读取单本世界书完整数据 (§3.1 & §4.1)
 * 优先调用 SillyTavern.getContext().loadWorldInfo(name)，失败或无效返回 null。
 * @param {string} bookName
 * @returns {Promise<{ entries: Record<string, any> } | null>}
 */
export async function readHostLorebook(bookName) {
  if (typeof bookName !== 'string' || !bookName.trim()) {
    return null;
  }
  const target = bookName.trim();
  const ctx = getHostContext();

  try {
    /** @type {any} */
    let data = null;
    if (typeof ctx?.loadWorldInfo === 'function') {
      data = await ctx.loadWorldInfo(target);
    } else {
      const wiMod = await ensureWorldInfoModuleFallback();
      if (typeof wiMod?.loadWorldInfo === 'function') {
        data = await wiMod.loadWorldInfo(target);
      }
    }

    if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object') {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * 检测已勾选的世界书是否同时处于宿主原生激活绑定状态（全局、角色、聊天、人设） (§4.1.1)
 * 仅用于 UI 预警提示，绝不修改用户原有绑定配置。
 *
 * @param {ReadonlyArray<string>} selectedBooks
 * @param {any} [ctx]
 * @returns {Promise<Array<{ book: string; scopes: Array<'全局' | '角色' | '聊天' | '人设'> }>>}
 */
export async function detectNativeLorebookOverlaps(selectedBooks, ctx = getHostContext()) {
  if (!Array.isArray(selectedBooks) || selectedBooks.length === 0 || !ctx) {
    return [];
  }

  const wiMod = cachedWorldInfoModule ?? (await ensureWorldInfoModuleFallback());

  // 1. 全局激活世界书
  const globalSet = new Set();
  const collectStrings = (/** @type {any} */ arr, /** @type {Set<string>} */ set) => {
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) set.add(item.trim());
      }
    }
  };
  collectStrings(ctx?.selected_world_info, globalSet);
  collectStrings(ctx?.worldInfo?.globalSelect, globalSet);
  collectStrings(ctx?.world_info?.globalSelect, globalSet);
  collectStrings(wiMod?.selected_world_info, globalSet);
  collectStrings(wiMod?.world_info?.globalSelect, globalSet);

  // 2. 当前角色绑定世界书（主世界书 + 附加世界书）
  const charSet = new Set();
  const activeChar =
    ctx?.characterId !== undefined && ctx?.characterId !== null
      ? ctx?.characters?.[ctx.characterId]
      : null;
  const primaryCharWorld = activeChar?.data?.extensions?.world || activeChar?.world;
  if (typeof primaryCharWorld === 'string' && primaryCharWorld.trim()) {
    charSet.add(primaryCharWorld.trim());
  }

  const charAvatar = activeChar?.avatar;
  const charLoreList =
    ctx?.worldInfo?.charLore ||
    ctx?.world_info?.charLore ||
    wiMod?.world_info?.charLore ||
    ctx?.extensionSettings?.character_lore;
  if (charAvatar && Array.isArray(charLoreList)) {
    for (const record of charLoreList) {
      if (record && record.name === charAvatar && Array.isArray(record.extraBooks)) {
        collectStrings(record.extraBooks, charSet);
      }
    }
  }

  // 3. 当前聊天绑定世界书
  const chatSet = new Set();
  const chatWorld = ctx?.chatMetadata?.world_info;
  if (typeof chatWorld === 'string' && chatWorld.trim()) {
    chatSet.add(chatWorld.trim());
  }

  // 4. 当前人设绑定世界书
  const personaSet = new Set();
  const pu = ctx?.powerUserSettings;
  if (typeof pu?.persona_description_lorebook === 'string' && pu.persona_description_lorebook.trim()) {
    personaSet.add(pu.persona_description_lorebook.trim());
  }
  const activePersonaKey = pu?.persona_selected || ctx?.userAvatar;
  if (activePersonaKey && pu?.persona_lorebooks && typeof pu.persona_lorebooks === 'object') {
    const pBook = pu.persona_lorebooks[activePersonaKey];
    if (typeof pBook === 'string' && pBook.trim()) {
      personaSet.add(pBook.trim());
    }
  }

  /** @type {Array<{ book: string; scopes: Array<'全局' | '角色' | '聊天' | '人设'> }>} */
  const overlaps = [];

  for (const rawBook of selectedBooks) {
    if (typeof rawBook !== 'string' || !rawBook.trim()) continue;
    const book = rawBook.trim();
    /** @type {Array<'全局' | '角色' | '聊天' | '人设'>} */
    const scopes = [];
    if (globalSet.has(book)) scopes.push('全局');
    if (charSet.has(book)) scopes.push('角色');
    if (chatSet.has(book)) scopes.push('聊天');
    if (personaSet.has(book)) scopes.push('人设');
    if (scopes.length > 0) {
      overlaps.push({ book, scopes });
    }
  }

  return overlaps;
}

/**
 * 提取当前会话中用于世界书限制条件比对的角色与人设身份集合 (§4.1.1)
 * @param {any} [ctx]
 * @returns {{
 *   characterTokens: ReadonlySet<string>;
 *   characterTags: ReadonlySet<string> | null;
 *   personaTokens: ReadonlySet<string>;
 * }}
 */
export function getActiveFilterIdentities(ctx = getHostContext()) {
  /** @type {Set<string>} */
  const characterTokens = new Set();
  /** @type {Set<string>} */
  const personaTokens = new Set();

  const addIdentityToken = (/** @type {Set<string>} */ target, /** @type {any} */ val) => {
    if (typeof val !== 'string') return;
    const clean = val.trim();
    if (!clean) return;
    target.add(clean);
    target.add(clean.toLowerCase());
    if (clean.toLowerCase().endsWith('.png')) {
      const stem = clean.slice(0, -4);
      if (stem) {
        target.add(stem);
        target.add(stem.toLowerCase());
      }
    }
  };

  const activeChar =
    ctx?.characterId !== undefined && ctx?.characterId !== null
      ? ctx?.characters?.[ctx.characterId]
      : null;

  addIdentityToken(characterTokens, activeChar?.avatar);
  addIdentityToken(characterTokens, activeChar?.name);
  addIdentityToken(characterTokens, ctx?.name2);

  // 解析角色标签（若宿主上下文提供 tags 与 tagMap）
  /** @type {Set<string> | null} */
  let characterTags = null;
  if (activeChar?.avatar && Array.isArray(ctx?.tags) && ctx?.tagMap && typeof ctx.tagMap === 'object') {
    characterTags = new Set();
    const tagIds = ctx.tagMap[activeChar.avatar];
    if (Array.isArray(tagIds)) {
      const idSet = new Set(tagIds);
      for (const tagObj of ctx.tags) {
        if (tagObj && idSet.has(tagObj.id) && typeof tagObj.name === 'string' && tagObj.name.trim()) {
          characterTags.add(tagObj.name.trim());
          characterTags.add(tagObj.name.trim().toLowerCase());
        }
      }
    }
  }

  addIdentityToken(personaTokens, ctx?.name1);
  addIdentityToken(personaTokens, ctx?.userAvatar);
  addIdentityToken(personaTokens, ctx?.powerUserSettings?.persona_selected);

  return {
    characterTokens,
    characterTags,
    personaTokens,
  };
}

/**
 * 从宿主 chatCompletionSettings 中提取当前选中主模型名称（仅用于只读诊断展示与后端透传，绝不读取密钥）
 * @param {any} ctx
 * @param {any} cc
 * @param {string} source
 * @returns {string}
 */
function resolveMainActiveModelName(ctx, cc, source) {
  if (typeof ctx?.getChatCompletionModel === 'function') {
    try {
      const m = String(ctx.getChatCompletionModel() || '').trim();
      if (m) return m;
    } catch {
      // ignore
    }
  }
  if (!cc || typeof cc !== 'object') return '';

  /** @type {Record<string, string>} */
  const sourceModelKeyMap = {
    vertexai: 'vertexai_model',
    makersuite: 'google_model',
    claude: 'claude_model',
    openai: 'openai_model',
    deepseek: 'deepseek_model',
    openrouter: 'openrouter_model',
    custom: 'custom_model',
    mistralai: 'mistralai_model',
    groq: 'groq_model',
    xai: 'xai_model',
  };
  const specificKey = sourceModelKeyMap[source];
  if (specificKey && typeof cc[specificKey] === 'string' && cc[specificKey].trim()) {
    return cc[specificKey].trim();
  }
  return (
    (typeof cc.temp_openai_model === 'string' && cc.temp_openai_model.trim()) ||
    (typeof cc.openai_model === 'string' && cc.openai_model.trim()) ||
    ''
  );
}

/**
 * 解析当前宿主内置静默生成通道（v1.5 §2.3「跟随主 API」）
 *
 * 严格安全约束：
 * - 严禁读取主 API 密钥或由插件前端自行拼接外部 fetch 请求！
 * - 优先透传调用酒馆内置 `generateQuietPrompt`，次选透传酒馆同源后端 `/api/backends/chat-completions/generate`，
 *   从而无痛兼容 Google Vertex AI (Service Account)、反向代理及各类特殊鉴权渠道。
 *
 * @param {any} [ctx]
 * @returns {(
 *   | {
 *       available: true;
 *       canUseQuietPrompt: boolean;
 *       canUseHostBackend: boolean;
 *       source: string;
 *       activeModel: string;
 *       vertexAuthMode: string;
 *       vertexRegion: string;
 *       vertexExpressProjectId: string;
 *       customUrl: string;
 *       customApiFormat: string;
 *       reverseProxy: string;
 *       proxyPassword: string;
 *       headers: Record<string, string>;
 *     }
 *   | {
 *       available: false;
 *       reason: string;
 *       userMessage: string;
 *     }
 * )}
 */
export function resolveFollowMainConnection(ctx = getHostContext()) {
  if (!ctx) {
    return {
      available: false,
      reason: 'follow_main_not_connected',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  const g = /** @type {any} */ (globalThis);
  const onlineStatus = ctx.onlineStatus ?? g.online_status;
  if (onlineStatus === 'no_connection' || onlineStatus === false) {
    return {
      available: false,
      reason: 'follow_main_not_connected',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  const cc = ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
    ? ctx.chatCompletionSettings
    : null;
  const source = typeof cc?.chat_completion_source === 'string' ? cc.chat_completion_source.trim() : '';
  const activeModel = resolveMainActiveModelName(ctx, cc, source);

  const canUseQuietPrompt = typeof ctx.generateQuietPrompt === 'function';

  let headers = { 'Content-Type': 'application/json' };
  let hasHostBackendBridge = false;
  if (typeof ctx.getRequestHeaders === 'function') {
    try {
      const h = ctx.getRequestHeaders();
      if (h && typeof h === 'object') {
        headers = { ...headers, ...h };
        hasHostBackendBridge = true;
      }
    } catch {
      // ignore
    }
  } else if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
    hasHostBackendBridge = true;
  }

  const canUseHostBackend = Boolean(hasHostBackendBridge && source);

  if (!canUseQuietPrompt && !canUseHostBackend) {
    return {
      available: false,
      reason: 'follow_main_not_connected',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  // 若宿主处于 Chat Completion 模式但未选择任何后端来源且在线状态未确认，也提示主 API 未连接
  if (ctx.mainApi === 'openai' && !source && !onlineStatus) {
    return {
      available: false,
      reason: 'follow_main_not_connected',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  return {
    available: true,
    canUseQuietPrompt,
    canUseHostBackend,
    source: source || String(ctx.mainApi || 'main'),
    activeModel,
    vertexAuthMode: typeof cc?.vertexai_auth_mode === 'string' ? cc.vertexai_auth_mode.trim() : '',
    vertexRegion: typeof cc?.vertexai_region === 'string' ? cc.vertexai_region.trim() : '',
    vertexExpressProjectId:
      typeof cc?.vertexai_express_project_id === 'string' ? cc.vertexai_express_project_id.trim() : '',
    customUrl: typeof cc?.custom_url === 'string' ? cc.custom_url.trim() : '',
    customApiFormat: typeof cc?.custom_api_format === 'string' ? cc.custom_api_format.trim() : '',
    reverseProxy: typeof cc?.reverse_proxy === 'string' ? cc.reverse_proxy.trim() : '',
    proxyPassword: typeof cc?.proxy_password === 'string' ? cc.proxy_password : '',
    headers,
  };
}

/**
 * 同步获取提示词注入位置与角色枚举
 * @returns {{ types: typeof FALLBACK_PROMPT_TYPES; roles: typeof FALLBACK_PROMPT_ROLES }}
 */
export function getHostPromptEnumsSync() {
  return (
    cachedPromptEnums ?? {
      types: FALLBACK_PROMPT_TYPES,
      roles: FALLBACK_PROMPT_ROLES,
    }
  );
}

/**
 * 检查本扩展是否在宿主扩展管理器中被标记为禁用
 * @param {any} [ctx]
 * @returns {boolean}
 */
export function isExtensionDisabledInHost(ctx = getHostContext()) {
  const disabledList = ctx?.extensionSettings?.disabledExtensions;
  if (!Array.isArray(disabledList)) {
    return false;
  }
  return disabledList.some(
    (name) => typeof name === 'string' && (name === EXT_FULL_NAME || name.endsWith('/ST-SmartRetriever')),
  );
}

/**
 * 获取当前会话与角色身份快照（用于多点防串台复核）
 * @param {any} [ctx]
 * @returns {{ chatId: string; characterKey: string; isGroup: boolean }}
 */
export function getSessionIdentity(ctx = getHostContext()) {
  if (!ctx) {
    return { chatId: '', characterKey: '', isGroup: false };
  }
  let chatId = '';
  try {
    if (typeof ctx.getCurrentChatId === 'function') {
      chatId = String(ctx.getCurrentChatId() ?? '');
    } else if (typeof ctx.chatId === 'string') {
      chatId = ctx.chatId;
    }
  } catch {
    chatId = '';
  }

  const groupId = ctx.groupId ?? ctx.selected_group ?? null;
  const isGroup = Boolean(groupId);
  const charId = ctx.characterId !== undefined && ctx.characterId !== null ? String(ctx.characterId) : '';
  const characterKey = isGroup ? `group:${String(groupId)}` : `char:${charId}`;

  return { chatId, characterKey, isGroup };
}

/**
 * 判断单条消息是否携带工具调用或工具续轮特征
 * 兼容 TauriTavern (role: 'tool', tool_calls, tool_call_id) 与 SillyTavern (extra.tool_invocations)
 * @param {any} msg
 * @returns {boolean}
 */
export function hasToolMarkers(msg) {
  if (!msg || typeof msg !== 'object') {
    return false;
  }
  const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : '';
  if (role === 'tool' || role === 'function') {
    return true;
  }
  if (msg.tool_call_id || msg.is_tool || msg.extra?.is_tool) {
    return true;
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    return true;
  }
  if (Array.isArray(msg.extra?.tool_invocations) && msg.extra.tool_invocations.length > 0) {
    return true;
  }
  if (Array.isArray(msg.extra?.tool_calls) && msg.extra.tool_calls.length > 0) {
    return true;
  }
  return false;
}

/**
 * 判断单条消息是否为隐藏消息（/hide、系统提示、is_hidden 等）
 * @param {any} msg
 * @returns {boolean}
 */
export function isHiddenOrSystemMessage(msg) {
  if (!msg || typeof msg !== 'object') return true;
  if (msg.is_system === true) return true;
  if (msg.is_hidden === true) return true;
  if (msg.extra?.isSmallSys === true) return true;
  if (msg.extra?.is_hidden === true) return true;
  return false;
}

/**
 * 判断消息是否为可见用户消息
 * @param {any} msg
 * @returns {boolean}
 */
export function isUserMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (hasToolMarkers(msg)) return false;
  if (isHiddenOrSystemMessage(msg)) return false;
  if (typeof msg.is_user === 'boolean') {
    return msg.is_user === true;
  }
  return msg.role === 'user';
}

/**
 * 判断消息是否为可见普通助手回复
 * @param {any} msg
 * @returns {boolean}
 */
export function isAssistantMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (hasToolMarkers(msg)) return false;
  if (isHiddenOrSystemMessage(msg)) return false;
  if (typeof msg.is_user === 'boolean') {
    return msg.is_user === false;
  }
  return msg.role === 'assistant';
}

/**
 * 从 getContext().chat 原始消息对象提取干净可见正文 (§4.2)
 * - 仅读取消息本身的 mes 字符串（绝不读 extra.reasoning、extra.file/files/attachments 或工具载荷）
 * - 排除隐藏消息与系统消息
 * - 剥离可能内嵌在 mes 内的 <think>...</think> / <thinking>...</thinking> 推理块
 * @param {any} liveMsg
 * @returns {string | null} 无法确认为合法文本消息时返回 null
 */
export function extractCleanVisibleText(liveMsg) {
  if (!liveMsg || typeof liveMsg !== 'object') {
    return null;
  }
  if (isHiddenOrSystemMessage(liveMsg)) {
    return null;
  }
  if (hasToolMarkers(liveMsg)) {
    return null;
  }
  if (typeof liveMsg.mes !== 'string') {
    return null;
  }

  const cleaned = liveMsg.mes
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();

  return cleaned;
}

/**
 * 校验拦截器入参中的目标用户消息与 getContext().chat 中的候选消息是否对应同一轮次 (§4.2)
 * @param {any} rawUserMsg
 * @param {any} liveUserMsg
 * @returns {boolean}
 */
function isSameUserTurnMessage(rawUserMsg, liveUserMsg) {
  if (!isUserMessage(rawUserMsg) || !isUserMessage(liveUserMsg)) {
    return false;
  }
  if (rawUserMsg === liveUserMsg) {
    return true;
  }

  if (
    rawUserMsg.send_date &&
    liveUserMsg.send_date &&
    String(rawUserMsg.send_date) === String(liveUserMsg.send_date)
  ) {
    return true;
  }

  if (typeof rawUserMsg.mes === 'string' && typeof liveUserMsg.mes === 'string') {
    const rawTrim = rawUserMsg.mes.trim();
    const liveTrim = liveUserMsg.mes.trim();
    if (!liveTrim) {
      return rawTrim === '';
    }
    if (rawTrim === liveTrim || rawTrim.includes(liveTrim)) {
      return true;
    }
    const liveClean = extractCleanVisibleText(liveUserMsg);
    if (liveClean && rawTrim.includes(liveClean)) {
      return true;
    }
  }

  return false;
}

/**
 * 检查当前实时 getContext().chat 是否仍停留在指定的 turnKey 轮次（用于多点复核）
 * @param {any} ctx
 * @param {string} expectedTurnKey
 * @param {'normal' | 'swipe' | 'regenerate'} normalizedType
 * @returns {boolean}
 */
export function verifyLiveTurnStillCurrent(ctx, expectedTurnKey, normalizedType) {
  const liveChat = ctx?.chat;
  if (!Array.isArray(liveChat) || liveChat.length === 0) {
    return false;
  }
  const located = locateLiveTargetUserIndex(liveChat, normalizedType);
  if (located < 0) {
    return false;
  }
  const currentKey = buildTurnKey(located, liveChat[located]);
  return currentKey === expectedTurnKey;
}

/**
 * 构建当前轮次稳定标识
 * @param {number} liveUserIdx
 * @param {any} liveUserMsg
 * @returns {string}
 */
function buildTurnKey(liveUserIdx, liveUserMsg) {
  const sendDate = liveUserMsg?.send_date ? String(liveUserMsg.send_date) : '';
  return `floor:${liveUserIdx}|date:${sendDate}`;
}

/**
 * 在 getContext().chat 中定位本轮目标用户消息下标（绝不越过更早轮次）
 * @param {ReadonlyArray<any>} liveChat
 * @param {'normal' | 'swipe' | 'regenerate'} normalizedType
 * @returns {number} 找不到返回 -1
 */
function locateLiveTargetUserIndex(liveChat, normalizedType) {
  let idx = liveChat.length - 1;

  while (idx >= 0 && isHiddenOrSystemMessage(liveChat[idx]) && !hasToolMarkers(liveChat[idx])) {
    idx -= 1;
  }
  if (idx < 0) return -1;

  if (hasToolMarkers(liveChat[idx])) {
    return -1;
  }

  if ((normalizedType === 'swipe' || normalizedType === 'regenerate') && isAssistantMessage(liveChat[idx])) {
    idx -= 1;
    while (idx >= 0 && isHiddenOrSystemMessage(liveChat[idx]) && !hasToolMarkers(liveChat[idx])) {
      idx -= 1;
    }
  }

  if (idx < 0) return -1;
  if (!isUserMessage(liveChat[idx])) {
    return -1;
  }
  return idx;
}

/**
 * 检验拦截器入参并提取本轮干净检索上下文 (§3.1 & §4.2)
 *
 * @param {any[]} rawChat 拦截器未经清洗的入参 chat
 * @param {string | undefined} type 拦截器入参生成类型
 * @param {any} ctx SillyTavern.getContext()
 * @param {number} historyFloors 参考历史楼层数 N（默认 3）
 * @returns {(
 *   | {
 *       allowed: true;
 *       normalizedType: 'normal' | 'swipe' | 'regenerate';
 *       turnKey: string;
 *       liveUserIndex: number;
 *       retrievalContext: import('./strategies/baseStrategy.js').RetrievalContext;
 *     }
 *   | {
 *       allowed: false;
 *       reason: string;
 *     }
 * )}
 */
export function inspectAndExtractTurn(rawChat, type, ctx, historyFloors = 3) {
  const session = getSessionIdentity(ctx);
  if (session.isGroup) {
    return { allowed: false, reason: 'group_chat' };
  }

  const rawType = typeof type === 'string' ? type.trim().toLowerCase() : '';
  if (rawType !== '' && rawType !== 'normal' && rawType !== 'swipe' && rawType !== 'regenerate') {
    return { allowed: false, reason: `skip_type_${rawType}` };
  }
  /** @type {'normal' | 'swipe' | 'regenerate'} */
  const normalizedType =
    rawType === 'swipe' ? 'swipe' : rawType === 'regenerate' ? 'regenerate' : 'normal';

  if (!Array.isArray(rawChat) || rawChat.length === 0) {
    return { allowed: false, reason: 'empty_chat' };
  }

  // 1. 工具续轮判定：必须先检查未经清洗的拦截器入参 chat 当前轮次尾部 (§3.1)
  for (let i = rawChat.length - 1; i >= 0; i -= 1) {
    const item = rawChat[i];
    if (hasToolMarkers(item)) {
      return { allowed: false, reason: 'tool_continuation' };
    }
    if (isHiddenOrSystemMessage(item)) {
      continue;
    }
    break;
  }

  const liveChat = ctx?.chat;
  if (!Array.isArray(liveChat) || liveChat.length === 0) {
    return { allowed: false, reason: 'live_chat_unavailable' };
  }
  if (normalizedType === 'normal' && hasToolMarkers(liveChat[liveChat.length - 1])) {
    return { allowed: false, reason: 'tool_continuation' };
  }

  // 2. 在入参 rawChat 尾部定位本轮用户消息（严禁盲目 pop 末条！）
  let rawIdx = rawChat.length - 1;
  while (rawIdx >= 0 && isHiddenOrSystemMessage(rawChat[rawIdx])) {
    rawIdx -= 1;
  }
  if (rawIdx < 0) {
    return { allowed: false, reason: 'no_visible_message' };
  }
  const rawTailMsg = rawChat[rawIdx];
  if (!isUserMessage(rawTailMsg)) {
    return { allowed: false, reason: 'no_active_user_turn' };
  }

  // 3. 在 getContext().chat 快照中定位并交叉核验本轮用户消息，提取未拼接附件/推理块的干净正文
  const liveUserIdx = locateLiveTargetUserIndex(liveChat, normalizedType);
  if (liveUserIdx < 0) {
    return { allowed: false, reason: 'live_user_turn_not_found' };
  }
  const liveUserMsg = liveChat[liveUserIdx];
  if (!isSameUserTurnMessage(rawTailMsg, liveUserMsg)) {
    return { allowed: false, reason: 'unverified_clean_input' };
  }

  const cleanLatestInput = extractCleanVisibleText(liveUserMsg);
  if (cleanLatestInput === null || cleanLatestInput.length === 0) {
    return { allowed: false, reason: 'empty_or_unverified_user_input' };
  }

  // 4. 向前提取最多 N 条合格干净历史（排除隐藏消息、推理块、附件拼接、工具消息；最新用户输入仅发送一次）
  const maxHistory = Math.max(0, Math.min(50, Number(historyFloors) || 0));
  /** @type {import('./strategies/baseStrategy.js').RetrievalMessage[]} */
  const collectedReverse = [];

  for (let i = liveUserIdx - 1; i >= 0 && collectedReverse.length < maxHistory; i -= 1) {
    const candidate = liveChat[i];
    if (!candidate || typeof candidate !== 'object') continue;
    if (isHiddenOrSystemMessage(candidate)) continue;
    if (hasToolMarkers(candidate)) continue;

    const userRole = isUserMessage(candidate);
    const assistantRole = !userRole && isAssistantMessage(candidate);
    if (!userRole && !assistantRole) continue;

    const cleanText = extractCleanVisibleText(candidate);
    if (!cleanText) continue;

    const speakerName =
      typeof candidate.name === 'string' && candidate.name.trim()
        ? candidate.name.trim()
        : userRole
          ? String(ctx?.name1 || 'User')
          : String(ctx?.name2 || 'Assistant');

    collectedReverse.push(
      Object.freeze({
        role: userRole ? 'user' : 'assistant',
        name: speakerName,
        content: cleanText,
      }),
    );
  }

  collectedReverse.reverse();

  return {
    allowed: true,
    normalizedType,
    turnKey: buildTurnKey(liveUserIdx, liveUserMsg),
    liveUserIndex: liveUserIdx,
    retrievalContext: Object.freeze({
      recentMessages: Object.freeze(collectedReverse),
      latestInput: cleanLatestInput,
    }),
  };
}
