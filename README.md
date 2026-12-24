# ST-SmartRetriever (v1.2)

轻量、模块化、严防串台的 **TauriTavern / SillyTavern** 智能设定检索与局势浓缩前端扩展。

在主模型生成回复前，通过独立的**辅助模型接口（Auxiliary API）**对近期干净对话上下文与外挂设定库进行语义筛选与局势浓缩，并将结果按严格顺序以 `IN_CHAT @ Depth 1 (scan = false)` 动态注入主提示词末尾，从而**最大化保留主模型的公共前缀缓存（Prompt Cache）**并精准召回长线世界观设定。

---

## 核心特性

1. **前缀缓存友好注入**：默认 `IN_CHAT`、`Depth = 1`、强制 `scan = false`，块内固定按“浓缩摘要 → 重要度排序原文”拼装，不改写历史楼层，也不触发原生世界书二次递归扫描。
2. **双模数据源同时汇总**：
   - **现有世界书（Lorebook）**：支持多选、非蓝灯（非常驻）过滤，强制排除 `entry.disable` 禁用词条，自动兼容 TauriTavern / SillyTavern 角色、标签、人设与生成类型（`triggers`）限制（未知限制默认保守排除），并提供**全局/角色/聊天/人设原生绑定重叠预警**。
   - **独立 Markdown / TXT 文档**：支持文件上传与直接粘贴，导入期自动按 `## ` / `### ` 拆分（忽略代码围栏内伪标题、保留首标题前导言、重名标题自动编号），在 TauriTavern 优先持久化至 `api.extension.store`（随数据目录备份同步），在 SillyTavern 自动回退至按账户隔离的 `IndexedDB`。
3. **三节点防串台与零残留时序**：
   - 入口同步清键、独立 `AbortController`（绝不误调主生成 `abort()`）、默认 8 秒总等待上限竞争；
   - 在读库完成、发请求前、写宿主前（零 `await` 间隔）三处复核 `genSeq`、开关、会话、角色、轮次、版本与截止时间；
   - 提示词组装完成后立即释放提示键，确保后续 Prompt Manager / 请求预览（`dry run`）零旧块残留；
   - 工具调用续轮（`role: 'tool'`、`tool_calls`、`extra.tool_invocations`）以及 `quiet` / `continue` / `impersonate` / 群聊自动 `0 请求、0 注入` 放行。
4. **细粒度检索缓存与双预算保护**：
   - 同轮 `swipe` / `regenerate` 自动复用已校验的 `summary + (sourceKey, version)` 缓存；仅调整主注入 Token 上限、注入深度或角色时 `0` 网络请求本地重拼；
   - 纯本地保守估算辅助输入预算（超限标 `aux_over_budget` 不发请求）；主注入超预算时从排名末尾整条移除词条，**绝不截断单条原文**。
5. **双协议与凭证安全**：
   - 原生支持 **OpenAI Compatible API** 与 **Gemini Native API**；
   - 修改 Base URL 域名时**自动清空旧 API Key**，严防向新域名泄漏旧密钥；
   - 调试日志与内存预览全程纯文本渲染、零密钥与对话正文记录、切聊自动清理。

---

## 安装与更新方式

### 1. 手机端与桌面端 TauriTavern（推荐：GitHub 链接安装）
1. 打开 TauriTavern 顶部 **扩展（Extensions）** 抽屉 → 点击 **安装扩展（Install extension）**。
2. 粘贴本仓库的公开 HTTPS 地址（`https://github.com/qinlycd-prog/ST-SmartRetriever`），点击安装。
3. 后续版本迭代（如未来启用策略 B / 策略 C）推送到 GitHub 后，在手机端 **管理扩展（Manage extensions）** 中点击本扩展右侧的 **更新** 按钮并重载页面即可一键生效。

### 2. 桌面便携版本地手动放置
将 `ST-SmartRetriever` 文件夹放入数据目录：
- **TauriTavern 便携版 / 标准 SillyTavern**：`data/default-user/extensions/ST-SmartRetriever/`
- **TauriTavern Windows 安装包默认目录**：`%APPDATA%\com.tauritavern.client\data\default-user\extensions\ST-SmartRetriever\`

---

## 辅助 API 配置指南

推荐使用响应快、上下文大、成本低的轻量模型作为辅助检索模型：

| 协议选项 | 典型 Base URL 填写示例 | 推荐模型示例 |
| :--- | :--- | :--- |
| **OpenAI Compatible API** | `https://api.openai.com/v1`<br>`https://api.deepseek.com/v1`<br>`https://openrouter.ai/api/v1` | `gpt-4o-mini` / `deepseek-chat` |
| **Gemini Native API** | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` / `gemini-2.0-flash` |

> **提示**：在 TauriTavern 中首次请求自定义第三方 API 域名时，宿主会弹出一次原生端点授权确认框，点击允许即可。配置完成后可点击面板中的 **测试连接（固定最小样例）** 验证连通性。

---

## 脱敏调试状态码说明

| 状态 / 原因码 | 含义说明 |
| :--- | :--- |
| `ok / retrieved_and_injected` | 检索与本地校验通过，已按预算拼装并注入 `<retrieved_context>` |
| `cache_hit / reused_same_turn_cache` | 同轮 Swipe / Regenerate 命中检索缓存，0 网络请求完成本地回表重拼 |
| `empty / no_relevant_entries` | 辅助模型判定本轮无需额外设定（或无候选词条），不注入任何空标签 |
| `skipped / tool_continuation` | 当前为工具续轮，0 请求、0 注入，直接放行 |
| `skipped / source_unavailable` | 已勾选的某本世界书或持久化文档读取失败，为防残缺筛选已整轮安全跳过 |
| `aux_over_budget` | 本地估算的辅助模型输入超出“辅助上下文上限 - 输出预留”，跳过请求 |
| `budget_skipped` | 主模型注入 Token 上限不足以容纳任何一条完整命中词条，整块放弃注入 |
| `timeout / deadline_exceeded` | 达到总等待上限（默认 8 秒），已中止辅助请求并按时放行主模型生成 |
| `error / http_429` 或 `invalid_json` | 辅助接口限速、网络波动或返回非合法 JSON，已静默降级跳过，绝不阻断主生成 |
