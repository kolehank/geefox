# DsCrawler 调研报告

> 调研日期：2026-12-04 ｜ 代码版本：`2f0f1b0`（tag v0.0.4 + 1 个修复提交）｜ 档位：完成度评估 + 运行环境专项（云端依赖核验）

## 1. 一句话结论

**DsCrawler 是一个完全本地独立运行的桌面爬虫工作台，没有任何"DsCrawler 官方云端后台"——流程编排、浏览器执行、定时调度、数据存储全部跑在本机；唯一的可选外部依赖是 AI 助手要你自己配一个大模型 API（OpenAI 兼容，可指向本地 Ollama），另外更新检查与 CloakBrowser 指纹浏览器首次下载走 GitHub。** 代码完成度较高（约 5.7 万行、33 个测试文件、6 平台 CI 出包），已发布 v0.0.1→v0.0.4 四个版本，处于早期但可用的阶段。

## 2. 项目画像

- **定位**：无代码/低代码的可视化网页采集工作台——画布拖拽编排流程、AI 自然语言生成流程、真机浏览器执行、定时调度、数据入库与去重、代理池管理，打包成一个跨平台桌面 App（Linux/macOS/Windows，x64 + arm64）。
- **核心特色**（与同类爬虫工具/框架的差异点）：
  1. **Agent 时代的工作台**：内置 DsCrawler RuleAgent（OpenAI 兼容 ReAct 循环），用自然语言描述采集需求后自动"侦察页面 → 拼装节点图 → 真机试跑 → 质量验收 → 生成定时方案卡片"，不只是脚本生成器。
  2. **真机执行 + 反检测**：用 Playwright 驱动真实本机 Chrome/Edge/CloakBrowser（源码级修补的指纹浏览器），支持 CDP 接管已登录会话、指纹注入、代理出口 IP/GeoIP 注入。
  3. **全链路可回放**：每次任务保留工作流快照、逐节点耗时、输入输出 JSON 和截图，双主题回放复盘。
  4. **本地优先的企业级周边**：任务调度器（Cron/间隔/窗口 + 休眠漏触发补跑）、去重缓存（SQLite/Redis）、外部投递（Webhook/HTTP/Kafka/PostgreSQL/MySQL）、复合节点打包 `.gfn` 跨机分享。
- **形态与技术栈**：桌面应用（Electron + React + flowgram.ai 自由画布 + Vite）内嵌 Python 3.13 运行时与三个本地 FastAPI sidecar（actuator 执行引擎 / agent AI 助手 / desktop 后端），Playwright 做浏览器自动化，SQLite 本地存储。Monorepo 结构：`geefox-desktop`（壳+后端）、`geefox-orchestrator`（画布 UI）、`geefox-actuator`（执行引擎/节点库）、`geefox-agent`（AI 助手）、`protocol`（JSON Schema）、`website`（文档站）。
- **怎么用**：GitHub Releases 下对应平台安装包（`.exe`/`.dmg`/`.deb`/`.AppImage`），装完直接启动——安装包内置 Python 运行时，无需装 Python。源码跑：`pnpm install && pnpm dev:web` + `.venv/bin/python -m ...`（见各子包 pyproject）。
- **活跃度**：本地浅克隆只能看到当前快照；release 节奏是 v0.0.1→v0.0.4 连续出包，最近提交为 "Fix Batch 1 runtime, DB, scheduler, proxy, and UI state bugs"（2026-12-04），说明正在密集修 bug 的阶段。star/issue 数据需在线确认，此处不臆测。

## 3. 架构与关键机制

### 核心数据流走读（一条典型链路：跑一个采集流程）

1. **入口**：用户在画布（`geefox-orchestrator`）编辑/生成流程 → 点"运行" → 前端 POST 到本地 actuator 后端（Electron 拉起 Python sidecar，监听 `127.0.0.1:8785`/`8786`，见 `geefox-desktop/main.mjs:31-42` 与 `geefox-desktop/backend/server.py`）。
2. **执行引擎**：actuator 的 kernel 装载流程快照（`geefox-actuator/src/geefox_actuator/engine/kernel.py`），逐节点执行——导航/点击/输入/滚动/提取/循环容器等节点库（`engine/nodes/*`）。
3. **浏览器驱动**：`browser/provider.py:84-107` 按"Playwright 内置 Chromium → 系统 Chrome/Edge channel → CloakBrowser"的链回退启动；CloakBrowser 首次使用从 GitHub 下载（`geefox-desktop/backend/cloakbrowser_installer.py:20-21`）。
4. **持久化与调度**：desktop 后端的 `store.py`（SQLite）落全部数据；`scheduler.py` 负责 Cron/间隔任务，Window 关闭期间错过的触发点在重启后提示补跑。
5. **出口**：`output.emit` 的结果进数据中心，经 `db_adapter.py` 可投递 PostgreSQL/MySQL，或经 node 库的 Webhook/Kafka 节点外发，去重键联动 Redis/SQLite 缓存。

### 扩展点

- **`.gfn` 复合节点包**：把流程片段打包成带输入/状态/输出的自定义节点，导出跨机导入（`geefox-actuator/src/geefox_actuator/engine/custom_nodes.py`、`node_manager.py`）。
- **节点管理器**：`geefox-actuator/.../node_manager.py` 是节点注册/白名单中枢，`protocol/node-specs.json` 定义节点规格，前后端共享同一套协议（`protocol/gflow.v1.schema.json`、`stream-events.schema.json`）。
- **AI 助手**：`geefox-agent` 暴露 FastAPI SSE 服务，前端经它调用用户配置的任意 OpenAI 兼容模型（`geefox_agent/config.py:15-24` 支持 `GEEFOX_LLM_BASE_URL`/`GEEFOX_LLM_API_KEY`/`GEEFOX_LLM_MODEL` 环境变量与 GUI 配置）。
- **交付目标**：Webhook/HTTP/Kafka/PostgreSQL/MySQL/Redis 连接器按需配置。

### 设计决策与为什么

- **Electron 壳 + 内嵌 Python 运行时**：浏览器自动化生态（Playwright）在 Python 侧最成熟，而 UI 用 Web 技术栈迭代最快；发行包用 `scripts/build-unix-python.mjs` 以 uv 拉取 cpython 3.13 和依赖打进安装包，让用户"免 Python 环境"安装——这是把工程复杂度前移到构建期、换取零门槛分发的典型取舍。
- **所有能力本地 service 化（127.0.0.1 多端口）**：前端只管渲染，actuator/agent/desktop 三个 sidecar 各自独立进程，坏了可单独重启；同时为未来"远程控制/集群化"留了接口面。
- **离线优先的数据一致性**：SQLite 为基座 + Redis 只做去重缓存，调度器把"漏触发"做成显式待补跑状态而不是静默丢失，明显是面向"桌面软件会关机/休眠"的现实设计。

## 4. 完成度核验

### 逐项核验表

| README 声称的能力 | 状态 | 证据 | 说明 |
|---|---|---|---|
| 可视化画布编排（导航/交互/分支/循环） | ✅ 完整 | `geefox-orchestrator/src/engine/`、`geefox-actuator/.../engine/nodes/*` | flowgram 画布 + 40+ 节点规格齐全 |
| AI 自然语言生成流程 | ✅ 完整 | `geefox-agent/src/geefox_agent/agent.py:350-352`、`toolkit.py`、`graph_builder.py` | ReAct 循环 + 侦察/试跑/验收工具链，读代码是真实现 |
| 真机浏览器执行 + 双内核 + CDP 接管 | ✅ 完整 | `actuator/browser/provider.py:84-154`、`runtime_providers.py` | Chromium→Chrome/Edge→CloakBrowser 三级回退 + connect_over_cdp |
| CloakBrowser 指纹引擎（源码级修补） | ✅ 完整（需下载） | `actuator/browser/fingerprint.py`、`cloakbrowser_installer.py:20-21` | 浏览器本体首次从 CloakHQ GitHub Releases 下载，SHA-256 校验 |
| 代理池（HTTP/HTTPS/SOCKS5、测速、地理归属、故障切换） | ✅ 完整 | `actuator/browser/proxy.py:530-575`、desktop 代理管理 | 出口探测走 ipify/checkip/ifconfig + ip-api |
| 定时调度（Cron/间隔/窗口/漏触发补跑） | ✅ 完整 | `geefox-desktop/backend/scheduler.py`、UI 补跑确认条 | 代码与 README 描述一致 |
| 数据中心 + 去重缓存联动 + 外部投递回执 | ✅ 完整 | `store.py`、`db_adapter.py:172-172`、kafka/pika/ai_doc 节点 | MySQL/PG 占位符翻译、投递回执追踪均有实现 |
| `.gfn` 复合节点打包导出 | ✅ 完整 | `engine/custom_nodes.py`、`node_manager.py:682` | 封装/导入/试跑路径齐全 |
| 离线运行核心功能 | ✅ 已核验 | 见 §6 云端依赖逐项审计 | 除 LLM/更新/指纹浏览器下载外全部本地 |
| 桌面包内置 Python 运行时 | ✅ 完整 | `main.mjs:378-422`、`scripts/build-unix-python.mjs` | uv 构建 cpython 3.13 打进 resources |

### 未完成信号扫描

- 源码里**没有** `TODO`/`FIXME`/`stub`/`mock`/`not implemented` 残留（grep 到的 "placeholder" 全是 SQL 占位符变量，属误报）。
- 测试：33 个测试文件（desktop 23 个 + actuator + agent），覆盖 updater、store、调度、代理偏好、数据缓存联动等后端行为；前端基本无单测（快照/回放逻辑靠手工）。
- CI：`.github/workflows/build-desktop.yml` 六大平台矩阵出安装包 + `deploy-website.yml` 文档站，发布链路完整；tag 触发，最近 v0.0.4 已发。
- 近期提交 "Fix Batch 1 runtime, DB, scheduler, proxy, and UI state bugs" 表明 v0.0.4 在集中补运行时/DB/调度/代理/UI 状态类 bug——早期但正在快速稳定化。

### 运行环境核验

| 项 | 核验结果 |
|---|---|
| OS 绑定 | 跨平台：Win/macOS/Linux × x64/arm64，均有 CI 出包与对应安装器 |
| macOS 公证 | ❌ 未公证，README 明示需 `xattr -cr` 或手动信任（`README.md` "系统首次打开提示说明"） |
| Windows 签名 | ❌ 未签名，SmartScreen 需"更多信息→仍要运行" |
| 外部服务依赖 | 全部可选，见 §6 审计表（无一项是"官方强制云端"） |
| 必需密钥 | 仅 AI 助手功能需要 LLM API Key（自配，亦可用本地 Ollama）；不用 AI 助手则零密钥 |
| 安装链路 | 直装包开箱即用；本地自建需 pnpm + uv + Playwright 浏览器，链路完整可走通（本机 `.venv` 已建好） |

## 5. 上手与落地路径

| 方式 | 投入 | 你能得到什么 | 前置条件 |
|---|---|---|---|
| 方式 1：直接装包体验 | 低 | 完整工作台：手动编排流程能抓取、调度、入库。10 分钟可跑通 | 有本机 Chrome/Edge 或能联网下载 CloakBrowser |
| 方式 2：配 AI 助手/投递 | 中 | 自然语言生成流程 + 数据外发 Kafka/PG/MySQL/Webhook/Redis | 一个 OpenAI 兼容 API Key（或本地 Ollama）；目标库连接字符串 |
| 方式 3：fork 二开 | 高 | 在 5.7 万行源码上加自研节点（node_manager 注册 + spec 两处）、换画布品牌、集成自有数据管道 | 熟悉 FastAPI/Playwright/React；注意 **双许可限制（见 §6）** |

## 6. 风险与边界（含云端依赖专项审计）

**用户最关心的"是否依赖云端后台"——答案：不依赖。** 全网端到端 grep（Python/TS/TSX 所有出站请求）结果如下，**没有任何一项连向 DsCrawler 官方自有后端**（geefox.org 只作为产品主页/联系方式出现，`package.json` homepage 字段不会在运行期请求；source 树里也没有遥测 SDK——无 sentry/posthog/mixpanel 等任何痕迹）：

| 出站目标 | 触发条件 | 是否必需 | 证据 |
|---|---|---|---|
| LLM API（默认 `api.openai.com`，可改任意 OpenAI 兼容地址含 Ollama） | 仅用 AI 助手 / AI 文档节点时 | ❌ 可选（手动编排不需要） | `geefox_agent/config.py:15-24`、`agent.py:350-352`、`engine/nodes/ai_doc_nodes.py:365-368` |
| GitHub Releases（CloakHQ/CloakBrowser） | 首次使用 CloakBrowser 时下载指纹浏览器 | ❌ 可选（用系统 Chrome/Edge 则不需要） | `backend/cloakbrowser_installer.py:20-21` |
| ipify / checkip.amazonaws.com / ifconfig.me/ip + ip-api | 测试代理出口 IP/延迟/归属地；CloakBrowser 开启 geoip 注入时 | ❌ 可选（仅代理相关功能） | `actuator/browser/proxy.py:530-575`、`geoip.py:17-20` |
| GitHub 镜像 GeoLite2-City.mmdb | 代理 IP 离线库首次下载 | ❌ 可选 | `geoip.py:14` |
| 采集目标站点本身 | 运行流程时 | 按需（业务所需） | — |
| 用户自配投递目标（Webhook/Kafka/PG/MySQL/Redis/邮件） | 用户显式配置外发时 | ❌ 可选 | `db_adapter.py`、storage 节点 |

**其他易被误解的点：**
- **"内置浏览器"≠零下载**：CloakBrowser 是首次使用时联网下载的；完全离线且没有系统 Chrome 的环境下，自动更新与指纹浏览器都不可用（好在二者都可跳过，流程本身离线照跑）。
- **前端基本无自动化测试**：画布/回放这类高风险 UI 靠手工验证，升级 flowgram.ai 库有回归风险。
- **浅克隆限制**：本次本地只有单提交快照，无法核验 star/issue/历史演进；"活跃度"结论基于 release tag 节奏。

## 7. 值得学习的点

- **发行包内嵌语言运行时（uv cpython + pip 依赖打进 resources）**：把"用户要装 Python"从使用门槛里删除，换来零环境成本分发——桌面工具类产品可直接抄这套 `build-unix-python.mjs` 思路。
- **协议先行（schemas 双端共享）**：`protocol/*.json` 是前后端/存储的唯一事实源，节点系统靠 spec 而非硬编码，新增能力成本低。
- **过程可回放当作一等公民**：每次执行无条件存快照/耗时/JSON/截图，调试体验和事后审计价值巨大，是"看起来高级"但实现成本可控的设计。
- **离线优先 + 显式补偿**：漏触发做成"重启后询问补跑"，而不是静默丢弃或强行在线，符合桌面软件的现实约束。

## 8. 后续可深挖的问题

1. CloakBrowser 指纹引擎的对抗有效性（`fingerprint.py` 注入是否只在 headers/UA 层面，能否过真实风控）——需要实测，不能只看代码。
2. 调度器在"休眠唤醒"边界上的可靠性（测试覆盖了哪些时序场景）。
3. `.gfn` 复合节点包是否存在 XSS/路径逃逸风险（`custom_nodes.py` 的 HTTP 节点可访问任意 URL）。
4. 5.7 万行源码里画布执行引擎与"节点白名单"之间的隐藏能力（README 之外还有哪些节点可用）。