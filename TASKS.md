# ST-SmartRetriever 任务书与进度清单

> 状态说明：`[x]` 已完成并离线验证通过 · `[-]` 进行中 / 实机待验 / 条件未满足 · `[ ]` 待启动

---

## 阶段一：外挂治理、蓝灯剥离与工作台底座（已完成）
- [x] `v1.6.1–v1.6.5`：原生触发 `types.NONE (-1)`、文档/凭证隔离、内联折叠卡、Swipe/Regenerate 缓存复用（`40/40` + `12/12` + `10/10`）
- [x] `v1.7.0–v1.7.1`：按角色自动切书、四类宿主双绑自动避让、蓝灯无条件全量透传与 `3,000t` 动态预算剥离（`8/8` + UI `6/6`）
- [x] `v2.0` Batch 1A (`2.0.0-alpha.1/2`)：`spaceId` 隔离、`saveHostLorebookSafe` 防踩踏/防 500 假成功、非连续区间与连续水位、手动区间纪要非空提炼与脱敏异常片段（`V32–V41, V42A–C` 全绿）
- [x] `v2.0` Batch 1B (`2.0.0-alpha.3`)：`modules/memoryEntities.js` 角色动态卡（新 NPC 原话本地校验/老角色零转抄）、任务卡 5 级证据力度、原子多卡落盘与 `snapshots` 回滚、`≤ 10` 硬上限（`V42–V50` 全绿）
- [x] `v2.0` 全屏工作台重构 (`2.0.0-alpha.4`)：抽屉极简入口卡、`document.body` 顶层全屏工作台、双端可收缩左侧导航 + 6 大模块、156 DOM ID 100% 保留（`V51–V55` 全绿）

---

## 阶段二：Batch 2 双频自动记忆、实时状态表与多跳回退（`2.0.0-beta.1`）
- [x] **2.1 高频覆盖层 `modules/liveStateManager.js`**：5 区块实时状态表、本机 `storage.js` 按 `spaceId` 隔离 20 楼环形快照（0 次每轮世界书写入）、独立专职 Flash 更新与失败保底保留旧快照（`V56`）
- [x] **2.2 三档触发时机与护栏**：`liveStateTriggerMode` 与 `autoMemoryTriggerMode` 独立配置（`off` / `before_send` / `after_reply`）；`before_send` 7s 超时/429 自动跳过放行；`after_reply` 3.5s 防抖与 Swipe/删楼/切聊即时中止（`V57`）
- [x] **2.3 0-AI 瞬时回退与多跳事实链**：Swipe/删楼/改楼/切分支毫秒级回退；严格两步求值（先按有效楼层算最新事实，再检查 `user_disabled` 返回 `未知` 绝不复活旧值）；根源楼层删除标记下游 `needsReverify` 并隔离（`V58–V59`）
- [x] **2.4 低频自动整理、势力卡与状态锚点卡**：`maybeRunAutoMemoryConsolidation`（每 N 轮 + 字数门槛 + 短句保护 + 前台优先让路）；`enableFactionCards`（默认关 `0` 抽取 `0` 召回，开启共享 `≤ 4` 实体额度）；完结任务移出 `activeQuests[]`；单张 `[SR-前尘状态锚点]` 覆盖写入与清缓存自动恢复（`V60–V62`）
- [x] **2.5 主提示词预算与全屏工作台 UI**：`liveState` 锚点注入不扣蓝灯与 `≤ 10` 记忆卡配额；工作台新增第 3 子 Tab `实时状态 & 自动`、`势力` 筛选与提案分组、内联 `实时状态`/`势力` 徽章；`360×800` & `1280×800` 零横向溢出（`V63–V65`）
- [x] **2.6 静态审计与版本封版**：全仓 `node --check` 0 错、无控制台调用与旧静默生成调用、`manifest.json` / `settings.html` / `README.md` 升级至 `2.0.0-beta.1` 并复跑全量回归通过（`d4dfef5`）
- [-] **2.7 手机端 TauriTavern & 真实宿主实机核验**：
  - [-] 验证连续对话高频更新不触发每轮世界书写入
  - [-] 验证真实 Swipe / 删楼时实时状态表 0-AI 瞬时回退
  - [-] 验证停用物品/事件后不复活旧值，以及清缓存重载后从 `[SR-前尘状态锚点]` 自动恢复

> 模拟宿主已验证 23 次连续更新、20 楼快照、零逐轮写书、换回复与删楼本地回退、停用和同空间锚点恢复。以上三项保留实机待验。

---

## 阶段三：Batch 3 局势档案面板（`2.0.0`，离线完成）
- [x] 在聊天主界面新增手机端主题自适应「局势档案面板」（悬浮/侧滑入口，不遮挡输入框）
- [x] 直接消费 `liveStateManager.js`（5 区块 + 长期角色/势力摘要），标注「已核对至第 N 楼」
- [x] 支持面板内快捷微调持有者、停用事实（`user_disabled`）与手动触发更新，并通过 `360×800` 零溢出验证

---

## 阶段五：v2.0.1 真机热修与 UI 体验升级（`wip/codex-v2`，未合并 `main`）
- [x] **P0 Vertex AI 凭证与手动更新可用性**：统一 `hasValidAuxiliaryCredentials`（支持 `vertex_ai` 服务账号 JSON / 仅会话凭证、`follow_main`、`gemini`、`openai` 及自定义渠道）；`dryRun` 不再误置灰；按钮置灰时给出具体 `title` 原因（`H01` 模拟宿主通过）
- [x] **P0 `after_reply` 事件链与可观测日志**：`GENERATION_ENDED` / `MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED` 去重只跑 1 次；渲染期不变 `MESSAGE_UPDATED` 不误杀防抖；高频/低频开始/成功/跳过/失败统一脱敏日志（`H02` 模拟宿主通过）
- [x] **P1 卷宗三档分段绑定 + 角色卡多选**：世界书与文档三档分段按钮（`指定角色卡` / `当前聊天` / `全局生效`）+ 搜索/清空/多选角色卡；未打开聊天时可绑定；旧单角色配置向后兼容（`H03` Node + Chromium 通过）
- [x] **P1 内联折叠卡常驻 `前尘 (0)`**：有前尘或高频状态开启且 0 条时显示 `前尘 (0)` 与空态；有条目 `前尘 (K)`；均未开 `前尘 (未开)`（`H04` Chromium 通过）
- [x] **P1 顶部非阻断实时进度浮条**：状态更新/记忆整理/世界书检索进行中、成功、失败/超时统一播报；成功约 2.3s 淡出、错误约 3.8s 淡出并可点击关闭；`showLiveStatusToast` 默认开，关闭后 0 渲染（`H05` Node + Chromium 通过）
- [x] **P1 前尘三子 Tab 窄屏防截断**：`手动提炼` | `已落盘 (N)` | `实时 & 自动` 等宽三列，`320/360/1280 × 800` 零省略号截断、角色多选/工作台/局势面板零横向溢出（`H06` Chromium 通过）
- [x] **H07 静态审计**：19 个 JS 文件 `node --check` 全通过；0 `console.*`；0 `generateQuietPrompt`；CSS 336/336 括号配平；HTML 273 个唯一 ID 与 JS 引用一致；`git diff --check` 通过
- [-] **H07 既有外部回归套件**：本工作区未包含上轮记录中的 `79/79` 专项与 `152/155` 历史套件的原始脚本文件，无法在本机复跑；需在保留这些仓库外测试套件的环境补跑后再提交 `main`

---

## 阶段六：v2.0.2 思考模型截断与超时热修（`wip/codex-v2`，未合并 `main`）
- [x] **输出上限提升**：`memoryManager.js` 前尘手动/自动提炼 `maxOutputTokens` 至少 `4096`；`liveStateManager.js` 高频实时状态更新至少 `2048`（遵循用户更高配置）
- [x] **Gemini / Vertex 结构化抽取低思考参数与自动回退**：`apiClient.js` + `liveStateManager.js` + `memoryManager.js`：默认 `generationConfig.thinkingConfig = { thinkingBudget: 0 }`，显式 `thinkingBudget` 仍尊重；`400 INVALID_ARGUMENT` 不支持 `thinkingConfig` 时自动剥离该字段重试一次且最多一次
- [x] **分触发来源超时策略**：仅 `before_send` 保留 `beforeSendTimeoutMs` 短超时（默认 7s）；`after_reply` / `manual` 单次尝试 30s、总超时 45s；`extractManualSummaryProposal` 手动/自动共用策略并透传 `triggerSource`
- [x] **MAX_TOKENS 明确提示**：`flowController.buildStructuredErrorInfo`、`memoryManager.extractManualSummaryProposal`、`liveStateManager.updateLiveStateForTurn`、`situationPanel` 与顶部浮条统一提示「辅助模型输出达到长度上限被截断（MAX_TOKENS）」
- [x] **离线验收**：`verify-v202.mjs`：Vertex/Gemini `thinkingConfig` 注入、显式预算尊重、400 回退仅一次、非支持字段失败不无限重试；`maxOutputTokens` 下限；`MAX_TOKENS` 文案；manual/after_reply >15s（实测 16016ms/16005ms）成功且 `before_send` 实测 7002ms 超时；`verify-node.mjs`、`verify-all-browser.mjs`、核心回归烟测与静态审计全通过
- [-] **既有外部回归套件**：上轮所述 `79/79` 专项与 `152/155` 历史套件原始脚本仍不在本工作区，未复跑；待保留套件的环境补跑

---

## 阶段八：v2.0.4 右下角「档案」3×2 总览入口与多表跳转重构（`wip/codex-v2`，未合并 `main`）
- [x] **P0-1 入口重构与解耦**：右下角悬浮胶囊改为「档案」+ 实时楼层徽章；`config.js` / `settings.html` / `index.js` 新增独立开关 `showChatArchiveFab`（默认 `true`），解除与势力卡开关绑定。
- [x] **P0-2/P0-3 「本局档案」3×2 总览与全高详情页**：默认进入 `hub` 3×2 宫格（势力卡关闭时自动隐藏「势力」卡）；点击跳转全高详情页，「← 返回」回到总览；右上角「工作台」一键直达 `#st_sr_workspace_overlay`。
- [x] **P0-4/P0-5 六表就地轻操作与底部联动**：物品改持有者/交接停用、任务/人物/势力/纪要内联手改（`userEdited: true`）与 `user_disabled` 停用/恢复（0 宿主世界书写入）；底部操作栏随 `hub`/`detail` 联动，支持 `AbortController` 立即「取消提炼」。
- [x] **门禁 A01–A06 离线验收**：`verify-v204-browser.mjs`（Headless Chrome 320/360/1280×800）、`verify-all-browser.mjs`、`verify-v203-browser.mjs`、`verify-v203-node.mjs` 及静态审计全绿。

---

## 阶段七：v2.0.3 插件独立记忆书库与超时优化（`wip/codex-v2`，未合并 `main`）
- [x] **P0 插件独立托管记忆书库（彻底替代宿主世界书写入）**：`storage.js` 新增独立 IndexedDB 记忆书库（`ST_SmartRetriever_memory_books_v1.memory_books`），写入后立即回读核验；`memoryManager.js` 移除宿主世界书探测/写入与书名冲突阻塞，原生世界书列表与候选加载双处排除旧残留 `SR-Mem-*`；`dataSources.js` 直接召回插件独立记忆书（`source: 'memory'`）。
- [x] **左侧导航新增「记忆书库」模块**：`settings.html` / `style.css` / `index.js` 新增 `data-panel="memory_books"` 与实时总数徽章；支持角色筛选、关键词搜索、单书展开（类型筛选、手改标记 `userEdited`、切换 `user_disabled`、删除单卡、面板内二次确认整本删除，0 `window.confirm`）、单本标准 Worldbook JSON（含 `st_sr_meta`）与全量 JSON 包导出、无损导入恢复（兼容 Android DocumentsUI，0 密钥泄露）。
- [x] **落盘就地反馈与可观测性**：按钮组正下方 `#st_sr_mem_commit_feedback` 就地展示状态；顶部浮条播报「记忆落盘中…」→「记忆落盘成功/失败」；`#st_sr_dbg_logs` 追加脱敏耗时日志。
- [x] **前尘提炼超时分层、自动分批与手动可取消**：`manual` 提炼 300s 防假死兜底、不自动重试，按钮切换为可点击「取消提炼」（`AbortController` 立即中止并提示「已取消提炼」）；`after_reply` 单次 60s 最多尝试 1 次，自动整理按 `autoMemoryBatchMaxFloors`（默认 6，可配 4–8）分批推进；Prompt 精简短句。
- [x] **门禁 M01–M07 离线验收**：`verify-v203-node.mjs`、`verify-v203-browser.mjs`、`verify-v203-timeouts.mjs`、`verify-node.mjs`、`verify-all-browser.mjs`、`verify-v202.mjs` 及静态审计全绿。
- [-] **既有外部回归套件**：原 `79/79` 专项与 `152/155` 历史套件脚本仍不在本工作区，未复跑。

---

## 阶段四：`v2.1` 长线容量扩展（按需启动）

> 当前缺少真实长档容量瓶颈记录。先收集长档的候选规模、提示消耗、漏召回和耗时，再判断需要哪种扩展。本轮未引入额外模型或运行时依赖。

- [-] 小总结聚合为层级大总结（仅在长档实测出现上下文瓶颈时开启）
- [-] 本地 BM25 粗筛与可选 `gemini-embedding-2` 增量向量初筛
