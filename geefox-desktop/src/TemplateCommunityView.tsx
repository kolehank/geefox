import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@arco-design/web-react";
import { BookOpen, CalendarDays, CircleAlert, Download, ExternalLink, Github, Layers, RefreshCw, Search, Settings2, Waypoints } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { StudioButton } from "@/components/ui/StudioButton";
import { StudioPagination } from "@/components/ui/StudioPagination";
import { StudioSelect } from "@/components/ui/StudioSelect";
import { useI18n } from "@/i18n";
import type { GFlowWorkflow } from "@/protocol/types";
import { DesktopPageHeading } from "./DesktopPageHeading";
import { DesktopCardGridSkeleton } from "./components/DesktopLoading";
import { DesktopRuleThumbnail } from "./DesktopRuleThumbnail";
import { TemplateCommunityCard, TemplateCoverImage } from "./TemplateCommunityCard";
import { compareVersions } from "./updatePreferences";
import {
  downloadTemplateWorkflow,
  loadTemplateCatalog,
  loadTemplateInstructions,
  loadTemplateWorkflow,
  OFFICIAL_COMMUNITY_SOURCE,
  OFFICIAL_SELF_HOST_GUIDE_URL,
  rawTemplateFile,
  readCachedTemplateCatalog,
  searchCommunityTemplates,
  sourceRepositoryUrl,
  templateSource,
  type CommunityMeta,
  type CommunityTemplate,
  type TemplateSort,
} from "./templateCommunity";
import { templateCategoryLabel, type TemplateCommunitySource } from "./templateSharingTypes";

const PAGE_SIZE = 12;

function CatalogCard({
  source,
  template,
  commit,
  onOpen,
}: {
  source: TemplateCommunitySource;
  template: CommunityTemplate;
  commit: string;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const [needsWorkflow, setNeedsWorkflow] = useState(!template.icon);
  const [workflow, setWorkflow] = useState<GFlowWorkflow | null>();
  useEffect(() => {
    if (!needsWorkflow) return;
    const controller = new AbortController();
    void loadTemplateWorkflow(commit, template.id, controller.signal, source)
      .then((value) => { if (!controller.signal.aborted) setWorkflow(value); })
      .catch(() => { if (!controller.signal.aborted) setWorkflow(null); });
    return () => controller.abort();
  }, [commit, needsWorkflow, source, template.id]);
  const icon = template.icon ? rawTemplateFile(commit, template.id, template.icon, source) : undefined;
  return <TemplateCommunityCard title={template.title} description={template.description}
    category={t(templateCategoryLabel(template.category))} author={template.author} icon={icon}
    workflow={workflow ?? undefined} loadingWorkflow={needsWorkflow && workflow === undefined}
    publishedAt={template.publishedAt} downloadCount={template.downloadCount}
    onOpen={onOpen} onIconError={() => setNeedsWorkflow(true)} />;
}

function TemplateDetailsModal({
  source,
  commit,
  template,
  currentVersion,
  onOpenExternal,
  onUse,
  onClose,
}: {
  source: TemplateCommunitySource;
  commit: string;
  template: CommunityTemplate;
  currentVersion: string;
  onOpenExternal: (url: string) => void;
  onUse: (workflow: GFlowWorkflow) => Promise<void>;
  onClose: () => void;
}) {
  const { t, formatDate, locale } = useI18n();
  const [workflow, setWorkflow] = useState<GFlowWorkflow | null>();
  const [instructions, setInstructions] = useState<string | null>();
  const [using, setUsing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [failedIcon, setFailedIcon] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setWorkflow(undefined);
    setInstructions(undefined);
    void loadTemplateWorkflow(commit, template.id, controller.signal, source)
      .then((result) => { if (!controller.signal.aborted) setWorkflow(result); })
      .catch(() => { if (!controller.signal.aborted) setWorkflow(null); });
    void loadTemplateInstructions(commit, template, controller.signal, source)
      .then((result) => { if (!controller.signal.aborted) setInstructions(result); })
      .catch(() => { if (!controller.signal.aborted) setInstructions(null); });
    return () => controller.abort();
  }, [commit, retry, source, template]);

  const sourceUrl = templateSource(commit, template.id, source);
  const icon = template.icon ? rawTemplateFile(commit, template.id, template.icon, source) : undefined;
  const cover = icon !== failedIcon ? icon : undefined;
  const isCompatible = !template.minimumDsCrawlerVersion || compareVersions(currentVersion, template.minimumDsCrawlerVersion) >= 0;

  return (
    <Modal visible title={template.title} className="workbench-modal desktop-template-community-modal desktop-template-details-modal"
      focusLock autoFocus closable={!using} escToExit={!using} maskClosable={!using}
      onCancel={() => { if (!using) onClose(); }}
      footer={<div className="desktop-template-community-modal-actions">
        <StudioButton className="studio-button" disabled={using} onClick={() => onOpenExternal(sourceUrl)}>
          <Github size={15} />{t("查看 GitHub 源文件")}
        </StudioButton>
        <StudioButton className="studio-button primary-button" disabled={!workflow || !isCompatible || using}
          onClick={async () => {
            if (!workflow || using) return;
            setUsing(true);
            try { await onUse(await downloadTemplateWorkflow(template, source) ?? workflow); }
            finally { setUsing(false); }
          }}>
          {using ? t("正在导入模板…") : t("使用模板")}
        </StudioButton>
      </div>}>
      <div className="desktop-template-community-modal-body">
        <div className="desktop-template-detail-overview">
          <div className="desktop-template-detail-profile" data-image={icon ? true : undefined}>
            {icon && <div className="desktop-template-detail-cover" data-template-media-loading={!cover && workflow === undefined || undefined}>
              {cover ? <TemplateCoverImage src={cover} onError={() => setFailedIcon(cover)} />
                : workflow ? <DesktopRuleThumbnail workflow={workflow} />
                : <Waypoints className="desktop-template-card-placeholder" size={27} aria-hidden="true" />}
            </div>}
            <div className="desktop-template-detail-summary">
              <div className="desktop-template-detail-byline">
                <span className="desktop-template-card-category">{t(templateCategoryLabel(template.category))}</span>
                <span>@{template.author}</span>
              </div>
              <p className="desktop-template-community-description">{template.description}</p>
            </div>
          </div>
          <ul className="desktop-template-detail-meta">
            <li><Layers size={14} aria-hidden="true" />{t("版本 {version}", { version: template.version })}</li>
            {template.publishedAt && <li><CalendarDays size={14} aria-hidden="true" /><time dateTime={template.publishedAt}>
              {t("发布于 {date}", { date: formatDate(template.publishedAt) })}
            </time></li>}
            {template.updatedAt && template.updatedAt !== template.publishedAt && <li><time dateTime={template.updatedAt}>
              {t("更新于 {date}", { date: formatDate(template.updatedAt) })}
            </time></li>}
            {template.downloadCount !== undefined && <li>
              <Download size={14} aria-hidden="true" />{t("下载 {count} 次", { count: template.downloadCount.toLocaleString(locale) })}
            </li>}
            {template.minimumDsCrawlerVersion && <li>{t("DsCrawler {version} 或更新版本", { version: template.minimumDsCrawlerVersion })}</li>}
          </ul>
        </div>
        {!isCompatible && <p role="status" className="desktop-template-detail-warning">
          <CircleAlert size={16} aria-hidden="true" />
          {t("请升级 DsCrawler 后使用此模板。")}
        </p>}
        <div className="desktop-template-detail-content">
          <section className="desktop-template-detail-section desktop-template-detail-card">
            <h3><Waypoints size={16} aria-hidden="true" />{t("流程预览")}</h3>
            <div className="desktop-rule-preview desktop-template-detail-diagram" data-template-media-loading={workflow === undefined || undefined}
              aria-busy={workflow === undefined}>
              {workflow
                ? <DesktopRuleThumbnail workflow={workflow} showLabels />
                : <p role="status">{t(workflow === undefined ? "正在读取流程…" : "暂时无法读取流程。")}</p>}
            </div>
          </section>
          <section className="desktop-template-detail-section desktop-template-detail-card">
            <h3><BookOpen size={16} aria-hidden="true" />{t("使用说明")}</h3>
            {instructions ? <div className="desktop-template-instructions">
              <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
                img: () => null,
                a: ({ href, children }) => href?.startsWith("https://")
                  ? <a href={href} onClick={(event) => { event.preventDefault(); onOpenExternal(href); }}>{children}</a>
                  : <span>{children}</span>,
              }}>{instructions}</ReactMarkdown>
            </div> : <p className="desktop-template-community-hint">
              {t(instructions === undefined ? "正在读取使用说明…" : instructions === null ? "暂时无法读取使用说明。" : "这个作者很懒，没有编写使用说明~")}
            </p>}
          </section>
        </div>
        {(workflow === null || instructions === null) && <div>
          <StudioButton className="studio-button" onClick={() => setRetry((value) => value + 1)}>{t("重试")}</StudioButton>
        </div>}
      </div>
    </Modal>
  );
}

function CommunityIntroModal({
  source,
  meta,
  onClose,
  onOpenExternal,
}: {
  source: TemplateCommunitySource;
  meta?: CommunityMeta;
  onClose: () => void;
  onOpenExternal: (url: string) => void;
}) {
  const { t } = useI18n();
  const repoUrl = sourceRepositoryUrl(source);
  const displayName = source.isOfficial ? t("模板社区") : (meta?.name || source.name);
  const description = source.isOfficial
    ? t("DsCrawler模板社区是一个开源共享的流程模板社区，您可以在这里查找符合您需求的模板并直接使用，也可以向他人分享您设计的流程模板，展现您高超的技术，让我们乐于分享，让社区生态更加丰富！")
    : (meta?.description || source.description || t("当前正在浏览第三方 GitHub 模板社区仓库：{repo}。", { repo: `${source.owner}/${source.repo}` }));
  return (
    <Modal visible title={t("社区简介")} className="workbench-modal desktop-template-community-modal"
      focusLock autoFocus onCancel={onClose}
      footer={<div className="desktop-template-community-modal-actions">
        <StudioButton className="studio-button" onClick={() => onOpenExternal(OFFICIAL_SELF_HOST_GUIDE_URL)}>
          <BookOpen size={15} />{t("搭建社区指南")}
        </StudioButton>
        <StudioButton className="studio-button" onClick={() => onOpenExternal(repoUrl)}>
          <ExternalLink size={15} />{t("访问 GitHub 模板仓库")}
        </StudioButton>
        <StudioButton className="studio-button primary-button" onClick={onClose}>{t("完成")}</StudioButton>
      </div>}>
      <div className="desktop-template-community-modal-body">
        <section className="desktop-template-detail-section">
          <h3>{displayName}</h3>
          <p>{description}</p>
          {!source.isOfficial && (
            <p className="desktop-template-community-hint">{t("仓库地址：{repo}", { repo: `${source.owner}/${source.repo}${source.branch ? ` @ ${source.branch}` : ""}` })}</p>
          )}
        </section>
        <section className="desktop-template-detail-section">
          <h3>{t("使用模板")}</h3>
          <p>{t("您可以在模板社区打开模板详情，查看流程和使用说明。如果模板符合您的需求，您可点击「使用模板」，DsCrawler 会创建一份可编辑的本地流程。")}</p>
        </section>
        <section className="desktop-template-detail-section">
          <h3>{t("贡献模板")}</h3>
          {source.isOfficial ? (
            <>
              <p>{t("若您想要分享您的流程模板，您可在流程管理或流程编排中选择「分享为模板」，确认分享后会提交审核。审核通过并合并后，模板会显示在社区中供他人使用。")}</p>
              <p>{t("发布新版时，可从「我的分享」点击「更新模板」，或直接分享已关联流程的最新修改。")}</p>
            </>
          ) : (
            <p>{t("授权 GitHub 账号后，您可以直接向当前第三方社区源分享或更新模板。无写入权限时将自动通过 Fork 提交 PR；拥有写入权限时还可切换为直接发布到主分支。")}</p>
          )}
        </section>
      </div>
    </Modal>
  );
}

export default function TemplateCommunityView({
  currentVersion,
  activeSource = OFFICIAL_COMMUNITY_SOURCE,
  refreshTick = 0,
  onOpenManageSources,
  onOpenExternal,
  onOpenMyShares,
  onUse,
}: {
  currentVersion: string;
  activeSource?: TemplateCommunitySource;
  refreshTick?: number;
  onOpenManageSources?: () => void;
  onOpenExternal: (url: string) => void;
  onOpenMyShares: () => void;
  onUse: (workflow: GFlowWorkflow) => Promise<void>;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState(() => readCachedTemplateCatalog(activeSource));
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [retry, setRetry] = useState(0);
  const [dialog, setDialog] = useState<{ kind: "intro" } | { kind: "details"; commit: string; template: CommunityTemplate } | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [sort, setSort] = useState<TemplateSort>("published");
  const [page, setPage] = useState(1);
  const grid = useRef<HTMLDivElement>(null);
  const refreshCatalog = () => setRetry((value) => value + 1);
  const loading = status === "loading";

  useEffect(() => {
    setCatalog(readCachedTemplateCatalog(activeSource));
    setQuery("");
    setCategory("all");
    setPage(1);
    setDialog(null);
  }, [activeSource.id, activeSource.owner, activeSource.repo, activeSource.branch]);

  useEffect(() => {
    let controller: AbortController;
    function refresh() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      setStatus("loading");
      void loadTemplateCatalog(signal, activeSource).then((result) => {
        if (signal.aborted) return;
        setCatalog(result);
        setStatus("ready");
      }).catch(() => { if (!signal.aborted) setStatus("error"); });
    }
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [retry, refreshTick, activeSource]);

  const templates = catalog?.templates ?? [];
  const categories = [...new Set(templates.map(({ category }) => category))];
  const filtered = useMemo(() => searchCommunityTemplates(catalog?.templates ?? [], query, category === "all" ? "" : category, sort),
    [catalog, query, category, sort]);
  const lastPage = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, lastPage);
  const visible = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  useLayoutEffect(() => {
    if (grid.current) grid.current.scrollTop = 0;
  }, [currentPage, query, category, sort]);

  return (
    <section className="desktop-page-view desktop-rules-view desktop-template-community" aria-label={t("模板社区")}>
      <DesktopPageHeading
        title={t("模板社区")}
        description={activeSource.isOfficial
          ? t("发现并使用社区分享的流程模板。")
          : t("当前社区源：{repo}", { repo: `${activeSource.owner}/${activeSource.repo}` })}
      >
        <div className="desktop-community-heading-actions">
          {onOpenManageSources && (
            <StudioButton className="studio-button" onClick={onOpenManageSources} title={t("管理社区源")}>
              <Settings2 size={15} aria-hidden="true" />{t("社区源")}
            </StudioButton>
          )}
          <StudioButton className="studio-button" onClick={() => setDialog({ kind: "intro" })}>{t("社区简介")}</StudioButton>
          <StudioButton className="studio-button" onClick={onOpenMyShares}>{t("我的分享")}</StudioButton>
          <StudioButton className="studio-button primary-button" onClick={refreshCatalog} disabled={loading} aria-busy={loading}>
            <RefreshCw size={15} aria-hidden="true" className={loading ? "motion-safe:animate-spin" : undefined} />{t("刷新")}
          </StudioButton>
        </div>
      </DesktopPageHeading>
      <div className="desktop-surface-card desktop-rules-panel">
        <div className="desktop-panel-toolbar desktop-template-community-toolbar">
          <div className="desktop-search-box">
            <Search size={14} />
            <input type="search" aria-label={t("搜索模板")} placeholder={t("搜索模板名称、简介或作者…")} value={query}
              onChange={(event) => { setPage(1); setQuery(event.target.value); }} />
          </div>
          <StudioSelect className="desktop-template-community-filter" aria-label={t("模板分类")} value={category}
            onChange={(value) => { setPage(1); setCategory(value); }}>
            <StudioSelect.Option value="all">{t("全部分类")}</StudioSelect.Option>
            {categories.map((value) => <StudioSelect.Option key={value} value={value}>{t(templateCategoryLabel(value))}</StudioSelect.Option>)}
          </StudioSelect>
          <StudioSelect className="desktop-template-community-filter" aria-label={t("模板排序")} value={sort}
            onChange={(value: TemplateSort) => { setPage(1); setSort(value); }}>
            <StudioSelect.Option value="published">{t("按发布时间")}</StudioSelect.Option>
            <StudioSelect.Option value="downloads">{t("按下载量")}</StudioSelect.Option>
          </StudioSelect>
        </div>
        {catalog && status === "error" && <div role="status" className="desktop-template-community-offline">
          <span>{t("暂时无法更新，正在显示上次加载的模板。")}</span>
          <StudioButton className="studio-button" onClick={refreshCatalog}>{t("重试")}</StudioButton>
        </div>}
        <div className="desktop-rules-grid" ref={grid} role="region" tabIndex={0} aria-label={t("模板列表")}>
          {status === "loading" && !catalog ? (
            <DesktopCardGridSkeleton count={6} />
          ) : (
            <>
              {visible.length === 0 && <div className="desktop-rules-empty desktop-template-community-empty" role="status">
                {status === "error" && !catalog
                  ? <>{t("暂时无法加载模板社区。")} <StudioButton className="studio-button" onClick={refreshCatalog}>{t("重试")}</StudioButton></>
                  : t(templates.length ? "没有匹配的模板。" : "社区暂无已发布的模板。")}
              </div>}
              {catalog && visible.map((template) => <CatalogCard key={`${activeSource.id}:${catalog.commit}:${template.id}`}
                source={activeSource} commit={catalog.commit}
                template={template} onOpen={() => setDialog({ kind: "details", commit: catalog.commit, template })} />)}
            </>
          )}
        </div>
        <StudioPagination as="footer" className="desktop-pagination" ariaLabel={t("模板分页")}
          page={currentPage} totalPages={lastPage} totalItems={filtered.length} itemUnit={t("个模板")}
          onPageChange={setPage} />
      </div>
      {dialog?.kind === "details" && <TemplateDetailsModal source={activeSource} commit={dialog.commit} template={dialog.template}
        currentVersion={currentVersion} onUse={onUse} onOpenExternal={onOpenExternal} onClose={() => setDialog(null)} />}
      {dialog?.kind === "intro" && <CommunityIntroModal source={activeSource} meta={catalog?.meta}
        onOpenExternal={onOpenExternal} onClose={() => setDialog(null)} />}
    </section>
  );
}
