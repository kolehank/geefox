# 上游同步比对分析报告（gee-fox/geefox → DsCrawler fork）

> 分析日期：2026-12 ｜ 合并点：`9129504`（本地 merge `4aa2d2b` 时的上游 tip）｜ 上游当前：`b77b9b7`（tag `v0.0.6` / `v0.0.7`）

## 0. 结论先行

**上游自我们的合并点之后发布了 v0.0.6 和 v0.0.7 两个版本，共 8 个提交、约 +15000 行，核心价值集中在三块：Agent 可靠性大重构、计划任务失败通知、桌面健康上报修复。值得同步，且有明确的既存先例（`4aa2d2b` 合并 + `5a1c926` 品牌清扫）。**

- **低风险高价值**：Agent 上下文管理/韧性恢复、多模态视觉检测、运行打断/排队、桌面健康上报修复、扩展目录持久化与 macOS 选择修复 —— 这些纯功能，冲突面是品牌字符串，机械可重做。
- **需要产品决策**：v0.0.7 的头号功能「模板社区 / GitHub 投稿」深度硬编码上游 GitHub 组织与 OAuth（`gee-fox/geefox-templates`），与白标方向直接冲突，不能无脑同步。
- **明确不同步**：`docs/releases/*`、版本号、自更新 URL、许可证/社区脚手架（我们已主动移除）。

## 1. 现状对照

| 项 | 本地（DsCrawler） | 上游（gee-fox） |
|---|---|---|
| 当前基线 | `5a1c926`，包版本 `0.0.5` | `b77b9b7`，包版本 `0.0.7` |
| 自合并点后的提交 | 10 个（白标/品牌/营销为主） | 8 个（2 个 release） |
| 领先/落后 | 落后 8 个提交 | 落后 10 个提交 |

上游 8 个提交：

```
e102e9b  Optimize Agent UX: interrupt/queue send, stop-submit fix, multimodal vision detection
4454513  Release v0.0.6          （agent/actuator 大重构 + 运行控制）
a276ce7  Add template community, GitHub sharing and template setup
b2340bc  Add scheduled failure notifications, Agent output controls and persistent extension folders
675c617  准备 v0.0.7 release notes + 桌面版本号
fdba83d  Fix desktop health reporting and keep update checks responsive
3e78c1f  文档 v0.0.7
b77b9b7  Clarify macOS extension folder selection
```

按顶层目录统计上游 8 提交改动：`geefox-desktop` 73 文件、`geefox-orchestrator` 16、`geefox-actuator` 13、`geefox-agent` 8、`docs` 2、`protocol` 1、`.github` 1。浏览器扩展（`geefox-extension`）与 `website` **没有改动**。

## 2. 上游改动逐主题盘点（含价值与风险）

### 2.1 Agent 可靠性大重构 —— v0.0.6 核心（`e102e9b` + `4454513`）

- **上下文管理从零重写**：新增 `geefox-agent/src/geefox_agent/context_manager.py`（+1515 行），`agent.py` 大改（约 764 行变动）、`toolkit.py` +192。配套 `tests/test_agent_resilience.py`（+990 行）——长任务韧性、模型服务中断恢复。
- **多模态视觉检测**：新增 `vision_probe.py`（+196 行）——连通性测试时探测模型是否支持图像输入，不支持则自动关闭截图分析。
- **运行打断/排队发送**：`useAgentChatStore.ts` +276、`AgentCopilotPanel.tsx` +361、`DesktopSettingsView.tsx` +69——停止后状态残留修复、新消息可排队/打断。
- **Actuator 运行控制**：`server/sessions.py` +195、`server/app.py` +163、`tests/test_active_run_control.py` +292——对执行中运行的控制能力。

**价值：高。** 这是 v0.0.6 的实质内容，直接关系 Agent 长任务可用性，不涉及品牌。
**风险：低-中。** 改动面大（尤其 `agent.py`），需要完整回归 agent 测试；我们本地对 agent 的改动仅有系统提示词/服务名等品牌字符串（如 `agent.py:345-347` 的「DsCrawler 扩展」提示词），合并后需重新应用。

### 2.2 计划任务失败通知（`b2340bc`）

- 新增 `geefox-desktop/backend/failure_notifications.py`（+80）与前端 `ScheduleNotificationProfiles.tsx`（+246）、`ScheduleEditorModal.tsx` +44——计划任务失败时向指定群聊/邮箱告警。
- 配套：`store.py` +138（数据中心区分手动/计划/Agent 发起）、`task_queue.py`、`scheduler.py` 微调、i18n `proxySchedule.ts` +60。

**价值：高**（运维向刚需）。**风险：低**；需确认我们目标的使用场景中告警渠道是否适用。

### 2.3 扩展目录持久化 + macOS 修复（`b2340bc` + `b77b9b7`）

- 新增 `extension_install.py`（+83）、`extension_bridge.py` +59——扩展目录持久化，升级时自动同步，固定安装路径：
  - macOS：`~/Library/Application Support/GeeFox/Browser Extension`
  - Linux：`~/.local/share/geefox/browser-extension`（支持 `XDG_DATA_HOME`）
- `b77b9b7` 修复目录选择框指引（`DesktopViews.tsx`、i18n）。

**价值：高**（真实 bug 修复）。**风险：中**——**路径硬编码 `GeeFox`**，必须改名为 DsCrawler 目录，否则升级/换目录逻辑与白标不一致；注意持久化路径的读写是双端（Electron 侧 + 后端 Python 侧）都要统一。

### 2.4 桌面健康上报 + 更新检查响应性修复（`fdba83d`）

- 新增 `geefox-desktop/src/serviceHealth.ts`（+35）、`main.mjs` +61（`/api/agent/health`、`/api/actuator/health` 聚合）、`DesktopApp.tsx` 重构、`boot.ts` 修复；`updater.py` +64（避免启动重复检查、下载/校验进度单飞、安装前核对运行任务）。
- 配套测试：`test_service_health.mjs`、`test_updater.py`。

**价值：高**（状态显示与更新链路稳定性的真实修复）。
**风险：中**——`updater.py` 是我们的白标改造面（已改为环境变量门控 `DSCRAWLER_UPDATE_MANIFEST_URL`，见我们 `updater.py:20-22`；上游此处硬编码 `github.com/gee-fox/geefox`）。**合并逻辑修复，保留我们的环境变量门控**，不取上游硬编码 URL。

### 2.5 模板社区 + GitHub 投稿（`a276ce7`，v0.0.7 头号功能）

- 全新功能：`template-github.mjs`（+960，GitHub OAuth 授权/创建 PR）、`template-intake.mjs`（+165）、`template-package.mjs`（+171）、`template-update.mjs`（+132）、`template-history.mjs`（+350）、`template-bindings.*`；前端设置面板 + 流程卡片「分享为模板」入口；协议 `gflow.v1.schema.json` +15；测试约 +1500 行。
- 功能内容：从社区目录（搜索/分类/分页/排序）浏览模板 → 一键「使用模板」建本地流程；把自己的流程投稿到上游模板仓库（GitHub OAuth、PR 审核上架）。

**价值：中-高**（社区生态功能，但依赖外部运营）。
**风险：高（品牌）**——硬编码全部上游资产：

```
template-github.mjs:8-9  OWNER="gee-fox"; REPOSITORY="geefox-templates"
template-github.mjs:38   "User-Agent": "GeeFox Desktop"
template-intake.mjs:3-5  /repos/gee-fox/geefox-templates + WEB URL
template-intake.mjs:48   protocol: "geefox-template-submission-v1"（提交指纹，存量数据校验用）
template-update.mjs:4-5  /repos + https://gee-fox.github.io/geefox-templates/index.json
.github/workflows        OAuth Client ID/Secret 走 vars/secrets（GEEFOX_GITHUB_OAUTH_CLIENT_ID）
```

**决策点**：DsCrawler 的模板社区指向哪里？三个选项：
1. **先不上**：合并代码但默认隐藏「分享为模板 / 模板社区」入口（改动小，日后可开）。
2. **接入上游社区**：用户投稿会以 GeeFox 名义发布到上游仓库，白标产品 UI 里出现 GeeFox 品牌，一般不可接受。
3. **自建同构社区**：fork `gee-fox/geefox-templates` 思路，自建模板仓库 + 自己的 GitHub OAuth App（`template-*` 的 URL/OWNER 抽成配置或环境变量）。投入最大但方向最正。

### 2.6 纯文档/版本（`675c617`、`3e78c1f`、`4454513` 的 docs 部分）

`docs/releases/v0.0.6.md`、`v0.0.7.md` + 桌面包版本号 + `updatePreferences.ts` 版本。**不同步**（品牌文案是我们的，release notes 我们自写，版本号语义独立）。

## 3. 冲突面分析（合并时的摩擦点）

自合并点起两边都改过的文件共 **54 个**，构成：

- **我们本地改动 = 纯品牌字符串替换**（已验证抽查）：服务名 `geefox-desktop→dscrawler-desktop`（agent.py:208）、定制协议 `geefox://→dscrawler://`（main.mjs）、IPC 通道名、`application/geefox-node→dscrawler-node` MIME（FlowCanvas.tsx）、CSS 类名 `geefox-flow-node→dscrawler-flow-node`、AppUserModelId、artifact/工作流名、Agent 系统提示词里的「GeeFox 扩展」文案、API title 等。**没有结构性改动。**
- **两边同改、需要人工合并的**：`main.mjs`（协议/IPC vs 健康端点）、`updater.py`（访问控制 vs 逻辑重构）、`package.json`、`updatePreferences.ts`、`i18n` 若干语言包、`electron-builder.yml`/`after-pack.mjs`（制品名 vs 上游改动）、`.github/workflows/build-desktop.yml`（名称 vs OAuth 环境变量）。
- **i18n**：上游新增了 `settings.ts`/`agentDebugger.ts`/`nodeManager.ts`/`dataCenter.ts`/`proxySchedule.ts` 等条目。合并后**新文案要过一遍品牌检测**（不能出现 GeeFox 字样）。

结论：**冲突可以自动化解决八成**，剩余为品牌再应用，模式与 `4aa2d2b`+`5a1c926` 完全一致（我们已有一次成功先例，且 `cb36344` 就是"协议改名后清扫遗留 geefox 字面量"的专项提交）。

## 4. 同步建议

### 优先级

| 优先级 | 内容 | 依据 |
|---|---|---|
| **P0 先合** | 2.1 Agent 重构 + 运行打断/排队；2.3 扩展目录修复；2.4 健康上报（updater 逻辑保留门控） | 纯功能、质量/稳定性收益最大 |
| **P1 合但要审** | 2.2 计划任务失败通知；Agent 输出控制；orchestrator SSE/流式优化 | 功能完整，注意新 i18n 品牌 |
| **P2 决策后合** | 2.5 模板社区 | 品牌决策悬而未决，先隐藏入口再合 |
| **不合** | `docs/releases/*`、上游版本号、更新 URL 硬编码、许可证/社区脚手架 | 白标自主 |

### 合并策略（推荐）

- **整体一次合并 + 品牌清扫**：`git merge --no-commit upstream/main` → 重新应用：`dscrawler://` 协议与 IPC、`updater.py` 环境变量门控、扩展目录名（macOS `Application Support/DsCrawler/...`、Linux `~/.local/share/dscrawler/...`）、`package.json` 名称/版本、artifact 名、全部新 i18n 文案品牌化 → 模板社区入口默认隐藏 → 提交。
  - 理由：54 个重叠文件里绝大多数 git 可自动三方合并（两边改的行不同）；结构上我们的品牌改动与上游功能改动交错在同一文件时，一次统一清扫比 8 次 cherry-pick 各自清扫更省力；已验证该模式可复现。
- **若想更保守**：按主题分批 cherry-pick `e102e9b` → `4454513` → `b2340bc` → `fdba83d` → `b77b9b7` → 最后 `a276ce7`（模板社区），每批过一遍测试。控制力更强，工作量更大。
- 无论哪种：**注意本地已有 upstream 的 tag `v0.0.6`/`v0.0.7`，不要误推**；我们自己的 release tag 是 `v0.0.5`（与上游 `v0.0.5` 同名不同指向，历史上已存在，注意辨别）。

### 合并后必跑验证（未在本次分析中执行）

- `geefox-agent`：pytest 全量（重点 `test_agent_resilience.py`、`test_agent_intelligence_p0_p1.py`）
- `geefox-actuator`：pytest 全量（重点 `test_active_run_control.py`、`test_node_manager_and_extensions.py`）
- `geefox-desktop`：pytest backend + `node --test geefox-desktop/tests/test_template_*.mjs` 等
- `geefox-orchestrator`：tsc / lint，i18n 完整性
- 全仓库扫一遍残留 `geefox`/`GeeFox` 字面量（品牌清扫验证，参考 `cb36344` 的做法）

## 5. 风险与边界（常被误解的点）

1. **模板社区不是"直接翻译一下就能用"**：投稿协议标记 `geefox-template-submission-v1`、目录 `index.json` 的 URL 都指向上游资产；即使改文案，协议指纹与仓库归属也得一起改或弃用。
2. **扩展目录持久化在 macOS/Linux 上写死 GeeFox 路径**，升级时 electron 与 Python 后端双端都要同步改名，否则升级同步逻辑可能把数据写到两个位置。
3. **上游 v0.0.6/v0.0.7 只动 desktop/orchestrator/actuator/agent**，`geefox-extension`（我们在 aee03be 合并的浏览器扩展运行时）和 `website` 零改动——这两块不需要同步，也不存在冲突。
4. **测试量很大**：上游 8 提交带了约 3500 行新测试。同步后测试基线会明显变厚，这是好事也是负担——CI 时间会涨。
5. 我们本地 `RESEARCH.md`、营销材料、screenshots 等专有内容不受上游任何影响，无需处理。

## 6. 同步执行记录（2026-12，P0+P1 已完成）

**已合入 5 个提交**（跳过 `675c617`/`3e78c1f` 版本号与文档、`a276ce7` 模板社区待 P2）：

| 提交 | 内容 | 本地 commit |
|---|---|---|
| `e102e9b` | Agent 打断/排队/多模态检测 | `7348d13` |
| `4454513` | v0.0.6 工程核心（context_manager、韧性、运行控制、流式 UX；跳过 docs/版本号） | `49d140f` |
| `b2340bc` | 失败通知、输出控制、扩展目录持久化 | `d3e2e6b` |
| `fdba83d` | 桌面健康上报、更新检查响应性（updater 保留 env 门控） | `4841919` |
| `b77b9b7` | macOS/Linux 扩展目录选择修复 | `f8cf6dc` |

**品牌再应用（本次执行）**：`/desktop/ready` 挑战头与 proof 命名空间改 `dscrawler-*`；扩展目录 macOS `Application Support/DsCrawler/…`、Linux `~/.local/share/dscrawler/…`（含安装标记 `.dscrawler-managed`）；失败通知默认标题「DsCrawler 计划任务失败/任务失败测试」；移除桌面头部 GeeFox GitHub 链接；`X-Geefox-Agent-Challenge` → `X-Dscrawler-…`；保留与扩展端配对的协议键（`geefox-extension-wake`、`chrome-extension://geefoxextension`、`logoKey: geefox`、`x-geefox-fail-if-busy`）；附带把上游新增测试里的品牌断言/路径/环境变量名改齐（`test_updater` 下载 URL 换成白名单内的 `objects.githubusercontent.com`）。

**验证结果（合并后全量）**：
- `geefox-agent`：41 通过 ✓
- `geefox-actuator`：83 通过，2 失败（`test_cloak_extension_phase2`、`test_io_file_io_database_and_system_shell`——基线 5a1c926 即存在的预存问题，与本次无关）
- `geefox-desktop`：86 通过，2 失败（`test_initial_default_runtime_priority`、`test_agent_adaptation_for_extension_bridge`——同为基线预存）
- `geefox-orchestrator`：tsc --noEmit 干净 ✓
- i18n en/zh 键位对齐（touched 8 个语言包）✓；全仓 src/backend 无用户可见 GeeFox 残留 ✓

**待办（P2）**：模板社区 `a276ce7`——按选择「先不上」，后续合入代码时默认隐藏「分享为模板/模板社区」入口；合入时注意 `gflow.v1.schema.json` 的 +15 与 `template-*` 全系文件全部硬编码 `gee-fox/geefox-templates` 与 OAuth。

## 7. 复查结论（2026-12，P0+P1 完成后的独立审计）

### 同步完整性 ✓

- **逐提交文件覆盖**：`e102e9b` 13/13、`b2340bc` 35/35、`fdba83d` 18/18、`b77b9b7` 3/3 全量落库；`4454513` 16/20，缺失 4 个全部为刻意跳过（`docs/releases/v0.0.6.md`、`updater.py`/`package.json`/`updatePreferences.ts` 版本号）。
- **逐字节一致验证**：用「上游无模板参考树」（4454513 + b2340bc + fdba83d + b77b9b7，经 `git apply` 重建）与 HEAD 逐文件对比，以下文件 **0 差异**：`context_manager.py`、`vision_probe.py`、`server/sessions.py`、`engine/sse.ts`、`WorkflowRunControls.tsx`、`test_agent_resilience.py`、`test_active_run_control.py` 等。
- **残留差异全部归因**：`git diff HEAD b77b9b7` 的每一处差异均属于三类之一——① a276ce7 模板内容（FlowCanvas/NodeInspector/DesktopApp 分享入口/`template-*.mjs`/desktop.css 629 行模板样式/en-US app.ts 模板文案/preload templateSharing/electron-builder template 文件清单等，按「先不上」选择正确缺席）；② 品牌化；③ 刻意偏差（`UPDATER_ENABLED` 门控、GitHub 链接移除、updater env 门控与错误文案、docs/版本号跳过）。**未发现功能内容丢失。**
- 注意甄别陷阱：`git diff 4454513 b2340bc` 是累积 diff（含 a276ce7），曾使 `allow_default_profile`/`allow_default_target` 看起来像 b2340bc 内容——经 `git diff a276ce7 b2340bc` 核实它们实为 a276ce7 引入，P2 再合。

### 白标一致性环保 ✓（发现 1 处遗留缺陷：本次已修）

- **已修复**：`geefox-desktop/backend/runtime_providers.py` 的 `_CLEAN_ENV_PREFIXES` 仍是上游的 `GEEFOX_`（我们的品牌清扫只改了相邻 docstring），导致 `DSCRAWLER_*` 变量（含 `DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN`）随 `_clean_user_browser_env()` 泄漏进用户浏览器子进程环境——已改为 `("ELECTRON_", "GEEFOX_", "DSCRAWLER_", "UV_")`（commit：见 git log）。
- 健康端点/挑战头/proof 命名空间/环境变量名全部 `dscrawler-*`；协议 `dscrawler://`、IPC `dscrawler:*`、AppUserModelId `com.dscrawler.desktop`、productName/artifact `DsCrawler*` 一致；i18n en/zh 键位对齐；src/backend 无用户可见 `GeeFox` 残留（全仓 grep 验证）。
- **已知边界（非本次引入，未改）**：`geefox-extension/` 浏览器扩展本体仍是 GeeFox 品牌（manifest 名、`chrome-extension://geefoxextension` origin、`logoKey`），与桌面端「DsCrawler 扩展」文案并存——依赖配对协议键，属独立工作流，需单独决策是否改名；`template-*`（P2）未合入故无影响。
- version 保持 0.0.5（白标自管）；updater 的 `GITHUB_UNREACHABLE_ERROR` 文案为无 Github 字样的白标版；`electron-builder.yml` copyright 行被移除（白标不署上游作者）。

### 测试基线

agent 41 通过；actuator 83 通过（2 预存失败：CloakBrowser 环境类）；desktop pytest 86 通过 + node --test `test_service_health.mjs` 3 通过（2 预存失败：runtime priority / extension bridge 适配，在 5a1c926 基线即存在）；orchestrator `tsc --noEmit` 干净。全仓无冲突标记。

### 预存失败修复（commit `c66e1c0`，2026-12）

4 个基线失败全部修掉，**三个套件现全绿**：

| 失败测试 | 根因 | 修复 |
|---|---|---|
| `test_cloak_profile_scope_container_isolation_artifacts_and_unlock` | **真实产品 bug**：macOS APFS 大小写不敏感，`_find_profile_dir` 先查「直接路径」（保留查询大小写），锁注册成 `ScopedMerchant` 而档案目录是 slug 小写 `scopedmerchant`，`is_profile_locked` 路径比较失败。Linux CI 区分大小写故不触发 | `_find_profile_dir` 改为 slug 规范化路径优先再查直接路径（`profile_vault.py`），跨平台均取规范大小写 |
| `test_io_file_io_database_and_system_shell` | 环境：以 `.venv/bin/python -m pytest` 运行未激活 venv 时，`py_exe = basename(sys.executable)`（如 `python`）不在 PATH，shell 节点 `shutil.which` 失败 | 测试内把 `sys.executable` 所在目录补入 `PATH`（模拟真实终端行为） |
| `test_initial_default_runtime_priority`（CloakBrowser 缓存探测段） | 测试按 Windows 布局写死 `chrome.exe`，macOS 检测器只找 `chrome/chromium/Chromium.app/...`，缓存无匹配后回落到真实安装；且首次修复误用 `mkdir(parents=True)` 把末级建成目录导致 `is_file` 为 False | 测试改为按平台选可执行文件名（darwin 用 `Chromium.app/Contents/MacOS/Chromium`），并先建版本目录再建父目录再 `touch` |
| `test_agent_adaptation_for_extension_bridge` | 白标遗留：测试 mock 的桌面健康响应仍是 `service: "geefox-desktop"`，与我们的 `dscrawler-desktop` 不匹配 | mock 改为 `dscrawler-desktop`；顺带把 `test_clean_user_browser_env` 扩展断言 `DSCRAWLER_*` 也被剥离 |

验证：actuator 85 通过、desktop 88 通过 + node 3 通过、agent 41 通过，零失败。

### P2 模板社区已合入（commit `a276ce7` 同步，2026-12，另见 COMMUNITY-PLAN.md）

- **合入**：`a276ce7`（模板社区 + GitHub 投稿 + 模板设置）全量落库（59 文件、+6885/-461），含 actuator 的 `allow_default_profile`/`allow_default_target`/compiler 校验、orchestrator 的协议配套（`gflow.v1.schema.json` +15、`workflowDrafts`/`diagnostics`）、`protocol/types.ts`、以及 desktop 全链路（`template-*.mjs` + `ShareTemplateModal`/`MyTemplateSharesModal`/`TemplateCommunityView` 等），并同步了 8 个新测试文件。
- **参数化（按方案 A：kolehank 组织）**：OWNER/REPOSITORY/API/WEB/RAW/PAGES-INDEX 全部 `kolehank/dscrawler-templates`；Pages 索引指向 `https://kolehank.github.io/dscrawler-templates/index.json`；User-Agent `DsCrawler Desktop`；Issue 标题前缀 `DsCrawler template submission:/update:`；review 分支前缀 `dscrawler-review-`；`minimumGeeFoxVersion → minimumDsCrawlerVersion`；桥接 `window.dsCrawlerDesktop`；IPC 通道换 `dscrawler:template-*`；OAuth 环境变量 `DSCRAWLER_GITHUB_OAUTH_CLIENT_ID/SECRET`（main.mjs/after-pack/build-desktop.yml 同步）。**协议 marker 保留** `geefox-template-submission/update/result/retry-v1`（可兼容导入旧模板）。
- **默认隐藏**：`TEMPLATE_COMMUNITY_ENABLED = false`（`templateCommunity.ts`），导航「模板社区」、设置启动菜单、编排页「分享」按钮、流程卡片「分享为模板」全部条件渲染；`TemplateSetupPanel` 保留（模板使用时的本地配置向导，非社区入口）。社区就绪后把开关置 true 即可（`kolehank/dscrawler-templates` 仓库 + GitHub OAuth App 尚未创建）。
- **顺手修复上游竞态**：`template-github.mjs` 的 OAuth 回环拆除（`server.close()` + `Connection: close`）会被 Node 18.2+ 立即关闭空闲连接，导致大回显体（白标后 icon.png 272KB > 上游 180KB）读取中断（Invalid EOF）；改为成功路径延迟 250ms 拆除、取消路径立即拆除，PKCE/取消两测试同时稳定。
- **验证**：模板 node 测试 58/58 通过；desktop pytest 88 通过；actuator 94 通过（+9 `test_template_setup.py`）；agent 41 通过；desktop/orchestrator tsc 干净；无冲突标记、无用户可见 GeeFox 残留。
