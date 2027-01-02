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

## 阶段九：v2.0.5 分支审核缺陷修复与稳定性加固（`wip/codex-v2`，未合并 `main`）
- [x] **P0 · `R01` 导入备份切聊防误覆盖与空/非法备份拦截**：选文件/读取前锁定会话快照（读后与写前二次核对，切聊立即中止且两端原书 0 改动）；「当前会话」模式按批次严格限制单本；拒绝空 `entries` / 非法结构备份；已有书冲突弹出面板内联二次确认（`#st_sr_ml_import_confirm`，0 `window.confirm`）展示原卡数与导入卡数，确认覆盖前在插件 IndexedDB 自动保留 `__meta_backup__:*` 覆盖前副本。
- [x] **P0 · `R02` 待确认归属（`needs_confirm`）严禁参与召回与注入**：冷读与缓存命中均以实时身份冲突判定为准；`needs_confirm` 期间彻底拦截近期纪要、按需纪要、实体卡与实时状态召回且不改写原书；用户显式确认归属（同步 `chatMetadata`）后恢复召回。
- [x] **P0 · `R03` Gemini / Vertex 400 降级重发收窄条件并复核实时授权**：仅 400 错误明确指向 `thinking` / `thinkingConfig` / `thinkingBudget` 时允许剥离降级重试 1 次（无关 `Input too long` 不重发）；重发前重新执行完整实时授权回调、凭据、会话一致性与 `AbortSignal` 检查。
- [x] **P1 · `R05–R10` 稳定性加固**：
  - `R05`：单本记忆书读-改-写（`updateManagedMemoryBookEntry` / `setManagedMemoryBookEntryDisabled` / `deleteManagedMemoryBookEntry` / `deleteManagedMemoryBook`）整体纳入 `memspace:<spaceId>` 串行队列，防并发丢更新。
  - `R06`：独立 IndexedDB 写入持久化迁移/删除墓碑（`__meta_tombstone__:<spaceId>`，列表自动过滤 `_isMetaRecord`），迁移核验成功后标记、删书后写入删除墓碑，彻底防止旧版 `memory_records` 卡片复活。
  - `R07`：`commitMemorySummaryProposal` 在入口、写草稿前、入队后、零新增前、读锚点后及最终写库前全链路检查 `signal?.aborted` 与会话来源一致性，中止即返回 `aborted` 且 0 写入、水位不变。
  - `R08`：`situationPanel.js` 打开「本局档案」继承宿主生成态（不再重置 `generating`），刷新状态与提炼前尘共用「主模型未生成中且最新回复已完成」前置守卫。
  - `R09`：`flowController.js` 保留 `MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED` 第二参数过滤 `first_message` 与历史重绘，无 `pendingReply` 兼容路径要求本轮真实生成证据，真实回复多事件仍去重仅触发 1 次。
  - `R10`：`maybeRunAutoMemoryConsolidation` 按实际未覆盖缺口与提交区间推进游标，补全非连续缺口尾部，日志与最终连续水位一致。
- [x] **P2 · `R11` 与注释禁词清理**：状态锚点仅保留在记忆书根级，消除每张纪要中的重复副本并保留重载恢复能力；清理 `modules/situationPanel.js:2` 注释禁词。
- [x] **明确豁免项**：`R04`（同源多账号串库）按单人单账号自用场景决策明确跳过、不做多账号阻断。
- [x] **离线验收与静态审计**：离线复核包 `check.mjs`（Node）全绿、Headless Chrome 真实 IndexedDB 与 UI 验证（14/14，含 `320/360/1280×800` 零溢出、0 报错）全绿、补充回归全绿；19 个 JS `node --check` 通过、0 禁词（含注释）、CSS `377/377`、HTML `307` 唯一 ID、`git diff --check` 通过。

---

## 阶段十：v2.0.6 跨聊一致性、并发原子化与最终闭环修复（`wip/codex-v2`，未合并 `main`）
- [x] **P0 · 1 手动提炼跨聊重发、回填与落盘（`R03`、`R02`）**：启动即锁定会话快照与楼层指纹，`CHAT_CHANGED` 立即 `abort()` 在途提炼、递增失效旧令牌并清空草稿框；`extractManualSummaryProposal` 传入 `beforeNetworkSend` 实时校验，返回前与确认落盘前全链路复核，复制历史跨聊亦 0 降级重发、0 回填、0 写入。
- [x] **P0 · 2 待确认归属（`needs_confirm`）在途注入与误毁原书（`R02`）**：`hostAdapter.computeLiveTurnDependencySignature` 纳入 `st_sr_memory_space_id` 与 `branch_id`，在途变动即刻拦截旧纪要注入；`handleLiveChatMutationForMemory` 与 `inspectCurrentMemorySpaceForUI` 在 `needs_confirm` 态彻底禁写原书，还原历史并确认后完整召回。
- [x] **P0 · 3 书库管理与纪要提交并发覆盖及删书复活（`R05`、`R06`）**：`commitMemorySummaryProposal` 完整「队列内实时读盘→校验归属/中止/删书世代→合并→写回回读→更新缓存」移入 `memspace:<spaceId>` 串行队列；`deleteManagedMemoryBook` 递增 `deletedSpaceGenerations` 令排队旧提案失效，4 组并发（手改/停用/删卡/删整书）全部无丢失、无复活。
- [x] **P1 回归 · 4 全量备份跳过空书 + 排队期取消 0 空壳（`R01`、`R07`）**：全量备份包宽容跳过 0 卡空书并正常恢复其余有效书；首次提交排队期被中止后 0 磁盘写入、不残留空壳。
- [x] **P1 回归 · 5 兼容函数型 `ctx.isGenerating()` + 已完成角色回复守卫（`R08`）**：`situationPanel.js` 兼容函数/布尔两种宿主生成状态，且要求存在非开场白已完成角色回复才允许点击刷新/提炼，流式生成重开面板保持禁用 0 请求。
- [x] **P1/P2 边界收口（5 项）**：
  - `R01` 原位置多文件批量导入批内同 `spaceId` 冲突检测（阻止静默顺序覆盖）；
  - `R01` 按纪要/实体卡种严格校验必需身份/楼层/状态字段，并在「记忆书库」新增「恢复覆盖前副本」一键回滚入口；
  - `R06` IndexedDB 单 `readwrite` 事务原子执行「删书 + 写墓碑」（`deleteMemoryBookRecordWithTombstone`），失败整事务回滚、热缓存与冷读绝不分裂；
  - `R09` 孤立 `GENERATION_ENDED` 相对入聊楼层指纹无新增变化且无本轮生成证据时 0 触发 `after_reply`；
  - `R01` 覆盖前副本写完后实时调用 `getHostContext()` 二次核对当前会话，切聊立即中止写目标书。
- [x] **保持项与豁免项**：`R10` / `R11` 全通无回退；`R04`（同源多账号串库）按单人单账号场景继续豁免。
- [x] **独立复核包全量验收**：`v2.0.5` 独立复核包 12 组扩展断言（`R01-bundle`、`R01-duplicate`、`R01-structure`、`R01-confirm`、`R02-inflight`、`R02-reconcile`、`R03-workbench`、`R05-mixed`、`R06-failed-write`、`R07-queued`、`R08-host`、`R09-late`）+ 上轮 10 组断言 + `BACKUP_RESTORE_UI_HELPER` + `320/360/1280×800` 零溢出 + 静态审计（19 JS `node --check`、0 禁词、CSS `377/377`、HTML `311` 唯一 ID、`git diff --check`）**100% PASS**。

---

## 阶段十一：v2.0.7 极简收尾修复（`wip/codex-v2`，未合并 `main`）
- [x] **`F01` 全量备份含全失效书不阻断恢复**：区分合法 `source_invalidated` 全失效书与结构损坏，全量包跳过全失效书并汇报跳过数，正常恢复同包其余有效书；保留单本空书不得覆盖已有存档保护。
- [x] **`F02` 工作台停用复用书库串行队列**：`setMemoryEntryUserDisabled` 直接委托 `setManagedMemoryBookEntryDisabled`，与纪要提交共用 `memspace:<spaceId>` 串行队列防并发丢失。
- [x] **`F03` 删书后丢弃在途慢响应与旧草稿**：提炼启动即记录 `deletedSpaceGenerations` 并随草稿传递，响应返回与提交前复核；删书后滞后的自动响应与旧手动草稿均不再重建书，删后新发起任务正常建书。
- [x] **`F08` 开场白 + 首条用户消息保持禁用**：`hasCompletedAssistantReply` 要求已完成角色回复必须出现在首条用户消息之后，排除开场白误解锁。
- [x] **明确豁免项**：`F04–F07`、`C01`、`R04` 按个人单账号实际场景豁免，不做过度防御堆叠。
- [x] **验收与静态审计**：`F01/F02/F03/F08`（Node + Headless Chrome 真实 IndexedDB）全绿，既有核心回归与静态审计（19 JS `node --check`、0 禁词、CSS `377/377`、HTML `311` 唯一 ID、`git diff --check`）全绿。

---

## 阶段十二：v2.0.8 右下角「本局档案」弹窗 UI 重构与表格化展示（`wip/codex-v2`，未合并 `main`）
- [x] **`U1` 总览布局重排与弹窗高度自适应**：顶部「全局」独立横幅 + 下方 3×2 纯净入口宫格（`主角|物品`、`人物|任务`、`纪要|势力`，未开势力卡隐藏），彻底移除两行预览正文；弹窗改为 `display: flex; height: auto; max-height: 86vh` 根除底部黑屏留白。
- [x] **`U2` 顶部栏清理与 `360px` 防换行**：补齐 `#st_sr_situation [hidden] { display: none !important; }`，总览彻底隐藏返回按钮，详情页隐藏角色徽章且标题单行不换行；`<= 480px` 窄屏将「工作台」收敛为 `34×34px` 齿轮图标按钮，桌面端保持图标+文字。
- [x] **`U3` 「全局」5 行键值表格详情页**：`实时状态` 改名 `全局` 并移除主角区，以 `.st-sr-kv-table` 呈现 `当前时间 / 当前地点 / 当前焦点 / 上轮时间 / 经过时间`；`liveStateManager.js` 刷新时将上一轮 `currentDateTime` 承接至 `previousDateTime`。
- [x] **`U4` 独立「主角」表格化详情页**：融合 `liveState.protagonist`、当前地点与同名记忆书人物卡属性，自动从「人物」列表去重，保留内联「手改」落盘保护。
- [x] **`U5` 「人物」二级下钻与台词修复**：一级列表剥离 `人物·`/`角色·` 前缀并展示 1 行摘要（`性别，与主角关系，当前身份`），点击进入二级表格详情页、点 `←` 返回人物列表；兼容解析单行空格拼接老卡、多行卡与自由手改正文，根除 `近期原话：暂无原话` 误显；保留「手改 / 停用 / 恢复」并复用同空间串行队列。
- [x] **`V01–V06` 验收与回归全绿**：Headless Chrome 在 `320×800` / `360×800` / `1280×800` 视口验证 `V01–V05` 全绿，`v2.0.7` `F01/F02/F03/F08` 与 `delete206.mjs` 及全仓静态审计（19 JS `node --check`、0 禁词、CSS 花括号配平、HTML `311` 唯一 ID、`git diff --check`）全绿。

---

## 阶段十三：v2.0.9 表格防溢出精修、字段拆解（含年龄规则）与单格就地编辑（`wip/codex-v2`，未合并 `main`）
- [x] **`T1` 表格外框与左列防溢出精修**：`.st-sr-kv-card` 圆角外框包裹表格；左列 `<th>` 取消 `nowrap` 允许折行杜绝戳线；滚屏区右侧增加留白。
- [x] **`T2` 字段规范拆解与提炼 Prompt 同步升级**：UI 兼容老卡将 `本档关键经历`→`关键经历`、`性别与年龄`→`性别`/`年龄`（无年龄自动隐藏）、`外貌与一句介绍`→`外貌`/`简介`、`底色与语料` 分号后台词剥离为 `性格底色`/`近期台词`；提炼 Prompt 同步拆分键名、注入【当前剧情时间】并加入年龄推算与无据留空规则。
- [x] **`T3` 「主角」页分区去重与语义修正**：拆分为「实时状态」+「人物档案」两张小表，自动去重并消除 3F 旧近况与 13F 动向打架；主角页 `与主角关系` 映射为 `人际关系`。
- [x] **`T4` 表格「点哪改哪」单格就地编辑**：全局/主角/人物详情每行支持 `✎` 单格编辑（同屏仅编辑一格、锁死字段名与其他行），按归属自动写回 `liveState`（`updateLiveStateFieldManual`）或独立 IndexedDB 记忆书库（串行队列 + `userEdited: true`）；底部整卡编辑收敛为低存在感「全文编辑」。
- [x] **`W01–W05` 验收与回归全绿**：Headless Chrome `320/360/1280 × 800` 验证 `W01–W04`（含刷新重载持久性）全绿，`v2.0.7` 回归与全仓静态审计（19 JS `node --check`、0 禁词、CSS 花括号配平、HTML `311` 唯一 ID、`git diff --check`）全绿。

---

## 阶段十四：v2.0.10 跨预设消息清洗、任务系统升级与 `AM / AR` 二级记忆体系（`wip/codex-v2`，未合并 `main`）
- [x] **`S1` 跨预设零维护消息清洗管线**：新增 `modules/messageSanitizer.js` 并接入 `hostAdapter.js` `extractCleanVisibleText`（自动复用宿主 `AI_OUTPUT + promptOnly` 正则 + 内置非正文标签与尾部裸露任务/Log 块剥离 + 自定义兜底正则 + 空白安全回退）。
- [x] **`S2` 任务系统全面升级**：代码自增分配 `MQ-Ⅰ / SQ-1`、全半角罗马数字等价归一化、工作台可配活跃主/支线上限（含 `0` 不限）动态写入 Prompt、`搁置中` 三态流转与相似度防呆原号复活、分组紧凑列表 + 4 行圆角外框表（`描述 / 性质 / 时限 / 进度`）+ 三态徽章切换 + 单格 `✎` 编辑。
- [x] **`S3` `AM` 纪要 + `AR` 存档二级记忆体系**：`AR` 搭实时层顺风车零额外请求产出（可配每 `N` 轮频率、`sourceFloors` 删楼回滚、绝不直灌主 AI）；提炼前尘归并生成 `AM` 并由代码绑定 `对应存档`；导出 `resolveLinkedArchiveRecordsForMemo` 供辅助侧定向还原；「纪要」页升级 `AM / AR` 双视图切换与 `对应存档` 展开查看。
- [x] **`S4` 记忆准入闸门与物品 3 字段**：提炼 Prompt 补齐「仅记录既成事实、仅总结不评价」硬闸门；物品卡规范为 `来历 / 特征 / 用途` 3 字段，在「物品」页以 `.st-sr-kv-card` 外框表渲染并支持单格 `✎` 编辑。
- [x] **`X01–X06` 验收与回归全绿**：Headless Chrome 验证 `X01–X05`、`v2.0.9` `W01–W04`、`v2.0.7` `F01/F02/F03/F08` 全绿；20 个 JS `node --check`、0 禁词、CSS 花括号配平、HTML `315` 唯一 ID、`git diff --check` 全绿。

---

## 阶段十五：v2.0.11 失效条目清理、物品/势力卡片化与注入透视及提示词打磨台（`wip/codex-v2`，未合并 `main`）
- [x] **`P1` 已失效 / 已停用条目物理清理**：新增 `purgeInvalidatedMemoryBookEntries` 走 `memspace:<spaceId>` 串行队列仅写独立 IndexedDB；工作台「已落盘」为 `已失效隔离` / `已手动停用` 卡片补齐单条「删除」及顶部「清理已失效 (N)」按钮，全部使用插件内轻量二次确认（0 `window.confirm`）。
- [x] **`P2` 「物品」与「势力」全面二级卡片化**：一级列表改为紧凑小卡片，点进分别渲染 5 行 `.st-sr-kv-card` 圆角外框表与单格 `✎` 就地编辑；同步升级势力 5 字段 Prompt 与老卡兼容拆行（去 `势力名：` 前缀、`控制地盘/业务领域` → `管辖领域`、空行自动隐藏、自由文本保留 `档案正文`），并补齐 `updateManagedMemoryBookEntry` 对 `fields` 同步持久化。
- [x] **`P3` 工作台「最近发包透视镜」**：新增 `modules/debugInspector.js` 纯内存按会话隔离缓存（切聊自动清空、防御性脱敏 0 密钥泄露），在工作台「模型与调试」提供「主 AI 注入 / 高频实时 AR / 前尘提炼 AM」三标签透视、字数/Token 估算、命中清单与 Android WebView 兼容一键复制，320/360px 0 横向溢出。
- [x] **`P4` 工作台「辅助 AI 提示词打磨台」**：集中展示并覆盖编辑高频实时 & AR、前尘提炼 & AM、动态检索选条 3 套辅助提示词，附带动态占位符说明与安全渲染；独立「保存自定义 / 恢复默认」按钮，未覆盖或恢复默认后清空覆盖并自动跟随版本升级。
- [x] **`Y01–Y06` 验收与回归全绿**：Headless Chrome 验证 `Y01–Y05`（320/360/1280px 0 溢出、0 密钥/跨会话泄露）与 `v2.0.7`–`v2.0.10` 回归全绿；21 个 JS `node --check`、0 禁词、CSS 花括号配平、HTML `352` 唯一 ID、`git diff --check` 全绿。

---

## 阶段十六：v2.0.12 模块化分段提示词装配、`<thought>` 先思后填与默认提示词精修（已合并 `main` `028154b`）
- [x] **`M1` 模块化分段装配引擎**：新增 `modules/promptAssembler.js` 统一接管高频实时、前尘提炼与动态检索 3 套提示词，支持 `SYSTEM / USER / ASSISTANT` 多角色装配、单段启停、语义占位符安全替换、误删正文槽位自动兜底与 `v2.0.11` 旧字符串平滑兼容；`apiClient.js` 全协议（OpenAI / FollowMain / Gemini / Vertex / Claude）支持多角色 `messages`。
- [x] **`M2` 移动端分段编辑器与 JSON 导入导出**：工作台提示词打磨台升级为 3 套组切换 + 分段卡片编辑（名称/角色/启停/`↑↓` 调序/内联二次确认删除 0 `window.confirm`/输出契约默认折叠/点击复制占位符）+ 规范 JSON 下载/复制与文件/粘贴严格校验导入。
- [x] **`M3` `<thought>` 先思后填解析与透视镜联动**：`modules/parser.js` 新增 `extractThoughtAndJson` 双向兼容 `<thought>` / `<thinking>` / `<think>`、```json 围栏与纯 JSON；`debugInspector.js` 与工作台透视镜升级为多角色分段展示 + 独立折叠展示「辅助 AI 思考要点」。
- [x] **`M4` 默认提示词 4 段拆分与 6 项实战精修**：高频实时与前尘提炼内置默认提示词统一拆分为 4 段，合入先思后填、无变化继承、时间地点承接与主角年龄防幻觉、`lorebook` 首次/增量解耦、JSON 引号/空值防炸、中立客观去脑补 6 项精修规则。
- [x] **`Z01–Z06` 与合并前全量审计清零**：修复 6 项 P0/P1 阻断项（`028154b`）并正式 Fast-forward 合并推送至 `origin/main`。

---

## 阶段十七：v2.1.0 工作台 UI 三权分立重组与长线「防废档」架构加固（`main`）
- [x] **`R1` 左侧导航重组与窄屏布局铁律**：原「模型与调试」更名为「API 配置」并拆出「提示词管理」与「日志」两个独立模块（收起态仅数字/红点角标）；三段切换条统一 `repeat(3, minmax(0, 1fr))` 0 戳框；徽章与 `#N ROLE` 标签单行不折断；提示词分段卡片头采用两行分层布局；语义占位符默认折叠为 `<details>`（带数量徽章）。
- [x] **`R2` 「日志」统一观测与排障中心**：三列等宽子标签整合「发包透视镜 / 脱敏预览 / 报错日志」；报错日志展示 `ERROR / WARN / INFO` 级别徽章并同步红点计数至左侧导航与子标签，支持「全部 / 仅看报错」筛选、「复制日志」（0 密钥/私密正文泄露）与独立「清空」；开发者离线 Mock 自检折叠收纳于报错日志底部。
- [x] **`R3` 「提示词管理」单一事实源收口**：移除「检索与预算」底部旧 `辅助模型系统提示词` 文本框，改为跳转按钮直达「提示词管理 → 动态检索」；`config.js` 自动将旧版非默认 `retrieval.systemPrompt` 无损迁移至 `memoryConfig.customPromptBlocks.retrieval` 并纳入缓存指纹。
- [x] **`R4` 「API 配置」纯净瘦身**：仅保留模型/通道配置与脱敏配置导入导出，0 残留日志/透视镜/提示词 DOM，兼容旧键值 `'api_debug' -> 'api_config'`。
- [x] **`R5` 长线「防废档」架构护栏**：`storage.js` 导出冻结 `STORAGE_CONTRACT`；`config.js` / `memoryManager.js` / `liveStateManager.js` 落地显式 `schemaVersion`、幂等只增迁移、未知字段透传、单调计数器与空壳/损坏 AI 返回写保护；`situationPanel.js` 渲染熔断隔离入报错日志；「前尘·记忆」新增一键「备份本局档案 (.json)」与「还原档案 (.json)」（0 API Key，WebView 剪贴板/粘贴兜底，串行队列原子写入）。
- [x] **`V210-1`–`V210-7` 门禁验收全绿**：Node 契约/迁移单测 + Headless Chrome `320 / 360 / 1280 × 800` 门禁与全部历史回归全绿；22 JS `node --check`、0 禁词、CSS `503` 对配平、HTML `380` 唯一 ID、`git diff --check` 通过。

---

## 阶段十八：`v2.2+` 长线容量扩展（按需启动）

> 当前缺少真实长档容量瓶颈记录。先收集长档的候选规模、提示消耗、漏召回和耗时，再判断需要哪种扩展。本轮未引入额外模型或运行时依赖。

- [-] 小总结聚合为层级大总结（仅在长档实测出现上下文瓶颈时开启）
- [-] 本地 BM25 粗筛与可选 `gemini-embedding-2` 增量向量初筛
