<div align="center">
  <img src="./geefox-desktop/build/icon.png" width="96" height="96" alt="DsCrawler Logo" />
  <h1>DsCrawler</h1>
  <p><strong>Visual Crawler Workbench for the Agent Era</strong></p>
  <p>
    <a href="./README.md">简体中文</a> |
    <a href="./README.en.md"><strong>English</strong></a> |
Releases</a> |
    <a href="./LICENSE">License</a> |
    <a href="#">Website</a>
  </p>
  <p>

    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-0F172A?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Arch-x64%20%7C%20ARM64-334155?style=flat-square" alt="Architectures" />
    <img src="https://img.shields.io/badge/License-Non--Commercial%20%2B%20Commercial-059669?style=flat-square" alt="Dual License" />
  </p>
</div>

DsCrawler Desktop is an out-of-the-box cross-platform desktop application that unifies a **visual workflow canvas**, an **AI scraping copilot (DsCrawler Agent)**, a **real &amp; anti-detection browser runtime**, a **cron &amp; interval task scheduler**, a **centralized data hub**, and a **proxy network pool** in one native application. Automate complex multi-page extraction, monitor dynamic sites, and deliver clean data pipelines without writing boilerplate crawler scripts.

<p align="center">
  <img src="./docs/images/01-studio-agent-light.png" alt="DsCrawler Desktop Visual Canvas and AI Agent Copilot" width="100%" />
</p>

---

## Table of Contents

- [Key Highlights](#key-highlights)
- [Feature &amp; UI Showcase](#feature--ui-showcase)
  - [Dual-Theme Visual Studio: AI Copilot &amp; Execution Replay](#dual-theme-visual-studio-ai-copilot--execution-replay)
  - [Workflows Overview &amp; Live Task Center](#workflows-overview--live-task-center)
  - [Scheduled Automation &amp; Data Center](#scheduled-automation--data-center)
  - [Proxy Network Pool &amp; Browser Runtimes](#proxy-network-pool--browser-runtimes)
- [Download &amp; Installation](#download--installation)
- [User Guide](#user-guide)
  - [1. Configure Browser Runtime](#1-configure-browser-runtime)
  - [2. Set Up Proxy Pool (Optional)](#2-set-up-proxy-pool-optional)
  - [3. Build Workflows via AI Agent or Drag-and-Drop Canvas](#3-build-workflows-via-ai-agent-or-drag-and-drop-canvas)
  - [4. Live Dry Run &amp; Step-by-Step Trace Debugging](#4-live-dry-run--step-by-step-trace-debugging)
  - [5. Execute Tasks &amp; Configure Schedules](#5-execute-tasks--configure-schedules)
  - [6. Inspect Data, Deduplication Cache &amp; External Sinks](#6-inspect-data-deduplication-cache--external-sinks)
  - [7. Custom Compound Nodes (.gfn) &amp; Workspace Settings](#7-custom-compound-nodes-gfn--workspace-settings)
- [FAQ &amp; Support](#faq--support)
- [Licensing](#licensing)

---

## Key Highlights

- **Prompt-to-Workflow AI Copilot**: Built-in DsCrawler Agent inspects live pages, assembles nodes, inserts proxy nodes automatically when blocks are detected, executes real browser dry runs, reviews output quality, and proposes ready-to-confirm schedule presets.
- **Visual Free-Layout Canvas &amp; Structured Extraction**: Design multi-step navigation, pagination loops, multi-strategy resilient selectors (CSS / XPath fallback), and structured list extraction with live node-execution highlighting.
- **Full Task Replay &amp; Time-Travel Debugger**: Every manual or scheduled run archives its exact workflow snapshot, per-node duration, input/output JSON payloads, and optional step screenshots in both Light and Dark themes.
- **Zero-Setup Multi-Browser Execution**: Official installers bundle the isolated desktop runtime out of the box, supporting system Chrome, Microsoft Edge, Chromium, and anti-detection **CloakBrowser** with randomized fingerprints or CDP attachment to existing authenticated sessions.
- **Managed Proxy Network &amp; Bulk Operations**: Organize HTTP, HTTPS, and SOCKS5 profiles by group, verify live egress IP, geo location, and round-trip latency, and run cross-page bulk testing, enabling, disabling, or deletion.
- **Resilient Scheduler with Misfire Recovery**: Automate workflows by one-shot timestamp, fixed interval, time window, or Cron expression; keep schedules running cleanly in the system tray and recover missed runs gracefully on relaunch.
- **Unified Data Center &amp; Sink Delivery Receipts**: Inspect collected records in summary table or interactive JSON tree view, export CSV / JSON / JSONL, purge linked SQLite / Redis dedup cache keys alongside records, and replay failed Webhook / HTTP API / Kafka / PostgreSQL / MySQL deliveries.
- **Portable Compound Nodes**: Package reusable multi-node subgraphs (e.g., login sequences or paginators) into standalone `.gfn` packages that can be exported, shared, and dropped into any workflow.

---

## Feature &amp; UI Showcase

### Dual-Theme Visual Studio: AI Copilot &amp; Execution Replay

Author workflows visually alongside DsCrawler Agent (from prompt to node assembly, dry run, quality review, and schedule proposal), or switch to Dark Mode to replay any historical task trace with structured I/O JSON inspection.

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Light Mode · Studio Canvas &amp; AI Agent Copilot</strong><br /><br />
      <img src="./docs/images/01-studio-agent-light.png" alt="DsCrawler Light Studio and AI Copilot" width="100%" />
    </td>
    <td width="50%" align="center">
      <strong>Dark Mode · Task Replay &amp; Live Debug Dock</strong><br /><br />
      <img src="./docs/images/02-studio-dark-debug.png" alt="DsCrawler Dark Mode Task Replay and Debugger" width="100%" />
    </td>
  </tr>
</table>

### Workflows Overview &amp; Live Task Center

Browse mini pipeline previews, schedule badges, and dataset counts across all saved workflows, and track every running, queued, paused, or completed execution in real time inside the Task Center.

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Workflows · Visual Cards &amp; Quick Actions</strong><br /><br />
      <img src="./docs/images/03-workflows-overview.png" alt="DsCrawler Workflows Overview" width="100%" />
    </td>
    <td width="50%" align="center">
      <strong>Task Center · Live Progress &amp; Proxy Attribution</strong><br /><br />
      <img src="./docs/images/04-task-center.png" alt="DsCrawler Task Center" width="100%" />
    </td>
  </tr>
</table>

### Scheduled Automation &amp; Data Center

Configure Cron, interval, or one-time schedules with per-schedule runtime/proxy overrides and overlap policies. Inspect persisted output records with delivery receipts, linked cache keys, and the unified searchable JSON viewer.

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Schedules · Cron, Interval &amp; Next-Run Tracking</strong><br /><br />
      <img src="./docs/images/05-schedules.png" alt="DsCrawler Schedules View" width="100%" />
    </td>
    <td width="50%" align="center">
      <strong>Data Center · Record Drawer, Cache Refs &amp; JSON Viewer</strong><br /><br />
      <img src="./docs/images/06-data-center-json.png" alt="DsCrawler Data Center and JSON Viewer" width="100%" />
    </td>
  </tr>
</table>

### Proxy Network Pool &amp; Browser Runtimes

Monitor proxy availability and latency across full-width KPI cards with cross-page bulk actions, and manage local Chrome, Edge, Chromium, or CloakBrowser profiles cleanly from one settings screen.

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Proxy Network · Full-Width Metrics &amp; Bulk Management</strong><br /><br />
      <img src="./docs/images/07-proxy-network.png" alt="DsCrawler Proxy Network Management" width="100%" />
    </td>
    <td width="50%" align="center">
      <strong>Runtimes · Chrome, Edge &amp; CloakBrowser Configuration</strong><br /><br />
      <img src="./docs/images/08-runtime-environments.png" alt="DsCrawler Browser Runtime Environments" width="100%" />
    </td>
  </tr>
</table>

---

## Download &amp; Installation

Download the latest native installer for your operating system and CPU architecture from [GitHub Releases](#下载与安装). Every release package includes the embedded desktop backend and isolated runtime dependencies so you can launch immediately with no Python or developer tooling pre-installed.

| Operating System | Architecture | Installer Artifact Pattern | Installation Method |
| :--- | :--- | :--- | :--- |
| Windows | x86_64 (`x64`) | [`DsCrawler-Desktop-*-Windows-x64.exe`](#下载与安装) | Run the `.exe` setup wizard to install and create shortcuts |
| Windows | ARM64 (`arm64`) | [`DsCrawler-Desktop-*-Windows-arm64.exe`](#下载与安装) | Run the `.exe` setup wizard on Windows on ARM devices |
| macOS | Apple Silicon (`arm64`) | [`DsCrawler-Desktop-*-macOS-AppleSilicon-arm64.dmg`](#下载与安装) | Open `.dmg` and drag DsCrawler Desktop into `Applications` |
| macOS | Intel (`x64`) | [`DsCrawler-Desktop-*-macOS-Intel-x64.dmg`](#下载与安装) | Open `.dmg` and drag DsCrawler Desktop into `Applications` |
| Linux | x86_64 (`x64`) | [`DsCrawler-Desktop-*-Linux-x64.deb`](#下载与安装) | Install via `sudo apt install ./DsCrawler-Desktop-*-Linux-x64.deb` |
| Linux | x86_64 (`x64`) | [`DsCrawler-Desktop-*-Linux-x64.AppImage`](#下载与安装) | Run `chmod +x DsCrawler-Desktop-*-Linux-x64.AppImage` then launch |
| Linux | ARM64 (`arm64`) | [`DsCrawler-Desktop-*-Linux-arm64.deb`](#下载与安装) | Install via `sudo apt install ./DsCrawler-Desktop-*-Linux-arm64.deb` |
| Linux | ARM64 (`arm64`) | [`DsCrawler-Desktop-*-Linux-arm64.AppImage`](#下载与安装) | Run `chmod +x DsCrawler-Desktop-*-Linux-arm64.AppImage` then launch |

> **First-Launch Notes**
> - **macOS**: Because the `.dmg` is not yet Apple-notarized, if Gatekeeper displays an unidentified developer warning after copying into `/Applications`, run once in Terminal: `xattr -cr "/Applications/DsCrawler Desktop.app"`, or manually trust it in System Settings, then open normally.
> - **Windows**: If SmartScreen prompts on first launch, choose **More info** -> **Run anyway**.

---

## User Guide

### 1. Configure Browser Runtime

On first launch, open **Runtime Environments** in the left navigation dock to confirm your browser setup:

1. DsCrawler Desktop automatically detects installed **Chrome**, **Edge**, and **CloakBrowser** (open-source anti-fingerprinting Chromium browser).
2. Select **Set as Default** on CloakBrowser for anti-bot-protected websites, or Chrome/Edge for standard scraping flows.
3. Optionally adjust the executable path, persistent user-data directory (to retain login sessions), and the headless toggle. You can inspect live page interactions inside the embedded **Browser Preview** tab even during headless runs.
4. Click **Re-probe** and confirm the top header badge turns green (**System Status: Normal**).

We recommend **CloakBrowser**, an open-source anti-fingerprinting browser patched at the source level so your crawler requests appear as authentic as real user traffic.

### 2. Set Up Proxy Pool (Optional)

If your target websites impose rate limits or regional geo-restrictions, open **Proxy Network**:

1. Click **New Proxy** or **Batch Import** to add HTTP, HTTPS, or SOCKS5 endpoints with optional authentication and custom group labels.
2. Select multiple rows across pages to run **Bulk Test**, **Bulk Enable**, **Bulk Disable**, or **Bulk Delete**, or click individual row actions to verify egress IP, region/city, and latency.
3. Star any reliable node as **Default Proxy**. Direct connection remains the global default for all workflows unless a workflow explicitly includes a `net.proxy` node, a task/schedule overrides proxy policy, or DsCrawler Agent falls back after detecting a block.

### 3. Build Workflows via AI Agent or Drag-and-Drop Canvas

From **Workflows**, click any rule card to open Studio or click **New Workflow**:

- **AI-Assisted Generation (DsCrawler Agent)**:
  1. Configure an OpenAI-compatible endpoint and API key (including local models such as Ollama) under **Settings -> Agent Configuration**.
  2. Describe what you want to extract in the Agent sidebar prompt box—for example: target URLs, fields to collect, pagination depth, proxy preference, and schedule cadence.
  3. DsCrawler Agent inspects the live DOM, constructs the node graph, executes a real browser dry run, validates output quality, and surfaces a one-click schedule confirmation card.

- **Manual Canvas Authoring**:
  - Combine navigation, click, input, scroll, dropdown, wait, conditional branch, and `control.loop` container nodes freely on the canvas.
  - Use **Structured Extract** with primary + fallback CSS/XPath locators to build resilient scrapers.
  - Insert **Human Checkpoint** nodes wherever one-time QR login or CAPTCHA verification requiring human intervention is encountered; running tasks pause cleanly until you complete the prompt and click resume.

### 4. Live Dry Run &amp; Step-by-Step Trace Debugging

Click **Dry Run** or **Run** in the top Studio toolbar:

- Active nodes pulse on the canvas in real time while the **Browser Preview** tab mirrors rendered viewport frames.
- Expand the bottom **Debug Dock** to inspect every executed node's duration, resolved input/output JSON, optional step screenshots, and emitted **Collected Datasets** tabs before publishing to schedules.

### 5. Execute Tasks &amp; Configure Schedules

- **Task Execution &amp; Replay**: Monitor live concurrency, pause/resume/stop controls, and completed runs in **Task Center**. Clicking any completed or failed row opens a read-only replay view with its exact historical workflow snapshot.
- **Automated Schedules**: Open **Schedules** to create one-time, interval, time-window, or Cron schedules with independent runtime/proxy overrides and overlap policies (`skip`, `allow`, or `queue`). Enable tray minimization in **Settings** to keep schedules firing silently in the background; any schedules missed while powered off trigger an explicit catch-up confirmation banner when DsCrawler relaunches.

### 6. Inspect Data, Deduplication Cache &amp; External Sinks

All records written by **Emit Output** nodes (`output.emit`) appear in **Data Center**:

1. Switch between **Summary View** and **Structured Table**, filter across datasets and runs, or click any row to inspect **Raw JSON** via the searchable syntax-highlighted tree viewer.
2. Manage deduplication and external pipelines in **Connector Manager**:
   - **Dedup Caches (SQLite / Redis)**: Skip already-seen keys across incremental runs and optionally purge linked cache keys when deleting rows in Data Center.
   - **External Delivery Sinks**: Stream rows automatically to **Webhook**, **HTTP API**, **Kafka**, **PostgreSQL**, or **MySQL**; per-row delivery receipts appear inside the detail drawer, with one-click filtering and **Bulk Replay** for failed deliveries.

### 7. Custom Compound Nodes (`.gfn`) &amp; Workspace Settings

- **Package `.gfn` Compound Nodes**: Select connected nodes on the canvas or open **Node Manager** to bundle multi-step subflows into reusable `.gfn` packages with typed inputs/outputs that can be exported and imported across machines.
- **Workspace &amp; Storage Migration**: Customize light/dark theme, floating dock alignment, window close behavior, task concurrency caps, and migrate your local data directory cleanly via the built-in migration wizard under **Settings**.

---

## FAQ &amp; Support

- **Does DsCrawler Desktop require cloud connectivity for core scraping?**  
  No. Visual editing, browser automation, proxy routing, scheduled execution, and local SQLite persistence run 100% locally on your machine. Network access is only needed for target websites and optional remote LLM/sink endpoints.
- **Where can I report bugs, contribute, or request enterprise licensing?**  
  Submit bug reports, feature proposals, or questions via our [GitHub Issue Templates](#) (attaching redacted logs from workspace `logs/` if applicable), review [CONTRIBUTING.md](./CONTRIBUTING.md) to participate, or contact **feedback.local**.

---

## Licensing

DsCrawler is distributed under a **Dual Licensing Model**:

1. **DsCrawler Non-Commercial Source-Available License v1.0**  
   Free for personal study, academic research, evaluation, and non-profit usage under the terms of [LICENSE](./LICENSE). Part I limits use to non-commercial purposes and sets conditions for redistribution.
2. **Commercial License**  
   Required for commercial operations, paid client deliverables, internal business production, and commercial data services outside the free desktop use described below.

Individuals and company employees may use the unmodified official direct installers on desktop computers for everyday personal or internal workplace use. Standard features require no per-seat fee in this scope. See Section 10 of the license for indexing and installer distribution terms.

Full license texts:
- [English License (LICENSE)](./LICENSE)
- [Chinese Reference Translation (LICENSE.zh-CN.md)](./LICENSE.zh-CN.md)

Commercial licensing inquiries: `feedback.local` ·   
Copyright (c) 2026 Yansong Zhu (朱岩松). All rights reserved.
