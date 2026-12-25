# ST-SmartRetriever (v1.5)

轻量、模块化、严防串台的 **TauriTavern / SillyTavern** 智能设定检索与局势浓缩前端扩展。

在主模型生成回复前，通过独立的**辅助模型接口（Auxiliary API）**（或直接**跟随酒馆主 API 静默通道**）对近期干净对话上下文与外挂设定库进行语义筛选与局势浓缩，并将结果按严格顺序以 `IN_CHAT @ Depth 1 (scan = false)` 动态注入主提示词末尾，从而**最大化保留主模型的公共前缀缓存（Prompt Cache）**并精准召回长线世界观设定。

---

## v1.5 核心重构与修复亮点

1. **极简酒馆风格三段式 UI**：默认主面板仅保留「模型来源 / `{渠道简称}` API 密钥 / `{渠道简称}` 模型（下拉 + 刷新列表 + 手填回退）」，内置官方渠道隐藏 Base URL，仅在「自定义（兼容 OpenAI / Gemini / Claude）」时动态展开 Base URL；高级参数（`maxOutputTokens` 默认 `4096`、`totalTimeoutMs` 默认 `20000`）默认折叠不干扰主界面。
2. **按渠道独立记忆密钥与模型**：通过 `channelStates[providerId]` 独立保存各渠道的密钥、模型与 Vertex 配置，切换预设渠道绝不清空其他渠道密钥；仅在自定义渠道修改不同域名（`origin`）时清空当前自定义密钥并弹出 Toast + 高亮提示。
3. **内置主流渠道预设表（`CHANNEL_PRESETS`）与 Vertex AI Service Account**：覆盖「跟随酒馆主 API」、Google AI Studio、Google Vertex AI（Service Account JSON 粘贴/导入校验、脱敏显示 `client_email` 前缀与就绪状态、`region` 默认 `global`）、国内直连主流（DeepSeek、硅基流动、智谱 GLM、Moonshot Kimi、通义千问）、海外官方与聚合（OpenAI、Claude、OpenRouter）及三协议自定义渠道。
4. **修复「跟随主 API」在 Vertex AI 等渠道下报错**：彻底移除前端读取主 API 密钥直连行为，改为优先透传酒馆内置 `generateQuietPrompt`（次选酒馆后端 `/api/backends/chat-completions/generate`），无痛兼容 Vertex AI (Service Account)、反向代理与各类特殊鉴权渠道。
5. **修复备用开关 + 低频防风控跨渠道故障转移（Failover）**：`failover.enabled` 无条件允许开启并立即持久化；支持多备用渠道勾选与排序，仅在 VPN 波动/网络断开/超时、`503`/`429`/`502`/`504` 时触发转移，具备 `1500ms` 最小切换间隔、`5 分钟 (300000ms)` 失败冷却熔断、单轮最多顺延 `2` 个备用渠道与一键「重置渠道冷却状态」。
6. **三协议 `/models` 自动拉取与宽容 JSON + 全字段脱敏诊断**：支持 OpenAI / Gemini（过滤 `generateContent`）/ Claude 模型自动拉取并按 `{protocol}::{baseUrl}` 缓存；原生 Gemini/Vertex 显式设置 `responseMimeType: "application/json"`；异常与测试连接失败时记录脱敏的 `finishReason`、`rawPreview`（前 120 字符）、`provider`、`model`、`attemptInfo`、`httpStatus`、`elapsedMs`。

---

## 安装与更新方式

### 1. 手机端与桌面端 TauriTavern（GitHub 链接一键安装 / 更新）
1. 打开 TauriTavern 顶部 **扩展（Extensions）** 抽屉 → 点击 **安装扩展（Install extension）**。
2. 粘贴本仓库的公开 HTTPS 地址：
   ```text
   https://github.com/qinlycd-prog/ST-SmartRetriever.git
   ```
3. 已安装旧版（v1.2 / v1.3）的用户：在 **扩展 → 管理扩展（Manage extensions）** 中更新并重载页面即可平滑迁移至 v1.5（原有单配置与多 Profile 密钥均会自动保留至对应渠道记忆中）。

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
| `aux_over_budget` | 本地估算的辅助模型输入超出“辅助上下文上限 - 辅助输出预留”，跳过请求 |
| `budget_skipped` | 主模型注入 Token 上限不足以容纳任何一条完整命中词条，整块放弃注入 |
| `timeout / deadline_exceeded` | 达到总等待上限（默认 20000ms），已中止辅助请求并按时放行主模型生成 |
| `error / all_channels_in_cooldown` | 主渠道及已配置备用渠道均处于 5 分钟冷却期，0 tok 优雅降级放行（可一键重置冷却） |
| `error / http_503`、`http_429`、`empty_response`、`invalid_json` | 辅助接口在重试/故障转移后仍失败，已静默降级放行主生成，可在调试面板查看脱敏诊断信息 |
