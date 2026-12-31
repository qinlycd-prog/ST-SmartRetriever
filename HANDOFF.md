# ST-SmartRetriever 交接备忘（Handoff）

## 1. 当前断点
- **当前分支**：`main`
- **最新提交**：`d4dfef5`（版本：`2.0.0-beta.1`），已推送至 `origin/main`
- **当前状态**：`Batch 2`（双频自动记忆、实时状态表与多跳回退）**离线开发与全量回归已全部通过**，处于 **「离线完成，实机待验」** 状态。

## 2. 本轮新增与修改文件
- **新增模块**：`modules/liveStateManager.js`（5 区块高频状态表、20 楼环形快照、多跳求值与 0-AI 回退、单张锚点卡序列化与恢复）
- **核心逻辑修改**：`modules/config.js`、`modules/parser.js`、`modules/memoryEntities.js`、`modules/memoryManager.js`、`modules/dataSources.js`、`modules/flowController.js`、`modules/promptBuilder.js`、`modules/strategies/baseStrategy.js`、`modules/strategies/fullContextA.js`
- **UI 与版本**：`index.js`、`settings.html`、`style.css`、`manifest.json`、`README.md`

## 3. 已知状态与注意事项
1. **离线门禁全绿**：`V56–V65`（Batch 2）、`V51–V55`（工作台 UI）、`V42–V50`（Batch 1B）、`V32–V41/V42A–C`（Batch 1A）、`v1.7.1`、`v1.6.5` 与 `v1.6.1` 兼容套件在版本升级后全量复跑均 100% PASS；全仓 0 `console.*`、0 `generateQuietPrompt`。
2. **默认开关保守**：`liveStateTriggerMode` 与 `autoMemoryTriggerMode` 默认均为 `'off'`，`enableFactionCards` 默认为 `false`（用户需在工作台「前尘·记忆 -> 实时状态 & 自动」手动开启）。
3. **测试隔离纪律**：所有测试脚本与 Playwright 夹具均保存在工作区外的临时 `scratch/` 目录，**切勿向插件仓库提交任何测试脚本或 Mock 文件**。

## 4. 下一位开发者的首个切入点
1. **若先做实机验收**：按 `TASKS.md` §2.7 在手机端 Android TauriTavern 验证高频更新、Swipe 0-AI 回退、停用不复活与锚点卡恢复。
2. **若直接启动 Batch 3（`2.0.0` 局势档案面板）**：
   - 直接订阅 `modules/liveStateManager.js` 的 `subscribeLiveState` 并调用 `loadLiveStateForSpace` / `setLiveStateFactDisabled` / `updateLiveStateOverrideManual`；
   - 在 `index.js` 与 `style.css` 中挂载独立顶层（`document.body`）或主题自适应侧滑/抽屉状态栏，复用 `--SmartTheme*` CSS 变量与 `100dvh` 安全区样式，确保 `360×800` 零横向溢出。
