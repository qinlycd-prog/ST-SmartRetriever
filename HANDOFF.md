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
| **主分支 `main`** | 本轮提交（`v2.1.0`） | 已完成 `v2.0.12` 封板合并（`028154b`），自 `v2.1.0` 起按用户授权直接在 `main` 推进 |
| **历史分支 `wip/codex-v2`** | `028154b`（保留） | `v2.0.0–v2.0.12` 演进历史分支 |
| **最新版本号** | `2.1.0` | 完成工作台 UI 三权分立重组（API 配置 / 提示词管理 / 日志）、4 条窄屏防溢出铁律与长线「防废档」架构加固（`R1–R5`） |
| **首要真机环境** | Android TauriTavern `v2.5.1+`（`360×800` 玫瑰深色主题） | 辅以桌面 SillyTavern `1.20.1+`（`1280×800`） |

---

## 二、演进脉络（`v2.0.0` → `v2.1.0`）

| 版本 | Commit | 执行方 | 核心变更摘要 |
| --- | --- | --- | --- |
| `2.0.0–2.0.4` | `f482d87`..`419eb75` | Codex / `dsh` | 方案 A 架构升级（前尘记忆书彻底迁入独立 IndexedDB `ST_SmartRetriever_memory_books_v1.memory_books`、0 宿主世界书写入）、分层超时与自动分批、左侧「记忆书库」、右下角「档案」3×2 总览与 6 表详情。 |
| `2.0.5–2.0.7` | `38186d9`..`b0e8ccb` | Antigravity | 跨聊一致性、并发原子化（`memspace:<spaceId>` 串行队列 + 单事务删书墓碑）、全量备份跳过全失效书与开场白禁用守卫。 |
| `2.0.8–2.0.11` | `6d10b06`..`e3207e6` | Antigravity | 「本局档案」表格化与单格 `✎` 就地编辑、跨预设消息清洗器 `messageSanitizer.js`、任务 `MQ-Ⅰ/SQ-1` 与 `AM/AR` 二级体系、失效条目物理清理、物品/势力二级卡片化、纯内存发包透视镜 `debugInspector.js`。 |
| `2.0.12` | `6ba4445` / `028154b` | Antigravity | `promptAssembler.js` 模块化多角色分段装配、`<thought>` 先思后填解析与 4 段默认提示词精修；合并前全量审计清零 6 项 P0/P1 阻断项并正式 Fast-forward 合入 `main`（`028154b`）。 |
| `2.1.0` | 本轮提交 | Antigravity | 工作台 UI 三权分立重组（`API 配置 / 提示词管理 / 日志`）+ 4 条窄屏 CSS 防溢出铁律 + 长线「防废档」5 项护栏（不可变 `STORAGE_CONTRACT`、显式 `schemaVersion`/未知字段透传/单调计数器/空壳 AI 写保护、弹窗渲染熔断、一键「备份/还原本局档案」）。 |

---

## 三、核心架构不变量（切勿回退）

1. **不可变存储契约（R5 已锁定）**：
   * `modules/storage.js` 导出冻结 `STORAGE_CONTRACT`：`MEMORY_BOOK_DB_NAME = 'ST_SmartRetriever_memory_books_v1'`、`MEMORY_BOOK_STORE_NAME = 'memory_books'`、`ACCOUNT_IDB_V2_PREFIX = 'ST_SmartRetriever_v2_'`、`CHAT_METADATA_SPACE_ID_KEY = 'st_sr_memory_space_id'`、`SPACE_ID_HASH_SALTS = ['sr_mem_v2_a::', 'sr_mem_v2_b::']`；任何版本升级严禁漂移。
   * 0 次宿主世界书写入；所有记忆书读写走 `memspace:<spaceId>` 串行队列并带回读核验。
2. **三权分立工作台职责边界（R1–R4）**：
   * **检索与预算**：纯检索策略与动态预算（0 提示词文本框，提供直达「提示词管理 → 动态检索」快捷按钮）。
   * **API 配置**：纯模型通道、密钥、Vertex SA、连接测试、故障转移、高级参数与脱敏配置导入导出（0 调试/日志/提示词 DOM）。
   * **提示词管理**：全插件 3 套辅助提示词（`实时 / AR`、`提炼 / AM`、`动态检索`）唯一事实源；旧版 `retrieval.systemPrompt` 自动无损迁移。
   * **日志**：统一呈现 `发包透视镜` / `脱敏预览` / `报错日志`（级别徽章 + 红点计数 + 筛选/复制/清空）及底部折叠的离线 Mock 自检。
3. **工程与安全红线**：
   * 纯原生 ES Module JS + HTML + CSS（零构建工具、零外部 CDN）。
   * 全局 **0 `console.*`**、**0 `generateQuietPrompt`**、**0 `window.confirm` / `alert` / `prompt`**；0 密钥/私钥/私密聊天正文泄露；临时测试脚本严格置于仓库外目录。

---

## 四、`v2.1.0` 门禁验收记录（`V210-1`–`V210-7`）

| 编号 | 验收项 | 结论 | 关键证据 |
| --- | --- | --- | --- |
| `V210-1` | 左侧导航、窄屏防溢出与职责隔离 | **`PASS`** | Headless Chrome `320 / 360 / 1280 × 800` 验证：左侧含「API 配置」「提示词管理」「日志」且角标纯数字无遮挡；全部三段切换条 `scrollWidth <= clientWidth`；徽章与 `#N ROLE` 单行不折断；提示词卡片头两行分层 0 重叠；`mainOverflowX = 0`；职责完全隔离。 |
| `V210-2` | 「日志」模块全功能闭环 | **`PASS`** | 三标签切换正常；模拟 HTTP 500 + JSON 解析失败带敏感串，验证 `ERROR` 徽章展示、左侧与子标签红点同步显示 `2`、`仅看报错` 筛选、`复制日志` 0 密钥泄露、`清空` 隐藏红点。 |
| `V210-3` | 「提示词管理」单一事实源与旧配置迁移 | **`PASS`** | 「检索与预算」跳转按钮直达「提示词管理 → 动态检索」；旧版自定义 `retrieval.systemPrompt` 自动无损迁移并显示 `已自定义`；语义占位符默认折叠、展开后可一键复制。 |
| `V210-4` | 切换生命周期与防泄漏 | **`PASS`** | 5 大模块间反复切换 10 轮后单次点击仅触发 1 次操作（0 重复绑定），`CHAT_CHANGED` 立即清空透视镜，0 JS 页面错误。 |
| `V210-5` | **防废档架构专项验收（R5）** | **`PASS`** | ① 锁定 `STORAGE_CONTRACT` 与 `computeDeterministicSpaceId` 向量，验证 `v2.0.7` 缺字段/坏数组项旧档与含未知未来字段存档幂等迁移且计数器单调、未知字段 100% 保留；② 模拟辅助 AI 返回空壳 `{}` 与损坏 JSON，原有 `liveState`/`keyItems`/`AR`/计数器 0 清空、错误自动入「报错日志」；③ 「备份本局档案」→ 清空 →「还原档案」100% 无损恢复全部 `AM/AR`/实体卡/计数器且 0 API Key 泄露、0 `window.confirm`。 |
| `V210-6` | 历史核心回归 | **`PASS`** | `delete206.mjs`、`W01–W04`、`X01–X05`、`Z01–Z05`、`verify_audit_a6_unit`、`verify_audit_a6_chrome` 全部 `PASS`。 |
| `V210-7` | 静态审计与版本同步 | **`PASS`** | 22 JS `node --check` 通过；0 `console.*`、0 `generateQuietPrompt`、0 `window.confirm/alert/prompt`；CSS `503` 对花括号配平；HTML `380` 唯一 ID 无重复；`git diff --check` 通过；6 处版本与文档全部同步至 `2.1.0`。 |
