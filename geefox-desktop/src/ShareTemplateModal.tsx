import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Input, Modal } from "@arco-design/web-react";
import { Check, CircleAlert, ExternalLink, GitCommitHorizontal, Github, GitPullRequest, Info, LoaderCircle, Upload, X } from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { StudioSelect } from "@/components/ui/StudioSelect";
import { useI18n } from "@/i18n";
import type { GFlowWorkflow } from "@/protocol/types";
import { OFFICIAL_COMMUNITY_SOURCE, sourceRepositoryUrl } from "./templateCommunity";
import { TEMPLATE_SHARING_ERRORS as ERRORS } from "./templateSharingMessages";
import { TemplateCommunityCard } from "./TemplateCommunityCard";
import { TemplateShareBindings, useTemplateShareBindings } from "./TemplateShareBindings";
import { TEMPLATE_CATEGORIES, templateCategoryLabel } from "./templateSharingTypes";
import type {
  GitHubAccount,
  TemplateCommunitySource,
  TemplatePreview,
  TemplatePublishMode,
  TemplateRepoCapabilities,
  TemplateShareFailure,
  TemplateSubmission,
  TemplateUpdateOption,
  TemplateUpdateTarget,
} from "./templateSharingTypes";

const MAX_ICON_BYTES = 256 * 1024;
const MAX_COVER_EDGE = 1440;
const WEBP_DATA_PREFIX = "data:image/webp;base64,";

function SubmissionStatus({
  submission,
  updating,
  source,
}: {
  submission: TemplateSubmission | null;
  updating: boolean;
  source: TemplateCommunitySource;
}) {
  const { t } = useI18n();
  const isDirect = submission?.publishMode === "direct";
  const queued = submission?.state === "queued";
  const duplicate = Boolean(submission && !queued && (submission.existing || (submission.state !== "pending" && !isDirect)));
  const success = queued || (submission?.state === "pending" && !duplicate) || (isDirect && submission?.state === "published" && !submission.existing);
  const Icon = duplicate ? CircleAlert : success ? Check : LoaderCircle;
  let title = t(updating ? "正在提交模板更新…" : "正在分享到模板社区…");
  let detail = "";
  let link = "";
  const number = submission?.prNumber ?? submission?.url.match(/\/pull\/(\d+)\/?$/)?.[1];
  if (submission?.code === "update_pending") {
    title = t("已有更新正在审核");
    if (number) link = t("查看审核 PR #{number}", { number });
  } else if (submission?.state === "reserved") {
    title = t("重复分享已拒绝");
    detail = t("这份流程已有投稿请求，可在「我的分享」查看已有 PR。");
    link = t("查看首个投稿请求");
  } else if (submission && duplicate) {
    title = t("重复分享已拒绝");
    if (submission.state === "published") detail = t("这份流程已在模板社区上架。如果您是原作者，请点击「查看我的分享」，找到该模板后选择「更新模板」。");
    else if (submission.state === "closed") detail = t("这份流程的投稿已关闭。修改流程后可以重新提交。");
    else detail = t("这份流程已提交，正在等待审核。");
    if (number) link = t("查看已有 PR #{number}", { number });
    else link = t(submission.state === "published" ? "查看已上架模板" : "查看已有投稿");
  } else if (isDirect && success) {
    title = t(updating ? "模板新版已直接发布到主分支" : "模板已直接发布到主分支");
    detail = t("已推送到 {repo}，稍后即可在社区列表中看到。", { repo: `${source.owner}/${source.repo}` });
    link = t("查看仓库模板");
  } else if (success) {
    title = t(updating ? "模板更新已提交，正在等待审核" : "模板分享成功，正在等待审核~");
    if (number) link = t("查看审核 PR #{number}", { number });
  }
  return (
    <div role="status" className="desktop-template-share-status">
      <span className="desktop-template-share-status-icon" data-success={success || undefined}
        data-duplicate={duplicate || undefined} aria-hidden="true">
        <Icon size={28} className={submission ? undefined : "motion-safe:animate-spin"} />
      </span>
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
      {submission && link && <a className="studio-button" href={submission.url} target="_blank" rel="noreferrer"
        onClick={(event) => {
          if (window.dsCrawlerDesktop?.openExternalUrl) {
            event.preventDefault();
            void window.dsCrawlerDesktop.openExternalUrl(submission.url).catch(() => {});
          }
        }}>
        {link}<ExternalLink size={14} aria-hidden="true" />
      </a>}
    </div>
  );
}

async function encodeCover(file: File) {
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("invalid_icon");
    const sourceEdge = Math.max(image.width, image.height);
    let edge = Math.min(MAX_COVER_EDGE, sourceEdge);
    while (edge >= 1) {
      const scale = edge / sourceEdge;
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
      if (blob?.type !== "image/webp") throw new Error("invalid_icon");
      if (blob.size <= MAX_ICON_BYTES) {
        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("invalid_icon"));
          reader.onerror = () => reject(new Error("invalid_icon"));
          reader.readAsDataURL(blob);
        });
      }
      // Resize from the original on each pass so the review and detail views retain the same framing.
      edge = Math.floor(edge * 0.9 * Math.sqrt(MAX_ICON_BYTES / blob.size));
    }
    throw new Error("invalid_icon");
  } finally {
    image.close();
  }
}

export function ShareTemplateModal({
  workflow,
  initialTemplateId,
  localRules = [],
  sources = [OFFICIAL_COMMUNITY_SOURCE],
  activeSource = OFFICIAL_COMMUNITY_SOURCE,
  onPublished,
  onClose,
  onOpenHistory,
}: {
  workflow?: GFlowWorkflow;
  initialTemplateId?: string;
  localRules?: readonly { id: string; name: string; workflow?: GFlowWorkflow }[];
  sources?: readonly TemplateCommunitySource[];
  activeSource?: TemplateCommunitySource;
  onPublished?: (source: TemplateCommunitySource) => void;
  onClose: () => void;
  onOpenHistory: (sourceId?: string) => void;
}) {
  const { t, locale } = useI18n();
  const bridge = window.dsCrawlerDesktop?.templateSharing;
  const [draftId] = useState(() => globalThis.crypto.randomUUID());
  const [selectedSourceId, setSelectedSourceId] = useState(activeSource.id);
  const selectedSource = sources.find((item) => item.id === selectedSourceId) ?? activeSource;
  const [publishMode, setPublishMode] = useState<TemplatePublishMode>(selectedSource.isOfficial ? "pr" : selectedSource.defaultPublishMode);
  const [capabilities, setCapabilities] = useState<TemplateRepoCapabilities | null>(null);
  const [title, setTitle] = useState((workflow?.name ?? "").slice(0, 100));
  const [description, setDescription] = useState((workflow?.description ?? "").slice(0, 300));
  const [category, setCategory] = useState("");
  const [usage, setUsage] = useState("");
  const [icon, setIcon] = useState<string | undefined>();
  const [options, setOptions] = useState<TemplateUpdateOption[]>([]);
  const [targetId, setTargetId] = useState(initialTemplateId ?? "");
  const [target, setTarget] = useState<TemplateUpdateTarget | null>(null);
  const [targetFailure, setTargetFailure] = useState<TemplateShareFailure | null>(null);
  const [listFailure, setListFailure] = useState(false);
  const [statusAttempt, setStatusAttempt] = useState(0);
  const [reload, setReload] = useState(0);
  const [localSnapshot, setLocalSnapshot] = useState<GFlowWorkflow>();
  const [preserved, setPreserved] = useState<Set<string>>(() => new Set());
  const [coverAction, setCoverAction] = useState<"keep" | "replace" | "remove">("keep");
  const [preview, setPreview] = useState<(TemplatePreview & { keptCount: number }) | null>(null);
  const [account, setAccount] = useState<GitHubAccount | null>(null);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [working, setWorking] = useState<"icon" | "preview" | "oauth" | "publish" | "disconnect" | null>(null);
  const [submission, setSubmission] = useState<TemplateSubmission | null>(null);
  const [error, setError] = useState<TemplateShareFailure | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const draftBusy = useRef(false);
  const nextClick = useRef<{ x: number; y: number; time: number } | null>(null);
  const edited = useRef(false);
  const editsToRestore = useRef<{
    templateId: string; login: string; title?: string; description?: string; category?: string; usage?: string;
    cover?: { action: "replace" | "remove"; data?: string };
  } | null>(null);
  const localWorkflow = workflow ?? localSnapshot;
  const sourceWorkflow = localWorkflow ?? target?.workflow;
  const { profileParams, choices, hasLocalSettings } = useTemplateShareBindings(localWorkflow);
  const kept = choices.filter((choice) => preserved.has(choice.id));
  const canPush = Boolean(!selectedSource.isOfficial && capabilities?.sourceId === selectedSource.id && capabilities.canPush);
  const effectivePublishMode: TemplatePublishMode = !selectedSource.isOfficial && canPush && publishMode === "direct" ? "direct" : "pr";

  useEffect(() => {
    let current = true;
    alive.current = true;
    if (!bridge) {
      setConfigured(false);
    } else {
      void bridge.status().then((status) => {
        if (!current || !alive.current) return;
        if ("error" in status) {
          if (status.error === "reconnect") setConfigured(true);
          setError(status);
        } else {
          setConfigured(status.configured);
          setAccount(status.configured ? status.account : null);
        }
      }).catch(() => {
        if (current && alive.current) setError({ error: "status_unavailable" });
      });
    }
    return () => {
      current = false;
      alive.current = false;
    };
  }, [bridge, statusAttempt]);

  useEffect(() => {
    if (selectedSource.isOfficial) {
      setCapabilities({ sourceId: selectedSource.id, isOfficial: true, canPush: false, defaultBranch: "main" });
      setPublishMode("pr");
      return;
    }
    let current = true;
    setCapabilities(null);
    setPublishMode(selectedSource.defaultPublishMode);
    if (account && bridge?.repoCapabilities) {
      void bridge.repoCapabilities(selectedSource.id).then((result) => {
        if (!current) return;
        if ("error" in result) {
          setCapabilities({ sourceId: selectedSource.id, isOfficial: false, canPush: false, defaultBranch: selectedSource.branch || "main" });
          setPublishMode("pr");
          return;
        }
        setCapabilities(result);
        setPublishMode(result.canPush ? selectedSource.defaultPublishMode : "pr");
      }).catch(() => {
        if (current) {
          setCapabilities({ sourceId: selectedSource.id, isOfficial: false, canPush: false, defaultBranch: selectedSource.branch || "main" });
          setPublishMode("pr");
        }
      });
    }
    return () => { current = false; };
  }, [account, bridge, selectedSource.id, selectedSource.isOfficial, selectedSource.defaultPublishMode, selectedSource.branch]);

  useEffect(() => {
    let current = true;
    setOptions([]);
    setListFailure(false);
    if (account && bridge && !initialTemplateId) {
      void bridge.updateTargets(workflow, selectedSource.id).then((result) => {
        if (!current) return;
        if ("error" in result) {
          if (result.error === "reconnect") { setError(result); setPreview(null); setAccount(null); }
          else setListFailure(true);
          return;
        }
        setOptions(result.templates);
        if (result.suggestedId && !edited.current) {
          setTargetId(result.suggestedId);
          setPreview(null);
        }
      }).catch(() => { if (current) setListFailure(true); });
    }
    return () => { current = false; };
  }, [account, bridge, initialTemplateId, selectedSource.id, workflow, reload]);

  useEffect(() => {
    let current = true;
    setTarget(null);
    setTargetFailure(null);
    if (account && bridge && targetId) {
      void bridge.loadUpdate(targetId, selectedSource.id).then((result) => {
        if (!current) return;
        if ("error" in result) {
          if (result.error === "reconnect") { setError(result); setPreview(null); setAccount(null); }
          else setTargetFailure(result);
          return;
        }
        const saved = editsToRestore.current;
        const edits = saved?.templateId === result.id && saved.login === account.login ? saved : null;
        editsToRestore.current = null;
        setTarget(result);
        setTitle(edits?.title ?? result.title);
        setDescription(edits?.description ?? result.description);
        setCategory(edits?.category ?? result.category);
        setUsage(edits?.usage ?? result.usage);
        setIcon(edits?.cover ? edits.cover.data : result.cover);
        setCoverAction(edits?.cover?.action ?? "keep");
      }).catch(() => { if (current) setTargetFailure({ error: "update_unavailable" }); });
    }
    return () => { current = false; };
  }, [account, bridge, selectedSource.id, targetId, reload]);

  function changeTarget(id: string) {
    editsToRestore.current = null;
    edited.current = true;
    setTarget(null);
    setTargetId(id);
    setPreserved(new Set());
    setPreview(null);
    setError(null);
    setTargetFailure(null);
    if (!id) {
      setTitle((workflow?.name ?? "").slice(0, 100));
      setDescription((workflow?.description ?? "").slice(0, 300));
      setCategory("");
      setUsage("");
      setIcon(undefined);
      setCoverAction("keep");
    }
  }

  function changeSource(sourceId: string) {
    if (sourceId === selectedSourceId || working) return;
    setSelectedSourceId(sourceId);
    setTarget(null);
    setTargetId("");
    setOptions([]);
    setPreview(null);
    setError(null);
    setTargetFailure(null);
    setListFailure(false);
    edited.current = false;
  }

  const close = () => {
    if (working === "publish") return;
    alive.current = false;
    if (working === "oauth") void bridge?.cancelAuthorization().catch(() => {});
    void bridge?.discard(draftId).catch(() => {});
    onClose();
  };

  async function selectIcon(file: File) {
    edited.current = true;
    setError(null);
    setWorking("icon");
    try {
      const data = await encodeCover(file);
      if (alive.current) { setIcon(data); setCoverAction("replace"); }
    } catch {
      if (alive.current) setError({ error: "invalid_icon" });
    } finally {
      if (alive.current) setWorking(null);
    }
  }

  async function prepare(event: MouseEvent<HTMLButtonElement>) {
    if (!bridge || !account || !sourceWorkflow || !valid || !changed || working || draftBusy.current) return;
    nextClick.current = event.detail > 0 ? { x: event.clientX, y: event.clientY, time: event.timeStamp } : null;
    draftBusy.current = true;
    edited.current = true;
    setError(null);
    setWorking("preview");
    try {
      const next = await bridge.prepare({
        id: draftId,
        sourceId: selectedSource.id,
        title,
        description,
        category,
        usage,
        workflow: sourceWorkflow,
        ...(localWorkflow && { profileParams, preserveBindings: kept.map(({ nodeId, key }) => ({ nodeId, key })) }),
        icon: (!target || coverAction === "replace") ? icon?.slice(WEBP_DATA_PREFIX.length) : undefined,
        ...(target && { update: { templateId: target.id, baseTree: target.baseTree, cover: coverAction,
          keepWorkflow: !localWorkflow } }),
      });
      if (!alive.current) return;
      if ("error" in next) setError(next);
      else setPreview({ ...next, keptCount: kept.length });
    } catch {
      if (alive.current) setError({ error: "not_available" });
    } finally {
      draftBusy.current = false;
      if (alive.current) setWorking(null);
    }
  }

  async function authorize() {
    if (!bridge || configured !== true || working) return;
    setError(null);
    setWorking("oauth");
    try {
      const response = await bridge.authorize(locale.startsWith("zh"));
      if (!alive.current) return;
      if ("error" in response) {
        if (response.error !== "oauth_canceled") setError(response);
      } else {
        setAccount(response.account);
      }
    } catch {
      if (alive.current) setError({ error: "not_available" });
    } finally {
      if (alive.current) setWorking(null);
    }
  }

  async function disconnect() {
    if (!bridge) return;
    setError(null);
    setWorking("disconnect");
    try {
      const response = await bridge.disconnect();
      if (!alive.current) return;
      if ("error" in response) setError({ ...response, error: response.error });
      else {
        if (targetId) changeTarget(initialTemplateId ?? "");
        else { setPreview(null); setError(null); }
        setPreserved(new Set());
        edited.current = false;
        setAccount(null);
      }
    } catch {
      if (alive.current) setError({ error: "not_available" });
    } finally {
      if (alive.current) setWorking(null);
    }
  }

  async function submitWithMode(modeOverride?: TemplatePublishMode) {
    if (!bridge || !account || !preview || !alive.current || working || submission || draftBusy.current) return;
    draftBusy.current = true;
    setError(null);
    setWorking("publish");
    try {
      const chosenMode = modeOverride ?? effectivePublishMode;
      const response = await bridge.submit(preview.id, account.login, {
        sourceId: selectedSource.id,
        publishMode: selectedSource.isOfficial ? "pr" : chosenMode,
      });
      if (!alive.current) return;
      if ("error" in response) {
        if (response.error === "reconnect") { setAccount(null); setPreview(null); }
        setError(response);
      } else {
        setError(null);
        setSubmission(response);
        if (response.publishMode === "direct" && response.state === "published" && !response.existing) {
          onPublished?.(selectedSource);
        }
      }
    } catch {
      if (alive.current) setError({ error: "not_available" });
    } finally {
      draftBusy.current = false;
      if (alive.current) setWorking(null);
      else void bridge.discard(preview.id).catch(() => {});
    }
  }

  async function publish(event: MouseEvent<HTMLButtonElement>) {
    // A fast second click on Next can land on the newly mounted confirmation
    // button. Chromium may restart the native click count for the new element.
    const first = nextClick.current;
    if (event.detail > 1 || (event.detail === 1 && first && event.timeStamp - first.time < 500
      && Math.abs(event.clientX - first.x) <= 4 && Math.abs(event.clientY - first.y) <= 4)) return;
    await submitWithMode();
  }

  const valid = Boolean(sourceWorkflow && title.trim() && description.trim() && category && (!targetId || target));
  const changed = !target || Boolean(workflow || localSnapshot || coverAction !== "keep"
    || title.trim() !== target.title || description.trim() !== target.description
    || category !== target.category || usage.trim() !== target.usage.trim());
  const sharing = working === "publish";
  const finished = submission !== null;
  const failure = error ?? (account ? targetFailure : null);
  const failurePR = typeof failure?.prNumber === "number" && Number.isSafeInteger(failure.prNumber) && failure.prNumber > 0
    ? failure.prNumber : undefined;
  const problem = failure ? (ERRORS[failure.error] ?? ERRORS.github_failed)
    : configured === false ? (bridge ? ERRORS.not_configured : ERRORS.not_available) : "";
  const checkingConnection = configured === null && !error;
  const authorizing = working === "oauth";
  const submitLabel = effectivePublishMode === "direct"
    ? t(targetId ? "直接更新主分支" : "直接发布到主分支")
    : t(targetId ? "提交更新" : (selectedSource.isOfficial ? "提交公开审核" : "提交 PR"));
  const accountControls = account && <div className="desktop-template-share-preview-actions">
    <Github size={14} aria-hidden="true" /><span title={`@${account.login}`}>@{account.login}</span>
    <StudioButton className="studio-button" disabled={Boolean(working)} onClick={() => void disconnect()}>
      {t("切换账号")}
    </StudioButton>
  </div>;

  return (
    <Modal visible title={t(targetId ? "更新模板" : "分享为模板")} className="workbench-modal desktop-template-share"
      onCancel={close} maskClosable={false} closable={!sharing} focusLock autoFocus
      footer={!account || sharing ? null : <div className="desktop-template-share-footer" data-completed={finished || undefined}>
        {preview && !finished && (
          <StudioButton className="studio-button desktop-template-back" disabled={Boolean(working)} onClick={() => { setPreview(null); setError(null); }}>
            {t("返回编辑")}
          </StudioButton>
        )}
        <StudioButton className={finished ? "studio-button primary-button" : "studio-button"}
          onClick={close}>
          {finished ? t("完成") : t("取消")}
        </StudioButton>
        {finished && <StudioButton className="studio-button" onClick={() => { close(); onOpenHistory(selectedSource.id); }}>
          {t("查看我的分享")}
        </StudioButton>}
        {!finished && (!preview ? (
          <StudioButton key="next" className="studio-button primary-button" disabled={!valid || !changed || Boolean(working) || !bridge}
            onClick={prepare}>
            {t("下一步")}
          </StudioButton>
        ) : (
          <StudioButton key="submit" className="studio-button primary-button" disabled={Boolean(working)} onClick={publish}
            onKeyDown={(event) => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}>
            {submitLabel}
          </StudioButton>
        ))}
      </div>}>
      {!account ? (
        <section className="desktop-template-auth">
          <span className="desktop-template-auth-icon" aria-hidden="true">
            {checkingConnection || authorizing ? <LoaderCircle size={26} className="motion-safe:animate-spin" /> : <Github size={26} />}
          </span>
          <h3 role="status">{t(checkingConnection ? "正在检查 GitHub 连接…" : authorizing ? "等待 GitHub 授权" : "连接 GitHub 账号")}</h3>
          {!checkingConnection && configured === true && <p>{t(authorizing ? "请在浏览器完成 GitHub 授权，然后返回 DsCrawler。"
            : initialTemplateId ? "连接原投稿的 GitHub 账号以更新模板。" : "模板将以您的 GitHub 账号署名。授权后即可继续分享。")}</p>}
          {problem && <p role="alert" className="desktop-template-share-feedback" data-error>{t(problem)}</p>}
          {authorizing ? (
            <StudioButton className="studio-button" onClick={() => void bridge?.cancelAuthorization().catch(() => {})}>
              {t("取消授权")}
            </StudioButton>
          ) : configured === true ? (
            <StudioButton className="studio-button primary-button" onClick={() => void authorize()}>{t("前往 GitHub 授权")}</StudioButton>
          ) : configured === null && error ? (
            <StudioButton className="studio-button" onClick={() => { setError(null); setStatusAttempt((attempt) => attempt + 1); }}>
              {t("重试")}
            </StudioButton>
          ) : null}
        </section>
      ) : submission || sharing ? (
        <SubmissionStatus submission={sharing ? null : submission} updating={Boolean(targetId)} source={selectedSource} />
      ) : preview ? (
        <div className="desktop-template-share-preview">
          <div className="desktop-template-target-banner" data-official={selectedSource.isOfficial || undefined}>
            <Info size={14} aria-hidden="true" />
            <span>
              {t("目标社区：{name}", { name: selectedSource.isOfficial ? t("官方社区") : selectedSource.name })}
              {" ("}{selectedSource.owner}/{selectedSource.repo}{")"}
              {!selectedSource.isOfficial && ` · ${t(effectivePublishMode === "direct" ? "直接发布到主分支" : "提交 PR")}`}
            </span>
          </div>
          <p className="desktop-template-share-preview-copy">
            {effectivePublishMode === "direct"
              ? (target ? t("确认后将直接把新版 {version} 推送到目标仓库主分支。", { version: target.nextVersion })
                : t("确认后将直接发布到目标仓库主分支。"))
              : (target ? t("审核通过后，社区将显示新版 {version}。", { version: target.nextVersion })
                : t("若您的模板成功发布到社区，它在其他用户眼中是这样的。"))}
          </p>
          <TemplateCommunityCard title={preview.title} description={preview.description}
            category={t(templateCategoryLabel(category))} author={account?.login} icon={icon} workflow={sourceWorkflow} />
          {localWorkflow && preview.bindings.length > 0 && (
            <div className="desktop-template-share-tip">
              <Info size={15} aria-hidden="true" />
              <span>
                {preview.keptCount > 0 && t("已保留 {count} 项勾选的配置值。", { count: preview.keptCount })}{" "}
                {preview.bindings.length > preview.keptCount && t("有 {count} 项配置留空，供使用者导入后配置。", {
                  count: preview.bindings.length - preview.keptCount,
                })}
              </span>
            </div>
          )}
          {accountControls}
        </div>
      ) : (
        <div className="desktop-template-share-form" onChangeCapture={() => { edited.current = true; }}>
          {accountControls}
          <div className="desktop-template-share-field">
            <label id="template-share-community">{t("目标社区")}</label>
            {sources.length > 1 && !initialTemplateId ? (
              <StudioSelect aria-labelledby="template-share-community" value={selectedSource.id} disabled={Boolean(working)}
                onChange={(value: string) => changeSource(value)}>
                {sources.map((source) => (
                  <StudioSelect.Option key={source.id} value={source.id}>
                    {source.isOfficial ? t("官方社区") : source.name} ({source.owner}/{source.repo})
                  </StudioSelect.Option>
                ))}
              </StudioSelect>
            ) : (
              <div className="desktop-template-target-banner" data-official={selectedSource.isOfficial || undefined}>
                <Info size={14} aria-hidden="true" />
                <span>
                  {selectedSource.isOfficial ? t("官方社区") : selectedSource.name} ({selectedSource.owner}/{selectedSource.repo})
                </span>
              </div>
            )}
          </div>
          {!selectedSource.isOfficial && (
            <div className="desktop-template-share-field desktop-template-publish-mode">
              <label>{t("发布方式")}</label>
              <div
                className="canvas-view-tabs desktop-template-publish-mode-group"
                role="group"
                aria-label={t("发布方式")}
              >
                <StudioButton
                  type="button"
                  className="canvas-view-tab"
                  aria-pressed={effectivePublishMode === "pr"}
                  disabled={Boolean(working)}
                  onClick={() => setPublishMode("pr")}
                >
                  <GitPullRequest size={13} aria-hidden="true" />
                  <span>{t("提交 PR")}</span>
                </StudioButton>
                <StudioButton
                  type="button"
                  className="canvas-view-tab"
                  aria-pressed={effectivePublishMode === "direct"}
                  disabled={Boolean(working) || !canPush}
                  onClick={() => setPublishMode("direct")}
                >
                  <GitCommitHorizontal size={13} aria-hidden="true" />
                  <span>{t("直接发布到主分支")}</span>
                </StudioButton>
              </div>
              <span className="desktop-template-share-hint">
                {capabilities === null
                  ? t("正在检测仓库写入权限…")
                  : canPush
                    ? t("您拥有该仓库写入权限，可选择直接发布到主分支 {branch} 或提交 PR。", { branch: capabilities.defaultBranch })
                    : t("当前账号仅有只读权限，将自动通过 Fork 提交 PR。")}
              </span>
            </div>
          )}
          {options.length > 0 && !initialTemplateId && <div className="desktop-template-share-field">
            <label id="template-share-target">{t("发布到")}</label>
            <StudioSelect aria-labelledby="template-share-target" value={targetId || "new"} disabled={Boolean(working)}
              onChange={(value: string) => changeTarget(value === "new" ? "" : value)}>
              <StudioSelect.Option value="new">{t("新模板")}</StudioSelect.Option>
              <StudioSelect.OptGroup label={t("更新我的模板")}>{options.map((option) =>
                <StudioSelect.Option key={option.id} value={option.id}>{option.title}</StudioSelect.Option>)}</StudioSelect.OptGroup>
            </StudioSelect>
          </div>}
          {listFailure && <button type="button" className="desktop-template-inline-action" onClick={() => setReload((v) => v + 1)}>
            {t("重新读取我的模板")}
          </button>}
          {targetId && !target ? (
            <div className="desktop-template-target-loading" role="status">
              {!targetFailure && <LoaderCircle size={16} className="motion-safe:animate-spin" />}
              {targetFailure ? <StudioButton className="studio-button" disabled={Boolean(working)}
                onClick={() => setReload((v) => v + 1)}>{t("重试")}</StudioButton>
                : t("正在读取已上架的模板…")}
            </div>
          ) : <>
          {target && <p className="desktop-template-version-line">{t("发布新版 {version}（当前 {current}）", {
            version: target.nextVersion, current: target.version,
          })}</p>}
          {initialTemplateId && localRules.length > 0 && <div className="desktop-template-share-field">
            <label id="template-update-workflow">{t("模板流程")}</label>
            <StudioSelect aria-labelledby="template-update-workflow" value={localSnapshot?.id ?? "@published"} disabled={Boolean(working)}
              onChange={(id: string) => {
                const selected = localRules.find((rule) => rule.id === id);
                setPreserved(new Set());
                setError(null);
                if (!selected) {
                  setLocalSnapshot(undefined);
                  return;
                }
                if (selected.workflow) {
                  setLocalSnapshot(structuredClone(selected.workflow));
                  return;
                }
                void fetch(`/api/actuator/desktop/rules/${encodeURIComponent(selected.id)}`, { cache: "no-store" })
                  .then((resp) => (resp.ok ? resp.json() : null))
                  .then((detail) => {
                    if (detail?.workflow) setLocalSnapshot(structuredClone(detail.workflow));
                    else setError({ error: t("读取流程详情失败") });
                  })
                  .catch(() => setError({ error: t("读取流程详情失败") }));
              }}>
              <StudioSelect.Option value="@published">{t("保留已上架的流程")}</StudioSelect.Option>
              <StudioSelect.OptGroup label={t("使用本地流程")}>{localRules.map((rule) =>
                <StudioSelect.Option key={rule.id} value={rule.id}>{rule.name}</StudioSelect.Option>)}</StudioSelect.OptGroup>
            </StudioSelect>
          </div>}
          <div className="desktop-template-share-field">
            <label htmlFor="template-share-title">{t("模板名称")}</label>
            <Input id="template-share-title" maxLength={100} value={title} disabled={Boolean(working)} onChange={setTitle} />
          </div>
          <div className="desktop-template-share-field">
            <label htmlFor="template-share-description">{t("一句话简介")}</label>
            <Input id="template-share-description" maxLength={300} value={description} disabled={Boolean(working)} onChange={setDescription} />
          </div>
          <div className="desktop-template-share-field">
            <label id="template-share-category-label">{t("模板分类")}</label>
            <StudioSelect aria-labelledby="template-share-category-label" placeholder={t("选择分类")}
              value={category || undefined} disabled={Boolean(working)} onChange={(value) => { edited.current = true; setCategory(value); }}>
              {TEMPLATE_CATEGORIES.map(({ value, label }) => <StudioSelect.Option key={value} value={value}>{t(label)}</StudioSelect.Option>)}
            </StudioSelect>
          </div>
          <div className="desktop-template-share-field">
            <label htmlFor="template-share-usage">{t("使用说明（可选）")}</label>
            <Input.TextArea id="template-share-usage" rows={4} maxLength={8000} value={usage} disabled={Boolean(working)} onChange={setUsage}
              placeholder={t("说明适用场景、运行前需要填写的参数，以及预期输出。")} />
          </div>
          <div className="desktop-template-share-upload">
            {icon && <img className="desktop-template-share-icon" src={icon} alt={t("模板封面")} />}
            <input type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" ref={fileInput} hidden aria-label={t("选择模板封面")}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void selectIcon(file);
              }} />
            <StudioButton className="studio-button" disabled={Boolean(working)} onClick={() => fileInput.current?.click()}>
              <Upload size={14} />{t("上传封面（可选）")}
            </StudioButton>
            {icon && <StudioButton className="studio-icon-button" aria-label={t("移除模板封面")} disabled={Boolean(working)} onClick={() => {
              edited.current = true; setIcon(undefined); setCoverAction("remove");
            }}>
              <X size={14} />
            </StudioButton>}
            <span className="desktop-template-share-hint">{t("支持 PNG、JPG、WebP，上传后自动按原比例缩放和压缩。")}</span>
          </div>
          {localWorkflow && <TemplateShareBindings choices={choices} hasLocalSettings={hasLocalSettings} preserved={preserved} disabled={Boolean(working)}
            onToggle={(id, checked) => setPreserved((previous) => {
              const next = new Set(previous);
              if (checked) next.add(id);
              else next.delete(id);
              return next;
            })} />}
          </>}
        </div>
      )}
      {account && problem && !finished && <p role="alert" className="desktop-template-share-feedback" data-error>{t(problem)}</p>}
      {error?.error === "branch_protected" && preview && !finished && (
        <StudioButton className="studio-button" disabled={Boolean(working)} onClick={() => {
          setPublishMode("pr");
          void submitWithMode("pr");
        }}>
          {t("改用提交 PR 重试")}
        </StudioButton>
      )}
      {failurePR && !finished && <StudioButton className="studio-button" onClick={() => {
        void window.dsCrawlerDesktop?.openExternalUrl?.(`${sourceRepositoryUrl(selectedSource)}/pull/${failurePR}`).catch(() => {});
      }}>{t("查看已有 PR #{number}", { number: failurePR })}<ExternalLink size={13} /></StudioButton>}
      {error?.error === "update_stale" && !finished && <StudioButton className="studio-button" onClick={() => {
        if (account && target) {
          editsToRestore.current = {
            templateId: target.id, login: account.login,
            ...(title !== target.title && { title }),
            ...(description !== target.description && { description }),
            ...(category !== target.category && { category }),
            ...(usage !== target.usage && { usage }),
            ...(coverAction !== "keep" && { cover: { action: coverAction, data: icon } }),
          };
        }
        setError(null); setPreview(null); setReload((v) => v + 1);
      }}>{t("重新载入已上架版本")}</StudioButton>}
      {!finished && error && (error.httpStatus || error.operation || error.requestId) && (
        <details className="desktop-template-error-details">
          <summary>{t("技术详情")}</summary>
          <dl>
            {error.httpStatus && <><dt>HTTP</dt><dd>{error.httpStatus}</dd></>}
            {error.operation && <><dt>{t("GitHub 操作")}</dt><dd>{error.operation}</dd></>}
            {error.requestId && <><dt>{t("请求 ID")}</dt><dd>{error.requestId}</dd></>}
          </dl>
        </details>
      )}
    </Modal>
  );
}
