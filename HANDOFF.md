# ST-SmartRetriever 开发交接

## 当前断点

- **分支**：`wip/codex-v2`（基于 `f482d87` / `v2.0.0`）；按任务书仅提交本分支，**严禁合并至 `main`**，等待用户手机端 TauriTavern 实机复测并授权。
- **本轮版本**：`2.0.1`（`manifest.json`、`settings.html`、`README.md` 已同步）。
- **状态**：P0 真机热修（Vertex AI 凭证、`after_reply` 事件链、脱敏日志、手动更新按钮可用性）与四项 P1 UI 体验升级均已编码完成，并通过仓库外模拟宿主 Node 验证与 Headless Chromium 验证。
- **尚未完成**：原有仓库外 `79/79` 专项与 `152/155` 历史回归套件脚本未落在本工作区，未能复跑；TauriTavern / SillyTavern 真实宿主实机复测仍待用户执行。未影响本轮硬上限：`3,000 tok` 动态总预算、蓝灯独立拆账、前尘 `3+3+4≤10`、零构建栈。

## 本轮改动（v2.0.1）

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

## 本轮验证证据（全部脚本在仓库外 `%TEMP%/sr-v201-tests/`）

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
