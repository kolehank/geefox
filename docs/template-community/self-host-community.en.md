# Self-Hosting a DsCrawler Template Community

DsCrawler Desktop supports any **public** GitHub repository as a template community source. You can **fork the official repository** or start from a **clean empty repository**.

> **Zero OAuth setup required**: Users authorize GitHub once inside DsCrawler Desktop (`public_repo` scope). That authorization works across the official community and every public third-party community—no separate OAuth App or Personal Access Token (PAT) is needed.

---

## 1. Choose How to Create the Repository

### Option A: Fork the Official Repository (Recommended)

1. Open [`kolehank/dscrawler-templates`](https://github.com/kolehank/dscrawler-templates) and click **Fork**.
2. Choose your personal account or GitHub Organization and keep visibility set to **Public**.
3. (Optional) Remove any official templates under `templates/` that you do not need.

### Option B: Create a Clean Repository

1. Create a new **Public** GitHub repository (for example, `my-org/dscrawler-templates`) with default branch `main`.
2. Add the following files:
   - `templates/.gitkeep`
   - `community.json` (see [`community.example.json`](./community.example.json))
   - `.github/workflows/build-index.yml` (see [`workflows/build-index.yml`](./workflows/build-index.yml))
   - `.github/workflows/validate-pr.yml` (see [`workflows/validate-pr.yml`](./workflows/validate-pr.yml))

---

## 2. Enable GitHub Pages Index & PR Validation (Recommended, Optional)

> Even without GitHub Pages or Actions, DsCrawler Desktop automatically falls back to reading, downloading, sharing, and updating templates via the GitHub API. Enabling Pages provides fast cached loading and avoids anonymous API rate limits.

1. Open the **Actions** tab in your repository and click **Enable workflows** (GitHub disables Actions on forks by default).
2. Place [`workflows/build-index.yml`](./workflows/build-index.yml) and [`workflows/validate-pr.yml`](./workflows/validate-pr.yml) under `.github/workflows/`.
   - Both workflows use `${{ github.repository }}` and `${{ github.repository_owner }}` with no hardcoded repo names.
3. Open **Settings → Pages** and set **Source** to **GitHub Actions**.
4. Trigger **Build Template Community Index** once (or push to `main`). Your index URL will be:
   ```
   https://<owner>.github.io/<repo>/index.json
   ```

---

## 3. Optional `community.json`

Add a `community.json` file at the repository root so DsCrawler Desktop can automatically display your community name, description, and preferred publish mode:

```json
{
  "schemaVersion": 1,
  "name": "My DsCrawler Template Community",
  "description": "Shared DsCrawler workflow templates for our team and community",
  "homepage": "https://github.com/<owner>/<repo>",
  "defaultPublishMode": "pr"
}
```

---

## 4. Repository Directory Protocol

Each template lives under `templates/<templateId>/`:

```text
templates/
└── <templateId>/
    ├── manifest.json         # required, max 8 KB
    ├── workflow.gflow.json   # required, max 2 MB, gflow v1.0
    ├── README.md             # required, max 48 KB
    └── icon.webp / icon.png  # optional, max 256 KB
```

---

## 5. Permissions & Publish Modes

| Account Access | Submit PR (default) | Direct Push to Main |
|---|---|---|
| **Read-only user** | Automatically forks → pushes branch → opens cross-fork PR | Disabled |
| **Write access (Owner / Collaborator / Maintainer)** | Creates branch in target repo → opens same-repo PR | Commits directly to default branch (`force: false`; falls back with one click to PR if branch protection is enabled) |

---

## 6. Connect in DsCrawler Desktop

1. Open **Template Community** in DsCrawler Desktop.
2. Click **Sources** (or select **Manage sources…** in the source switcher dropdown).
3. Click **Add source**, paste `owner/repo` or the GitHub URL, and click **Inspect repo**.
4. Choose the default publish mode (**Submit PR** or **Push to main branch**) and click **Add & switch**.
5. Switch communities anytime from the top dropdown. In **Share as Template**, the active target community is always displayed at the top to prevent accidental cross-posting.
