# ST-SmartRetriever (v1.3)

轻量、模块化、严防串台的 **TauriTavern / SillyTavern** 智能设定检索与局势浓缩前端扩展。

在主模型生成回复前，通过独立的**辅助模型接口（Auxiliary API）**（或直接**跟随主 API**）对近期干净对话上下文与外挂设定库进行语义筛选与局势浓缩，并将结果按严格顺序以 `IN_CHAT @ Depth 1 (scan = false)` 动态注入主提示词末尾，从而**最大化保留主模型的公共前缀缓存（Prompt Cache）**并精准召回长线世界观设定。

---

## v1.3 新增与优化亮点

1. **全渠道分组预设与协议联动**：内置 **22 个分组渠道预设**（跟随主 API、Google AI Studio 原生/兼容、OpenAI、Anthropic Claude 原生、xAI、Mistral、Groq、DeepSeek、智谱 GLM、Kimi、通义千问、火山方舟、MiniMax、硅基流动、OpenRouter、Together AI、Ollama、LM Studio 及三协议自定义反代），切换渠道自动联动协议与默认 Base URL，同域名切协议保留密钥。
2. **多 API Profile 槽位管理**：支持保存、重命名、删除并一键切换多套渠道与 API Key 槽位（密钥仅存本地配置，绝不入日志）。
3. **「跟随主 API」零密钥复用**：支持直接复用酒馆当前主对话渠道配置与后端已保存密钥，无需重复填写。
4. **三协议模型自动拉取与可搜索选择**：支持 OpenAI 兼容、Gemini 原生与 Anthropic 原生一键拉取 `/models` 列表（带会话缓存、搜索过滤与手动输入回退）。
5. **指数退避重试与备用模型自动回退**：针对 `503` / `429` / 网络抖动支持受总等待上限与 `3000ms` 剩余预算保护的退避重试（默认 `maxOutputTokens` 优化为 `4096`，支持原生 Gemini `thinkingBudget` 调节），主模型失败时可自动切换 `Fallback Model` 兜底。
6. **宽容 JSON 提取与增强脱敏诊断**：兼容思考块与 ```` ```json ```` 代码块包裹、超长摘要自动 400 字截断；当遇到 `empty_response` 或解析失败时，调试面板直接展示 `finishReason`、`attemptInfo` 及前 120 字符脱敏 `rawPreview`。

---

## 安装与更新方式

### 1. 手机端与桌面端 TauriTavern（GitHub 链接一键安装 / 更新）
1. 打开 TauriTavern 顶部 **扩展（Extensions）** 抽屉 → 点击 **安装扩展（Install extension）**。
2. 粘贴本仓库的公开 HTTPS 地址：
   ```text
   https://github.com/qinlycd-prog/ST-SmartRetriever.git
   ```
3. 已安装旧版的用户：在 **扩展 → 管理扩展（Manage extensions）** 中找到 **ST-SmartRetriever**，点击 **更新（Update）** 并重载页面即可平滑升级至 v1.3（原有单配置会自动迁移为首个 Profile 槽位）。

### 2. 桌面便携版本地手动放置
- **TauriTavern 便携版 / 标准 SillyTavern**：`data/default-user/extensions/ST-SmartRetriever/`
- **TauriTavern Windows 安装包默认目录**：`%APPDATA%\com.tauritavern.client\data\default-user\extensions\ST-SmartRetriever\`

---

## 脱敏调试状态码说明

| 状态 / 原因码 | 含义说明 |
| :--- | :--- |
| `ok / retrieved_and_injected` | 检索与本地校验通过，已按预算拼装并注入 `<retrieved_context>` |
| `cache_hit / reused_same_turn_cache` | 同轮 Swipe / Regenerate 命中检索缓存，0 网络请求完成本地回表重拼 |
| `empty / no_relevant_entries` | 辅助模型判定本轮无需额外设定（或无候选词条），不注入任何空标签 |
| `skipped / tool_continuation` | 当前为工具续轮，0 请求、0 注入，直接放行 |
| `skipped / source_unavailable` | 已勾选的某本世界书或持久化文档读取失败，为防残缺筛选已整轮安全跳过 |
| `aux_over_budget` | 本地估算的辅助模型输入超出“辅助上下文上限 - 最大输出预留”，跳过请求 |
| `budget_skipped` | 主模型注入 Token 上限不足以容纳任何一条完整命中词条，整块放弃注入 |
| `timeout / deadline_exceeded` | 达到总等待上限（默认 8 秒），已中止辅助请求并按时放行主模型生成 |
| `error / http_503`、`http_429`、`empty_response`、`invalid_json` | 辅助接口在重试/备用回退后仍失败，已静默降级放行主生成，可在调试面板查看 `finishReason` 与 120 字脱敏 `rawPreview` |
