import type { CSSProperties } from "react";
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Database,
  Globe,
  PauseCircle,
  Play,
  Plus,
  Search,
  Send,
  XCircle,
} from "lucide-react";
import { useI18n } from "@/i18n";
import { DesktopPageHeading } from "../DesktopPageHeading";

export function DesktopTopProgressBar({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div className="desktop-top-progress" aria-hidden="true">
      <div className="desktop-top-progress-bar" />
    </div>
  );
}

const TABLE_CELL_WIDTHS = ["52%", "76%", "46%", "64%", "38%", "58%", "44%", "68%"];

export function DesktopTableSkeleton({
  columns,
  rows = 6,
}: {
  columns: number;
  rows?: number;
}) {
  const { t } = useI18n();
  return (
    <>
      {Array.from({ length: rows }, (_, rowIndex) => (
        <tr key={`skel-${rowIndex}`} className="desktop-skeleton-row" aria-hidden="true">
          {Array.from({ length: columns }, (__, colIndex) => {
            const width = TABLE_CELL_WIDTHS[(rowIndex * 3 + colIndex) % TABLE_CELL_WIDTHS.length];
            const style: CSSProperties = {
              width: colIndex === columns - 1 ? "56px" : width,
              marginLeft: colIndex === columns - 1 ? "auto" : undefined,
              animationDelay: `${(rowIndex * 45 + colIndex * 25) % 450}ms`,
            };
            return (
              <td key={`cell-${colIndex}`}>
                <span className="desktop-skeleton-block desktop-skeleton-line" style={style} />
              </td>
            );
          })}
        </tr>
      ))}
      <tr className="sr-only">
        <td colSpan={columns} role="status">{t("正在加载…")}</td>
      </tr>
    </>
  );
}

export function DesktopCardGridSkeleton({ count = 6 }: { count?: number }) {
  const { t } = useI18n();
  return (
    <>
      {Array.from({ length: count }, (_, idx) => (
        <div
          key={`card-skel-${idx}`}
          className="desktop-rule-card desktop-rule-card-skeleton"
          aria-hidden="true"
        >
          <div
            className="desktop-rule-preview desktop-skeleton-block"
            style={{ animationDelay: `${idx * 65}ms` }}
          />
          <div className="desktop-rule-card-body">
            <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: "68%" }} />
            <div className="flex items-center gap-2 mt-2">
              <span className="desktop-skeleton-block desktop-skeleton-pill" style={{ width: "54px" }} />
              <span className="desktop-skeleton-block desktop-skeleton-pill" style={{ width: "78px" }} />
            </div>
          </div>
        </div>
      ))}
      <span className="sr-only" role="status">{t("正在加载…")}</span>
    </>
  );
}

function SkeletonKpiCard({
  label,
  tone,
  icon,
}: {
  label: string;
  tone: "accent" | "warning" | "success" | "danger" | "neutral";
  icon: React.ReactNode;
}) {
  return (
    <div className="desktop-surface-card desktop-kpi-card">
      <div className="desktop-kpi-body">
        <div className="desktop-kpi-label">{label}</div>
        <span className="desktop-skeleton-block desktop-skeleton-kpi-value" aria-hidden="true" />
      </div>
      <span className="desktop-kpi-icon" data-tone={tone} aria-hidden="true">
        {icon}
      </span>
    </div>
  );
}

function SkeletonToolbarSearch({ placeholder }: { placeholder: string }) {
  return (
    <div className="desktop-search-box" aria-hidden="true">
      <Search size={14} className="shrink-0" />
      <input type="text" readOnly disabled placeholder={placeholder} value="" />
    </div>
  );
}

function SkeletonToolbarSelect({ width = 124 }: { width?: number }) {
  return (
    <span
      className="desktop-skeleton-block desktop-skeleton-control"
      style={{ width }}
      aria-hidden="true"
    />
  );
}

export function TaskCenterSkeleton() {
  const { t } = useI18n();
  return (
    <section className="desktop-page-view desktop-task-view" aria-label={t("任务中心")} aria-busy="true">
      <DesktopPageHeading title={t("任务中心")} description={t("查看任务排队、执行进度和采集结果。")} />
      <div className="desktop-kpi-grid">
        <SkeletonKpiCard label={t("运行中任务")} tone="accent" icon={<Activity size={18} />} />
        <SkeletonKpiCard label={t("排队中")} tone="warning" icon={<Clock size={18} />} />
        <SkeletonKpiCard label={t("已完成任务")} tone="success" icon={<CheckCircle2 size={18} />} />
        <SkeletonKpiCard label={t("异常记录")} tone="danger" icon={<XCircle size={18} />} />
        <SkeletonKpiCard label={t("累计采集记录")} tone="neutral" icon={<Database size={18} />} />
      </div>
      <div className="desktop-surface-card desktop-task-panel">
        <div className="desktop-panel-toolbar">
          <div className="desktop-task-filters">
            <SkeletonToolbarSearch placeholder={t("搜索任务 ID、流程名称或运行环境...")} />
            <SkeletonToolbarSelect width={132} />
          </div>
          <button type="button" disabled className="geefox-button studio-button primary-button opacity-60">
            <Play size={14} aria-hidden="true" />
            <span>{t("发起任务")}</span>
          </button>
        </div>
        <div className="desktop-task-table-scroll">
          <table className="desktop-task-table">
            <thead>
              <tr>
                <th>{t("状态")}</th>
                <th>{t("任务 ID / 流程名称")}</th>
                <th>{t("运行环境")}</th>
                <th>{t("执行进度")}</th>
                <th>{t("采集数据量")}</th>
                <th>{t("提交 / 耗时")}</th>
                <th className="text-right">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              <DesktopTableSkeleton columns={7} rows={6} />
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function ScheduleManagerSkeleton() {
  const { t } = useI18n();
  return (
    <section className="desktop-page-view desktop-schedule-view" aria-label={t("计划任务")} aria-busy="true">
      <DesktopPageHeading title={t("计划任务")} description={t("按定时、周期或时间窗自动下发流程任务。")} />
      <div className="desktop-kpi-grid">
        <SkeletonKpiCard label={t("生效中计划")} tone="accent" icon={<CalendarClock size={18} />} />
        <SkeletonKpiCard label={t("已暂停计划")} tone="warning" icon={<PauseCircle size={18} />} />
        <SkeletonKpiCard label={t("累计触发")} tone="success" icon={<CheckCircle2 size={18} />} />
        <SkeletonKpiCard label={t("异常计划")} tone="danger" icon={<AlertTriangle size={18} />} />
      </div>
      <div className="desktop-surface-card desktop-task-panel">
        <div className="desktop-panel-toolbar">
          <div className="desktop-task-filters">
            <SkeletonToolbarSearch placeholder={t("搜索计划名称或关联流程...")} />
            <SkeletonToolbarSelect width={128} />
          </div>
          <button type="button" disabled className="geefox-button studio-button primary-button opacity-60">
            <Plus size={14} aria-hidden="true" />
            <span>{t("新建计划任务")}</span>
          </button>
        </div>
        <div className="desktop-task-table-scroll">
          <table className="desktop-task-table desktop-schedule-table">
            <thead>
              <tr>
                <th>{t("启用")}</th>
                <th>{t("计划名称 / 关联流程")}</th>
                <th>{t("触发规则")}</th>
                <th>{t("下次触发")}</th>
                <th>{t("最近执行结果")}</th>
                <th>{t("统计")}</th>
                <th className="text-right">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              <DesktopTableSkeleton columns={7} rows={5} />
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function DataCenterSkeleton() {
  const { t } = useI18n();
  return (
    <section className="desktop-page-view desktop-data-view" aria-label={t("数据中心")} aria-busy="true">
      <DesktopPageHeading title={t("数据中心")} description={t("统一检索、导出、补推和管理本地与外部采集结果。")} />
      <div className="desktop-kpi-grid">
        <SkeletonKpiCard label={t("采集记录总数")} tone="accent" icon={<Database size={18} />} />
        <SkeletonKpiCard label={t("今日新增")} tone="success" icon={<CheckCircle2 size={18} />} />
        <SkeletonKpiCard label={t("外部投递成功")} tone="neutral" icon={<Send size={18} />} />
        <SkeletonKpiCard label={t("推送异常")} tone="danger" icon={<AlertTriangle size={18} />} />
      </div>
      <div className="desktop-surface-card desktop-task-panel">
        <div className="desktop-data-toolbar">
          <div className="desktop-data-filters">
            <SkeletonToolbarSearch placeholder={t("搜索字段内容、流程、数据集或 Run ID...")} />
            <SkeletonToolbarSelect width={136} />
            <SkeletonToolbarSelect width={136} />
            <SkeletonToolbarSelect width={120} />
          </div>
          <SkeletonToolbarSelect width={168} />
        </div>
        <div className="desktop-data-actionbar">
          <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: "200px" }} aria-hidden="true" />
          <div className="flex items-center gap-2" aria-hidden="true">
            <span className="desktop-skeleton-block desktop-skeleton-control" style={{ width: 88, height: 30 }} />
            <span className="desktop-skeleton-block desktop-skeleton-control" style={{ width: 88, height: 30 }} />
          </div>
        </div>
        <div className="desktop-task-table-scroll">
          <table className="desktop-task-table desktop-data-table">
            <thead>
              <tr>
                <th style={{ width: 42 }} />
                <th>{t("采集流程 / 数据集")}</th>
                <th>{t("数据摘要")}</th>
                <th>{t("来源")}</th>
                <th>{t("外部投递")}</th>
                <th>{t("入库时间")}</th>
                <th className="text-right">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              <DesktopTableSkeleton columns={7} rows={6} />
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function RuntimeEnvSkeleton() {
  const { t } = useI18n();
  return (
    <section className="desktop-page-view desktop-runtime-view" aria-label={t("运行环境")} aria-busy="true">
      <DesktopPageHeading
        title={t("浏览器运行环境配置")}
        description={t("编排器、Agent 和任务默认共用此处的运行环境。发起任务时可以为本次执行另选环境。")}
      />
      <div className="desktop-runtime-cards-grid" aria-hidden="true">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={`rt-skel-${idx}`} className="desktop-surface-card p-4 grid gap-3">
            <div className="flex items-center gap-3">
              <span className="desktop-skeleton-block rounded-lg" style={{ width: 36, height: 36 }} />
              <div className="grid gap-1.5 flex-1">
                <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: "60%" }} />
                <span className="desktop-skeleton-block desktop-skeleton-pill" style={{ width: "44%" }} />
              </div>
            </div>
            <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: "86%" }} />
          </div>
        ))}
      </div>
      <div className="desktop-surface-card desktop-skeleton-runtime-detail" aria-hidden="true">
        <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: "28%", height: 16 }} />
        <div className="grid gap-3 mt-4">
          <span className="desktop-skeleton-block desktop-skeleton-control" style={{ width: "100%", height: 38 }} />
          <span className="desktop-skeleton-block desktop-skeleton-control" style={{ width: "100%", height: 38 }} />
          <span className="desktop-skeleton-block desktop-skeleton-control" style={{ width: "64%", height: 38 }} />
        </div>
      </div>
      <span className="sr-only" role="status">{t("正在加载…")}</span>
    </section>
  );
}

export function ProxyManagerSkeleton() {
  const { t } = useI18n();
  return (
    <section className="desktop-page-view desktop-proxy-view" aria-label={t("代理网络")} aria-busy="true">
      <DesktopPageHeading title={t("代理网络")} description={t("统一管理 HTTP、SOCKS5 等代理配置与出口探测。")} />
      <div className="desktop-kpi-grid">
        <SkeletonKpiCard label={t("代理总数")} tone="accent" icon={<Globe size={18} />} />
        <SkeletonKpiCard label={t("已启用")} tone="success" icon={<CheckCircle2 size={18} />} />
        <SkeletonKpiCard label={t("探测异常")} tone="danger" icon={<XCircle size={18} />} />
        <SkeletonKpiCard label={t("默认代理")} tone="neutral" icon={<Activity size={18} />} />
      </div>
      <div className="desktop-surface-card desktop-task-panel">
        <div className="desktop-data-toolbar">
          <div className="desktop-data-filters">
            <SkeletonToolbarSearch placeholder={t("搜索代理名称、主机或备注...")} />
            <SkeletonToolbarSelect width={128} />
          </div>
          <button type="button" disabled className="geefox-button studio-button primary-button opacity-60">
            <Plus size={14} aria-hidden="true" />
            <span>{t("新建代理")}</span>
          </button>
        </div>
        <div className="desktop-task-table-scroll">
          <table className="desktop-task-table">
            <thead>
              <tr>
                <th>{t("代理名称")}</th>
                <th>{t("协议 / 地址")}</th>
                <th>{t("状态")}</th>
                <th>{t("最近探测")}</th>
                <th>{t("启用")}</th>
                <th className="text-right">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              <DesktopTableSkeleton columns={6} rows={5} />
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function SettingsSkeleton() {
  const { t } = useI18n();
  const tabLabels = [t("通用"), t("编排器"), t("任务"), t("存储"), "Agent", t("关于")];
  return (
    <section className="desktop-page-view desktop-settings-view" aria-label={t("设置")} aria-busy="true">
      <DesktopPageHeading
        title={t("设置")}
        description={t("调整应用外观、启动行为、数据存储引擎、任务并发和 Agent 模型。")}
      />
      <div className="flex items-center gap-5 border-b border-[var(--line)] pb-2.5 px-1" aria-hidden="true">
        {tabLabels.map((label, idx) => (
          <span
            key={label}
            className="text-[13px] font-medium"
            style={{ color: idx === 0 ? "var(--accent-ink)" : "var(--muted)" }}
          >
            {label}
          </span>
        ))}
      </div>
      <div className="desktop-skeleton-settings-card" aria-hidden="true">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={`set-row-${idx}`} className="flex items-center justify-between gap-6 py-3.5 border-b border-[var(--line)] last:border-b-0">
            <div className="grid gap-1.5 flex-1">
              <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: `${22 + idx * 6}%` }} />
              <span className="desktop-skeleton-block desktop-skeleton-line" style={{ width: `${48 - idx * 4}%`, height: 10 }} />
            </div>
            <span className="desktop-skeleton-block desktop-skeleton-control" style={{ width: idx === 0 ? 184 : 112 }} />
          </div>
        ))}
      </div>
      <span className="sr-only" role="status">{t("正在加载…")}</span>
    </section>
  );
}

export function TemplateCommunitySkeleton() {
  const { t } = useI18n();
  return (
    <section className="desktop-page-view desktop-template-community" aria-label={t("模板社区")} aria-busy="true">
      <DesktopPageHeading title={t("模板社区")} description={t("发现并使用社区分享的流程模板。")} />
      <div className="desktop-surface-card desktop-rules-panel">
        <div className="desktop-panel-toolbar desktop-template-community-toolbar">
          <SkeletonToolbarSearch placeholder={t("搜索模板名称、描述或作者...")} />
          <SkeletonToolbarSelect width={128} />
          <SkeletonToolbarSelect width={128} />
        </div>
        <div className="desktop-rules-grid">
          <DesktopCardGridSkeleton count={6} />
        </div>
      </div>
    </section>
  );
}
