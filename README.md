# ST-SmartRetriever (v1.6.1)

轻量、零构建、严防串台的 **TauriTavern / SillyTavern** 智能设定检索前端扩展（纯原生 ES Module JS + HTML + CSS）。

在主模型生成回复前，通过独立的**辅助模型接口（Auxiliary API）**（或**跟随酒馆主 API 的同源显式主通道**）对近期干净对话上下文与外挂设定库（世界书 + 独立 Markdown/TXT 文档）进行轻量目录路由或全文筛选，并按默认 `cache_first` 策略以 `IN_CHAT @ Depth 1 (scan = false)` 注入主提示词末尾，最大化保留主模型前缀缓存（Prompt Cache）并精准召回长线设定。

---

## v1.6.1 第一阶段封版核心特性

1. **轻量目录路由与证据优先预算**：
   - 默认采用 `index` 紧凑目录路由模式向辅助模型仅发送短 ID、标题、前 6 个关键词及单行轻量预览，减少辅助模型输入开销；可选切换 `full` 完整原文模式。
   - 主提示词拼装遵循**证据优先**策略：按相关性逐条尝试加入完整原文，单条超限时跳过该条并继续检查后续独立短证据，绝不截断单条原文；全部放不下时记为 `budget_skipped` 且零注入。
2. **局势浓缩摘要默认关闭（`retrieval.enableSummary = false`）**：
   - 新安装及缺少该字段的升级配置默认关闭浓缩摘要；已显式保存布尔值的配置按用户设置生效。
   - 关闭时内置系统提示词仅请求 `{"top_ids": [...]}`，并在本地忽略多余摘要与旧缓存摘要；自定义系统提示词原样保留。
   - 开启时摘要仅使用保留完整原文后的剩余预算，绝不挤出原文；若无保留原文或存在因预算被裁剪的证据导致摘要依据无法核实，均不单独注入摘要。
3. **默认 `cache_first` 注入与实验性 `native_trigger` 模式**：
   - 默认保留 `cache_first`、`IN_CHAT`、深度 `1`、`scan = false` 注入，最大限度保护主模型前缀缓存。
   - 实验性 `native_trigger` 模式严格使用宿主枚举 `types.NONE (-1)` 与 `scan = true` 提交去重触发词，不直接拼入聊天正文；仅对已确认参与当前宿主原生绑定（全局、角色主书/附加书、聊天、人设）、具备无冲突普通非正则关键词且未超过上限（最多 **8 个触发词 / 160 Unicode 码点**，绝不截断关键词）的世界书词条生效。
   - 未绑定、无法确认、含正则/次级选择/概率条件、存在同词冲突、超出上限、宿主不支持 `NONE (-1)` 以及外挂 Markdown 文档，均自动回退至预算内 `cache_first` 原文直注。调试面板明确区分“已提交触发词（宿主激活未确认）”，不依赖聊天回显并在可归属结束/停止/切聊/禁用时双键清理。
4. **文档双键作用域隔离、存量安全核验与升级重绑规则**：
   - 已确认账号内的独立 Markdown/TXT 文档支持 `character`（当前角色）、`chat`（当前聊天，同时绑定 `charScopeKey` 与 `chatScopeKey` 双键）与 `global`（全局）三种作用域；账号身份无法确认时保守暂停私有文档检索，绝不自动认领公共回退账号。
   - **升级与重绑行为**：仅明确来自旧版（`schemaVersion < 6`）且不含作用域字段的普通文档迁移为 `global` 并启用；`schemaVersion >= 6` 中缺失必填字段、作用域非法或启用值非布尔型的记录，以及缺少 `charScopeKey` 的旧聊天记录，均保留在列表但强制停用并标记为**待重绑（`needsRebind`）**。普通保存、编辑、快捷启用或页面重载均不会自动认领，需在「查看 / 编辑」面板中显式选择作用域并保存完成重绑。
   - 导入、编辑及存量文档首次读取/版本变更时均复用统一凭证与二进制校验（校验完整原文及分块一致性或全部分块与重建文本）；疑似服务账号 JSON 或 PEM 私钥仅保留本地隔离处置，绝不进入目录、全文、缓存、调试面板或主提示词。
5. **同源显式主通道、全链路路由复核与依赖级世界书失效**：
   - 「跟随酒馆主 API（同源显式主通道）」仅在主 API 为聊天补全模式时，通过 `POST /api/backends/chat-completions/generate` 透传纯检索消息体并附带独立 `AbortSignal`，绝不读取主 API 密钥或混入聊天历史与附件正文。
   - 任务开始固定主备 `follow_main` 脱敏路由签名（涵盖 `mainApi`、来源、模型、Vertex 区域/认证、自定义地址与反代路由），在首次发送、每次退避重试、切备用、缓存复用与提交前重新读取最新宿主复核，路由变更即撤销旧任务；独立渠道不受无关主模型设置变动影响。
   - `WORLDINFO_UPDATED` 按真实候选书依赖（读取中、已读未命中、缓存复用及待消费期间）精确失效，明确无关世界书更新不中断当前检索、不清提示、不误清相关缓存。
   - 异步文件导入（Markdown 文档与 Vertex AI 服务账号 JSON）在选文件时捕获账号、角色、聊天、作用域/保存模式与操作序号，在读取后、写入前与登记前逐层复核，切聊、换号、切模式或清除后旧任务立即失效并安全清理孤立记录。
6. **按渠道独立记忆、低频故障转移与严格脱敏诊断**：
   - 内置主流渠道预设与 Vertex AI Service Account（支持「仅本次会话有效」纯内存模式），切换渠道保留独立状态；自定义渠道跨域名修改自动清空当前密钥。
   - 故障转移支持多备用渠道排序、最小切换间隔 `1500ms`、失败冷却 `5 分钟` 与单轮最多顺延 `2` 个备用渠道。
   - 调试面板与连接测试仅展示结构化错误码、HTTP 状态码、耗时、白名单归一化 `finishReason` 与命中标题，严禁记录或展示密钥、私钥、聊天正文或未受信任的模型原始文本。

---

## 安装与更新方式

### 1. 手机端与桌面端 TauriTavern（GitHub 链接一键安装 / 更新）
1. 打开 TauriTavern 顶部 **扩展（Extensions）** 抽屉 → 点击 **安装扩展（Install extension）**。
2. 粘贴本仓库的公开 HTTPS 地址：
   ```text
   https://github.com/qinlycd-prog/ST-SmartRetriever.git
   ```
3. 已安装旧版的用户在 **扩展 → 管理扩展（Manage extensions）** 更新并重载页面即可升级至 v1.6.1；若存在缺角色键的旧聊天文档，请在文档列表中打开「查看 / 编辑」显式选择目标作用域完成重绑。

### 2. 桌面便携版本地手动放置
- **TauriTavern 便携版 / 标准 SillyTavern**：`data/default-user/extensions/ST-SmartRetriever/`
- **TauriTavern Windows 安装包默认目录**：`%APPDATA%\com.tauritavern.client\data\default-user\extensions\ST-SmartRetriever\`

---

## 脱敏调试状态码说明

| 状态 / 原因码 | 含义说明 |
| :--- | :--- |
| `ok / retrieved_and_injected` | 检索与本地校验通过，已按预算拼装并写入宿主提示键 |
| `cache_hit / reused_same_turn_cache` | 同轮 Swipe / Regenerate 命中检索缓存（含仅切换注入模式场景），0 网络请求完成本地重拼 |
| `empty / no_relevant_entries` | 辅助模型判定本轮无需额外设定（或无候选词条），不注入任何空标签 |
| `empty / account_unconfirmed_docs_paused` | 当前宿主账号归属无法确认，已保守暂停私有外挂文档检索 |
| `empty / docs_quarantined` | 存量文档未通过凭证/安全核验，已在本地隔离且未外发或注入 |
| `skipped / tool_continuation` | 当前为工具续轮，0 请求、0 注入，直接放行 |
| `skipped / source_unavailable` | 已启用且归属本轮的世界书或持久化文档读取失败或版本不符，已整轮安全跳过 |
| `aux_over_budget` | 本地估算的辅助模型输入超出“辅助上下文上限 - 辅助输出预留”，跳过请求 |
| `budget_skipped` | 主模型注入 Token 上限不足以容纳任何一条完整命中词条，放弃注入 |
| `timeout / deadline_exceeded` | 达到总等待上限（默认 20000ms），已中止辅助请求并按时放行主模型生成 |
| `error / all_channels_in_cooldown` | 主渠道及已配置备用渠道均处于 5 分钟冷却期，0 tok 优雅降级放行（可一键重置冷却） |
| `error / host_prompt_write_failed` | 宿主 `setExtensionPrompt` 写入失败，已尝试双键回滚清理且不宣称成功 |
| `error / http_503`、`http_429`、`empty_response`、`invalid_json` | 辅助接口在重试/故障转移后仍失败，已静默降级放行主生成，可在调试面板查看脱敏诊断信息 |
