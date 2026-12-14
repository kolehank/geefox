import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Modal } from "@arco-design/web-react";
import { Check, ChevronRight, CircleAlert, Clock, ExternalLink, Github, Layers, LoaderCircle, RefreshCw, SquarePen, X } from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { useI18n } from "@/i18n";
import { TEMPLATE_SHARING_ERRORS } from "./templateSharingMessages";
import type { TemplateShareFailure, TemplateShareHistory, TemplateShareRecord } from "./templateSharingTypes";

const repository = "https://github.com/kolehank/dscrawler-templates";
const shareStatus = {
  reviewing: { label: "审核中", Icon: Clock },
  duplicate: { label: "重复", Icon: CircleAlert },
  published: { label: "分享成功", Icon: Check },
  closed: { label: "已关闭", Icon: X },
  failed: { label: "分享失败", Icon: CircleAlert },
};

function ShareStatus({ record }: { record: TemplateShareRecord }) {
  const { t } = useI18n();
  const { label, Icon } = shareStatus[record.status];
  const updateLabels = { reviewing: "更新审核中", published: "新版已上架", failed: "更新失败", closed: "更新已关闭", duplicate: "重复" };
  const statusLabel = record.code === "update_pending" ? "已有更新正在审核" : record.operation === "update" ? updateLabels[record.status] : label;
  return <span className="desktop-my-shares-badge" data-status={record.status}
    title={record.status === "published" ? t("模板已审核通过并上架") : undefined}>
    <Icon size={12} aria-hidden="true" />{t(statusLabel)}
  </span>;
}

function SubmissionRow({ record, latestTitle, onOpenExternal }: {
  record: TemplateShareRecord; latestTitle: string; onOpenExternal: (url: string) => void;
}) {
  const { t, formatDateTime } = useI18n();
  const ownPR = record.ownPrNumber;
  const pr = record.prNumber ?? Number(record.url?.match(/\/pull\/(\d+)\/?$/)?.[1]);
  const matchURL = pr ? repository + "/pull/" + pr
    : record.url || (record.issueNumber ? repository + "/issues/" + record.issueNumber : undefined);
  const links = new Map<string, string>();
  if (ownPR) links.set(repository + "/pull/" + ownPR, t("查看审核 PR #{number}", { number: ownPR }));
  if (matchURL && !links.has(matchURL)) {
    const label = pr ? t(record.status === "duplicate" || record.code === "update_pending" ? "查看已有 PR #{number}" : "查看审核 PR #{number}", { number: pr })
      : t(matchURL.includes("/issues/") ? "查看投稿请求" : "查看已上架模板");
    links.set(matchURL, label);
  }
  return <li className="desktop-my-shares-entry">
    <div className="desktop-my-shares-entry-heading">
      <strong>{t(record.operation === "update" ? "更新投稿" : "模板投稿")}</strong>
      <ShareStatus record={record} />
    </div>
    {record.title !== latestTitle && <span className="desktop-my-shares-entry-title">{record.title}</span>}
    <div className="desktop-my-shares-entry-meta">
      <time dateTime={record.submittedAt}>{formatDateTime(record.submittedAt, { dateStyle: "medium", timeStyle: "short" })}</time>
      {Array.from(links, ([url, label]) => <a key={url} href={url}
        onClick={(event) => { event.preventDefault(); onOpenExternal(url); }}>
        {label}<ExternalLink size={12} aria-hidden="true" />
      </a>)}
    </div>
    {record.status === "failed" && record.code && TEMPLATE_SHARING_ERRORS[record.code] &&
      <p className="desktop-my-shares-reason">{t(TEMPLATE_SHARING_ERRORS[record.code])}</p>}
  </li>;
}

function TemplateShareGroup({ records, updatableIds, onOpenExternal, onUpdate }: {
  records: TemplateShareRecord[]; updatableIds: ReadonlySet<string> | null | undefined; onOpenExternal: (url: string) => void; onUpdate: (id: string) => void;
}) {
  const { t, formatDate } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const historyId = useId();
  const latest = records[0];
  // null means the catalog is unavailable; undefined means its first lookup is still pending.
  const updateId = latest.templateId && (updatableIds === null
    ? records.some((record) => record.status === "published") : updatableIds?.has(latest.templateId)) ? latest.templateId : undefined;
  return <li className="desktop-my-shares-row">
    <div className="desktop-my-shares-summary">
      <button className="desktop-my-shares-toggle" type="button" aria-expanded={expanded} aria-controls={historyId}
        onClick={() => setExpanded((value) => !value)}>
        <ChevronRight className="desktop-my-shares-chevron" size={16} aria-hidden="true" />
        <strong className="desktop-my-shares-title">{latest.title}</strong>
        <span className="desktop-my-shares-meta">
          <span>{t("{count} 次投稿", { count: records.length })}</span><span aria-hidden="true">·</span>
          <time dateTime={latest.submittedAt}>{t("最近投稿于 {date}", { date: formatDate(latest.submittedAt) })}</time>
        </span>
      </button>
      <div className="desktop-my-shares-actions">
        <ShareStatus record={latest} />
        {updateId && <StudioButton className="studio-button" onClick={() => onUpdate(updateId)}>
          <SquarePen size={13} aria-hidden="true" />{t("更新模板")}
        </StudioButton>}
      </div>
    </div>
    <ol id={historyId} hidden={!expanded} className="desktop-my-shares-history" aria-label={t("投稿记录")}>
      {expanded && records.map((record) => <SubmissionRow key={record.id} record={record}
        latestTitle={latest.title} onOpenExternal={onOpenExternal} />)}
    </ol>
  </li>;
}

type Activity = "loading" | "refreshing" | "authorizing";

export function MyTemplateSharesModal({ onClose, onOpenExternal, onUpdate }: {
  onClose: () => void;
  onOpenExternal: (url: string) => void;
  onUpdate: (templateId: string) => void;
}) {
  const { t, locale } = useI18n();
  const bridge = window.dsCrawlerDesktop?.templateSharing;
  const [history, setHistory] = useState<TemplateShareHistory | null>(null);
  const [updatableIds, setUpdatableIds] = useState<ReadonlySet<string> | null>();
  const [problem, setProblem] = useState<TemplateShareFailure | null>(null);
  const [activity, setActivity] = useState<Activity | null>("loading");
  const activeRequest = useRef(0);
  const busy = useRef(false);

  const read = useCallback(async (request: number, fromCache: boolean) => {
    if (!bridge) throw { error: "not_available" };
    if (fromCache) {
      setActivity("loading");
      const local = await bridge.history();
      if (request !== activeRequest.current) return;
      if ("error" in local) throw local;
      setUpdatableIds(undefined);
      setHistory(local);
      if (!local.account) return;
    }
    const catalogUnavailable = () => {
      if (request === activeRequest.current) setUpdatableIds((known) => known ?? null);
    };
    if (bridge.updateTargets) {
      void bridge.updateTargets().then((result) => {
        if (request !== activeRequest.current) return;
        if ("error" in result) catalogUnavailable();
        else setUpdatableIds(new Set(result.templates.map(({ id }) => id)));
      }, catalogUnavailable);
    } else catalogUnavailable();
    setActivity("refreshing");
    const cloud = await bridge.refreshHistory();
    if (request !== activeRequest.current) return;
    if ("error" in cloud) throw cloud;
    setHistory(cloud);
  }, [bridge]);

  const run = useCallback(async (action: (request: number) => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    const request = ++activeRequest.current;
    setProblem(null);
    try {
      await action(request);
    } catch (error) {
      if (request !== activeRequest.current) return;
      const failure = error && typeof error === "object" && "error" in error && typeof error.error === "string"
        ? error as TemplateShareFailure : { error: "history_unavailable" };
      if (failure.error === "reconnect") setHistory({ account: null, records: [] });
      if (failure.error !== "oauth_canceled") setProblem(failure);
    } finally {
      if (request === activeRequest.current) {
        busy.current = false;
        setActivity(null);
      }
    }
  }, []);

  useEffect(() => {
    void run((request) => read(request, true));
    return () => { activeRequest.current++; busy.current = false; };
  }, [read, run]);

  const awaitingReview = history?.records.some((record) => record.status === "reviewing");
  const awaitingPull = history?.records.some((record) => !record.prNumber &&
    (record.status === "reviewing" || (record.status === "duplicate" && record.url?.includes("/issues/"))));
  const refreshDelay = awaitingPull ? 10_000 : awaitingReview ? 60_000 : null;
  useEffect(() => {
    if (!history?.account || !refreshDelay || activity || problem) return;
    const timer = window.setTimeout(() => void run((request) => read(request, false)), refreshDelay);
    return () => window.clearTimeout(timer);
  }, [history, refreshDelay, activity, problem, read, run]);

  function connect() {
    void run(async (request) => {
      if (!bridge) throw { error: "not_available" };
      setActivity("authorizing");
      if (history?.account) {
        const result = await bridge.disconnect();
        if (request !== activeRequest.current) return;
        if ("error" in result) throw result;
        setHistory({ account: null, records: [] });
      }
      const result = await bridge.authorize(locale.startsWith("zh"));
      if (request !== activeRequest.current) return;
      if ("error" in result) throw result;
      await read(request, true);
    });
  }

  function close() {
    activeRequest.current++;
    if (activity === "authorizing") void bridge?.cancelAuthorization().catch(() => {});
    onClose();
  }

  const groups = new Map<string, TemplateShareRecord[]>();
  if (history?.account) {
    // Use the template identity across renamed submissions. Unidentified legacy rows stay separate.
    const sorted = [...history.records].sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)
      || (b.issueNumber ?? b.ownPrNumber ?? 0) - (a.issueNumber ?? a.ownPrNumber ?? 0) || a.id.localeCompare(b.id));
    for (const record of sorted) {
      const key = record.templateId ? "template:" + record.templateId : "record:" + record.id;
      const group = groups.get(key);
      if (group) group.push(record);
      else groups.set(key, [record]);
    }
  }
  return <Modal visible title={t("我的分享")} className="workbench-modal desktop-template-community-modal desktop-my-shares"
    focusLock autoFocus onCancel={close}
    footer={<div className="desktop-my-shares-footer"><StudioButton className="studio-button primary-button" onClick={close}>
      {t("完成")}
    </StudioButton></div>}>
    {history?.account && <div className="desktop-my-shares-toolbar">
      <span className="desktop-my-shares-account">
        <span className="desktop-my-shares-account-icon"><Github size={16} aria-hidden="true" /></span>
        <span title={`@${history.account.login}`}>@{history.account.login}</span>
      </span>
      <StudioButton className="studio-button" disabled={Boolean(activity)} onClick={connect}>{t("切换账号")}</StudioButton>
      <StudioButton className="studio-button" disabled={Boolean(activity)} onClick={() => void run((request) => read(request, false))}>
        <RefreshCw size={14} className={activity === "refreshing" ? "motion-safe:animate-spin" : undefined} />{t("刷新")}
      </StudioButton>
    </div>}
    {problem && <div role="alert" className="desktop-my-shares-error">
      <CircleAlert size={14}/><span>{t(TEMPLATE_SHARING_ERRORS[problem.error] ?? "暂时无法读取分享记录，请重试。")}</span>
      {!history?.account && <StudioButton className="studio-button" disabled={Boolean(activity)}
        onClick={() => void run((request) => read(request, true))}>{t("重试")}</StudioButton>}
    </div>}
    {groups.size > 0 ? <ul className="desktop-my-shares-list" aria-label={t("分享记录")}>
      {Array.from(groups, ([key, records]) => <TemplateShareGroup key={key} records={records}
        updatableIds={updatableIds} onOpenExternal={onOpenExternal} onUpdate={onUpdate} />)}
    </ul> : (!problem || history) && <div role="status" className="desktop-my-shares-empty">
      {activity || !history ? <>
        <LoaderCircle size={22} className="motion-safe:animate-spin" />
        <p>{t(activity === "authorizing" ? "请在浏览器完成 GitHub 授权，然后返回 DsCrawler。" : "正在读取分享记录…")}</p>
      </> : !history?.account ? <>
        <Github size={22} aria-hidden="true"/><p>{t("连接 GitHub 后可查看你的分享记录。")}</p>
        <StudioButton className="studio-button primary-button" disabled={Boolean(activity) || !bridge} onClick={connect}>
          {t("连接 GitHub")}
        </StudioButton>
      </> : <><Layers size={22} aria-hidden="true"/><p>{t("这个账号还没有分享过模板。")}</p></>}
    </div>}
  </Modal>;
}
