# ST-SmartRetriever 交接文档（`dsh` → 反重力 Antigravity）

> **用途说明**：
>
> 1. **给 `dsh`**：已完成 `v2.0.4` 推送，本文档已填实真实 Commit Hash（`419eb75`）与实测数据，并覆盖写入仓库根目录 `HANDOFF.md` 随提交推送至 `origin/wip/codex-v2`。
> 2. **给反重力（Antigravity）**：自你上次停手点（`d4dfef5` `2.0.0-beta.1`）至今，项目经历了 Codex 与 `dsh` 连续 5 个版本迭代及重大存储架构升级（方案 A）。接手开发前请完整阅读本交接文档，避免沿用旧假设或破坏已锁定的架构不变量。

---

## 一、当前仓库与分支状态（接手先核对）

| 项目 | 当前值 | 说明 |
| --- | --- | --- |
| **远程仓库** | `https://github.com/qinlycd-prog/ST-SmartRetriever` | 原生 ES Module JS + HTML + CSS 扩展 |
| **主分支 `main`** | `0d75246` | **严禁未经用户明确授权擅自合并或推送** |
| **当前开发分支** | `wip/codex-v2`（远端 `origin/wip/codex-v2`） | `v2.0.0` 至 `v2.0.10` 全部在此分支演进 |
| **最新版本号** | `2.0.10` | 基于 `0c8ea00`（`v2.0.9`）完成跨预设三层正文清洗、任务体系升级、`AM/AR` 二级归档与记忆准入铁律（`S1–S4`） |
| **首要真机环境** | Android TauriTavern `v2.5.1+`（`360×800` 玫瑰深色主题） | 辅以桌面 SillyTavern `1.20.1+`（`1280×800`） |

**反重力接手第一条 Git 同步命令**（请先同步远端最新 `wip/codex-v2`，切勿基于本地旧 `d4dfef5` 继续写代码）：

```bash
git fetch origin
git checkout wip/codex-v2
git pull --ff-only origin wip/codex-v2
git log -n 8 --oneline
```

---

## 二、自反重力停手点（`d4dfef5`）以来的演进脉络

反重力此前完成了 `2.0.0-alpha.3`、`2.0.0-alpha.4`（全屏工作台重构）和 `2.0.0-beta.1`（`d4dfef5` 双频记忆初版）。此后演进了以下 11 个关键版本：

| 版本 | Commit | 执行方 | 核心变更摘要 |
| --- | --- | --- | --- |
| `2.0.0` | `f482d87` | Codex | 新增聊天悬浮局势面板 `modules/situationPanel.js`、并发与 `AbortController` 加固。 |
| `2.0.1` | `60a182b` | `dsh` | 统一多渠道凭据校验 `hasValidAuxiliaryCredentials`（根治 Vertex AI 服务账号 JSON 无 `apiKey` 导致按钮置灰与自动触发阻塞）；修复流式输出 `MESSAGE_UPDATED` 打断 `after_reply` 3.5s 防抖；外挂世界书改为深色 3 向分段绑定与多角色选择器；新增顶部非阻塞状态浮条；前尘 3 个子 Tab 精简为「手动提炼 / 已落盘 (N) / 实时 & 自动」。 |
| `2.0.2` | `7c99cdd` | `dsh` | 提升结构化输出下限（前尘 `maxOutputTokens >= 4096`，实时状态 `>= 2048`）；Gemini/Vertex 结构化抽取默认附加 `thinkingConfig: { thinkingBudget: 0 }` 并支持不支持模型 `400 INVALID_ARGUMENT` 单次剥离重试；按触发源拆分超时；统一 `MAX_TOKENS` 截断提示。真机实测高频实时状态稳定在 `4.6s–6.2s` 出高质量 5 区块结果。 |
| `2.0.3` | `6a5732e` | `dsh` | **架构级转向（方案 A）**：彻底移除前尘对宿主酒馆世界书的写入（根治 TauriTavern 建书冲突与误触污染），改由插件独立 IndexedDB `ST_SmartRetriever_memory_books_v1.memory_books` 按 `spaceId` 隔离托管；左侧导航新增「记忆书库」（`data-panel="memory_books"`）支持跨角色筛选、手改、停用、面板二次确认删书及标准酒馆世界书兼容 `.json` 导入导出；`manual` 提炼放宽至 `300000ms` 且支持「取消提炼」，`after_reply` 单次 `60s`（最多 1 次）并按 `autoMemoryBatchMaxFloors`（4–8，默认 6）分批推进。 |
| `2.0.4` | `419eb75` | `dsh` | 右下角悬浮入口由「局势」重构为常驻「档案」（解除与势力卡开关绑定）；弹窗改为 **3×2 纯净入口总览页 → 点哪个跳哪个全高详情页 → 左上角「← 返回」**，拆分 6 张独立表（状态/物品/任务/人物/势力/纪要），头部新增一键直达全屏工作台，底部操作栏随高频/前尘层动态联动。 |
| `2.0.5` | `38186d9` | Antigravity | 闭环分支审核 10 项有效缺陷（`R01–R03`、`R05–R11`）与 `situationPanel.js:2` 注释禁词清理；`R04` 按单账号场景明确豁免。 |
| `2.0.6` | `dcd383d` | Antigravity | 最终闭环跨聊一致性、并发原子化、2 项回归与 5 项边界缺口（全部 12 组扩展 + 10 组原有断言全绿）；`R04` 继续豁免。 |
| `2.0.7` | `b0e8ccb` | Antigravity | 极简收尾修复 4 项：`F01` 全量备份跳过合法 `source_invalidated` 全失效书不阻断恢复；`F02` 工作台停用复用 `setManagedMemoryBookEntryDisabled` 同空间串行队列；`F03` 提炼启动记录 `deletedSpaceGenerations` 随草稿传递防删书后滞后响应/旧草稿重建书；`F08` 排除开场白，仅开场白+首条用户消息无回复时保持禁用 0 请求。`F04–F07`、`C01`、`R04` 按个人单账号场景豁免。 |
| `2.0.8` | `6d10b06` | Antigravity | 右下角「本局档案」弹窗 UI 重构与表格化展示（`U1–U6`）：顶部「全局」独立横幅 + 下方 3×2 纯净宫格（0 预览正文、`height: auto; max-height: 86vh` 消除底部留白）；顶部栏总览彻底隐藏返回、详情页单行标题无角色徽章、窄屏工作台收敛为 `34×34` 齿轮图标；「全局」5 行键值表并承接 `previousDateTime`；独立「主角」表格页并自动从「人物」去重；「人物」二级下钻（一级简要列表 → 二级表格详情），兼容单行老卡解析并根除 `近期原话：暂无原话` 误显。 |
| `2.0.9` | `0c8ea00` | Antigravity | 表格防溢出精修、字段拆解（含年龄规则）与单格就地编辑（`T1–T4`）：`.st-sr-kv-card` 独立圆角外框 + 左列 `<th>` 取消 `nowrap` 防戳线 + 右侧滚屏留白；老卡自动拆解 `性别/年龄`（无年龄隐藏）、`外貌/简介`、`关键经历`、`性格底色/近期台词`，并同步升级提炼 Prompt（注入【当前剧情时间】推算年龄、无据留空禁硬编）；「主角」页拆为「实时状态」+「人物档案」两表去重并映射 `人际关系`；全局/主角/人物详情表格每行支持 `✎` 单格就地编辑与双层自动持久化，原底部手改收敛为低存在感「全文编辑」。 |
| `2.0.10` | 本轮提交 | Antigravity | 跨预设正文清洗、任务体系升级、`AM/AR` 二级记忆与记忆准入铁律（`S1–S4`）：新增 `modules/messageSanitizer.js` 三层通用清洗器并接入 `hostAdapter.js`；任务改为代码分配 `MQ-Ⅰ`/`SQ-1`、支持 `questMaxMain`/`questMaxSide` 动态上限与三态（进行中/搁置中/已完成）+ 轻量搁置索引重启与分组二级表格详情；`AR` 搭车高频 0 额外请求（永不注入主 AI）、`AM` 落盘自动绑定 `linkedArRange` 并支持「纪要」页 `AM/AR` 切换与点击查阅对应 `AR`；新增严格记忆准入铁律与物品 3 字段（来历/特征/用途）表格单格编辑。 |

---

## 三、反重力接手必读：三大架构变化（切勿回退）

1. **前尘记忆书不再写宿主世界书（方案 A 已锁定）**

   * `memoryManager.js` 已彻底删除 `createNewWorldInfo` / `saveWorldInfo` / `saveHostLorebookSafe` / `readHostLorebookPersistent` 等宿主世界书写入逻辑。
   * 所有按对话 `spaceId` 隔离的记忆书（展示名 `SR-Mem-{角色短名}-{spaceId短码}`）统一存入 `storage.js` 管理的独立 IndexedDB：`ST_SmartRetriever_memory_books_v1.memory_books`，写入后立即独立回读核验 `writeToken` / `updatedAt` / `bookName`。
   * 宿主酒馆世界书界面 100% 看不到插件记忆书，同时保留对外挂世界书列表中历史残留 `SR-Mem-*` 的排除过滤。
   * 备份/迁移完全通过左侧「记忆书库」的 `.json` 导出（兼容标准 ST Worldbook 格式并附根扩展字段 `st_sr_meta`）与无损导入完成。

2. **分层超时与自动分批策略（已针对真机 `vertex_ai/gemini-3.8-flash` 校准）**

   * `before_send`：保持短超时（默认 `7s`，3–15s），绝不阻塞发送。
   * `liveState`（`manual` / `after_reply`）：单次 `30s` / 总 `45s`。
   * `memory`（`after_reply` 低频自动整理）：单次 `60s`、超时最多尝试 `1` 次（不连试 3 次），按 `autoMemoryBatchMaxFloors`（4–8，默认 `6`）分批推进。
   * `memory`（`manual` 手动提炼）：`300000ms` 防假死兜底、不自动重试，进行中提供可点击的「取消提炼」（`AbortController` 立即中止）。

3. **聊天页右下角入口已升级为通用「档案」总览**

   * 由 `showChatArchiveFab`（默认 `true`）控制显示，不再绑定势力卡开关。
   * 交互模型固定为：`顶部「全局」横幅 + 3×2 纯净入口宫格（hub）` → `点击进入圆角外框表格/列表详情页（支持单格 ✎ 编辑、人物/任务/纪要二级下钻及 AM/AR 切换）` → `← 返回`，右上角可一键拉起 `#st_sr_workspace_overlay`（窄屏自动收敛为图标按钮）。

---

## 四、不可破坏的工程红线与业务不变量

* **技术栈红线**：纯原生 ES Module JS + HTML + CSS，零构建工具、零打包器、零外部 CDN。
* **代码洁癖红线**：全局 **0 `console.*`**、**0 `generateQuietPrompt`**、**0 `window.confirm` / `alert` / `prompt`**。
* **隐私脱敏红线**：日志（`#st_sr_dbg_logs`）与配置/记忆书导出中绝对禁止出现 API Key、Vertex SA 私钥/PEM、JWT/Bearer、Cookie 或私密聊天正文。
* **召回与预算不变量**：
  * 蓝灯词条（`constant: true`）无条件全量直通，完全不计入 `mainInjectBudget`（默认 `3,000t`），`constantTokens + dynamicTokens === estimatedTokens`。
  * `前尘` 单轮召回硬上限 `≤ 10` 张（近期纪要 `≤ 3` + 按需纪要 `≤ 3` + 实体卡 `≤ 4`），高频 `liveState` 不挤占该 10 卡额度；`AR` 近期存档与搁置任务严禁注入主 AI。
  * 多跳两阶段回退语义：先按有效分支算出最新事件，再施加 `user_disabled` → 置为 `未知`，严禁把更早的历史值“复活”回来。
  * 用户手改保护：所有经工作台、记忆书库或「本局档案」手改的条目均打标 `userEdited: true`，防止自动提炼覆写。
* **测试与 Git 红线**：
  * 所有自动化测试脚本（Node / Headless Chrome）必须放在仓库外临时目录，严禁提交进仓库。
  * 始终使用显式 `git add <files>`；未获用户明确指令前，**只推 `origin/wip/codex-v2`，不动 `main`**。

---

## 五、`v2.0.10` 实测记录

| 项目 | 实测结果 | 备注 / 实测详情 |
| --- | --- | --- |
| `X01` 跨预设三层正文清洗 | **`PASS`** | 实测 `<think>` / `<details>` / `<update>` / `<stat>` / 尾部任务 Log / 宿主 `AI_OUTPUT + promptOnly` 正则 / 用户 `customSanitizeRegex` 全部被清洗仅留纯净剧情正文；非法自定义正则安全忽略不崩溃；极端全清洗场景安全回退不丢楼。 |
| `X02` 任务编号、上限、三态与二级详情 | **`PASS`** | 实测代码连续分配 `MQ-Ⅰ`/`MQ-Ⅱ`/`SQ-1`、Unicode/ASCII 罗马数字归一化、`questMaxMain`/`questMaxSide` 动态注入 Prompt、搁置任务经轻量索引 `reactivate` 原编号重启；UI 分组列表 + 4 行 `.st-sr-kv-card`（`描述/性质/时限/进度`）+ 点击切换三态 + 单格 `✎` 持久化全通，0 `进行中 · 进行中` / 0 旧任务墙。 |
| `X03` `AM/AR` 二级体系与 0 额外请求 | **`PASS`** | 实测高频 `liveState` 搭车生成 `AR-1`..`AR-N`（0 额外请求、支持删楼/Swipe 回滚、`formatLiveStateForPrompt` 永不注入主 AI）；`AM` 落盘自动绑定 `linkedArIds` / `linkedArRange`（`AR-1 ~ AR-3`）并标记对应 `AR` 已归档；「纪要」页 `AM/AR` 切换、详情 `对应存档` 内联展开、`重要对话` 为空自动隐藏及 `resolveLinkedArchiveRecordsForMemo` 全通。 |
| `X04` 记忆准入铁律与物品 3 字段表格 | **`PASS`** | 实测提炼 Prompt 包含【记忆准入铁律】与物品 3 字段要求；物品页按 `.st-sr-kv-card` 展示 `来历 / 特征 / 用途` 并支持单格 `✎` 编辑与重载持久化。 |
| `X05` 多视口真机模拟与历史回归 | **`PASS`** | Headless Chrome `320×800` / `360×800` / `1280×800` 实测任务/纪要/物品页 0 横向溢出、0 `<th>` 戳线、0 JS 错误；`v2.0.9`（`W01–W04`）与 `v2.0.7`（`F01/F02/F03/F08`、`delete206.mjs`）回归全绿。 |
| `X06` 静态红线审计 | **`PASS`** | 20 个 JS `node --check` 全过；0 `console.*`（含注释）；0 `generateQuietPrompt`；0 `window.confirm/alert/prompt`；CSS 花括号配平；HTML `315` 个唯一 ID 无重复；`git diff --check` 通过。 |

**已知豁免与非缺陷历史项（请勿误修）**：

* 原 `79/79` 专项与 `152/155` 历史外部测试套件脚本不在本仓库内，在 `TASKS.md` 中诚实保持 `[-]` 标记即可。
* 历史用例 `T31` 与 `P09`/`P10` 属于新架构冻结规则下的预期差异。
* `F04–F07`、`C01`、`R04` 按个人单账号实际场景明确豁免。

---

## 六、下一步计划

1. **Android TauriTavern 真机闭环验收（最高优先）**：
   * 待用户在手机端拉取最新 `origin/wip/codex-v2`（含 `v2.0.3–v2.0.10`）后，重点核验以下 6 项真机行为并按反馈热修（若有）：
     1. IndexedDB 记忆书库在 **彻底杀后台冷重启 TauriTavern** 后的持久化表现；
     2. Android WebView / DocumentsUI 下「记忆书库」`.json` 单本与全量导出/导入兼容性（含切聊防护与覆盖内联二次确认）；
     3. 真机多预设（含 `<think>`、状态栏、任务 Log 等）下三层正文清洗与 `after_reply` 6 楼/批是否在 `60s` 内稳定完成；
     4. 右下角「档案」中「任务」（编码/三态/搁置重启）、「纪要」（`AM/AR` 切换与对应存档查阅）、「物品」（来历/特征/用途 3 字段）及单格 `✎` 就地编辑在 `360×800` 手机键盘弹出下的触控体验；
     5. Swipe / 多跳回退与 `AR` 楼层回滚、前尘联合召回的最终稳定性；
     6. 高频搭车 `AR` 确保持续 0 额外请求且永不进入主 AI 上下文。
2. **正式收口 `v2.0`**：待用户实机确认全通并**明确授权**后，再将 `wip/codex-v2` 合并至 `main`。
3. **挂起待评估（`v2.1` 按需）**：层级压缩（小总结 → 大总结）、本地 BM25、可选 `gemini-embedding-2` 向量召回——仅在真机超长对话出现明确瓶颈后再立项。
