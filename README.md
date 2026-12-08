<div align="center">
  <img src="./geefox-desktop/build/icon.png" width="96" height="96" alt="DsCrawler Logo" />
  <h1>DsCrawler</h1>
  <p><strong>Agent时代的可视化爬虫工作台</strong></p>
  <p>
    <a href="./README.md"><strong>简体中文</strong></a> |
    <a href="./README.en.md">English</a> |
    <span>自用构建（DsCrawler）</span>
  </p>
</div>

DsCrawler Desktop 是一款开箱即用的跨平台桌面应用，将 **可视化流程编排画布**、**AI 对话式采集助手（DsCrawler Agent）**、**真机与反检测浏览器执行引擎**、**定时调度引擎**、**全链路数据中心** 与 **企业级代理网络管理** 融为一体，无需编写复杂脚本即可完成动态网页抓取、交互自动化、数据入库与定时监控。

<p align="center">
  <img src="./docs/images/01-studio-agent-light.png" alt="DsCrawler Desktop 可视化编排画布与 AI 助手协驾" width="100%" />
</p>

---

## 目录

- [核心亮点](#核心亮点)
- [界面与功能全景](#界面与功能全景)
  - [双主题可视化工作台：AI 协驾编辑与执行回放](#双主题可视化工作台ai-协驾编辑与执行回放)
  - [流程管理与任务中心](#流程管理与任务中心)
  - [计划任务调度与数据中心](#计划任务调度与数据中心)
  - [代理网络池与多浏览器运行环境](#代理网络池与多浏览器运行环境)
- [下载与安装](#下载与安装)
- [软件使用指南](#软件使用指南)
  - [1. 配置浏览器运行环境](#1-配置浏览器运行环境)
  - [2. 准备代理网络（可选）](#2-准备代理网络可选)
  - [3. 构建采集流程：AI 自动生成或可视化编排](#3-构建采集流程ai-自动生成或可视化编排)
  - [4. 真机试跑与调试台逐节点排错](#4-真机试跑与调试台逐节点排错)
  - [5. 运行任务与定时调度](#5-运行任务与定时调度)
  - [6. 数据查看、去重缓存联动与外部投递](#6-数据查看去重缓存联动与外部投递)
  - [7. 自定义节点封装（.gfn）与工作区设置](#7-自定义节点封装gfn与工作区设置)
- [常见问题与反馈](#常见问题与反馈)
- [开源与商业许可](#开源与商业许可)

---

## 核心亮点

- **自然语言一键生成可运行流程**：内置 DsCrawler Agent，描述想抓取的站点与字段后，自动完成站点侦察、节点拼装、真机试跑、样本质量验收，并在试跑通过后生成可一键确认的定时方案卡片。
- **自由画布与结构化提取工作台**：提供导航交互、条件分支、分页循环容器、CSS/XPath 多策略容错定位、结构化列表提取及增量去重节点，并支持实时高亮正在运行的节点与边。
- **任务全链路回放与调试台**：每一次手动执行或定时下发的任务都会保留完整工作流快照、逐节点耗时、输入输出 JSON 与调试截图，支持浅色 / 深色双主题无损复盘。
- **开箱即用的双内核浏览器支持**：桌面安装包已内嵌本地运行引擎与隔离的环境依赖，支持本机 Chrome、Edge、Chromium 以及带随机指纹抗风控能力的 CloakBrowser，同时支持 CDP 接管已登录会话。
- **企业级代理池与自动故障切换**：统一管理 HTTP / HTTPS / SOCKS5 节点，提供多维度筛选、真实出口 IP / 地理归属 / 延迟测速、跨页多选批量操作，并可在任务遇到区域限制时按规则自动切换备用出口。
- **计划任务与漏触发智能补偿**：支持一次性定时、固定间隔、日期时段窗口及 Cron 表达式调度；支持按工作区最小化到系统托盘后台常驻，软件关闭期间错过的定时任务可在重启后一键补跑或跳过。
- **全功能数据中心与外部投递回执**：集中管理结构化采集记录，支持动态表头切换、搜索过滤、CSV / JSON / JSONL 批量导出、SQLite / Redis 去重缓存联动清理，以及 Webhook / HTTP API / Kafka / PostgreSQL / MySQL 投递回执追踪。
- **自定义复合节点**：可将复杂流程片段（如通用登录流、通用翻页器）打包成独立 `.gfn` 复合节点包跨流程复用与导出分享。

---

## 界面与功能全景

### 双主题可视化工作台：AI 协驾编辑与执行回放

编辑态支持 AI 助手在右侧实时协驾（自然语言生成节点、自动插入代理节点、自动试跑与质量验收、一键加入计划任务）；只读回放态支持深色模式与底部调试台联动，逐节点审查执行轨迹、耗时统计与输出 JSON 结构。

<p align="center">
      <strong>浅色模式 · Studio 画布与 DsCrawler Agent 协驾</strong><br /><br />
      <img src="./docs/images/01-studio-agent-light.png" alt="DsCrawler 浅色工作台与 AI 助手" width="100%" />
</p>

### 流程管理与任务中心

集中管理所有采集流程的预览缩略图、计划状态、最近产出数据量与快捷操作；任务中心统一汇总所有手动与定时任务，支持运行中实时暂停/恢复/中断、排队状态跟踪与历史详细追踪。

<p align="center">
      <strong>流程管理 · 缩略图总览与计划状态徽章</strong><br /><br />
      <img src="./docs/images/03-workflows-overview.png" alt="DsCrawler 流程管理总览" width="100%" />
</p>

### 计划任务调度与数据中心

计划任务面板提供 Cron、固定间隔、日期窗口与单次定时配置，支持独立环境与代理覆写以及防重入策略；数据中心内置结构化表格与统一 JSON 树形查看器（支持键值搜索、折叠展开、源码切换与复制），并关联投递回执与去重缓存。

<table>
  <tr>
    <td width="50%" align="center">
      <strong>数据中心 · 详情抽屉、结构化字段与投递回执</strong><br /><br />
      <img src="./docs/images/06-data-center-json.png" alt="DsCrawler 数据中心与 JSON 详情" width="100%" />
    </td>
    <td width="50%" align="center">
      <strong>外部输出连接器 · Kafka / MySQL / Webhook 投递与缓存</strong><br /><br />
      <img src="./docs/images/09-data-connectors.png" alt="DsCrawler 外部输出连接器管理" width="100%" />
    </td>
  </tr>
</table>

### 代理网络池与多浏览器运行环境

代理网络提供横向 KPI 概览卡片、协议与分组筛选、跨页多选批量测试/启用/禁用/删除操作；运行环境中心自动探测本机浏览器安装状态，支持独立参数调优、无头/有头切换与 CloakBrowser 指纹浏览器隔离配置。

<p align="center">
      <strong>运行环境 · Chrome / Edge / CloakBrowser 配置与体检</strong><br /><br />
      <img src="./docs/images/08-runtime-environments.png" alt="DsCrawler 浏览器运行环境" width="100%" />
</p>

---

## 下载与安装

请前往 [GitHub Releases](#下载与安装) 页面获取最新版本的官方安装包。所有发行包均为原生安装器形态，内置桌面核心运行时，安装完成后即可离线直接启动使用，无需预先配置 Python 环境。

| 操作系统 | 芯片 / 架构 | 安装包命名格式 | 安装方式说明 |
| :--- | :--- | :--- | :--- |
| Windows | x86_64 (`x64`) | [`DsCrawler-Desktop-*-Windows-x64.exe`](#下载与安装) | 双击 `.exe` 向导安装并创建桌面快捷方式 |
| Windows | ARM64 (`arm64`) | [`DsCrawler-Desktop-*-Windows-arm64.exe`](#下载与安装) | 双击 `.exe` 向导安装（适用于 Windows on ARM 设备） |
| macOS | 苹果芯片 Apple Silicon (`arm64`) | [`DsCrawler-Desktop-*-macOS-AppleSilicon-arm64.dmg`](#下载与安装) | 打开 `.dmg` 将 DsCrawler Desktop 拖入「应用程序」文件夹 |
| macOS | Intel 芯片 (`x64`) | [`DsCrawler-Desktop-*-macOS-Intel-x64.dmg`](#下载与安装) | 打开 `.dmg` 将 DsCrawler Desktop 拖入「应用程序」文件夹 |
| Linux | x86_64 (`x64`) | [`DsCrawler-Desktop-*-Linux-x64.deb`](#下载与安装) | 使用 `sudo apt install ./DsCrawler-Desktop-*-Linux-x64.deb` 安装 |
| Linux | x86_64 (`x64`) | [`DsCrawler-Desktop-*-Linux-x64.AppImage`](#下载与安装) | 执行 `chmod +x DsCrawler-Desktop-*-Linux-x64.AppImage` 后直接运行 |
| Linux | ARM64 (`arm64`) | [`DsCrawler-Desktop-*-Linux-arm64.deb`](#下载与安装) | 使用 `sudo apt install ./DsCrawler-Desktop-*-Linux-arm64.deb` 安装 |
| Linux | ARM64 (`arm64`) | [`DsCrawler-Desktop-*-Linux-arm64.AppImage`](#下载与安装) | 执行 `chmod +x DsCrawler-Desktop-*-Linux-arm64.AppImage` 后直接运行 |

> **系统首次打开提示说明**
> - **macOS**：由于应用尚未经过 Apple 公证，如提示「无法验证开发者」或「已损坏」，请在安装至「应用程序」后于终端执行一次：`xattr -cr "/Applications/DsCrawler Desktop.app"`，或在设置中手动信任，随后即可正常启动。
> - **Windows**：如 SmartScreen 弹出未知发布者提示，点击「更多信息」->「仍要运行」即可。

---

## 软件使用指南

### 1. 配置浏览器运行环境

首次启动后，建议先打开左侧导航栏的 **运行环境** 页面确认浏览器配置：

1. 软件会自动探测本机已安装的 **Chrome**、**Edge** 与 **CloakBrowser**（内置反检测指纹浏览器）。
2. 如目标站点反爬检测严格，推荐点击 **本地CloakBrowser环境** 卡片右上角的 **设为默认**；普通公开站点可使用 Chrome 或 Edge。
3. 在下方配置区可按需修改 **浏览器可执行文件路径**、**浏览器数据目录**（用于保持登录 Cookie）以及 **无头运行** 开关；如需观察实时点击过程，可关闭无头模式或在工作台内切换 **浏览器预览**。
4. 点击右上角 **重新检测**，当环境体检通过且顶部状态栏显示绿色 **系统状态: 正常** 时即可开始采集。

推荐使用**CloakBrowser**，它是一款从源码级别修补的指纹浏览器，可以让您的爬虫请求呈现最真实的状态。

### 2. 准备代理网络（可选）

如果采集目标有访问频率限制或地域访问要求，可前往 **代理网络** 模块配置出口池：

1. 点击右上角 **新建代理** 或 **批量导入**，支持 HTTP / HTTPS / SOCKS5 协议及用户名密码鉴权，并支持按业务自定义分组标签。
2. 点击单行右侧的测试按钮或勾选多行使用顶部的 **批量测试**、**批量启用**、**批量禁用**、**批量删除**。
3. 测试通过后会实时展示真实出口 IP、国家/地区归属和往返延迟（ms），可将常用节点设为 **默认代理**。
4. 注意：**直连模式仍是所有流程的全局默认**；代理仅会在流程显式包含「切换代理」节点、任务/计划中指定代理策略，或 Agent 侦察遇到阻断主动回退时生效。

### 3. 构建采集流程：AI 自动生成或可视化编排

在 **流程管理** 中点击任意流程卡片即可进入可视化工作台（Studio），或点击 **新建流程** 从空白画布开始：

- **方式一：使用 DsCrawler Agent 自动生成**
  1. 在工作台右上角确保 Agent 面板处于展开状态（如需配置模型，前往 **设置 -> Agent 模型配置** 填写 OpenAI 兼容接口地址、模型名称与 API Key）。
  2. 在底部输入框用自然语言描述采集目标，例如：「抓取目标站点最近两页商品的名称、价格、评分并写入数据集，自动去重后每天早上 9 点运行」。
  3. Agent 会自动打开目标页面侦察 DOM 结构、装配节点图、执行真机样本试跑并校验产出质量。

- **方式二：画布拖拽手动精调**
  - **页面与交互节点**：支持页面导航、点击、输入、滚动、下拉选择、键盘快捷键与条件等待。
  - **结构化提取与循环容器**：使用 **结构化提取** 节点配对 CSS / XPath 定位与多策略回退；将提取逻辑拖入 **循环容器（Loop）** 即可实现翻页遍历或逐条进入详情页抓包。
  - **人工检查点（Checkpoint）**：当流程中遇到一次性扫码登录或需要人工处理的验证码验证时，任务会自动挂起并弹出交互提示，用户直接在预览页面完成操作后点击恢复继续执行。

### 4. 真机试跑与调试台逐节点排错

在编辑画布右上角点击 **样本试跑** 或 **运行**：

- 画布会在当前运行中节点高亮蓝色脉冲边框，并实时将浏览器画面同步至中间切换栏的 **浏览器预览** 标签页。
- 展开底部 **调试台**，可在左侧按步骤查看每个节点的耗时、入参、出参及自动捕获的步骤截图；点击 **采集数据集** 页签即可即时核对本轮提取的结构化样本行。

### 5. 运行任务与定时调度

- **即时任务与排队**：在流程卡片或画布右上角点击 **运行**，选择本次执行的运行环境与代理覆写即可提交。在 **任务中心** 可以实时观察多任务并行进度、暂停/恢复、中断任务，点击任意行可随时打开历史只读快照回放。
- **自动计划任务**：进入 **计划任务** 点击 **新建计划任务**（或在 Agent 试跑通过后直接确认系统推荐的计划卡片）：
  - 支持 **一次性定时**、**固定间隔**、**每日/每周 Cron 表达式** 以及 **限定时间窗口**。
  - 支持选择 **本地时区**、设置 **并发重叠策略**（跳过本次 / 允许并行 / 排队等待），并在关闭主窗口选择 **最小化到系统托盘** 后保持后台自动运行。
  - 若电脑休眠或应用关闭期间错过了触发点，下次打开 DsCrawler Desktop 时顶部会弹出友好确认条，由您决定跳过还是立即补跑。

### 6. 数据查看、去重缓存联动与外部投递

所有标准结果输出节点（`output.emit`）持久化的数据均可在 **数据中心** 集中检索：

1. 切换 **摘要视图** 与 **结构化表格**，或点击任一记录打开详情抽屉查看完整字段与 **原始 JSON** 树形结构（支持键名/值关键词搜索、一键展开与复制）。
2. 在 **连接器管理** 中可配置外部数据与缓存目标：
   - **去重缓存连接器**：内置 SQLite 以及外部 Redis 缓存，配合「去重键」防止定时任务重复采集同一条目；在数据中心删除记录时支持一并联动清理关联缓存键。
   - **外部投递目标**：支持配置 Webhook、HTTP API、Kafka、PostgreSQL 与 MySQL；每次投递的结果都会作为回执记录在该条数据的详情抽屉中，投递失败的条目支持一键筛选并 **批量补推**。

### 7. 自定义节点封装（`.gfn`）与工作区设置

- **复合节点打包**：框选画布中的多个关联节点点击封装按钮（或进入 **节点管理器**），可将一组复杂步骤保存为自带输入参数、内部状态与输出端口的 `.gfn` 自定义复合节点，导出文件即可在另一台电脑直接导入使用。
- **个性化与数据迁移**：进入 **设置** 页面可切换浅色/深色主题、调整左侧导航岛位置、配置任务关闭行为与默认并发限制；还支持自定义工作区数据存储路径，更换磁盘或迁移目录时提供文件检测与搬运向导。

<p align="center">
      <strong>节点管理器 · 扩展包安装与复合节点封装</strong><br /><br />
      <img src="./docs/images/10-node-packages.png" alt="DsCrawler 节点管理器与扩展包" width="100%" />
</p>

---

## 常见问题与反馈

- **支持离线运行核心功能吗？**  
  支持。除了访问外网目标页面和调用外部云端大模型接口（Agent 模块支持对接本地部署模型如 Ollama 等）外，流程编排、本地浏览器控制、任务调度与数据持久化完全在本地独立运行。
- **使用过程中遇到问题或希望参与贡献？**  
  可通过 [GitHub Issues 模板](#) 提交问题反馈、功能建议或使用咨询（附带 `logs/` 脱敏日志），或发送邮件至 `feedback.local`。

---

## 开源与商业许可

本项目采用 **双许可模式（Dual Licensing Model）**：

1. **非商业个人使用与源代码许可（DsCrawler Non-Commercial Source-Available License v1.0）**  
   个人用户、学生及科研/非营利组织可按协议免费使用、学习与调试源码及安装包。第一部分仅授予非商业使用权限，二次分发须符合协议条款。
2. **商业授权许可（Commercial License）**  
   除下述官方直装包免费使用范围外，商业经营、内部商业生产、商业交付或盈利性数据服务须取得书面商业授权。

个人及企业员工可使用未经修改的官方直装包在桌面电脑上进行日常个人使用或内部办公，标准功能免按席位计费。软件包管理器索引和安装包分发规则见许可协议第十节。

完整协议文本请参阅：
- [英文正式条款 (LICENSE)](./LICENSE)
- [中文参考译本 (LICENSE.zh-CN.md)](./LICENSE.zh-CN.md)

商业授权与合作咨询：`feedback.local` ·   
Copyright (c) 2026 Yansong Zhu (朱岩松). All rights reserved.

## Star History

<a href="https://www.star-history.com/?repos=gee-fox%2Fgeefox&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=gee-fox/geefox&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=gee-fox/geefox&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=gee-fox/geefox&type=date&legend=top-left" />
 </picture>
</a>

## 推广致谢
[Linux.do](https://linux.do/)
