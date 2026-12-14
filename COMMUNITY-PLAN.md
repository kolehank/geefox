# DsCrawler 自建同构模板社区方案分析

> 分析日期：2026-12 ｜ 上游参照：`gee-fox/geefox` v0.0.7 的模板社区（`a276ce7`，已核验代码、`gee-fox/geefox-templates` 仓库结构与运行中索引）

## 0. 结论先行

**「自建同构社区」= 复刻上游「仓库即社区」的零服务器架构，只换品牌与基础设施归属，客户端改动最小（常量参数化 + OAuth 换成自己的）。** 依据现有代码，可行且推荐分三步走，起点是 GitHub 同构闭环（约 3-5 人天），自建服务端（5-15 人天）只在出现明确信号后升级，不需要一步到位。

需要先想清楚两件事（其余都是执行细节）：
1. **社区载体**：GitHub 同构（最快）→ Gitee 同构（国内可达但无 Actions，需半自建）→ 自建服务端（完全自控，最重）。
2. **审核与内容合规策略**：模板是爬虫工作流，内容安全（禁止证卡/隐私/恶意目标）与投稿审核必须人工兜底，这是运营主线。

## 1. 上游机制解剖（先懂机制再谈自建）

上游模板社区 = **纯 GitHub 资产，零服务器成本**：

```
[桌面端 (geefox-desktop)]                    [社区仓库 gee-fox/geefox-templates]
                                            ├─ templates/<id-hex>/          每模板一目录
订阅：template-update.mjs                    │  ├─ manifest.json (id/title/description/category/
  └─ 拉 https://gee-fox.github.io/              │     author/version/minimumGeeFoxVersion/icon)
       geefox-templates/index.json           │  ├─ workflow.gflow.json (协议 v1 流程，带内容指纹)
       (schemaVersion 1, commit,             │  ├─ README.md、icon.webp/png (≤256KB)
        templates[{id,title,baseTree,        │  └─ <64位fingerprint>-leak (Release 附件基线)
        fingerprint,ownerId,downloadCount…}] │  ├─ .github/workflows/template-submission.yml (受理 bot)
投稿：template-github.mjs                    │  ├─ .github/workflows/publish… (生成 index.json → Pages)
  ├─ GitHub OAuth (浏览器弹窗→本地回调)       │  └─ scripts/ (receive-template.mjs 29KB 核心核验合并；
  ├─ fork 仓库 → 写入模板文件 (blob API)      │    template-updates.mjs、check-workflow-duplicates.mjs、
  ├─ 提交分支 → 开 Issue (JSON body:          │    publish-catalog.mjs、sync-template-review.mjs、
  │   protocol/fingerprint/commit/…)          │    template-owners.mjs 等, 配套测试 ~110KB)
  └─ 轮询 Issue 评论 (bot 回执 claimed/error) │
```

关键设计（全部要复刻或替换）：
- **投稿=Issue**：Issue 标题前缀 `GeeFox template submission:/update:`（`template-github.mjs:490` 的收口与 bot 的 `if startsWith` 匹配），body 是 JSON 协议 `geefox-template-submission-v1` / `update-v1`（`template-intake.mjs:48`），内含 fork、commit、fingerprint、baseTree 等，用于幂等去重与归属核验（按 GitHub 账号 ID）。
- **受理=Actions bot**：`template-submission.yml` 用 GITHUB_TOKEN 以 `github-actions[bot]`（ID 41898282）身份核验 → 合并开好的分支 → 写回 `<!-- geefox-template-result-v1 -->` 回执。可选装专用 GitHub App（Pull requests write）让同仓审核 PR 自动过必需检查。
- **发布=Pages 索引**：合并到 main 后 `publish-catalog.mjs` 生成 `index.json`（含 commit SHA），跨版本指纹去重、下载量统计（每份内容的 Release 附件聚合同一模板历次下载，6 小时同步）。
- **审核=GitHub 环境保护**：`environment: geefox-template-review` + Selected branches=main，人工 Approve 才合并；bot 只负责"受理、校验、回执"，不绕过人工审核。
- **消费=客户端验证下载**：客户端对目录条目做 `baseTree`(commit SHA) + `fingerprint`(内容散列) + `workflowSha256` 三重校验后再用（`template-update.mjs` 校验 schemaVersion/commit/fingerprint 格式）。

所有想换的东西都集中在少数常数：`template-github.mjs:8-12`（OWNER/REPOSITORY/API_HOST/OAUTH_HOST）、`template-intake.mjs:3-4`（WEB/API）、`template-update.mjs:4-5`（INDEX URL）、`template-github.mjs:38`（User-Agent）、Issue 标题前缀与协议 marker、`template-package.mjs:162`（minimumGeeFoxVersion ← appVersion）。

## 2. 三个自建方向（谱系，不是二选一）

| 维度 | A. GitHub 同构（推荐起步） | B. Gitee 同构 | C. 自建服务端 |
|---|---|---|---|
| 社区载体 | GitHub 组织 + dscrawler-templates 仓库 | Gitee 仓库 + Issues | 自有服务器（Node/FastAPI + SQLite/PG） |
| 投稿身份 | GitHub OAuth（自己注册 OAuth App） | Gitee 开放平台 OAuth | 自管账号体系（或 GitHub/Gitee OAuth 之一） |
| 审核流水线 | Actions bot + 环境保护人工 Approve（可全套照搬上游脚本） | ⚠️ Gitee 无 Actions → 受理 bot 需自建定时拉取/Webhook 服务（≈半服务器方案） | 自建后台（审核队列/封禁/统计） |
| 目录分发 | GitHub Pages（或自建 CDN 加速） | Gitee Pages（实名+手动发布，弱） | API + 对象存储 |
| 下载统计 | 上游脚本已有（Release 附件聚合） | 需自建统计 | 原生能力 |
| 成本/投入 | ≈3-5 人天（复用脚本） | ≈5-8 人天（改 API 层 + 自建受理） | ≈10-20 人天起步 + 长期运维 |
| 优势 | 零服务器、生态成熟、全球化 | 国内可达、中文环境 | 完全自控、能力最强（评分/推荐/安全扫描） |
| 短板 | 国内访问 GitHub/Pages 不稳定；账号门槛 | 无 Actions、Pages 弱、生态薄 | 运维与安全责任、开发量大 |

**关键洞察**：三者不是互斥终点，而是同一条"控制权-投入"轴上的三点。上游方案真正值钱的是"模板协议 + 指纹去重 + 归属核验 + 内容校验"这套逻辑（services/scripts 里已实现并有测试），**自建任何方向都先复用这套逻辑，只换底座**。

## 3. 推荐路线：渐进式（先 GitHub 闭环，特征出现再升级）

### Phase 1（3-5 人天）：GitHub 同构最小闭环
1. **基础设施**：注册 GitHub OAuth App（callback 指向桌面端本地回调 `http://127.0.0.1:<port>/oauth/callback`，与上游一致）；建 `dscrawler-templates` 仓库（可挂在个人账号 kolehank 或新建组织；若走公司品牌建议组织）。
2. **仓库脚手架**（结构复制自 geefox-templates，改品牌）：
   - 复制 `scripts/`（receive-template.mjs、publish-catalog.mjs、template-updates.mjs、check-*.mjs 等）+ 测试到本地改品牌；
   - 复制 `.github/workflows/`：`template-submission.yml`（标题前缀改 DsCrawler）、publish 工作流；
   - Issues 开、Actions 开、Pages 设为 GitHub Actions 源。
3. **客户端合入与参数化**（对应我们仓库的 P2：合入 `a276ce7`）：
   - 合入模板代码后按品牌清扫清单处理：`template-github.mjs:8-12` 常量、`template-intake.mjs:3-4`、`template-update.mjs:4-5`、User-Agent、Issue 标题前缀、i18n（ShareTemplateModal 等新文案）；
   - 协议 marker（`geefox-template-submission-v1` 等）：**建议保留原样**——内部协议，改名无收益，还能在未来"导入上游旧模板"时复用解析；若坚持彻底白标再改（两端一起改，含 bot 脚本）；
   - `minimumGeeFoxVersion` → 语义改为 DsCrawler 版本门槛（字段名建议 `minimumDsCrawlerVersion`，`template-package.mjs:162` 与 `publish-catalog.mjs` 两端同步改）；initial 上架仅对新提交生效；
   - `.github/workflows/build-desktop.yml`：把上游传参 `GEEFOX_GITHUB_OAUTH_CLIENT_ID/SECRET` 改成我们 OAuth App 的 vars/secrets（沿用其"构建期写入 github-oauth.json"机制，`after-pack.mjs` 已具备）。
4. **合入后隐藏入口的收尾**：把「模板社区」nav 与「分享为模板」入口默认隐藏（按既定 P2 方案），但保留协议与代码，待 Phase 1 就绪后一键放开。
5. **端到端验证**：手动作一条模板投稿 → bot 受理 → 人工 Approve → 合并 → Pages 索引更新 → 桌面端目录可见 → 下载 → 「使用模板」建流。跑 `template-*` 的 node 测试与桌面 pytest。

### Phase 2（0.5-1 人天）：国内可达与运营化
- **目录加速**：`index.json` 与模板文件（仓库 raw/GitHub Release）对国内不稳 → 前面套 CDN（自有域名如 `templates.daoshengtech.com` 走对象存储/EdgeOne/Cloudflare R2 等，定期从 Actions 推送），客户端 `INDEX` 常量指向自有域名；
- **审核制度化**：环境保护 forced（Selected branches=main + 至少 1 人 Approve）；投稿规范 CONTRIBUTING（模板质量、版权、禁止内容清单）；
- **下载统计可视化缺口**：如需运营看板，加 publish 侧统计产物，或 Phase 3 再补。

### Phase 3（10-20 人天，触发条件出现才做）：自建服务端
**触发信号**：模板量破百、需要评分/推荐/安全扫描、GitHub/Gitee 平台政策风险、社区需要封禁/举报机制、或者要脱离 GitHub 账号门槛。
改造点：客户端 `template-update.mjs` 的 INDEX 换成自有 API；投稿从"Issue+bot"换成直接 API（保留指纹协议做幂等）；自建审核后台（队列、diff 预览、安全规则、一键合并/拒绝/封禁）。可渐进迁移：先自建「目录 API + 下载统计」，投稿仍走 GitHub，过渡期两者并存。

## 4. 客户端白标改造清单（P2 合入 `a276ce7` 时一并做）

| 位置（上游行号） | 内容 | 动作 |
|---|---|---|
| `template-github.mjs:8-12` | OWNER/REPOSITORY/API_HOST/OAUTH_HOST | 换成自有 org/仓库/host |
| `template-github.mjs:38` | User-Agent: GeeFox Desktop | DsCrawler Desktop |
| `template-github.mjs:490` | Issue 标题前缀 `GeeFox template submission:` | DsCrawler template submission:（与 bot 的 startsWith 同步） |
| `template-intake.mjs:3-5,48` | API/WEB URL、协议 marker | 建议保留 marker，URL 换自有 |
| `template-update.mjs:4-5` | API、INDEX URL | 自有仓库 + 自有点（Phase 2 用 CDN 域名） |
| `template-package.mjs:162` | minimumGeeFoxVersion ← appVersion | 字段与语义改 DsCrawler 版本 |
| `template-bindings.mjs` / preload | 桥接命名 | 走 dscrawler 命名规范 |
| `build-desktop.yml` + `after-pack.mjs` | OAuth client id/secret 注入 | 换成自有 OAuth App 的 vars/secrets |
| `ShareTemplateModal`/`TemplateCommunityView` 等 UI + i18n | 品牌文案 | 品牌清扫（张弛同前几轮模式） |

服务端仓库侧对应改：`receive-template.mjs`（标题前缀、用户可见文案、如需兼容旧 marker 保留）、`publish-catalog.mjs`（index 字段 `minimumDsCrawlerVersion`、域名）、`template-submission.yml`（前缀、environment 名可自定义如 `dscrawler-template-review`）。

## 5. 运营与合规（决定社区能否长期活）

1. **内容安全红线**（模板是爬虫工作流，责任大）：禁止证卡支付类目标、验证码绕过、隐私/个人信息批量采集、恶意脚本/钓鱼、破解类内容；建议在仓库 CONTRIBUTING 与 bot 校验阶段都放检查清单，审核按清单人工把关。
2. **执行兜底**：模板本身受运行时安全层约束（`system.shell` 需节点管理器 confirmRisk 手动授权、`net.http_request` 默认 profile 已在 b2340bc 收紧），社区风险主要是内容合规而非逃逸——这个边界要让审核员知道。
3. **版权与许可**：上游 geefox-templates **无 LICENSE**（模板著作权归作者，仓库"允许社区投稿"）；我们应明确：仓库协议、模板提交即授权 DsCrawler 社区分发、保留作者署名与 `author` 字段。
4. **免责声明**：社区页与投稿弹窗加"模板由社区作者提供，使用风险自担"声明（白标下尤其需要，避免牵扯上游品牌）。
5. **人工审核节奏**：起步阶段每个模板人工 Approve（环境保护强制），模板量上来后可"自动校验+抽审"。

## 6. 决策点清单（开工前定）

1. 社区仓库归属：个人账号（kolehank）还是新建组织 / 公司账号（daoshengtech 域名体系）？
2. 是否迁移上游已有 3 个模板到自建社区（内容复制需作者授权；`author` 字段保留署名）？
3. 协议 marker 保留 `geefox-template-*-v1` 还是彻底白标？
4. 审核强度：全人工 vs 自动+抽审；是否需要 GitHub review App（长跑后加）。
5. Phase 2 的 CDN 域名与存储选型（可后置）。
6. 模板上架是否需要"最低版本"硬校验（合入后新模板应用 `minimumDsCrawlerVersion`）。

## 7. 风险与边界

- **GitHub 是单一依赖**：OAuth/Issues/Actions/Pages 任一政策变化都会传导；务必把 `index.json` 与模板归档导出备份（receive 侧记录已含指纹与 Issue 编号，可重建）。
- **国内可达性**：不套 CDN 时国内用户体验差于预期；Pages 域名不能自定义证书，用自有域名需走静态托管。
- **投入纪律**：不要一上来就自建服务端；社区规模数据（模板量、下载量、日活）收集起来再决策。
- **与 P2 的衔接**：客户端合入 `a276ce7` 时先把入口隐藏、把参数化做完，社区就绪后只改常量 + 放开入口，避免二次大改。

## 8. 投入估算（人天）

| 阶段 | 内容 | 估算 |
|---|---|---|
| Phase 1 | 仓库脚手架 + OAuth + 客户端合入改造 + 端到端验证 | 3-5 |
| Phase 2 | CDN/自有域名 + 审核制度化 + 运营文档 | 0.5-1 |
| Phase 3 | 自建服务端（触发后再评估） | 10-20 起步 + 长期运维 |