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

import {
  EXT_FULL_NAME,
  SETTINGS_KEY,
  hashStringFNV1a,
  normalizeMarkdownDocMeta,
} from './config.js';
import { sanitizeMessageForAuxiliary } from './messageSanitizer.js';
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
 * 获取当前宿主账户作用域及确认状态（用于多账户安全隔离与防止公共 default-user 误认领 v1.6.1 §2.1）
 * - 显式账号 handle（accountStorage / currentUser / userHandle）返回 confirmed: true
 * - TauriTavern 单机本地存储（__TAURITAVERN__.api.extension.store）返回 tauri-local 与 confirmed: true
 * - 其他无法确认身份的场景返回 default-user 与 confirmed: false，私有文档检索保守暂停
 *
 * @param {any} [ctx]
 * @returns {{ handle: string; confirmed: boolean }}
 */
export function getHostAccountScope(ctx = getHostContext()) {
  const g = /** @type {any} */ (globalThis);
  const candidates = [
    ctx?.accountStorage?.handle,
    ctx?.currentUser?.handle,
    ctx?.userHandle,
    g?.currentUser?.handle,
    g?.accountStorage?.handle,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      return { handle: raw.trim(), confirmed: true };
    }
  }
  if (g?.__TAURITAVERN__?.api?.extension?.store) {
    return { handle: 'tauri-local', confirmed: true };
  }
  return { handle: 'default-user', confirmed: false };
}

/**
 * 获取当前宿主账户标识（用于 SillyTavern IndexedDB 多账户隔离）
 * @param {any} [ctx]
 * @returns {string}
 */
export function getHostAccountHandle(ctx = getHostContext()) {
  return getHostAccountScope(ctx).handle;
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
 * 去除常见头像图片扩展名，获取角色文件名主干（仅用于文件标识，绝不用显示名替代）
 * @param {string} rawAvatar
 * @returns {string}
 */
function stripAvatarExtension(rawAvatar) {
  return rawAvatar.replace(/\.(png|webp|jpg|jpeg|gif)$/i, '');
}

/**
 * 将宿主绑定作用域标识格式化为用户可读标签（全局书 / 角色书 / 聊天书 / 人设书）
 * @param {ReadonlyArray<'全局' | '角色' | '聊天' | '人设'>} scopes
 * @returns {string}
 */
export function formatHostBindingScopeLabels(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) return '';
  /** @type {Record<string, string>} */
  const map = {
    全局: '全局书',
    角色: '角色书',
    聊天: '聊天书',
    人设: '人设书',
  };
  return scopes.map((s) => map[s] || s).join(' / ');
}

/**
 * 收集宿主当前在全局、角色、聊天、人设 4 个作用域下的原生激活世界书集合与核验状态 (v1.7.0 §2.2)
 * - 当宿主上下文或绑定结构不可读、抛出异常或显式标为未确认时，返回 verified: false
 * - 绝不修改任何宿主绑定配置
 *
 * @param {any} ctx
 * @param {any} wiMod
 * @returns {{
 *   verified: boolean;
 *   unverifiedReason: string;
 *   globalSet: Set<string>;
 *   charSet: Set<string>;
 *   chatSet: Set<string>;
 *   personaSet: Set<string>;
 *   allSet: Set<string>;
 *   getScopesForBook: (bookName: string) => Array<'全局' | '角色' | '聊天' | '人设'>;
 *   formatScopesForBook: (bookName: string) => string;
 * }}
 */
function collectHostBoundLorebookScopes(ctx, wiMod) {
  /** @type {Set<string>} */
  const globalSet = new Set();
  /** @type {Set<string>} */
  const charSet = new Set();
  /** @type {Set<string>} */
  const chatSet = new Set();
  /** @type {Set<string>} */
  const personaSet = new Set();

  const buildResult = (/** @type {boolean} */ verified, /** @type {string} */ unverifiedReason) => {
    /** @type {Set<string>} */
    const allSet = new Set([...globalSet, ...charSet, ...chatSet, ...personaSet]);
    /**
     * @param {string} bookName
     * @returns {Array<'全局' | '角色' | '聊天' | '人设'>}
     */
    const getScopesForBook = (bookName) => {
      const clean = typeof bookName === 'string' ? bookName.trim() : '';
      if (!clean) return [];
      /** @type {Array<'全局' | '角色' | '聊天' | '人设'>} */
      const scopes = [];
      if (globalSet.has(clean)) scopes.push('全局');
      if (charSet.has(clean)) scopes.push('角色');
      if (chatSet.has(clean)) scopes.push('聊天');
      if (personaSet.has(clean)) scopes.push('人设');
      return scopes;
    };
    return {
      verified,
      unverifiedReason,
      globalSet,
      charSet,
      chatSet,
      personaSet,
      allSet,
      getScopesForBook,
      formatScopesForBook: (/** @type {string} */ bookName) =>
        formatHostBindingScopeLabels(getScopesForBook(bookName)),
    };
  };

  if (!ctx || typeof ctx !== 'object') {
    return buildResult(false, 'host_context_unavailable');
  }

  let verified = true;
  let unverifiedReason = '';

  const markUnverified = (/** @type {string} */ reason) => {
    verified = false;
    if (!unverifiedReason) {
      unverifiedReason = reason;
    }
  };

  const collectStrings = (/** @type {any} */ arr, /** @type {Set<string>} */ set) => {
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) set.add(item.trim());
      }
      return true;
    }
    return false;
  };

  try {
    if (ctx.worldInfoBindingStatus === 'unverified' || ctx.worldInfoBindingsVerified === false) {
      markUnverified('host_binding_unverified');
    }

    // 1. 全局激活世界书
    let globalReadable = false;
    globalReadable = collectStrings(ctx.selected_world_info, globalSet) || globalReadable;
    globalReadable = collectStrings(ctx.worldInfo?.globalSelect, globalSet) || globalReadable;
    globalReadable = collectStrings(ctx.world_info?.globalSelect, globalSet) || globalReadable;
    globalReadable = collectStrings(wiMod?.selected_world_info, globalSet) || globalReadable;
    globalReadable = collectStrings(wiMod?.world_info?.globalSelect, globalSet) || globalReadable;

    if (!globalReadable) {
      markUnverified('global_binding_unreadable');
    }

    // 2. 当前角色绑定世界书（主世界书 + 附加世界书，兼容头像全名与去扩展名主干）
    const hasCharacterId = ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '';
    const activeChar = hasCharacterId ? ctx.characters?.[ctx.characterId] : null;
    if (hasCharacterId && (!Array.isArray(ctx.characters) || !activeChar || typeof activeChar !== 'object')) {
      markUnverified('character_binding_unreadable');
    }

    const primaryCharWorld = activeChar?.data?.extensions?.world || activeChar?.world;
    if (typeof primaryCharWorld === 'string' && primaryCharWorld.trim()) {
      charSet.add(primaryCharWorld.trim());
    }
    collectStrings(activeChar?.data?.extensions?.extra_books, charSet);
    collectStrings(activeChar?.data?.extensions?.extraBooks, charSet);

    const charAvatar = typeof activeChar?.avatar === 'string' ? activeChar.avatar.trim() : '';
    const charStem = charAvatar ? stripAvatarExtension(charAvatar) : '';
    const charLoreList =
      ctx.worldInfo?.charLore ||
      ctx.world_info?.charLore ||
      wiMod?.world_info?.charLore ||
      ctx.extensionSettings?.character_lore;
    if (charAvatar && Array.isArray(charLoreList)) {
      for (const record of charLoreList) {
        const recName = typeof record?.name === 'string' ? record.name.trim() : '';
        if (recName && (recName === charAvatar || (charStem && recName === charStem))) {
          collectStrings(record.extraBooks, charSet);
          collectStrings(record.books, charSet);
        }
      }
    }

    // 3. 当前聊天绑定世界书
    const chatWorld = ctx.chatMetadata?.world_info ?? ctx.chat_metadata?.world_info;
    if (typeof chatWorld === 'string' && chatWorld.trim()) {
      chatSet.add(chatWorld.trim());
    }

    // 4. 当前人设绑定世界书
    const pu = ctx.powerUserSettings;
    if (typeof pu?.persona_description_lorebook === 'string' && pu.persona_description_lorebook.trim()) {
      personaSet.add(pu.persona_description_lorebook.trim());
    }
    const activePersonaKey =
      typeof pu?.persona_selected === 'string' && pu.persona_selected.trim()
        ? pu.persona_selected.trim()
        : typeof ctx.userAvatar === 'string' && ctx.userAvatar.trim()
          ? ctx.userAvatar.trim()
          : '';
    if (activePersonaKey && pu?.persona_lorebooks && typeof pu.persona_lorebooks === 'object') {
      const personaKeys = [activePersonaKey];
      const personaStem = stripAvatarExtension(activePersonaKey);
      if (personaStem && personaStem !== activePersonaKey) {
        personaKeys.push(personaStem);
      }
      for (const key of personaKeys) {
        const pBook = pu.persona_lorebooks[key];
        if (typeof pBook === 'string' && pBook.trim()) {
          personaSet.add(pBook.trim());
        }
      }
    }
  } catch {
    markUnverified('host_binding_read_error');
  }

  return buildResult(verified, unverifiedReason);
}

/**
 * 异步核验宿主 4 个作用域的世界书绑定状态（全局、角色主书+附加书、聊天、人设）(v1.7.0 §2.2)
 * @param {any} [ctx]
 */
export async function inspectHostWorldbookBindings(ctx = getHostContext()) {
  if (!ctx) {
    return collectHostBoundLorebookScopes(null, null);
  }
  const wiMod = cachedWorldInfoModule ?? (await ensureWorldInfoModuleFallback());
  return collectHostBoundLorebookScopes(ctx, wiMod);
}

/**
 * 同步核验宿主 4 个作用域的世界书绑定状态（供发送前与 Checkpoint ③ 零 await 复检使用 v1.7.0 §2.2）
 * @param {any} [ctx]
 */
export function inspectHostWorldbookBindingsSync(ctx = getHostContext()) {
  return collectHostBoundLorebookScopes(ctx, cachedWorldInfoModule);
}

/**
 * 获取当前宿主已确认激活绑定的世界书集合（用于原生触发模式准入校验 v1.6.1 §2.2）
 * @param {any} [ctx]
 * @returns {Promise<ReadonlySet<string>>}
 */
export async function getHostActiveBoundLorebooks(ctx = getHostContext()) {
  const inspected = await inspectHostWorldbookBindings(ctx);
  return inspected.allSet;
}

/**
 * 检测已勾选的世界书是否同时处于宿主原生激活绑定状态（全局、角色、聊天、人设） (§4.1.1 / v1.7.0 §2.2)
 * 仅用于 UI 预警与避让判定，绝不修改用户原有绑定配置。
 *
 * @param {ReadonlyArray<string>} selectedBooks
 * @param {any} [ctx]
 * @returns {Promise<Array<{ book: string; scopes: Array<'全局' | '角色' | '聊天' | '人设'> }>>}
 */
export async function detectNativeLorebookOverlaps(selectedBooks, ctx = getHostContext()) {
  if (!Array.isArray(selectedBooks) || selectedBooks.length === 0 || !ctx) {
    return [];
  }

  const inspected = await inspectHostWorldbookBindings(ctx);

  /** @type {Array<{ book: string; scopes: Array<'全局' | '角色' | '聊天' | '人设'> }>} */
  const overlaps = [];

  for (const rawBook of selectedBooks) {
    if (typeof rawBook !== 'string' || !rawBook.trim()) continue;
    const book = rawBook.trim();
    const scopes = inspected.getScopesForBook(book);
    if (scopes.length > 0) {
      overlaps.push({ book, scopes });
    }
  }

  return overlaps;
}

/**
 * 提取当前会话中用于世界书限制条件比对的严格身份集合 (v1.5.1 P0-01 / v1.6.2 §2.1)
 * - 角色：严格对齐宿主 getCharaFilename() 语义，仅基于 activeChar.avatar 去扩展名主干（如 Alice.png -> Alice），
 *   禁止将带扩展名头像文件名（Alice.png）与角色标识（Alice）等价放行，也绝不用角色显示名替代
 * - 标签：严格使用宿主 tagMap[characterAvatar] 中的原始标签 ID，不替换为显示名
 * - 人设：严格使用人设头像 ID（userAvatar / persona_selected），不用显示名替代
 *
 * @param {any} [ctx]
 * @returns {{
 *   characterAvatar: string;
 *   characterStem: string;
 *   characterFileTokens: ReadonlySet<string>;
 *   characterTagIds: ReadonlySet<string> | null;
 *   personaIds: ReadonlySet<string>;
 * }}
 */
export function getActiveFilterIdentities(ctx = getHostContext()) {
  /** @type {Set<string>} */
  const characterFileTokens = new Set();
  /** @type {Set<string>} */
  const personaIds = new Set();

  const activeChar =
    ctx?.characterId !== undefined && ctx?.characterId !== null
      ? ctx?.characters?.[ctx.characterId]
      : null;

  const characterAvatar =
    typeof activeChar?.avatar === 'string' && activeChar.avatar.trim()
      ? activeChar.avatar.trim()
      : '';
  const characterStem = characterAvatar ? stripAvatarExtension(characterAvatar) : '';

  if (characterStem) {
    characterFileTokens.add(characterStem);
  }

  // 解析角色标签 ID（严格使用 tagMap 中的原始标签 ID，绝不替换为显示名）
  /** @type {Set<string> | null} */
  let characterTagIds = null;
  if (characterAvatar && ctx?.tagMap && typeof ctx.tagMap === 'object') {
    characterTagIds = new Set();
    const rawTagIds = ctx.tagMap[characterAvatar];
    if (Array.isArray(rawTagIds)) {
      for (const tid of rawTagIds) {
        if (typeof tid === 'string' && tid.trim()) {
          characterTagIds.add(tid.trim());
        } else if (typeof tid === 'number' && Number.isFinite(tid)) {
          characterTagIds.add(String(tid));
        }
      }
    }
  }

  // 解析人设头像 ID（严格基于 userAvatar 与 persona_selected，不使用 name1 显示名）
  const personaRawCandidates = [
    ctx?.userAvatar,
    ctx?.powerUserSettings?.persona_selected,
  ];
  for (const val of personaRawCandidates) {
    if (typeof val === 'string' && val.trim()) {
      const clean = val.trim();
      personaIds.add(clean);
      const stem = stripAvatarExtension(clean);
      if (stem && stem !== clean) {
        personaIds.add(stem);
      }
    }
  }

  return {
    characterAvatar,
    characterStem,
    characterFileTokens,
    characterTagIds,
    personaIds,
  };
}

/**
 * 读取宿主中所有可用角色卡列表（兼容无活跃聊天场景 v2.0.1 §2.1 & H03）
 * - 直接从 getContext().characters 提取角色标识与显示名
 * - 若当前处于某角色单聊中，将该角色排在首位并标记 isCurrent: true
 *
 * @param {any} [ctx]
 * @returns {Array<{ charScopeKey: string; name: string; avatar: string; isCurrent: boolean }>}
 */
export function listAvailableCharacters(ctx = getHostContext()) {
  const activeScope = getActiveDocumentScopeContext(ctx);
  const currentCharKey = !activeScope.isGroup && activeScope.charScopeKey ? activeScope.charScopeKey : '';
  /** @type {Map<string, { charScopeKey: string; name: string; avatar: string; isCurrent: boolean }>} */
  const byKey = new Map();

  const rawChars = ctx?.characters;
  const items = Array.isArray(rawChars)
    ? rawChars
    : rawChars && typeof rawChars === 'object'
      ? Object.values(rawChars)
      : [];

  for (const ch of items) {
    if (!ch || typeof ch !== 'object') continue;
    const rawAvatar =
      typeof ch.avatar === 'string' && ch.avatar.trim()
        ? ch.avatar.trim()
        : typeof ch.charScopeKey === 'string' && ch.charScopeKey.trim()
          ? ch.charScopeKey.trim()
          : typeof ch.name === 'string' && ch.name.trim()
            ? ch.name.trim()
            : '';
    const charScopeKey = stripAvatarExtension(rawAvatar);
    if (!charScopeKey || byKey.has(charScopeKey)) continue;
    const name =
      typeof ch.name === 'string' && ch.name.trim() ? ch.name.trim() : charScopeKey;
    byKey.set(charScopeKey, {
      charScopeKey,
      name,
      avatar: rawAvatar,
      isCurrent: Boolean(currentCharKey && charScopeKey === currentCharKey),
    });
  }

  if (currentCharKey && !byKey.has(currentCharKey)) {
    const fallbackName =
      typeof ctx?.name2 === 'string' && ctx.name2.trim() ? ctx.name2.trim() : currentCharKey;
    byKey.set(currentCharKey, {
      charScopeKey: currentCharKey,
      name: fallbackName,
      avatar: currentCharKey,
      isCurrent: true,
    });
  }

  return Array.from(byKey.values()).sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * 计算当前角色/标签/人设筛选身份的确定性签名（供检查点检测身份切换 P1-04）
 * @param {any} [ctx]
 * @returns {string}
 */
export function getFilterIdentitySignature(ctx = getHostContext()) {
  const id = getActiveFilterIdentities(ctx);
  return JSON.stringify({
    avatar: id.characterAvatar,
    stem: id.characterStem,
    tags: id.characterTagIds ? Array.from(id.characterTagIds).sort() : null,
    personas: Array.from(id.personaIds).sort(),
  });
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
 * 解析当前宿主显式主通道连接信息（v1.5.1 P0-03 / v1.6.1 §2.5「跟随主 API」）
 *
 * 严格安全约束：
 * - 全面禁用任何会拼入聊天历史/附件正文或无法传递 AbortSignal 的隐式补全接口
 * - 严禁读取主 API 密钥或向外部直连
 * - 必须严格核验当前激活的 mainApi 为聊天补全模式（openai / chat_completion），
 *   绝不在文本补全模式下误读遗留的 chatCompletionSettings
 * - 仅允许通过支持显式 messages 与独立 AbortSignal 的同源后端接口
 *   `POST /api/backends/chat-completions/generate` 透传
 *
 * @param {any} [ctx]
 * @returns {(
 *   | {
 *       available: true;
 *       canUseHostBackend: true;
 *       mainApi: string;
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

  // 严格核对当前激活的主 API 类型：必须是 Chat Completion（ST 中 mainApi === 'openai' 或 'chat_completion'）
  const activeMainApi = typeof ctx.mainApi === 'string' ? ctx.mainApi.trim().toLowerCase() : '';
  if (activeMainApi !== 'openai' && activeMainApi !== 'chat_completion') {
    return {
      available: false,
      reason: 'follow_main_unsupported_main_api',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  const cc =
    ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
      ? ctx.chatCompletionSettings
      : null;
  const source = typeof cc?.chat_completion_source === 'string' ? cc.chat_completion_source.trim() : '';
  if (!cc || !source) {
    return {
      available: false,
      reason: 'follow_main_not_connected',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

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

  if (!hasHostBackendBridge) {
    return {
      available: false,
      reason: 'follow_main_no_explicit_channel',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  const activeModel = resolveMainActiveModelName(ctx, cc, source);
  // 对于常规官方来源，确认当前激活模型非空（custom 可允许服务端默认模型，但仍须有 custom_url 或模型）
  const customUrl = typeof cc.custom_url === 'string' ? cc.custom_url.trim() : '';
  if (!activeModel && !(source === 'custom' && customUrl)) {
    return {
      available: false,
      reason: 'follow_main_model_unconfirmed',
      userMessage: FOLLOW_MAIN_NOT_CONNECTED_MESSAGE,
    };
  }

  return {
    available: true,
    canUseHostBackend: true,
    mainApi: activeMainApi,
    source,
    activeModel,
    vertexAuthMode: typeof cc.vertexai_auth_mode === 'string' ? cc.vertexai_auth_mode.trim() : '',
    vertexRegion: typeof cc.vertexai_region === 'string' ? cc.vertexai_region.trim() : '',
    vertexExpressProjectId:
      typeof cc.vertexai_express_project_id === 'string' ? cc.vertexai_express_project_id.trim() : '',
    customUrl,
    customApiFormat: typeof cc.custom_api_format === 'string' ? cc.custom_api_format.trim() : '',
    reverseProxy: typeof cc.reverse_proxy === 'string' ? cc.reverse_proxy.trim() : '',
    proxyPassword: typeof cc.proxy_password === 'string' ? cc.proxy_password : '',
    headers,
  };
}

/**
 * 脱敏规范化路由 URL（剥离可能存在的 userinfo 凭据，绝不把明文密码带入签名/缓存键）
 * @param {string} raw
 * @returns {string}
 */
function sanitizeUrlForSignature(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
  }
}

/**
 * 计算不含明文密钥的 follow_main 实际路由签名 (v1.6.1 §2.5)
 * 覆盖 mainApi、source、activeModel、vertexAuthMode、vertexRegion、vertexExpressProjectId、
 * 去 userinfo 的 customUrl / reverseProxy、customApiFormat 以及哈希后的 proxyPassword。
 *
 * @param {any} [ctx]
 * @returns {string}
 */
export function computeFollowMainRouteSignature(ctx = getHostContext()) {
  const conn = resolveFollowMainConnection(ctx);
  if (!conn.available) {
    return `unavailable:${conn.reason}`;
  }
  const payload = JSON.stringify({
    mainApi: conn.mainApi,
    source: conn.source,
    activeModel: conn.activeModel,
    vertexAuthMode: conn.vertexAuthMode,
    vertexRegion: conn.vertexRegion,
    vertexExpressProjectId: conn.vertexExpressProjectId,
    customUrl: sanitizeUrlForSignature(conn.customUrl),
    customApiFormat: conn.customApiFormat,
    reverseProxy: sanitizeUrlForSignature(conn.reverseProxy),
    proxyPasswordHash: conn.proxyPassword ? hashStringFNV1a(conn.proxyPassword) : '',
  });
  return `route:${hashStringFNV1a(payload)}`;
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
export function extractCleanVisibleText(liveMsg, ctxOverride = null) {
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

  const ctx = ctxOverride || getHostContext();
  const customRegexText = String(
    ctx?.extensionSettings?.st_smart_retriever?.memoryConfig?.customSanitizeRegex || '',
  );
  const cleaned = sanitizeMessageForAuxiliary(liveMsg.mes, {
    ctx,
    customRegexText,
    isAssistant: !isUserMessage(liveMsg),
  });

  return cleaned;
}

/**
 * 判断消息是否携带非空时间戳
 * @param {any} msg
 * @returns {string}
 */
function normalizeSendDateToken(msg) {
  if (!msg || msg.send_date === undefined || msg.send_date === null) {
    return '';
  }
  const s = String(msg.send_date).trim();
  return s;
}

/**
 * 校验拦截器入参中的目标轮次消息与 getContext().chat 中的候选消息是否对应同一条消息 (v1.5.1 P1-04 & v1.6.3 §2.2)
 * - continue 续写允许末尾为助手或用户消息（双方角色须一致，严禁排除末尾 AI 前文）
 * - normal / swipe / regenerate 严格要求双方均为可见用户消息
 * - 若双方均携带明确时间戳且相互冲突，立即保守拒绝（用例 36）
 * @param {any} rawMsg
 * @param {any} liveMsg
 * @param {'normal' | 'swipe' | 'regenerate' | 'continue'} normalizedType
 * @returns {boolean}
 */
function isSameTurnTailMessage(rawMsg, liveMsg, normalizedType) {
  if (normalizedType === 'continue') {
    const bothUser = isUserMessage(rawMsg) && isUserMessage(liveMsg);
    const bothAssistant = isAssistantMessage(rawMsg) && isAssistantMessage(liveMsg);
    if (!bothUser && !bothAssistant) {
      return false;
    }
  } else if (!isUserMessage(rawMsg) || !isUserMessage(liveMsg)) {
    return false;
  }

  if (rawMsg === liveMsg) {
    return true;
  }

  const rawDate = normalizeSendDateToken(rawMsg);
  const liveDate = normalizeSendDateToken(liveMsg);
  if (rawDate && liveDate) {
    if (rawDate !== liveDate) {
      return false;
    }
    return true;
  }

  if (typeof rawMsg.mes === 'string' && typeof liveMsg.mes === 'string') {
    const rawTrim = rawMsg.mes.trim();
    const liveTrim = liveMsg.mes.trim();
    if (!liveTrim) {
      return rawTrim === '';
    }
    if (rawTrim === liveTrim || rawTrim.includes(liveTrim)) {
      return true;
    }
    const liveClean = extractCleanVisibleText(liveMsg);
    if (liveClean && rawTrim.includes(liveClean)) {
      return true;
    }
  }

  return false;
}

/**
 * 从实时 getContext().chat 提取指定楼层对应的干净输入与参考历史快照（用于多点复核输入/历史变更 P1-04）
 * @param {any} ctx
 * @param {number} liveUserIdx
 * @param {number} historyFloors
 * @returns {{ latestInput: string; recentMessages: Array<{ role: 'user' | 'assistant'; content: string }> } | null}
 */
function extractLiveCleanHistorySnapshot(ctx, liveUserIdx, historyFloors) {
  const liveChat = ctx?.chat;
  if (!Array.isArray(liveChat) || liveUserIdx < 0 || liveUserIdx >= liveChat.length) {
    return null;
  }
  const liveUserMsg = liveChat[liveUserIdx];
  const latestInput = extractCleanVisibleText(liveUserMsg);
  if (latestInput === null || latestInput.length === 0) {
    return null;
  }

  const maxHistory = Math.max(0, Math.min(50, Number(historyFloors) || 0));
  /** @type {Array<{ role: 'user' | 'assistant'; content: string }>} */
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
    collectedReverse.push({
      role: userRole ? 'user' : 'assistant',
      content: cleanText,
    });
  }
  collectedReverse.reverse();
  return { latestInput, recentMessages: collectedReverse };
}

/**
 * 提取当前宿主会话的独立文档作用域上下文 (v1.6 §2.1)
 * - charScopeKey 严格沿用角色文件名主干 (characterStem)，绝不依赖易变显示名
 * - chatScopeKey 严格使用规范化当前聊天标识
 * - 群聊或身份无法确认时对应键返回空字符串（保守隔离）
 *
 * @param {any} [ctx]
 * @returns {{
 *   chatScopeKey: string;
 *   charScopeKey: string;
 *   isGroup: boolean;
 *   defaultImportScope: 'character' | 'chat' | 'global';
 * }}
 */
export function getActiveDocumentScopeContext(ctx = getHostContext()) {
  const session = getSessionIdentity(ctx);
  if (!ctx || session.isGroup) {
    return {
      chatScopeKey: '',
      charScopeKey: '',
      isGroup: Boolean(session.isGroup),
      defaultImportScope: 'global',
    };
  }
  const identities = getActiveFilterIdentities(ctx);
  const charScopeKey = identities.characterStem ? identities.characterStem.trim() : '';
  const chatScopeKey = typeof session.chatId === 'string' ? session.chatId.trim() : '';
  /** @type {'character' | 'chat' | 'global'} */
  const defaultImportScope = charScopeKey ? 'character' : chatScopeKey ? 'chat' : 'global';
  return {
    chatScopeKey,
    charScopeKey,
    isGroup: false,
    defaultImportScope,
  };
}

/**
 * 计算当前宿主上下文中已启用且命中作用域的有效外挂文档集合签名 (v1.6.1 §2.1)
 * - 账户身份未确认时保守不读取私有外挂文档
 * - chat 作用域必须同时匹配 charScopeKey 与 chatScopeKey
 * - 待重绑或非法记录不进入活跃文档集合
 * @param {any} ctx
 * @param {ReturnType<typeof getActiveDocumentScopeContext>} [scopeCtx]
 * @returns {string[]}
 */
function computeActiveScopedDocsTokens(ctx, scopeCtx = getActiveDocumentScopeContext(ctx)) {
  const accountScope = getHostAccountScope(ctx);
  if (!accountScope.confirmed) {
    return [];
  }
  const rawSettings = ctx?.extensionSettings?.[SETTINGS_KEY];
  const rawList = rawSettings?.dataSources?.markdownDocsMeta;
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return [];
  }
  const rawSchemaVersion = Number(rawSettings?.schemaVersion) || 0;
  /** @type {string[]} */
  const activeTokens = [];
  for (const doc of rawList) {
    const meta = normalizeMarkdownDocMeta(doc, { rawSchemaVersion });
    if (!meta || !meta.enabled || meta.needsRebind) {
      continue;
    }
    if (meta.accountScopeKey && meta.accountScopeKey !== accountScope.handle) {
      continue;
    }
    if (meta.scope === 'character') {
      const matchesChar =
        Boolean(scopeCtx.charScopeKey) &&
        (meta.charScopeKey === scopeCtx.charScopeKey ||
          (Array.isArray(meta.charScopeKeys) && meta.charScopeKeys.includes(scopeCtx.charScopeKey)));
      if (!matchesChar) {
        continue;
      }
    } else if (meta.scope === 'chat') {
      if (
        !scopeCtx.charScopeKey ||
        !meta.charScopeKey ||
        meta.charScopeKey !== scopeCtx.charScopeKey ||
        !scopeCtx.chatScopeKey ||
        !meta.chatScopeKey ||
        meta.chatScopeKey !== scopeCtx.chatScopeKey
      ) {
        continue;
      }
    } else if (meta.scope !== 'global') {
      continue;
    }
    activeTokens.push(
      `${meta.docId}@${meta.version}:${meta.scope}:${(meta.charScopeKeys || [meta.charScopeKey]).join('|')}:${meta.chatScopeKey}`,
    );
  }
  return activeTokens;
}

/**
 * 计算当前实时轮次依赖状态签名（本轮正文 + 参考历史 + 角色/标签/人设身份 + 账户与作用域绑定键及有效文档集合）
 * @param {any} ctx
 * @param {'normal' | 'swipe' | 'regenerate' | 'continue'} normalizedType
 * @param {number} historyFloors
 * @returns {string | null}
 */
export function computeLiveTurnDependencySignature(ctx, normalizedType, historyFloors) {
  const liveChat = ctx?.chat;
  if (!Array.isArray(liveChat) || liveChat.length === 0) {
    return null;
  }
  const located = locateLiveTargetUserIndex(liveChat, normalizedType);
  if (located < 0) {
    return null;
  }
  const snap = extractLiveCleanHistorySnapshot(ctx, located, historyFloors);
  if (!snap) {
    return null;
  }
  const scopeCtx = getActiveDocumentScopeContext(ctx);
  const accountScope = getHostAccountScope(ctx);
  const meta = ctx?.chatMetadata && typeof ctx.chatMetadata === 'object' ? ctx.chatMetadata : null;
  const memoryMetaSpaceId = String(meta?.st_sr_memory_space_id || '').trim();
  const branchId = String(
    meta?.branch_id || meta?.branchId || meta?.main_chat || ctx?.branchId || '',
  ).trim();
  return JSON.stringify({
    turnKey: buildTurnKey(located, liveChat[located]),
    latestInput: snap.latestInput,
    recentMessages: snap.recentMessages,
    identity: getFilterIdentitySignature(ctx),
    accountHandle: accountScope.confirmed ? accountScope.handle : '',
    chatScopeKey: scopeCtx.chatScopeKey,
    charScopeKey: scopeCtx.charScopeKey,
    memoryMetaSpaceId,
    branchId,
    activeDocs: computeActiveScopedDocsTokens(ctx, scopeCtx),
  });
}

/**
 * 检查当前实时 getContext().chat 是否仍停留在指定的 turnKey 轮次，并可核验输入/历史/身份未变更（用于多点复核）
 * @param {any} ctx
 * @param {string} expectedTurnKey
 * @param {'normal' | 'swipe' | 'regenerate' | 'continue'} normalizedType
 * @param {{ historyFloors?: number; expectedDependencySignature?: string }} [extraCheck]
 * @returns {boolean}
 */
export function verifyLiveTurnStillCurrent(ctx, expectedTurnKey, normalizedType, extraCheck) {
  const liveChat = ctx?.chat;
  if (!Array.isArray(liveChat) || liveChat.length === 0) {
    return false;
  }
  const located = locateLiveTargetUserIndex(liveChat, normalizedType);
  if (located < 0) {
    return false;
  }
  const currentKey = buildTurnKey(located, liveChat[located]);
  if (currentKey !== expectedTurnKey) {
    return false;
  }
  if (extraCheck?.expectedDependencySignature) {
    const liveSig = computeLiveTurnDependencySignature(
      ctx,
      normalizedType,
      extraCheck.historyFloors ?? 3,
    );
    if (!liveSig || liveSig !== extraCheck.expectedDependencySignature) {
      return false;
    }
  }
  return true;
}

/**
 * 构建当前轮次稳定标识
 * @param {number} liveTargetIdx
 * @param {any} liveTargetMsg
 * @returns {string}
 */
function buildTurnKey(liveTargetIdx, liveTargetMsg) {
  const sendDate = liveTargetMsg?.send_date ? String(liveTargetMsg.send_date) : '';
  return `floor:${liveTargetIdx}|date:${sendDate}`;
}

/**
 * 在 getContext().chat 中定位本轮目标消息下标（绝不越过更早轮次 v1.6.3 §2.2）
 * - swipe / regenerate：若末尾存在 1 条待替换的 AI 回复，归一化排除该楼层，定位到其前的用户消息
 * - continue：严禁排除末尾 AI 回复，保留当前末尾可见消息（AI 或用户）作为续写前文锚点
 * - normal：要求末尾可见消息为用户消息
 * @param {ReadonlyArray<any>} liveChat
 * @param {'normal' | 'swipe' | 'regenerate' | 'continue'} normalizedType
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

  if (normalizedType === 'continue') {
    if (isAssistantMessage(liveChat[idx]) || isUserMessage(liveChat[idx])) {
      return idx;
    }
    return -1;
  }

  if ((normalizedType === 'swipe' || normalizedType === 'regenerate') && isAssistantMessage(liveChat[idx])) {
    idx -= 1;
    while (idx >= 0 && isHiddenOrSystemMessage(liveChat[idx]) && !hasToolMarkers(liveChat[idx])) {
      idx -= 1;
    }
    if (idx >= 0 && hasToolMarkers(liveChat[idx])) {
      return -1;
    }
  }

  if (idx < 0) return -1;
  if (!isUserMessage(liveChat[idx])) {
    return -1;
  }
  return idx;
}

/**
 * 检验拦截器入参并提取本轮干净检索上下文 (§3.1, §4.2 & v1.6.3 §2.2)
 *
 * @param {any[]} rawChat 拦截器未经清洗的入参 chat
 * @param {string | undefined} type 拦截器入参生成类型
 * @param {any} ctx SillyTavern.getContext()
 * @param {number} historyFloors 参考历史楼层数 N（默认 3）
 * @returns {(
 *   | {
 *       allowed: true;
 *       normalizedType: 'normal' | 'swipe' | 'regenerate' | 'continue';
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
  if (
    rawType !== '' &&
    rawType !== 'normal' &&
    rawType !== 'swipe' &&
    rawType !== 'regenerate' &&
    rawType !== 'regen' &&
    rawType !== 'continue'
  ) {
    return { allowed: false, reason: `skip_type_${rawType}` };
  }
  /** @type {'normal' | 'swipe' | 'regenerate' | 'continue'} */
  const normalizedType =
    rawType === 'swipe'
      ? 'swipe'
      : rawType === 'regenerate' || rawType === 'regen'
        ? 'regenerate'
        : rawType === 'continue'
          ? 'continue'
          : 'normal';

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
  if (
    (normalizedType === 'normal' || normalizedType === 'continue') &&
    hasToolMarkers(liveChat[liveChat.length - 1])
  ) {
    return { allowed: false, reason: 'tool_continuation' };
  }

  // 2. 在入参 rawChat 尾部定位本轮目标消息 (v1.6.3 §2.2)：
  // - swipe / regenerate：若末尾仍挂着 1 条待替换的旧 AI 回复，归一化排除该单条 AI 楼层，使首次生成与重生成/Swipe 命中同一用户锚点
  // - continue：末尾 AI 消息属于已有前文，严禁排除
  let rawIdx = rawChat.length - 1;
  while (rawIdx >= 0 && isHiddenOrSystemMessage(rawChat[rawIdx])) {
    rawIdx -= 1;
  }
  if (
    rawIdx >= 0 &&
    (normalizedType === 'swipe' || normalizedType === 'regenerate') &&
    isAssistantMessage(rawChat[rawIdx])
  ) {
    rawIdx -= 1;
    while (rawIdx >= 0 && isHiddenOrSystemMessage(rawChat[rawIdx]) && !hasToolMarkers(rawChat[rawIdx])) {
      rawIdx -= 1;
    }
    if (rawIdx >= 0 && hasToolMarkers(rawChat[rawIdx])) {
      return { allowed: false, reason: 'tool_continuation' };
    }
  }
  if (rawIdx < 0) {
    return { allowed: false, reason: 'no_visible_message' };
  }
  const rawTailMsg = rawChat[rawIdx];
  if (normalizedType === 'continue') {
    if (!isAssistantMessage(rawTailMsg) && !isUserMessage(rawTailMsg)) {
      return { allowed: false, reason: 'no_active_continue_turn' };
    }
  } else if (!isUserMessage(rawTailMsg)) {
    return { allowed: false, reason: 'no_active_user_turn' };
  }

  // 3. 在 getContext().chat 快照中定位并交叉核验本轮目标消息，提取未拼接附件/推理块的干净正文
  const liveUserIdx = locateLiveTargetUserIndex(liveChat, normalizedType);
  if (liveUserIdx < 0) {
    return { allowed: false, reason: 'live_user_turn_not_found' };
  }
  const liveUserMsg = liveChat[liveUserIdx];
  if (!isSameTurnTailMessage(rawTailMsg, liveUserMsg, normalizedType)) {
    return { allowed: false, reason: 'unverified_clean_input' };
  }

  const cleanLatestInput = extractCleanVisibleText(liveUserMsg);
  if (cleanLatestInput === null || cleanLatestInput.length === 0) {
    return { allowed: false, reason: 'empty_or_unverified_user_input' };
  }

  // 4. 向前提取最多 N 条合格干净历史（排除隐藏消息、推理块、附件拼接、工具消息；最新目标消息仅发送一次）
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

  const latestRole = isUserMessage(liveUserMsg) ? 'user' : 'assistant';

  return {
    allowed: true,
    normalizedType,
    turnKey: buildTurnKey(liveUserIdx, liveUserMsg),
    liveUserIndex: liveUserIdx,
    retrievalContext: Object.freeze({
      recentMessages: Object.freeze(collectedReverse),
      latestInput: cleanLatestInput,
      latestRole,
      isContinue: normalizedType === 'continue',
    }),
  };
}

/**
 * 构建用于展示书名（绝不承担归属身份）的安全角色短名
 * @param {string} rawName
 * @returns {string}
 */
function sanitizeDisplayShortName(rawName) {
  const cleaned = String(rawName || '')
    .replace(/[\r\n\t/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned) return 'Chat';
  const chars = Array.from(cleaned);
  return chars.slice(0, 12).join('');
}

/**
 * 提取当前会话的完整前尘记忆空间身份上下文 (v2.0 Batch 1A §2.1)
 * - 完整保留 fullChatId，绝不截断（避免 Margaret - 2026-01-01 与 02 碰撞）
 * - 提取 branchId（显式分支标识或父聊天关联），分支默认独立空间
 * - 账号未确认或无法获取完整会话标识时，canBind 返回 false（保守拒绝自动建书与写入）
 *
 * @param {any} [ctx]
 * @returns {{
 *   accountConfirmed: boolean;
 *   accountScopeKey: string;
 *   charScopeKey: string;
 *   charDisplayShort: string;
 *   fullChatId: string;
 *   branchId: string;
 *   parentChatId: string;
 *   chatMetaSpaceId: string;
 *   isGroup: boolean;
 *   canBind: boolean;
 * }}
 */
export function getMemorySpaceIdentityContext(ctx = getHostContext()) {
  const accountScope = getHostAccountScope(ctx);
  const session = getSessionIdentity(ctx);
  const identities = getActiveFilterIdentities(ctx);
  const isGroup = Boolean(session.isGroup);

  const charScopeKey = isGroup
    ? typeof session.groupId === 'string' && session.groupId.trim()
      ? `group:${session.groupId.trim()}`
      : ''
    : identities.characterStem
      ? identities.characterStem.trim()
      : '';

  let rawDisplayName = '';
  if (!isGroup && Array.isArray(ctx?.characters)) {
    const ch = ctx.characters[ctx?.characterId];
    if (ch && typeof ch.name === 'string' && ch.name.trim()) {
      rawDisplayName = ch.name.trim();
    }
  }
  if (!rawDisplayName && typeof ctx?.name2 === 'string' && ctx.name2.trim()) {
    rawDisplayName = ctx.name2.trim();
  }
  const charDisplayShort = sanitizeDisplayShortName(rawDisplayName || charScopeKey || 'Chat');

  const fullChatId = typeof session.chatId === 'string' ? session.chatId.trim() : '';
  const chatMeta =
    ctx?.chatMetadata && typeof ctx.chatMetadata === 'object' ? ctx.chatMetadata : {};
  const explicitBranch =
    typeof chatMeta.branch_id === 'string'
      ? chatMeta.branch_id.trim()
      : typeof chatMeta.branchId === 'string'
        ? chatMeta.branchId.trim()
        : typeof chatMeta.st_sr_branch_id === 'string'
          ? chatMeta.st_sr_branch_id.trim()
          : '';
  const parentChatId =
    typeof chatMeta.main_chat === 'string'
      ? chatMeta.main_chat.trim()
      : typeof chatMeta.parent_chat === 'string'
        ? chatMeta.parent_chat.trim()
        : '';
  const branchId = explicitBranch || (parentChatId && parentChatId !== fullChatId ? `br:${parentChatId}` : '');
  const chatMetaSpaceId =
    typeof chatMeta.st_sr_memory_space_id === 'string'
      ? chatMeta.st_sr_memory_space_id.trim()
      : '';

  const canBind = Boolean(accountScope.confirmed && charScopeKey && fullChatId);

  return {
    accountConfirmed: Boolean(accountScope.confirmed),
    accountScopeKey: accountScope.confirmed ? accountScope.handle : '',
    charScopeKey,
    charDisplayShort,
    fullChatId,
    branchId,
    parentChatId,
    chatMetaSpaceId,
    isGroup,
    canBind,
  };
}

/**
 * 构造同源宿主世界书 API 请求头（含 CSRF 令牌）
 * @param {any} ctx
 * @returns {Record<string, string>}
 */
function buildHostWorldInfoHeaders(ctx) {
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' };
  try {
    if (typeof ctx?.getRequestHeaders === 'function') {
      const hostHeaders = ctx.getRequestHeaders();
      if (hostHeaders && typeof hostHeaders === 'object') {
        for (const [k, v] of Object.entries(hostHeaders)) {
          if (typeof v === 'string') {
            headers[k] = v;
          }
        }
      }
    }
  } catch {
    // 忽略请求头获取异常
  }
  return headers;
}

/**
 * 判断当前是否可通过同源 HTTP 世界书 API 直连持久化层
 * @param {any} ctx
 * @returns {boolean}
 */
function canUseSameOriginWorldInfoHttpApi(ctx) {
  if (typeof fetch !== 'function') return false;
  if (ctx?.useHttpWorldInfoApi === false) return false;
  if (ctx?.useHttpWorldInfoApi === true) return true;
  if (typeof ctx?.getRequestHeaders === 'function') return true;
  const proto = typeof globalThis.location?.protocol === 'string' ? globalThis.location.protocol : '';
  return proto === 'http:' || proto === 'https:';
}

/**
 * 读取独立于前端工作缓存的宿主世界书持久化视图 (v2.0 Batch 1A §2.2)
 * - 绝不把普通 loadWorldInfo() 前端工作缓存误判为已落盘成功（防 HTTP 500 假成功 V33）
 * - 优先使用显式持久化读取接口、TauriTavern 桥接或同源 POST /api/worldinfo/get
 *
 * @param {string} bookName
 * @param {{ ctx?: any; signal?: AbortSignal }} [options]
 * @returns {Promise<(
 *   | { ok: true; found: boolean; data: { entries: Record<string, any> } | null; source: string }
 *   | { ok: false; reason: string; httpStatus?: number | null; data: null }
 * )>}
 */
export async function readHostLorebookPersistent(bookName, options = {}) {
  const target = typeof bookName === 'string' ? bookName.trim() : '';
  if (!target) {
    return { ok: false, reason: 'invalid_book_name', data: null };
  }
  const ctx = options.ctx ?? getHostContext();

  // 1. 宿主或测试夹具提供的显式独立持久化读取器
  const explicitReader =
    typeof ctx?.readWorldInfoPersistent === 'function'
      ? ctx.readWorldInfoPersistent
      : typeof ctx?.loadWorldInfoPersistent === 'function'
        ? ctx.loadWorldInfoPersistent
        : null;
  if (explicitReader) {
    try {
      const res = await explicitReader.call(ctx, target);
      if (res === null || res === undefined) {
        return { ok: true, found: false, data: null, source: 'ctx_persistent' };
      }
      if (typeof res === 'object' && res.entries && typeof res.entries === 'object') {
        return {
          ok: true,
          found: true,
          data: JSON.parse(JSON.stringify(res)),
          source: 'ctx_persistent',
        };
      }
      return { ok: true, found: false, data: null, source: 'ctx_persistent' };
    } catch {
      return { ok: false, reason: 'persistent_read_failed', data: null };
    }
  }

  // 2. TauriTavern 原生持久化世界书接口（若暴露）
  const ttWi = /** @type {any} */ (globalThis).__TAURITAVERN__?.api?.worldInfo;
  if (ttWi && typeof ttWi.get === 'function') {
    try {
      const res = await ttWi.get(target);
      if (!res || typeof res !== 'object' || !res.entries || typeof res.entries !== 'object') {
        return { ok: true, found: false, data: null, source: 'tt_api' };
      }
      return {
        ok: true,
        found: true,
        data: JSON.parse(JSON.stringify(res)),
        source: 'tt_api',
      };
    } catch {
      return { ok: false, reason: 'tt_persistent_read_failed', data: null };
    }
  }

  // 3. 标准 ST / TT 同源持久化接口 POST /api/worldinfo/get（彻底绕过前端 loadWorldInfo 内存缓存）
  if (canUseSameOriginWorldInfoHttpApi(ctx)) {
    try {
      const resp = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers: buildHostWorldInfoHeaders(ctx),
        body: JSON.stringify({ name: target }),
        signal: options.signal,
      });
      if (resp.status === 404) {
        return { ok: true, found: false, data: null, source: 'http_worldinfo_get' };
      }
      if (!resp.ok) {
        return {
          ok: false,
          reason: `http_${resp.status}`,
          httpStatus: resp.status,
          data: null,
        };
      }
      const parsed = await resp.json().catch(() => null);
      if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
        return { ok: true, found: false, data: null, source: 'http_worldinfo_get' };
      }
      return {
        ok: true,
        found: true,
        data: parsed,
        source: 'http_worldinfo_get',
      };
    } catch {
      return { ok: false, reason: 'persistent_http_network_error', data: null };
    }
  }

  return { ok: false, reason: 'persistent_verifier_unavailable', data: null };
}

/**
 * 安全写入专属记忆世界书（防 ST 另书延迟保存踩踏 + 如实返回 HTTP 错误，v2.0 Batch 1A §2.2）
 * - 优先走直连写入接口（ctx.saveWorldInfoDirect / TT bridge / POST /api/worldinfo/edit），
 *   绝不触发或取消宿主前端对「另一本世界书」尚未落盘的全局延迟保存计时器！
 * - 仅在无直连接口时回退 ctx.saveWorldInfo(name, data, false)，绝不传 immediately = true 踩踏他书计时器。
 * - 调用方必须紧随其后执行 readHostLorebookPersistent() 独立核验，严禁仅凭本函数返回 ok=true 判落盘成功。
 *
 * @param {string} bookName
 * @param {{ entries: Record<string, any> }} bookData
 * @param {{ ctx?: any; signal?: AbortSignal; refreshList?: boolean }} [options]
 * @returns {Promise<{ ok: boolean; httpStatus?: number | null; reason?: string; method: string }>}
 */
export async function saveHostLorebookSafe(bookName, bookData, options = {}) {
  const target = typeof bookName === 'string' ? bookName.trim() : '';
  if (!target || !bookData || typeof bookData !== 'object' || !bookData.entries) {
    return { ok: false, reason: 'invalid_save_payload', method: 'none' };
  }
  const ctx = options.ctx ?? getHostContext();
  const payloadCopy = JSON.parse(JSON.stringify(bookData));

  // 1. 宿主/测试夹具提供的隔离直写接口（不触碰全局防抖计时器）
  if (typeof ctx?.saveWorldInfoDirect === 'function') {
    try {
      const res = await ctx.saveWorldInfoDirect(target, payloadCopy);
      if (res && typeof res === 'object' && res.ok === false) {
        return {
          ok: false,
          httpStatus: typeof res.status === 'number' ? res.status : null,
          reason: typeof res.reason === 'string' ? res.reason : 'direct_save_rejected',
          method: 'ctx_direct',
        };
      }
      return { ok: true, httpStatus: 200, method: 'ctx_direct' };
    } catch {
      return { ok: false, reason: 'ctx_direct_save_threw', method: 'ctx_direct' };
    }
  }

  // 2. TauriTavern 原生持久化保存接口（若暴露）
  const ttWi = /** @type {any} */ (globalThis).__TAURITAVERN__?.api?.worldInfo;
  if (ttWi && typeof ttWi.save === 'function') {
    try {
      await ttWi.save(target, payloadCopy);
      return { ok: true, httpStatus: 200, method: 'tt_api' };
    } catch {
      return { ok: false, reason: 'tt_save_failed', method: 'tt_api' };
    }
  }

  // 3. 标准 ST / TT 同源持久化接口 POST /api/worldinfo/edit（不触碰前端 saveWorldInfoTimer 防踩踏！）
  if (canUseSameOriginWorldInfoHttpApi(ctx)) {
    try {
      const resp = await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers: buildHostWorldInfoHeaders(ctx),
        body: JSON.stringify({ name: target, data: payloadCopy }),
        signal: options.signal,
      });
      if (!resp.ok) {
        return {
          ok: false,
          httpStatus: resp.status,
          reason: `http_${resp.status}`,
          method: 'http_worldinfo_edit',
        };
      }
      if (options.refreshList && typeof ctx?.updateWorldInfoList === 'function') {
        try {
          await ctx.updateWorldInfoList();
        } catch {
          // 列表刷新异常不影响已落盘数据
        }
      }
      return { ok: true, httpStatus: resp.status, method: 'http_worldinfo_edit' };
    } catch {
      return { ok: false, reason: 'http_save_network_error', method: 'http_worldinfo_edit' };
    }
  }

  // 4. 兜底：若仅提供 ctx.saveWorldInfo，严禁传 immediately=true（防 ST 取消另书延迟计时器）
  if (typeof ctx?.saveWorldInfo === 'function') {
    try {
      await ctx.saveWorldInfo(target, payloadCopy, false);
      return { ok: true, httpStatus: null, method: 'ctx_save_non_immediate' };
    } catch {
      return { ok: false, reason: 'ctx_save_failed', method: 'ctx_save_non_immediate' };
    }
  }

  return { ok: false, reason: 'host_save_api_unavailable', method: 'none' };
}
