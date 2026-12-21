# 自建 DsCrawler 第三方模板社区指南

DsCrawler Desktop 原生支持接入任意 **公开（Public）** 的 GitHub 模板社区仓库。你可以直接 **Fork 官方模板仓库**，也可以创建一个**全新的空白社区仓库**。

> **免配置 OAuth**：用户只需要在 DsCrawler Desktop 中授权一次 GitHub 账号（`public_repo`），即可在官方社区和所有第三方公开社区源之间浏览、下载、分享和更新模板——**不需要第三方社区单独申请 OAuth App，也不需要用户手动填写 PAT**。

---

## 一、选择建仓方式（二选一）

### 方式 A：Fork 官方仓库（最推荐，保留已有官方模板）

1. 打开 [`kolehank/dscrawler-templates`](https://github.com/kolehank/dscrawler-templates)，点击右上角 **Fork**。
2. 选择你的个人账号或组织（Organization），保持仓库可见性为 **Public**。
3. （可选）进入你仓库的 **Templates** 目录，删掉不需要的官方模板。

### 方式 B：新建空白仓库（从零搭建独立社区）

1. 在 GitHub 创建一个 **Public** 仓库（例如 `my-org/dscrawler-templates`），默认分支设为 `main`。
2. 在根目录创建以下目录/文件：
   - `templates/.gitkeep`
   - `community.json`（参考 [`community.example.json`](./community.example.json)）
   - `.github/workflows/build-index.yml`（参考 [`workflows/build-index.yml`](./workflows/build-index.yml)）
   - `.github/workflows/validate-pr.yml`（参考 [`workflows/validate-pr.yml`](./workflows/validate-pr.yml)）

---

## 二、（推荐但可选）开启 GitHub Pages 索引与 PR 校验

> 即使完全不配置 GitHub Pages 和 Actions，DsCrawler Desktop 也能自动降级通过 GitHub API 读取、下载、分享和更新模板。  
> 开启 Pages 后可获得**秒开索引**，避免匿名访问触发 GitHub API 速率限制。

1. 在你的仓库中打开 **Actions** 标签页，点击 **I understand my workflows, go ahead and enable them**（Fork 仓库默认会禁用 Actions）。
2. 复制本目录下的 [`workflows/build-index.yml`](./workflows/build-index.yml) 和 [`workflows/validate-pr.yml`](./workflows/validate-pr.yml) 到你的仓库 `.github/workflows/` 中。
   - 这两个 workflow 已完全去硬编码（使用 `${{ github.repository }}` 与 `${{ github.repository_owner }}`），**无需修改任何脚本**。
3. 打开仓库 **Settings → Pages**：
   - **Source** 选择 **GitHub Actions**。
4. 手动触发一次 **Build Template Community Index** workflow（或向 `main` 推送任意变更）。完成后，你的索引地址为：
   ```
   https://<你的用户名或组织名>.github.io/<仓库名>/index.json
   ```

---

## 三、（可选）配置 `community.json`

在仓库根目录放置 `community.json`，DsCrawler Desktop 在添加社区源和打开「社区简介」时会自动读取这些信息：

```json
{
  "schemaVersion": 1,
  "name": "我的 DsCrawler 模板社区",
  "description": "面向团队与开源用户的 DsCrawler 流程模板合集",
  "homepage": "https://github.com/<owner>/<repo>",
  "defaultPublishMode": "pr"
}
```

字段说明：
- `name`：社区显示名称（最多 80 字）。
- `description`：社区简介（最多 300 字）。
- `homepage`：社区主页 URL。
- `defaultPublishMode`：成员添加该源时的默认发布方式，可选 `"pr"`（推荐）或 `"direct"`。

---

## 四、目录结构规范

每个模板存放在 `templates/<templateId>/` 下：

```text
templates/
└── <templateId>/
    ├── manifest.json         # 必填，最大 8KB
    ├── workflow.gflow.json   # 必填，最大 2MB，gflow v1.0 格式
    ├── README.md             # 必填，最大 48KB
    └── icon.webp / icon.png  # 可选，最大 256KB
```

`<templateId>` 仅允许字母、数字、`-` 和 `_`（长度 1–96）。

---

## 五、权限与发布模式说明

DsCrawler Desktop 会在用户分享/更新模板时自动检测当前 GitHub 账号对该仓库的权限：

| 账号权限 | 提交 PR（默认） | 直接发布到主分支 |
|---|---|---|
| **无写入权限（只读用户）** | 自动 Fork 目标仓库 → 推分支 → 发起跨仓 PR | 自动禁用 |
| **有写入权限（Owner / Collaborator / 组织维护者）** | 直接在目标仓库建分支 → 发起同仓 PR（无需 Fork） | 支持直接提交到默认分支（`force: false`，遇到分支保护规则时提示一键改用 PR） |

- 如果你的社区希望严格审核，请在 GitHub 仓库 **Settings → Branches** 为 `main` 添加分支保护规则（Require a pull request before merging）。
- 如果是个人模板仓或高信任度小团队仓库，维护者可直接在 Desktop 中切换为「直接发布到主分支」快速入库。

---

## 六、在 DsCrawler Desktop 中接入与切换

1. 打开 DsCrawler Desktop，进入左侧 **模板社区**。
2. 点击顶部工具栏的 **社区源**（或在社区源下拉框中选择 **管理社区源…**）。
3. 点击 **添加社区源**，粘贴 `owner/repo` 或完整 GitHub 仓库 URL（如 `https://github.com/my-org/dscrawler-templates`）。
4. 点击 **检测仓库**：客户端会自动验证仓库为 Public、识别是否为 Fork、检测默认分支 / Pages 索引 / 写入权限，并自动回填 `community.json` 中的名称和简介。
5. 选择默认发布方式（`提交 PR` 或 `直接发布到主分支`），点击 **添加并使用**。
6. 之后你可以在 **模板社区** 顶部下拉一键切换不同社区源；在 **分享为模板** 弹窗顶部也可以看到并切换当前发布目标社区，防止误发。
