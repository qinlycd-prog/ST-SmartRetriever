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
| **当前开发分支** | `wip/codex-v2`（远端 `origin/wip/codex-v2`） | `v2.0.0` 至 `v2.0.12` 全部在此分支演进 |
| **最新版本号** | `2.0.12` | 基于 `e3207e6`（`v2.0.11`）完成模块化分段提示词装配、移动端分段编辑器、`<thought>` 先思后填与默认提示词 4 段 6 项精修（`M1–M4`） |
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

反重力此前完成了 `2.0.0-alpha.3`、`2.0.0-alpha.4`（全屏工作台重构）和 `2.0.0-beta.1`（`d4dfef5` 双频记忆初版）。此后演进了以下 13 个关键版本：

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
| `2.0.10` | `ffb5305` | Antigravity | 跨预设正文清洗、任务体系升级、`AM/AR` 二级记忆与记忆准入铁律（`S1–S4`）：新增 `modules/messageSanitizer.js` 三层通用清洗器并接入 `hostAdapter.js`；任务改为代码分配 `MQ-Ⅰ`/`SQ-1`、支持 `questMaxMain`/`questMaxSide` 动态上限与三态（进行中/搁置中/已完成）+ 轻量搁置索引重启与分组二级表格详情；`AR` 搭车高频 0 额外请求（永不注入主 AI）、`AM` 落盘自动绑定 `linkedArRange` 并支持「纪要」页 `AM/AR` 切换与点击查阅对应 `AR`；新增严格记忆准入铁律与物品 3 字段（来历/特征/用途）表格单格编辑。 |
| `2.0.11` | `e3207e6` | Antigravity | 失效条目物理清理、物品/势力二级卡片化、最近发包透视镜与辅助 AI 提示词打磨台（`P1–P4`）：`purgeInvalidatedMemoryBookEntries` 走串行队列支持单条物理删除与顶部「清理已失效 (N)」批量清理（插件内二次确认，0 `window.confirm`）；「物品」与「势力」全面对齐紧凑小卡片 → 5 行 `.st-sr-kv-card` 详情 + 单格 `✎` 编辑（老势力卡 `控制地盘/业务领域` 自动映射 `管辖领域` 并同步持久化 `fields`）；新增 `modules/debugInspector.js` 纯内存按会话隔离透视镜（主 AI 注入 / 高频实时 AR / 前尘提炼 AM 三标签 + 一键复制 + 0 密钥泄露）；工作台新增「辅助 AI 提示词打磨台」（支持动态占位符与独立恢复默认自动跟随升级）。 |
| `2.0.12` | 本轮提交 | Antigravity | 模块化分段提示词装配、`<thought>` 先思后填与默认提示词精修（`M1–M4`）：新增 `modules/promptAssembler.js` 统一接管高频实时/前尘提炼/动态检索 3 套提示词，支持 `SYSTEM / USER / ASSISTANT` 多角色装配、单段启停、语义占位符替换、误删正文兜底与 `v2.0.11` 平滑兼容；`apiClient.js` 全协议支持多角色 `messages`；工作台升级为移动端分段编辑器 + 规范 JSON 导入导出；`parser.js` 新增 `extractThoughtAndJson` 双向兼容 `<thought>`/`<thinking>`/围栏/纯 JSON 并打通透视镜多段角色与思考要点展示；内置默认提示词拆为 4 段并合入 6 项实战精修规则。 |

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
   * 交互模型固定为：`顶部「全局」横幅 + 3×2 纯净入口宫格（hub）` → `点击进入紧凑小卡片列表 / 圆角外框表格详情页（人物/物品/任务/势力/纪要全部二级卡片化 + 单格 ✎ 编辑 + AM/AR 切换）` → `← 返回`，右上角可一键拉起 `#st_sr_workspace_overlay`（窄屏自动收敛为图标按钮）。

---

## 四、不可破坏的工程红线与业务不变量

* **技术栈红线**：纯原生 ES Module JS + HTML + CSS，零构建工具、零打包器、零外部 CDN。
* **代码洁癖红线**：全局 **0 `console.*`**、**0 `generateQuietPrompt`**、**0 `window.confirm` / `alert` / `prompt`**。
* **隐私脱敏红线**：日志（`#st_sr_dbg_logs`）、发包透视镜（`debugInspector.js`）与配置/记忆书导出中绝对禁止出现 API Key、Vertex SA 私钥/PEM、JWT/Bearer、Cookie 或跨会话私密聊天正文。
* **召回与预算不变量**：
  * 蓝灯词条（`constant: true`）无条件全量直通，完全不计入 `mainInjectBudget`（默认 `3,000t`），`constantTokens + dynamicTokens === estimatedTokens`。
  * `前尘` 单轮召回硬上限 `≤ 10` 张（近期纪要 `≤ 3` + 按需纪要 `≤ 3` + 实体卡 `≤ 4`），高频 `liveState` 不挤占该 10 卡额度；`AR` 近期存档与搁置任务严禁注入主 AI。
  * 多跳两阶段回退语义：先按有效分支算出最新事件，再施加 `user_disabled` → 置为 `未知`，严禁把更早的历史值“复活”回来。
  * 用户手改保护：所有经工作台、记忆书库或「本局档案」手改的条目均打标 `userEdited: true`，防止自动提炼覆写。
* **测试与 Git 红线**：
  * 所有自动化测试脚本（Node / Headless Chrome）必须放在仓库外临时目录，严禁提交进仓库。
  * 始终使用显式 `git add <files>`；未获用户明确指令前，**只推 `origin/wip/codex-v2`，不动 `main`**。

---

## 五、`v2.0.12` 实测记录

| 项目 | 实测结果 | 备注 / 实测详情 |
| --- | --- | --- |
| `Z01` 模块化多角色装配与占位符替换 | **`PASS`** | 验证高频实时、前尘提炼、动态检索 3 套提示词均按 `blocks` 顺序装配出含 `system / user / assistant` 的多段 `messages`；禁用段落不入包；全部人话语义占位符准确替换；误删 `{{cleanMessages}}` 时兜底机制生效；旧版 `v2.0.11` 字符串配置平滑兼容迁移。 |
| `Z02` 移动端分段编辑器与 JSON 导入导出 | **`PASS`** | Headless Chrome `320 / 360 / 1280 × 800` 下验证：输出契约默认折叠、新增段落、`↑/↓` 调序、角色切换、启停开关、内联确认删除（0 `window.confirm`）、保存自定义与恢复默认全部正常且 0 横向溢出；导出 JSON 后恢复默认再导入 100% 还原；非法 JSON 报错拒绝且不污染原配置。 |
| `Z03` `<thought>` 解析与透视镜联动 | **`PASS`** | 验证 `<thought>...</thought>` + JSON、`<thinking>` + ```json 围栏、纯 JSON 无思考块三种返回 100% 正确解析；透视镜按 `[SYSTEM]` / `[USER]` 多段展示实际发包，并单独折叠展示剥离出的「辅助 AI 思考要点」。 |
| `Z04` 默认提示词 6 项实战精修校验 | **`PASS`** | 核对高频与提炼两套 4 段内置默认提示词均完整包含先思后填、无变化继承、时间地点承接与主角年龄防幻觉、`lorebook` 首次/增量解耦、JSON 引号/空值防炸、中立客观去脑补 6 项规则，且 `buildCharacterProposal` 增量更新留空字段完整保留老卡静态字段。 |
| `Z05` `AR` 隔离与切聊脱敏复验 | **`PASS`** | 验证主 AI 注入仍 0 包含 `AR` 与搁置任务；切换会话后透视镜（含思考要点）立即清空隔离，0 API Key 泄露。 |
| `Z06` 历史回归与静态审计 | **`PASS`** | `v2.0.10`（`X01–X05`）、`v2.0.9`（`W01–W04`）、`v2.0.7`（`delete206.mjs`）核心回归全绿；22 个 JS `node --check` 全过；0 `console.*`（含注释）；0 `generateQuietPrompt`；0 `window.confirm/alert/prompt`；CSS `470` 对花括号配平；HTML `352` 个唯一 ID 无重复；`git diff --check` 通过。 |

**已知豁免与非缺陷历史项（请勿误修）**：

* 原 `79/79` 专项与 `152/155` 历史外部测试套件脚本不在本仓库内，在 `TASKS.md` 中诚实保持 `[-]` 标记即可。
* 历史用例 `T31` 与 `P09`/`P10` 属于新架构冻结规则下的预期差异。
* `F04–F07`、`C01`、`R04` 按个人单账号实际场景明确豁免。

---

## 六、下一步计划

1. **Android TauriTavern 真机闭环验收（最高优先）**：
   * 待用户在手机端拉取最新 `origin/wip/codex-v2`（含 `v2.0.3–v2.0.12`）后，重点核验以下 5 项真机行为并按反馈热修（若有）：
     1. 工作台模块化分段提示词编辑器在 `360×800` 下的 `↑/↓` 调序、角色切换、输出契约折叠、JSON 导入导出/复制体验；
     2. 真实辅助模型（Gemini Flash / DeepSeek 等）在 4 段精修默认提示词与 `<thought>` 先思后填下的 JSON 稳定性、无变化继承与年龄防幻觉表现；
     3. 工作台「最近发包透视镜」多段角色发包展示与「辅助 AI 思考要点」折叠核对体验；
     4. 「已落盘」失效清理、「物品/势力」二级卡片化表格编辑与切会话隔离；
     5. IndexedDB 记忆书库冷重启持久化与高频搭车 `AR` 持续 0 额外请求、0 注入主 AI。
2. **正式收口 `v2.0`**：待用户实机确认全通并**明确授权**后，再将 `wip/codex-v2` 合并至 `main`。
3. **挂起待评估（`v2.1` 按需）**：层级压缩（小总结 → 大总结）、本地 BM25、可选 `gemini-embedding-2` 向量召回——仅在真机超长对话出现明确瓶颈后再立项。
