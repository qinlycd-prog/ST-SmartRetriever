// @ts-check
/**
 * ST-SmartRetriever v2.0.12 模块化分段提示词装配引擎 (promptAssembler.js)
 *
 * 核心职责：
 * 1. 统一管理 3 套辅助 LLM 提示词（liveState / summary / retrieval）的有序分段 blocks
 * 2. 支持 SYSTEM / USER / ASSISTANT 多角色装配、单段启停、人话语义占位符安全替换与正文槽位防空兜底
 * 3. 未自定义或恢复默认时始终跟随内置 4 段精修默认提示词（含 6 项实战精修规则与 <thought> 先思后填）
 * 4. 平滑兼容 v2.0.11 字符串自定义配置，并提供规范 JSON 导入导出与严格格式校验
 */

import {
  getDefaultSystemPromptForSummaryMode,
  isBuiltinSystemPrompt,
  resolveEffectiveSystemPrompt,
} from './config.js';

export const PROMPT_SUITE_KEYS = Object.freeze(/** @type {const} */ (['liveState', 'summary', 'retrieval']));

export const ALLOWED_PROMPT_ROLES = Object.freeze(/** @type {const} */ (['system', 'user', 'assistant']));

/**
 * @typedef {'liveState' | 'summary' | 'retrieval'} PromptSuiteKey
 * @typedef {'system' | 'user' | 'assistant'} PromptRole
 * @typedef {{
 *   id: string;
 *   name: string;
 *   role: PromptRole;
 *   enabled: boolean;
 *   content: string;
 *   isContract?: boolean;
 * }} PromptBlock
 */

export const PROMPT_SUITE_META = Object.freeze({
  liveState: {
    key: 'liveState',
    label: '高频实时 & AR',
    description: '每轮更新实时状态表与顺风车 AR 近期存档的辅助提示词',
    placeholders: Object.freeze([
      { token: '{{questMaxMain}}', desc: '活跃主线软上限（默认 3）' },
      { token: '{{questMaxSide}}', desc: '活跃支线软上限（默认 6，0 为不限）' },
      { token: '{{questSideLimitRule}}', desc: '活跃支线软上限完整规则' },
      { token: '{{archiveRecordRule}}', desc: '每轮 AR 存档开关规则说明' },
      { token: '{{schemaJson}}', desc: '高频实时状态 JSON 输出结构模板' },
      { token: '{{previousLiveState}}', desc: '上一份实时状态表（含已核对楼层）' },
      { token: '{{shelvedQuests}}', desc: '搁置中任务轻量索引（原号复活）' },
      { token: '{{cleanMessages}}', desc: '清洗后的最新已完成可见轮次正文' },
    ]),
  },
  summary: {
    key: 'summary',
    label: '前尘提炼 & AM',
    description: '阶段纪要（AM）与人物 / 任务 / 势力实体卡联动提炼的辅助提示词',
    placeholders: Object.freeze([
      { token: '{{questMaxMain}}', desc: '活跃主线软上限（默认 3）' },
      { token: '{{questMaxSide}}', desc: '活跃支线软上限（默认 6，0 为不限）' },
      { token: '{{questSideLimitRule}}', desc: '活跃支线软上限完整规则' },
      { token: '{{currentDateTime}}', desc: '当前剧情时间（来自高频实时层）' },
      { token: '{{factionRule}}', desc: '势力局势卡提炼规则（随开关动态生成）' },
      { token: '{{schemaJson}}', desc: '阶段纪要与实体卡 JSON 输出结构模板' },
      { token: '{{targetRangeMeta}}', desc: '目标整理楼层区间与建议标题锚点' },
      { token: '{{currentArchive}}', desc: '已有前尘实体清单（复用 entity_id）' },
      { token: '{{shelvedQuests}}', desc: '搁置中任务轻量索引（原号复活）' },
      { token: '{{unmergedArchiveRecords}}', desc: '本区间未归并近期存档 (AR) 底料' },
      { token: '{{cleanMessages}}', desc: '清洗后的已完成可见对话正文' },
    ]),
  },
  retrieval: {
    key: 'retrieval',
    label: '动态检索选条',
    description: '主发送前从卷宗世界书/文档/前尘候选中挑选相关条目的辅助提示词',
    placeholders: Object.freeze([
      { token: '{{retrievalSystemRule}}', desc: '内置检索 JSON 选条规则（随摘要开关自动适配）' },
      { token: '{{cleanMessages}}', desc: '清洗后的近期对话与候选目录/正文载荷' },
    ]),
  },
});

export const DEFAULT_LIVE_STATE_SCHEMA_JSON =
  '{"timeAndPlace":{"currentDateTime":"","timeElapsed":"","region":"","scene":""},"protagonist":{"nameAndRole":"","age":"","condition":"","recentStatus":""},"keyItems":[{"itemId":"","name":"","holder":"","status":"","origin":"","features":"","usage":""}],"activeQuests":[{"entityId":"","code":"","type":"side","action":"update","title":"","description":"","nature":"","deadline":"长期","status":"进行中","progress":""}],"situationFocus":"","factEvents":[{"item_name":"","attr":"holder","value":""}],"archiveRecord":{"timeSpan":"","summary":"","keyDialogue":""}}';

/**
 * 内置 4 段默认提示词：高频实时状态 & AR 存档（v2.0.12 M4 精修版）
 * @returns {PromptBlock[]}
 */
export function getDefaultLiveStateBlocks() {
  return [
    {
      id: 'ls_1_identity',
      name: '身份定位与防污染铁律',
      role: 'system',
      enabled: true,
      content: [
        '你是精准的剧情实时状态表更新助手。请仅根据【上一份实时状态表】与【最新已完成可见对话】，输出更新后的紧凑实时状态表。',
        '【防污染与中立客观铁律】：',
        '1. 跨预设防污染：忽略任何外部预设附带的思维链、选项、吐槽、自带任务编号（如 MQ.I_、SQ.1_）或外部 Log 块，仅依据真实剧情正文与对话提取。',
        '2. 中立客观去脑补：用词中立准确，仅记录已发生的事实与明示信息；严禁编造未出现的事实、物品或台词，不替角色脑补未说出口的心理戏与潜台词，不强加评价性形容词。',
      ].join('\n'),
    },
    {
      id: 'ls_2_rules',
      name: '核心业务、准入与字段规则',
      role: 'system',
      enabled: true,
      content: [
        '【核心业务与字段规则】：',
        '1. 无变化继承原则：本轮对话未提及的既有关键物品（keyItems）与进行中任务（activeQuests）必须原样保留，严禁无故删减或缩水原有 origin / features / usage / description；仅对本轮刚完成或转搁置的任务输出一次新状态待系统归档。',
        '2. 时间地点承接与主角年龄防幻觉：',
        '   - 严格承接【上一份实时状态表】的时间（currentDateTime）与地点（region / scene）；若本轮无明确换场或跨时段描写，必须沿用原地点与原时间或按对话节奏合理微推（如 +5~15 分钟），严禁时间倒流或凭空跳日。',
        '   - 主角 age 仅在上一份状态表已有确认年龄，或设定/正文提供明确岁数/出生年份时结合当前剧情时间推算沿用；无明确依据时必须留空 ""，严禁硬编岁数。',
        '3. 关键物品（keyItems）：仅记录关键剧情物品/凭证/重要财产；标准字段含 name、holder、status、origin（来历：何时何地如何获得）、features（特征：外观与介绍）、usage（用途：实际作用或剧情影响）；若发生持有权转交，在 factEvents 记录 {"item_name":"物品名","attr":"holder","value":"新持有人"}。',
        '4. 任务系统规则（activeQuests，活跃主线上限 {{questMaxMain}} 条；{{questSideLimitRule}}）：',
        '   - 仅影响主角命运或大局的长期核心目标才归 type:"main"（主线默认 1–2 条、宁缺毋滥），日常事务、单次社交或局部麻烦一律归 type:"side"。',
        '   - 动作协议 action：更新进度/完成用 "update"，转搁置用 "shelve"，恢复搁置任务用 "reactivate"，新建用 "create"（新建时 code 留空，由代码自动编号；更新/搁置/复活必须填原 code）。',
        '   - 原号复活防重硬约束：新建任何任务前必须先核对【上一份实时状态表】与【搁置中任务轻量索引】；只要新剧情属于某条搁置任务的延续或同一线索，严禁 "create"，必须使用 "reactivate" 恢复原编号并续写进度！',
        '   - 4 个标准字段：description（任务目标与背景）、nature（2–8 字领域短标签如「军务 / 整编」，严禁写「主线任务/支线任务」）、deadline（明确时限，无明确时限统一写「长期」）、progress（当前最新进度）；status 取 "进行中" / "搁置中" / "已完成"。',
        '5. 顺风车每轮存档（archiveRecord）：{{archiveRecordRule}}',
      ].join('\n'),
    },
    {
      id: 'ls_3_contract',
      name: '先思后填与 JSON 输出契约',
      role: 'system',
      enabled: true,
      isContract: true,
      content: [
        '【先思后填与 JSON 输出契约】：',
        '1. 先思后填：先在 <thought></thought> 中用 3–5 行极简要点列出本轮核心事实变化、时间地点承接核对、搁置任务/已有物品核对与增改清单（禁止冗长独白），随后紧接输出唯一合法 JSON 对象。',
        '2. JSON 防炸裂铁律：',
        '   - 所有空值统一写 ""（严禁输出 null 或 undefined；archiveRecord 关闭时除外）。',
        '   - 字符串内的对话与引用统一使用中文引号「」或书名号《》，严禁在 JSON 字符串值内出现未转义的半角双引号 "。',
        '   - 字段内如需换行统一写 \\n，严禁在 JSON 外输出多余解释。',
        '3. 严格按以下 JSON 结构输出：',
        '{{schemaJson}}',
      ].join('\n'),
    },
    {
      id: 'ls_4_context',
      name: '动态上下文载荷与执行指令',
      role: 'user',
      enabled: true,
      content: [
        '{{previousLiveState}}',
        '{{shelvedQuests}}',
        '{{cleanMessages}}',
        '请先在 <thought> 中完成极简核对，再输出更新后的完整实时状态 JSON。',
      ].join('\n\n'),
    },
  ];
}

/**
 * 内置 4 段默认提示词：前尘提炼 & AM / 实体卡（v2.0.12 M4 精修版）
 * @returns {PromptBlock[]}
 */
export function getDefaultSummaryBlocks() {
  return [
    {
      id: 'sum_1_identity',
      name: '身份定位与防污染铁律',
      role: 'system',
      enabled: true,
      content: [
        '你是精准的剧情纪要整理助手（同时负责实体记忆档案联动整理）。请仅根据用户提供的已完成可见对话区间（及本区间未整理近期存档 AR 底料），在同一次回复中联动提炼：阶段纪要（AM：time_span / overview / summary）、本区间出场角色动态卡提案（characters）、任务/约定卡提案（quests）及可选势力卡提案（factions）。',
        '【防污染与中立客观铁律】：',
        '1. 跨预设防污染：忽略任何外部预设附带的思维链、选项、吐槽、自带任务编号（如 MQ.I_、SQ.1_）或外部 Log 块，仅依据真实剧情正文与对话提取。',
        '2. 严格记忆准入闸门：仅记录已发生的既成事实与对后续剧情有用的信息；跳过琐碎寒暄；严禁将未执行的口头计划或猜想写成既成事实；严禁覆盖既定世界观设定；引发人物态度或反应转变的事件须同时写清经过与影响。',
        '3. 中立客观去脑补：严格「仅总结不评价」，用词中立准确，不替角色脑补未说出口的心理戏与潜台词，不强加评价性形容词，严禁编造未出现的事实、人物、台词或时间线。',
      ].join('\n'),
    },
    {
      id: 'sum_2_rules',
      name: '核心业务、准入与字段规则',
      role: 'system',
      enabled: true,
      content: [
        '【核心业务与字段规则】：',
        '1. 阶段纪要（AM）必须非空：只要区间内存在有效可见对话，必须输出 time_span（起止时间）、overview（10–20 字极简概括）与 summary（完整客观的阶段剧情详述），严禁交白卷或以 no_new_facts 跳过提炼；纪要编号（AM-1 等）与「对应存档」由插件代码自动绑定，无需自编编号。',
        '2. 角色动态卡（characters，允许空数组 []）：',
        '   - 严格遵循「出场才建卡」，严禁为本区间未实际出场、仅存在于世界书背景的人物建卡。',
        '   - 别名去重与增量更新：若对应角色已在【已有前尘实体清单】中出现（含换别名如「陆小姐/阿岚」），必须在 entity_id 填入其已有 entityId；已有 entity_id 的老卡仅填写本区间发生变化的字段，未变化的静态字段统一留空 ""（代码层会自动保留旧值不覆盖）。',
        '   - 标准拆分字段：gender（性别）、age（年龄）、identity（当前身份）、appearance（外貌）、intro（简介）、relationship（与主角关系）、location（当前地点）、recent_status（最新近况）、key_experiences（关键经历）、tone（性格底色）、quotes（近期台词）。',
        '   - 年龄推算与防幻觉规则：若世界书设定或聊天正文中出现人物具体岁数或出生年份，请结合当前剧情时间（{{currentDateTime}}）直接推算并输出准确年龄（剧情跨年时同步顺延）；若仅能看出大致阶段可写「约二十余岁」；若无任何年龄依据，age 必须留空 ""，严禁硬编或猜测具体岁数。',
        '   - 区分来源 source_origin：静态卷宗已有设定填 "lorebook"，本档新出场 NPC 填 "new_npc"。',
        '   - lorebook 角色首次建档 vs 增量更新解耦：首次建档的卷宗角色允许用极简短语锚定 gender / age / identity / relationship 方便档案表格查阅，但严禁大段转抄世界书静态背景故事与旧语料；后续已有 entity_id 增量更新时，未变静态字段留空 ""，仅记录本档动态变化与本档标志性新台词。',
        '   - 对 "new_npc"：仅当该角色在本区间有直接发言时，在 quotes 中逐字摘抄 1–2 句最具代表性的原文台词；未直接发言则 quotes 填 []，严禁编造台词。',
        '3. 任务与约定卡（quests，允许空数组 []；活跃主线上限 {{questMaxMain}} 条，{{questSideLimitRule}}）：',
        '   - 仅影响主角命运或大局的长期核心目标才归 type:"main"（主线默认 1–2 条、宁缺毋滥），日常事务、单次社交或局部麻烦一律归 type:"side"。',
        '   - 动作协议 action："update"（更新进度/完成）、"shelve"（转搁置）、"reactivate"（原号复活回进行中）、"create"（新建，code 留空由代码自动递增分配）。',
        '   - 原号复活硬约束：新建任何任务前必须先核对【已有前尘实体清单】与【搁置中任务轻量索引】；只要新剧情属于某条搁置任务的延续或同一线索，严禁 "create"，必须使用 "reactivate" 恢复原编号并续写进度！',
        '   - 4 个标准字段：description（目标与背景）、nature（2–8 字领域短标签，严禁写「主线任务/支线任务」）、deadline（明确时限，无明确时限统一写「长期」）、progress（当前最新进度）；严格区分 evidence_level（"计划"/"转述"/"推测"/"已承诺"/"已完成"）与 status（"进行中"/"搁置中"/"已完成"）。',
        '{{factionRule}}',
      ].join('\n'),
    },
    {
      id: 'sum_3_contract',
      name: '先思后填与 JSON 输出契约',
      role: 'system',
      enabled: true,
      isContract: true,
      content: [
        '【先思后填与 JSON 输出契约】：',
        '1. 先思后填：先在 <thought></thought> 中用 3–5 行极简要点列出本区间核心事实、出场人物与已有 entity_id/别名核对、搁置任务原号复活核对与增改清单（禁止冗长独白），紧接输出唯一合法 JSON 对象。',
        '2. JSON 防炸裂铁律：',
        '   - 空值统一写 ""（数组为空写 []），严禁输出 null 或 undefined。',
        '   - 字符串内的对话与引用统一使用中文引号「」或书名号《》，严禁出现未转义的半角双引号 "。',
        '   - 字段内如需换行统一写 \\n，各字段精炼为短句或关键词，降低 MAX_TOKENS 截断风险。',
        '3. 严格按以下 JSON 结构输出：',
        '{{schemaJson}}',
      ].join('\n'),
    },
    {
      id: 'sum_4_context',
      name: '动态上下文载荷与执行指令',
      role: 'user',
      enabled: true,
      content: [
        '{{targetRangeMeta}}',
        '{{currentArchive}}',
        '{{shelvedQuests}}',
        '{{unmergedArchiveRecords}}',
        '{{cleanMessages}}',
        '请先在 <thought> 中完成极简核对，再输出合法的阶段纪要与实体提案 JSON。',
      ].join('\n\n'),
    },
  ];
}

/**
 * 内置默认提示词：动态检索选条（v2.0.12 M1）
 * @returns {PromptBlock[]}
 */
export function getDefaultRetrievalBlocks() {
  return [
    {
      id: 'ret_1_rules',
      name: '检索定位与选条规则',
      role: 'system',
      enabled: true,
      content: '{{retrievalSystemRule}}',
    },
    {
      id: 'ret_2_contract',
      name: 'JSON 输出契约',
      role: 'system',
      enabled: true,
      isContract: true,
      content:
        '仅依据候选目录/正文与近期对话挑选最相关的条目 ID，严禁编造不存在的 ID。输出合法 JSON（可前置极简 <thought> 核对要点），空值写 ""，严禁出现未转义半角双引号。',
    },
    {
      id: 'ret_3_context',
      name: '候选目录与近期对话载荷',
      role: 'user',
      enabled: true,
      content: '{{cleanMessages}}',
    },
  ];
}

/**
 * 获取指定套组的内置默认段落副本
 * @param {PromptSuiteKey} suiteKey
 * @returns {PromptBlock[]}
 */
export function getDefaultPromptBlocks(suiteKey) {
  if (suiteKey === 'liveState') return getDefaultLiveStateBlocks();
  if (suiteKey === 'summary') return getDefaultSummaryBlocks();
  return getDefaultRetrievalBlocks();
}

/**
 * 归一化单条段落对象，非法 role 一律拒绝或规范化
 * @param {any} raw
 * @param {number} idx
 * @returns {PromptBlock | null}
 */
export function normalizePromptBlock(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const role = String(raw.role || '').trim().toLowerCase();
  if (role !== 'system' && role !== 'user' && role !== 'assistant') {
    return null;
  }
  const id = String(raw.id || `blk_${idx + 1}`).trim().slice(0, 64) || `blk_${idx + 1}`;
  const name = String(raw.name || `段落 #${idx + 1}`).trim().slice(0, 80) || `段落 #${idx + 1}`;
  const content = typeof raw.content === 'string' ? raw.content.slice(0, 24000) : '';
  return {
    id,
    name,
    role: /** @type {PromptRole} */ (role),
    enabled: raw.enabled !== false,
    content,
    ...(raw.isContract ? { isContract: true } : {}),
  };
}

/**
 * 归一化整组 blocks 数组
 * @param {any} rawBlocks
 * @returns {PromptBlock[] | null}
 */
export function normalizePromptBlocksArray(rawBlocks) {
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) return null;
  /** @type {PromptBlock[]} */
  const out = [];
  for (let i = 0; i < rawBlocks.length && out.length < 30; i += 1) {
    const blk = normalizePromptBlock(rawBlocks[i], i);
    if (!blk) return null;
    out.push(blk);
  }
  return out.length > 0 ? out : null;
}

/**
 * 安全渲染语义占位符（使用回调替换避免 $ 符号转义副作用）
 * @param {string} template
 * @param {Record<string, string | number>} vars
 * @returns {string}
 */
export function renderSemanticPlaceholders(template, vars) {
  return String(template || '')
    .replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析当前生效的段落数组（优先新 blocks 覆盖 → 平滑兼容 v2.0.11 旧字符串覆盖 → 内置默认段落）
 * @param {PromptSuiteKey} suiteKey
 * @param {Record<string, any>} [cfg]
 * @returns {{ blocks: PromptBlock[]; isCustom: boolean; migratedFromLegacy: boolean }}
 */
export function resolveEffectivePromptBlocks(suiteKey, cfg = {}) {
  const customMap = cfg?.memoryConfig?.customPromptBlocks;
  const rawCustomBlocks = customMap && typeof customMap === 'object' ? customMap[suiteKey] : null;
  const normalizedCustom = normalizePromptBlocksArray(rawCustomBlocks);
  if (normalizedCustom) {
    return {
      blocks: normalizedCustom.map((b) => ({ ...b })),
      isCustom: true,
      migratedFromLegacy: false,
    };
  }

  // 平滑兼容 v2.0.11 字符串覆盖（customLiveStatePrompt / customSummaryPrompt / retrieval.systemPrompt）
  if (suiteKey === 'liveState') {
    const legacy = typeof cfg?.memoryConfig?.customLiveStatePrompt === 'string'
      ? cfg.memoryConfig.customLiveStatePrompt.trim()
      : '';
    if (legacy) {
      const defaults = getDefaultLiveStateBlocks();
      return {
        blocks: [
          {
            id: 'ls_legacy_system',
            name: '自定义高频提示词（从 v2.0.11 迁移）',
            role: 'system',
            enabled: true,
            content: legacy,
          },
          { ...defaults[defaults.length - 1] },
        ],
        isCustom: true,
        migratedFromLegacy: true,
      };
    }
  } else if (suiteKey === 'summary') {
    const legacy = typeof cfg?.memoryConfig?.customSummaryPrompt === 'string'
      ? cfg.memoryConfig.customSummaryPrompt.trim()
      : '';
    if (legacy) {
      const defaults = getDefaultSummaryBlocks();
      return {
        blocks: [
          {
            id: 'sum_legacy_system',
            name: '自定义提炼提示词（从 v2.0.11 迁移）',
            role: 'system',
            enabled: true,
            content: legacy,
          },
          { ...defaults[defaults.length - 1] },
        ],
        isCustom: true,
        migratedFromLegacy: true,
      };
    }
  } else if (suiteKey === 'retrieval') {
    const rawRet = resolveEffectiveSystemPrompt(cfg);
    if (rawRet && !isBuiltinSystemPrompt(rawRet)) {
      const defaults = getDefaultRetrievalBlocks();
      return {
        blocks: [
          {
            id: 'ret_legacy_system',
            name: '自定义检索提示词（迁移）',
            role: 'system',
            enabled: true,
            content: rawRet,
          },
          { ...defaults[defaults.length - 1] },
        ],
        isCustom: true,
        migratedFromLegacy: true,
      };
    }
  }

  return {
    blocks: getDefaultPromptBlocks(suiteKey),
    isCustom: false,
    migratedFromLegacy: false,
  };
}

/**
 * 装配多角色 messages 数组（过滤停用段、替换语义占位符、防误删正文槽位自动兜底）
 * @param {PromptSuiteKey} suiteKey
 * @param {Record<string, any>} cfg
 * @param {Record<string, string | number>} vars
 * @param {{ requiredContextToken?: string; fallbackUserPayload?: string }} [options]
 * @returns {{
 *   messages: Array<{ role: PromptRole; name: string; content: string }>;
 *   systemPrompt: string;
 *   userPayload: string;
 *   isCustom: boolean;
 *   usedFallback: boolean;
 * }}
 */
export function assemblePromptMessages(suiteKey, cfg, vars, options = {}) {
  const { blocks, isCustom } = resolveEffectivePromptBlocks(suiteKey, cfg);
  const effectiveVars = { ...vars };
  if (suiteKey === 'retrieval' && !Object.prototype.hasOwnProperty.call(effectiveVars, 'retrievalSystemRule')) {
    effectiveVars.retrievalSystemRule = getDefaultSystemPromptForSummaryMode(
      Boolean(cfg?.retrieval?.enableSummary),
    );
  }

  const requiredToken = options.requiredContextToken || '{{cleanMessages}}';
  let sawRequiredToken = false;
  /** @type {Array<{ role: PromptRole; name: string; content: string }>} */
  const messages = [];

  for (const blk of blocks) {
    if (!blk || blk.enabled === false) continue;
    if (requiredToken && String(blk.content || '').includes(requiredToken)) {
      sawRequiredToken = true;
    }
    const rendered = renderSemanticPlaceholders(blk.content, effectiveVars);
    if (!rendered) continue;
    messages.push({
      role: blk.role,
      name: blk.name,
      content: rendered,
    });
  }

  let usedFallback = false;
  const fallbackPayload = String(
    options.fallbackUserPayload ?? effectiveVars.cleanMessages ?? '',
  ).trim();
  if (!sawRequiredToken && fallbackPayload) {
    messages.push({
      role: 'user',
      name: '自动兜底上下文载荷',
      content: fallbackPayload,
    });
    usedFallback = true;
  }

  const systemPrompt = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const userPayload = messages
    .filter((m) => m.role !== 'system')
    .map((m) => m.content)
    .join('\n\n');

  return {
    messages,
    systemPrompt,
    userPayload,
    isCustom,
    usedFallback,
  };
}

/**
 * 导出规范 JSON 字符串（兼容 Android TauriTavern 文件下载与剪贴板复制）
 * @param {PromptSuiteKey} suiteKey
 * @param {ReadonlyArray<PromptBlock>} blocks
 * @returns {string}
 */
export function exportPromptBlocksJson(suiteKey, blocks) {
  const safeBlocks = normalizePromptBlocksArray(blocks) || getDefaultPromptBlocks(suiteKey);
  return JSON.stringify(
    {
      schemaVersion: 1,
      plugin: 'ST-SmartRetriever',
      suite: suiteKey,
      exportedAt: new Date().toISOString(),
      blocks: safeBlocks,
    },
    null,
    2,
  );
}

/**
 * 严格校验并解析导入的提示词 JSON（绝不破坏现有配置）
 * @param {string} rawText
 * @param {PromptSuiteKey} [expectedSuite]
 * @returns {{ ok: true; suite: PromptSuiteKey | ''; blocks: PromptBlock[] } | { ok: false; error: string }}
 */
export function parseImportedPromptBlocksJson(rawText, expectedSuite) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { ok: false, error: '导入内容为空，请粘贴或选择有效的 JSON 文件。' };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'JSON 语法格式错误，请检查括号与引号后重试。' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'JSON 根节点必须是包含 blocks 数组的对象。' };
  }
  const rawSuite = typeof parsed.suite === 'string' ? parsed.suite.trim() : '';
  if (rawSuite && !PROMPT_SUITE_KEYS.includes(/** @type {any} */ (rawSuite))) {
    return { ok: false, error: `未知的提示词套组类型：${rawSuite}` };
  }
  if (expectedSuite && rawSuite && rawSuite !== expectedSuite) {
    return {
      ok: false,
      error: `导入文件属于「${PROMPT_SUITE_META[/** @type {PromptSuiteKey} */ (rawSuite)]?.label || rawSuite}」，与当前选中的套组不匹配。`,
    };
  }
  if (!Array.isArray(parsed.blocks) || parsed.blocks.length === 0) {
    return { ok: false, error: 'JSON 中缺少非空的 blocks 段落数组。' };
  }
  /** @type {PromptBlock[]} */
  const validated = [];
  for (let i = 0; i < parsed.blocks.length; i += 1) {
    const item = parsed.blocks[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `第 ${i + 1} 个段落结构无效。` };
    }
    const role = String(item.role || '').trim().toLowerCase();
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      return {
        ok: false,
        error: `第 ${i + 1} 个段落的 role「${item.role ?? ''}」非法，仅允许 system / user / assistant。`,
      };
    }
    if (typeof item.content !== 'string') {
      return { ok: false, error: `第 ${i + 1} 个段落缺少字符串类型的 content 字段。` };
    }
    const norm = normalizePromptBlock(item, i);
    if (!norm) {
      return { ok: false, error: `第 ${i + 1} 个段落校验失败。` };
    }
    validated.push(norm);
  }
  return {
    ok: true,
    suite: /** @type {PromptSuiteKey | ''} */ (rawSuite),
    blocks: validated,
  };
}
