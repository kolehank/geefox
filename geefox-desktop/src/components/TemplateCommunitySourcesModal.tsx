import { useState } from "react";
import { Input, Modal } from "@arco-design/web-react";
import { Check, CircleAlert, ExternalLink, GitCommitHorizontal, GitPullRequest, LoaderCircle, Pencil, Plus, Trash2 } from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { useI18n } from "@/i18n";
import { OFFICIAL_SELF_HOST_GUIDE_URL, OFFICIAL_SOURCE_ID } from "../templateCommunity";
import { TEMPLATE_SHARING_ERRORS } from "../templateSharingMessages";
import type {
  TemplateCommunityInspection,
  TemplateCommunitySource,
  TemplateCommunitySourceState,
  TemplatePublishMode,
} from "../templateSharingTypes";

export function TemplateCommunitySourcesModal({
  sources,
  activeSourceId,
  onStateChange,
  onOpenExternal,
  onClose,
}: {
  sources: readonly TemplateCommunitySource[];
  activeSourceId: string;
  onStateChange: (state: TemplateCommunitySourceState) => void;
  onOpenExternal: (url: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const bridge = window.dsCrawlerDesktop?.templateSources;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [repoInput, setRepoInput] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [description, setDescription] = useState("");
  const [homepage, setHomepage] = useState("");
  const [defaultPublishMode, setDefaultPublishMode] = useState<TemplatePublishMode>("pr");
  const [inspection, setInspection] = useState<TemplateCommunityInspection | null>(null);
  const [busy, setBusy] = useState<"inspect" | "save" | "switch" | "delete" | null>(null);
  const [error, setError] = useState<string>("");

  function resetForm() {
    setEditingId(null);
    setRepoInput("");
    setName("");
    setBranch("");
    setDescription("");
    setHomepage("");
    setDefaultPublishMode("pr");
    setInspection(null);
    setError("");
  }

  function startAdd() {
    resetForm();
    setShowForm(true);
  }

  function startEdit(source: TemplateCommunitySource) {
    setEditingId(source.id);
    setRepoInput(`${source.owner}/${source.repo}`);
    setName(source.name);
    setBranch(source.branch ?? "");
    setDescription(source.description ?? "");
    setHomepage(source.homepage ?? "");
    setDefaultPublishMode(source.defaultPublishMode);
    setInspection(null);
    setError("");
    setShowForm(true);
  }

  async function handleInspect() {
    if (!bridge || !repoInput.trim() || busy) return;
    setBusy("inspect");
    setError("");
    setInspection(null);
    try {
      const result = await bridge.inspect(repoInput.trim(), branch.trim() || undefined);
      if ("error" in result) {
        setError(TEMPLATE_SHARING_ERRORS[result.error] ?? TEMPLATE_SHARING_ERRORS.network_failed);
        return;
      }
      setInspection(result);
      setRepoInput(`${result.owner}/${result.repo}`);
      if (!name.trim()) setName(result.name);
      if (!description.trim() && result.description) setDescription(result.description);
      if (!homepage.trim() && result.homepage) setHomepage(result.homepage);
      if (!editingId && result.defaultPublishMode) setDefaultPublishMode(result.defaultPublishMode);
    } catch {
      setError(TEMPLATE_SHARING_ERRORS.network_failed);
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    if (!bridge || !repoInput.trim() || busy) return;
    setBusy("save");
    setError("");
    try {
      const result = await bridge.save({
        id: editingId ?? undefined,
        repoInput: repoInput.trim(),
        name: name.trim() || undefined,
        branch: branch.trim(),
        description: description.trim() || undefined,
        homepage: homepage.trim() || undefined,
        defaultPublishMode,
        activate: !editingId,
      });
      if ("error" in result) {
        setError(TEMPLATE_SHARING_ERRORS[result.error] ?? TEMPLATE_SHARING_ERRORS.invalid_source);
        return;
      }
      onStateChange({ activeSourceId: result.activeSourceId, sources: result.sources });
      setShowForm(false);
      resetForm();
    } catch {
      setError(TEMPLATE_SHARING_ERRORS.invalid_source);
    } finally {
      setBusy(null);
    }
  }

  async function handleSelect(sourceId: string) {
    if (!bridge || busy || sourceId === activeSourceId) return;
    setBusy("switch");
    setError("");
    try {
      const result = await bridge.setActive(sourceId);
      if ("error" in result) {
        setError(TEMPLATE_SHARING_ERRORS[result.error] ?? TEMPLATE_SHARING_ERRORS.source_not_found);
        return;
      }
      onStateChange(result);
    } finally {
      setBusy(null);
    }
  }

  async function handleRemove(source: TemplateCommunitySource) {
    if (!bridge || busy || source.isOfficial || source.id === OFFICIAL_SOURCE_ID) return;
    setBusy("delete");
    setError("");
    try {
      const result = await bridge.remove(source.id);
      if ("error" in result) {
        setError(TEMPLATE_SHARING_ERRORS[result.error] ?? TEMPLATE_SHARING_ERRORS.source_not_found);
        return;
      }
      onStateChange(result);
      if (editingId === source.id) {
        setShowForm(false);
        resetForm();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      visible
      title={t("管理模板社区源")}
      className="workbench-modal desktop-template-community-modal desktop-template-sources-modal"
      focusLock
      autoFocus
      onCancel={onClose}
      footer={
        <div className="desktop-template-sources-footer">
          <a
            className="desktop-template-inline-link"
            href={OFFICIAL_SELF_HOST_GUIDE_URL}
            onClick={(event) => {
              event.preventDefault();
              onOpenExternal(OFFICIAL_SELF_HOST_GUIDE_URL);
            }}
          >
            <ExternalLink size={13} aria-hidden="true" />
            {t("如何搭建自己的模板社区？")}
          </a>
          <div className="desktop-template-community-modal-actions">
            {!showForm && bridge && (
              <StudioButton className="studio-button" disabled={Boolean(busy)} onClick={startAdd}>
                <Plus size={14} aria-hidden="true" />
                {t("添加社区源")}
              </StudioButton>
            )}
            <StudioButton className="studio-button primary-button" onClick={onClose}>
              {t("完成")}
            </StudioButton>
          </div>
        </div>
      }
    >
      <div className="desktop-template-sources-body">
        <p className="desktop-template-sources-lead">
          {t("内置官方模板社区，也可接入任意公开的 GitHub 仓库或 Fork 仓库。授权一次 GitHub 账号即可在所有公开社区源之间分享与更新模板。")}
        </p>

        <ul className="desktop-template-sources-list" aria-label={t("已配置的社区源")}>
          {sources.map((source) => {
            const active = source.id === activeSourceId;
            return (
              <li key={source.id} className="desktop-template-source-row" data-active={active || undefined}>
                <div className="desktop-template-source-info">
                  <div className="desktop-template-source-heading">
                    <strong>{source.isOfficial ? t("官方社区") : source.name}</strong>
                    {source.isOfficial && <span className="desktop-template-source-badge">{t("官方")}</span>}
                    {active && <span className="desktop-template-source-badge" data-variant="active">{t("当前")}</span>}
                    {!source.isOfficial && (
                      <span className="desktop-template-source-badge" data-variant="mode">
                        {t(source.defaultPublishMode === "direct" ? "直推主分支" : "提交 PR")}
                      </span>
                    )}
                  </div>
                  <div className="desktop-template-source-meta">
                    <span>{source.owner}/{source.repo}</span>
                    {source.branch && <span>· {source.branch}</span>}
                  </div>
                </div>
                <div className="desktop-template-source-actions">
                  {!active && (
                    <StudioButton className="studio-button" disabled={Boolean(busy)} onClick={() => void handleSelect(source.id)}>
                      {t("切换")}
                    </StudioButton>
                  )}
                  {!source.isOfficial && bridge && (
                    <>
                      <StudioButton
                        className="studio-icon-button"
                        aria-label={t("编辑社区源")}
                        disabled={Boolean(busy)}
                        onClick={() => startEdit(source)}
                      >
                        <Pencil size={14} />
                      </StudioButton>
                      <StudioButton
                        className="studio-icon-button"
                        aria-label={t("删除社区源")}
                        disabled={Boolean(busy)}
                        onClick={() => void handleRemove(source)}
                      >
                        <Trash2 size={14} />
                      </StudioButton>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>

        {!bridge && (
          <p className="desktop-template-share-hint">
            {t("请在 DsCrawler 桌面端中添加或管理自定义社区源。")}
          </p>
        )}

        {showForm && bridge && (
          <div className="desktop-template-source-form">
            <div className="desktop-template-source-form-header">
              <h3>{t(editingId ? "编辑社区源" : "添加第三方社区源")}</h3>
            </div>
            <div className="desktop-template-share-field">
              <label htmlFor="community-source-repo">{t("GitHub 仓库地址")}</label>
              <div className="desktop-template-source-repo-row">
                <Input
                  id="community-source-repo"
                  value={repoInput}
                  disabled={Boolean(busy)}
                  placeholder="owner/repo 或 https://github.com/owner/repo"
                  onChange={(value) => {
                    setRepoInput(value);
                    setInspection(null);
                    setError("");
                  }}
                />
                <StudioButton
                  className="studio-button"
                  disabled={!repoInput.trim() || Boolean(busy)}
                  onClick={() => void handleInspect()}
                >
                  {busy === "inspect" ? <LoaderCircle size={14} className="motion-safe:animate-spin" /> : null}
                  {t("检测仓库")}
                </StudioButton>
              </div>
            </div>

            {inspection && (
              <div className="desktop-template-source-inspection" role="status">
                <Check size={15} aria-hidden="true" />
                <div>
                  <strong>{inspection.owner}/{inspection.repo}</strong>
                  <span>
                    {" · "}
                    {t(inspection.isFork ? "Fork 仓库" : "独立仓库")}
                    {" · "}
                    {t("默认分支 {branch}", { branch: inspection.branch })}
                    {" · "}
                    {t(inspection.hasPagesIndex ? "已开启 Pages 索引" : "将通过 GitHub API 读取")}
                    {inspection.canPush ? ` · ${t("可写入")}` : ` · ${t("只读（可通过 PR 贡献）")}`}
                  </span>
                </div>
              </div>
            )}

            <div className="desktop-template-source-grid">
              <div className="desktop-template-share-field">
                <label htmlFor="community-source-name">{t("显示名称（可选）")}</label>
                <Input
                  id="community-source-name"
                  maxLength={80}
                  value={name}
                  disabled={Boolean(busy)}
                  placeholder={t("默认使用仓库名或 community.json 中的名称")}
                  onChange={setName}
                />
              </div>
              <div className="desktop-template-share-field">
                <label htmlFor="community-source-branch">{t("分支（可选）")}</label>
                <Input
                  id="community-source-branch"
                  maxLength={128}
                  value={branch}
                  disabled={Boolean(busy)}
                  placeholder={t("留空自动使用默认分支")}
                  onChange={(value) => {
                    setBranch(value);
                    setInspection(null);
                  }}
                />
              </div>
            </div>

            <div className="desktop-template-share-field">
              <label>{t("默认发布方式")}</label>
              <div
                className="canvas-view-tabs desktop-template-publish-mode-group"
                role="group"
                aria-label={t("默认发布方式")}
              >
                <StudioButton
                  type="button"
                  className="canvas-view-tab"
                  aria-pressed={defaultPublishMode === "pr"}
                  disabled={Boolean(busy)}
                  onClick={() => setDefaultPublishMode("pr")}
                >
                  <GitPullRequest size={13} aria-hidden="true" />
                  <span>{t("提交 PR（推荐）")}</span>
                </StudioButton>
                <StudioButton
                  type="button"
                  className="canvas-view-tab"
                  aria-pressed={defaultPublishMode === "direct"}
                  disabled={Boolean(busy)}
                  onClick={() => setDefaultPublishMode("direct")}
                >
                  <GitCommitHorizontal size={13} aria-hidden="true" />
                  <span>{t("直接发布到主分支")}</span>
                </StudioButton>
              </div>
              <span className="desktop-template-share-hint">
                {t("「直接发布到主分支」仅对拥有该仓库写入权限且未开启分支保护规则的账号生效；分享时仍可随时切换。")}
              </span>
            </div>

            {error && (
              <p role="alert" className="desktop-template-share-feedback" data-error>
                <CircleAlert size={14} aria-hidden="true" /> {t(error)}
              </p>
            )}

            <div className="desktop-template-source-form-actions">
              <StudioButton className="studio-button" disabled={Boolean(busy)} onClick={() => { setShowForm(false); resetForm(); }}>
                {t("取消")}
              </StudioButton>
              <StudioButton className="studio-button primary-button" disabled={!repoInput.trim() || Boolean(busy)} onClick={() => void handleSave()}>
                {busy === "save" ? <LoaderCircle size={14} className="motion-safe:animate-spin" /> : null}
                {t(editingId ? "保存修改" : "添加并使用")}
              </StudioButton>
            </div>
          </div>
        )}

        {!showForm && error && (
          <p role="alert" className="desktop-template-share-feedback" data-error>
            <CircleAlert size={14} aria-hidden="true" /> {t(error)}
          </p>
        )}
      </div>
    </Modal>
  );
}
