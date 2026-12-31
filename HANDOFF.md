# ST-SmartRetriever 开发交接

## 当前断点

- **分支**：`wip/codex-v2`（基于 `6a5732e` / `v2.0.3` 继续 `v2.0.4`）；按任务书仅提交本分支，**严禁合并至 `main`**，等待用户手机端 TauriTavern 实机复测并授权。
- **本轮版本**：`2.0.4`（`manifest.json`、`settings.html`、`README.md`、`TASKS.md`、`HANDOFF.md`、`PLAN.md` 已同步）。
- **状态**：`v2.0.4` 右下角「档案」3×2 总览入口与多表跳转重构已编码完成，并通过 Headless Chromium `A01–A05` 与 `A06` 静态审计（本轮为 `dsh` 收尾轮次，交由反重力 Antigravity 接手）。
- **尚未完成**：原有仓库外 `79/79` 专项与 `152/155` 历史回归套件脚本未落在本工作区，未能复跑；TauriTavern / SillyTavern 真实宿主实机复测仍待用户执行。未影响本轮硬上限：`3,000 tok` 动态总预算、蓝灯独立拆账、前尘 `3+3+4≤10`、零构建栈。

## 本轮改动（v2.0.4）

| 文件 | 实现与边界 |
| --- | --- |
| `modules/config.js` | 新增 `ui.showChatArchiveFab`（默认 `true`），彻底解除右下角「档案」入口与势力卡开关的绑定。 |
| `modules/situationPanel.js` | 重构为「本局档案」3×2 纯净入口总览（`hub`）→ 6 张全高详情页（`status` / `items` / `quests` / `characters` / `factions` / `summaries`）→「← 返回」与「工作台」直达；支持六表就地轻操作（改持有者、内联手改 `userEdited: true`、`user_disabled` 停用/恢复、交接停用）与底部联动操作栏（含 `AbortController` 立即「取消提炼」）；0 次宿主世界书写入。 |
| `settings.html`、`style.css`、`index.js` | 右下角胶囊改名为「档案」+ 实时楼层徽章；新增 `st_sr_show_chat_archive_fab` 设置项；补充 3×2 宫格、详情页与底部操作栏响应式样式（320/360/1280×800 零横向溢出）；`index.js` 传入 `onOpenWorkspace` 与 `onDraftCreated` 钩子。 |
| `manifest.json`、`settings.html`、`README.md`、`TASKS.md`、`HANDOFF.md`、`PLAN.md` | 版本升至 `2.0.4`。 |

## 本轮验证（v2.0.4，脚本位于仓库外 `%TEMP%/sr-v204-tests/`）

| 门禁 | 结果 | 实测覆盖 |
| --- | ---: | --- |
| `verify-v204-browser.mjs` A01 | PASS | 势力卡关闭时「档案」常驻显示且 3×2 自动隐藏「势力」卡；关闭 `showChatArchiveFab` 立即隐藏。 |
| `verify-v204-browser.mjs` A02 | PASS | 点击「档案」默认进入 `hub`；6 张卡片均跳至对应全高详情页；「← 返回」回到 `hub`；「工作台」关闭弹窗并打开 `#st_sr_workspace_overlay`。 |
| `verify-v204-browser.mjs` A03 | PASS | 物品改持有者、纪要内联手改（`userEdited: true`）持久化，0 次宿主世界书写入。 |
| `verify-v204-browser.mjs` A04 | PASS | 底部联动按钮切换正常；提炼进行中点击「取消提炼」经 `AbortController` 立即中止并提示「已取消提炼」。 |
| `verify-v204-browser.mjs` A05 | PASS | `320 / 360 / 1280 × 800` 零横向溢出、副标题单行无孤字换行、0 页面/控制台报错；既有 `verify-all-browser.mjs`、`verify-v203-browser.mjs`、`verify-v203-node.mjs` 全绿。 |

## 本轮改动（v2.0.3）

| 文件 | 实现与边界 |
| --- | --- |
| `modules/storage.js` | 新增插件独立托管记忆书库 IndexedDB（`ST_SmartRetriever_memory_books_v1.memory_books`，按 `spaceId` 隔离，无 IDB 环境内存回退）：`loadMemoryBookRecord`、`listMemoryBookRecords`、`saveMemoryBookRecord`（写入后立即独立回读核验 `writeToken`/`updatedAt`/`bookName`）、`deleteMemoryBookRecord`。 |
| `modules/memoryManager.js` | 彻底移除宿主世界书探测与写入（不再调用 `createNewWorldInfo`/`saveWorldInfo`/`saveHostLorebookSafe`/`readHostLorebookPersistent` 及 `resolveSafeMemoryBookName`）；迁移旧 `space_` 记录至独立记忆书库；新增 `listManagedMemoryBooks`、`updateManagedMemoryBookEntry`、`setManagedMemoryBookEntryDisabled`、`deleteManagedMemoryBookEntry`、`deleteManagedMemoryBook`、`exportMemoryBookJson`（标准 ST Worldbook + `st_sr_meta`）、`exportAllMemoryBooksJson`、`importMemoryBooksFromJson`（支持恢复到原 `spaceId` 或当前会话）。`extractManualSummaryProposal` 按触发来源分层超时（`before_send` 7s、`after_reply` 60s 不重试、`manual` 300s 不重试）；`maybeRunAutoMemoryConsolidation` 按 `autoMemoryBatchMaxFloors`（4–8，默认 6）顺序分批推进；精简 Prompt 为短句输出。 |
| `modules/apiClient.js` | `executeWithFailoverAndRetry` 与 `requestAuxiliarySelection` 新增 `maxRetriesOverride` / `maxRetries` 透传，供前尘 `after_reply`/`manual` 禁止自动重试。 |
| `modules/config.js` | `memoryConfig` 新增 `autoMemoryBatchMaxFloors`（4–8，默认 6）。 |
| `modules/dataSources.js` / `modules/flowController.js` | 前尘记忆书不再加入宿主世界书依赖列表；保持 `source: 'memory'` 与原有预算/多跳/锚点硬约束。 |
| `settings.html`、`style.css`、`index.js` | 左侧导航新增 `data-panel="memory_books"`「记忆书库」与实时徽章；实现角色筛选、关键词搜索、单书展开（类型筛选、手改 `userEdited`、切换 `user_disabled`、删单卡、面板内二次确认整本删除，0 `window.confirm`）、单本/全量导出与导入；「确认落盘/仅重试同步/放弃草稿」按钮组正下方 `#st_sr_mem_commit_feedback` 就地反馈 + 顶部浮条 + `#st_sr_dbg_logs` 脱敏日志；手动提炼进行中切换为可点击「取消提炼」（`AbortController` 立即中止）。 |
| `manifest.json`、`settings.html`、`README.md`、`TASKS.md`、`HANDOFF.md`、`PLAN.md` | 版本升至 `2.0.3`。 |

## 本轮验证（v2.0.3，脚本位于仓库外 `%TEMP%/sr-v201-tests/`）

| 门禁 | 结果 | 实测覆盖 |
| --- | ---: | --- |
| `verify-v203-node.mjs` | PASS | M01 独立书库落盘/回读核验/重载召回（0 次宿主世界书写入）；M02 同角色两对话独立 `spaceId`/书名；M03 书库手改 `userEdited`、切换 `user_disabled`、删卡/删书、单本/全量导出无密钥与无损导入；M04 12 楼积压自动按 6 楼分 2 批推进与手动 `AbortController` 立即取消。 |
| `verify-v203-browser.mjs` | PASS | Headless Chrome 实测 M01–M06：UI 提炼与落盘（按钮组正下方就地反馈、顶部浮条、脱敏日志、0 宿主写入）、手动「取消提炼」立即中止并恢复按钮、记忆书库筛选/搜索/手改/停用/面板内二次确认删书（0 `window.confirm`）/导入恢复、`320/360/1280 × 800` 零横向溢出、重载持久化、0 页面/控制台错误。 |
| `verify-v203-timeouts.mjs` | PASS | 真实延迟：manual 46s 慢响应（`46008ms`）单次成功；`after_reply` 在 `maxRetries=2` 下 60s（`60006ms`）仅尝试 1 次即超时返回。 |
| 既有回归 `verify-node.mjs` / `verify-all-browser.mjs` / `verify-v202.mjs` | PASS | H01–H06、thinkingConfig 与 400 回退、MAX_TOKENS 文案、320/360/1280 布局全绿。 |

## 本轮改动（v2.0.2）

| 文件 | 实现与边界 |
| --- | --- |
| `modules/apiClient.js` | 新增 `structuredExtraction` 参数：仅 Gemini / Vertex 结构化抽取未显式设定 `advanced.thinkingBudget` 时，默认 `generationConfig.thinkingConfig = { thinkingBudget: 0 }`；用户显式思考预算继续生效。新增 `fetchGeminiJsonWithThinkingFallback`：此前已附带 `thinkingConfig` 且响应 `400`（`INVALID_ARGUMENT` / `thinkingConfig` / `thinkingBudget`）时，自动剥离 `generationConfig.thinkingConfig` 重试一次，绝不无限重试，也不影响非 Gemini / Vertex 渠道与未启用思考参数的请求。新增 `perAttemptTimeoutMs` 覆盖：可为单次尝试设定独立时限，同时仍受总 deadline 约束。 |
| `modules/liveStateManager.js` | 高频实时状态更新 `maxOutputTokens = max(2048, advanced.maxOutputTokens)`；请求带 `structuredExtraction: true`。仅 `triggerSource === 'before_send'` 使用 `beforeSendTimeoutMs` 短超时（默认 7s，3–15s）；`after_reply` 与 `manual` 总超时 `max(45000, advanced.totalTimeoutMs)`、单次尝试 `30000ms`。返回对象与生命周期事件附带截断 `userMessage`。 |
| `modules/memoryManager.js` | `extractManualSummaryProposal` 新增 `triggerSource`（默认 `manual`，自动整理透传 `before_send` / `after_reply`）；前尘提炼 `maxOutputTokens = max(4096, advanced.maxOutputTokens)` 并带 `structuredExtraction: true`。仅 `before_send` 短超时；`manual`/`after_reply` 总 45000ms、单次 30000ms。`finishReason === 'MAX_TOKENS'` 时返回「辅助模型输出达到长度上限被截断（MAX_TOKENS）」并附 `finishReason`。自动整理失败诊断带回 `finishReason`/`userMessage`。 |
| `modules/flowController.js` | `buildStructuredErrorInfo` 在 `MAX_TOKENS` 截断时将 `userMessage` 设为「辅助模型输出达到长度上限被截断（MAX_TOKENS）」；高频实时状态与低频整理错误浮条在 `finishReason === 'MAX_TOKENS'` 时展示对应明确文案。 |
| `modules/situationPanel.js` | 局势面板「手动更新」失败时优先使用 `updateLiveStateForTurn` 返回的 `userMessage`（含 MAX_TOKENS 截断文案），否则回退原「更新失败，已保留上次状态」。 |
| `index.js` | 手动「提炼纪要」调用显式传 `triggerSource: 'manual'`。 |
| `manifest.json`、`settings.html`、`README.md`、`TASKS.md`、`HANDOFF.md`、`PLAN.md` | 版本升至 `2.0.2`；补充 v2.0.2 改动、验证证据与遗留缺口。 |

## 本轮验证（v2.0.2，脚本位于仓库外 `%TEMP%/sr-v201-tests/`）

| 门禁 | 结果 | 实测覆盖 |
| --- | ---: | --- |
| `verify-v202.mjs` 1A–1E | PASS | Vertex 结构化请求默认 `thinkingConfig: { thinkingBudget: 0 }` 且 `maxOutputTokens` 正确；显式 `advanced.thinkingBudget = 2048` 被尊重；Vertex 首次 400 `INVALID_ARGUMENT`（thinkingConfig 不支持）后第二次请求剥离 `thinkingConfig` 并成功；第二次仍失败时最多只重试 1 次（总调用 2 次）；Gemini 原生渠道同样注入 + 400 回退成功。 |
| `verify-v202.mjs` 2A–2E | PASS | `advanced.maxOutputTokens=1024` 时，高频实时状态请求实际 `maxOutputTokens >= 2048`、前尘提炼请求实际 `>= 4096`，且均带 `thinkingConfig: 0`；`MAX_TOKENS` JSON 截断时实时状态返回、前尘提炼返回与 `buildStructuredErrorInfo` 的 `userMessage` 均为「辅助模型输出达到长度上限被截断（MAX_TOKENS）」。 |
| `verify-v202.mjs` 3 | PASS | 真实延迟 16000ms：`manual` 高频状态 + 前尘提炼并行 16016ms 均成功；`after_reply` 高频状态 16005ms 成功；`before_send` 在 9s 网络延迟下 7002ms 严格超时返回，不阻塞主发送。 |
| v2.0.1 既有 Node 回归 `verify-node.mjs` | PASS | H01/H02/H03/H05 全部 PASS（详见上一轮记录，本轮代码改动后已重新执行） |
| v2.0.1 既有 Chromium 回归 `verify-all-browser.mjs` | PASS | H03UI/H04/H05/H06 全部 PASS；`320/360/1280 × 800` 三子 Tab 无截断、无横向溢出、0 页面错误 |
| 静态审计 | PASS | 19 个 JS `node --check` 通过；0 `console.*`；0 `generateQuietPrompt`；CSS 336/336 花括号配平；HTML 273 个唯一 ID 与 JS 引用一致；`git diff --check` 通过 |
| 历史外部回归套件 | 未复跑（环境缺口） | 本工作区仍没有 `79/79` 专项与 `152/155` 历史套件的原始脚本；已在 `TASKS.md` 保留 `[-]` |

## 上一轮改动（v2.0.1，已提交 `60a182b`）

| 文件 | 实现与边界 |
| --- | --- |
| `modules/config.js` | 新增 `hasValidAuxiliaryCredentials`：统一多渠道凭证校验（`vertex_ai` 服务账号 JSON / 仅会话模式无需 `apiKey`；支持 `follow_main`、`gemini`、`openai`、自定义渠道与故障转移备用渠道）。增强 Vertex SA JSON 对象/字段兼容。新增 `chatWorldbookBindings` 与 `buildChatWorldbookBindingKey`；`resolveEffectiveWorldbooks` 合并角色/聊天/全局三类来源。世界书新增 `toggle_characters`、`set_characters_books`、`toggle_chat` 操作。文档元数据新增 `charScopeKeys` 多角色数组（旧 `charScopeKey` 保留兼容）。新增 `ui.showLiveStatusToast` 默认 `true`。 |
| `modules/hostAdapter.js` | 新增 `listAvailableCharacters(ctx)`，从 `getContext().characters` 读取全部角色卡，无活跃聊天也可选择，并将当前角色标记 `isCurrent`。多角色文档也纳入实时依赖指纹 `computeActiveScopedDocsTokens`。 |
| `modules/dataSources.js` | 文档作用域支持多角色 `charScopeKeys`（导入/编辑/启停/作用域匹配），角色卡范围匹配任一已勾选角色即生效；旧单角色 `charScopeKey` 自动兼容。`loadCandidateEntries` 传入 `chatScopeKey` 以支持聊天专属外挂世界书。 |
| `modules/liveStateManager.js` | `updateLiveStateForTurn` 新增 `triggerSource` 与生命周期观测器 `registerLiveStateObserver`：开始/成功/跳过/失败/超时统一上报脱敏诊断；凭证不足直接跳过；旧快照保留。 |
| `modules/memoryManager.js` | `maybeRunAutoMemoryConsolidation` 新增生命周期观测器 `registerMemoryConsolidationObserver`（开始/成功/跳过/失败），记录阈值/凭证/绑定等脱敏原因，不改变原预算与短句保护逻辑。 |
| `modules/flowController.js` | `after_reply` 支持 `GENERATION_ENDED` / `MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED`，按空间+轮次+回复指纹严格去重；渲染期内容未变的 `MESSAGE_UPDATED` 不误取消待执行防抖；`GENERATION_STOPPED` 记录停止轮次；新增主检索/状态更新/记忆整理顶部浮条状态 API（`subscribeLiveStatusToast` / `emitLiveStatusToast` / `dismissLiveStatusToast`）与 `appendSanitizedTimelineLogSync` 追加式脱敏日志（保留最近 24 条且不覆盖主检索拆账）。`push` 卡片快照增加 `memoryFeatureEnabled`。 |
| `modules/situationPanel.js` | 使用统一凭证校验；`dryRun` / `quiet` 的 `GENERATION_STARTED` 不置灰；`MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED` 复位 generating；「手动更新」仅在缺凭证/无已完成回复/正在生成时置灰，并在 `title` 与状态区写明具体原因；`triggerSource: 'manual'`。 |
| `index.js` | 内联折叠卡常驻第三 Tab：`前尘 (K)` / `前尘 (0)` / `前尘 (未开)` 与空态说明；支持 `live_state` / `faction` 徽章。工作台「卷宗·世界书」与「卷宗·文档」新增三档分段绑定与角色多选勾选列表（搜索/清空/当前会话徽标/多选保存/编辑作用域），旧单选控件保留为向后兼容隐藏节点。挂载顶部非阻断浮条单例并订阅状态；自动淡出与错误态点击关闭；新增 `showLiveStatusToast` 绑定。 |
| `settings.html`、`style.css`、`manifest.json`、`README.md`、`TASKS.md`、`HANDOFF.md` | 版本升至 `2.0.1`；新增三档分段按钮、角色多选框、常驻浮条 DOM；三子 Tab 精简为 `手动提炼` \| `已落盘 (N)` \| `实时 & 自动` 并等宽布局；顶部浮条 `pointer-events: none`、错误态 `auto`、安全区适配；同步本交接文档与任务状态。 |

## 上一轮验证证据（v2.0.1，全部脚本在仓库外 `%TEMP%/sr-v201-tests/`）

| 门禁 | 结果 | 覆盖 |
| --- | ---: | --- |
| `verify-node.mjs` `H01` | PASS | 仅配置 `vertex_ai` SA JSON（`apiKey` 为空）时，统一凭证校验就绪、局面面板「手动更新」可点击并成功更新至第 2 楼；`before_send` 正常触发；脱敏日志含 `livestate_updated (manual, floor=2)` 与 `(before_send, floor=4)`；日志无 PEM / token。 |
| `verify-node.mjs` `H02` | PASS | 仅 `MESSAGE_RECEIVED`（+ 渲染期不变 `MESSAGE_UPDATED`）、仅 `GENERATION_ENDED`、`MESSAGE_RECEIVED`+`CHARACTER_MESSAGE_RENDERED`+重复 `GENERATION_ENDED` 并发三种路径各只执行 1 次；HTTP 500 失败记录为 `livestate_failed`、低频跳过 `automem_skipped` 写入脱敏日志。 |
| `verify-node.mjs` `H03` | PASS | 无活跃聊天时读取全部角色卡；`toggle_characters` 将同一本书绑定到 `alice`、`bob`；旧 `toggle_character` 绑定 `charlie` 兼容；文档 `charScopeKeys` 多角色导入、匹配/排除验证；旧单角色文档元数据无 `needsRebind`。 |
| `verify-all-browser.mjs` `H03 UI` | PASS | 真实 Headless Chrome DOM 操作：无聊天时可切换三档分段、勾选两个角色、为两角色同时绑定两本世界书；文档粘贴导入绑定到两角色并保留 `charScopeKeys`；编辑文档切到全局作用域保存；聊天作用域未打开单聊时给出明确提示。 |
| `verify-all-browser.mjs` `H04` | PASS | 前尘/实时状态开且 0 条 → `前尘 (0)` 并显示「前尘记忆已开启 · 本轮暂无已落盘记忆或实时状态」；均关闭 → `前尘 (未开)` 弱化态并显示未开启说明。 |
| `verify-all-browser.mjs` `H05` | PASS | 进行中显示旋转图标且 `pointer-events: none`，位置在顶栏下方；成功后约 2.3s 自动隐藏；错误态 `pointer-events: auto`、点击提前关闭；`showLiveStatusToast=false` 隐藏零显示；API key 脱敏。 |
| `verify-all-browser.mjs` `H06` | PASS | `320×800`、`360×800`、`1280×800`：三子 Tab 文本正确且 `scrollWidth === clientWidth` 无省略号截断；角色多选列表、工作台主区、局势对话框均 `scrollWidth ≤ clientWidth`；0 页面异常、0 console 错误。 |
| 静态审计 `H07` 部分 | PASS | 19 个 JS `node --check` 全通过；0 `console.*`；0 `generateQuietPrompt`；CSS `336/336` 花括号配平；HTML `273` 个唯一 ID 无重复且 JS 引用齐全；`git diff --check` 通过。 |
| 历史外部回归套件 `H07` 部分 | 未复跑 | 本工作区没有上轮记录中 `79/79` 专项与 `152/155` 历史套件的原脚本，无原始测试文件可执行；不伪造通过数字。 |
| 核心回归烟测 | PASS | 多跳回退（甲→乙→回退甲）、`user_disabled` 返回「未知」且压过手改、同空间锚点恢复/错空间拒绝、蓝灯独立拆账与 `liveStateBlock` 独立注入、持有者凭证拦截。 |

## 下一步

1. 在保留上轮仓库外历史测试套件的环境补跑原 `79/79` 与 `152/155` 套件，确认零退化。
2. 按任务书要求在本机/用户的 Android TauriTavern `v2.5.1` + `vertex_ai/gemini-3.8-flash` 真机复测：连续多轮对话 `after_reply` 实时状态更新、脱敏日志可见性、手动更新 button 可点击、三档角色多选、顶部浮条与窄屏布局。
3. 真机全通且用户明确授权后，才允许把 `wip/codex-v2` 合并到 `main`。
