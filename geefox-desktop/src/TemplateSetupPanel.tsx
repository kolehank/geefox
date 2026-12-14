import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Crosshair, ListChecks } from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { useI18n } from "@/i18n";
import { nodeDisplayName, type GFlowWorkflow, type NodeCatalog } from "@/protocol/types";
import { checkTemplateSetup, type TemplateLocalConnections } from "./templateSetupChecks";
import "./templateSetupPanel.css";

export function TemplateSetupPanel({ workflow, catalog, outputTargets, proxies, inspecting, coveredByAgent, onShowList, onLocate }: TemplateLocalConnections & {
  workflow: GFlowWorkflow;
  catalog: NodeCatalog | null;
  inspecting: boolean;
  coveredByAgent: boolean;
  onShowList: () => void;
  onLocate: (id: string) => void;
}) {
  const { locale, t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const { rows, waitingForCatalog, waitingForConnections } = useMemo(() =>
    checkTemplateSetup(workflow, catalog, { outputTargets, proxies }), [workflow, catalog, outputTargets, proxies, locale]);
  if (!rows.length && !waitingForCatalog && !waitingForConnections) return null;
  const expanded = !collapsed && !inspecting && !coveredByAgent;
  return (
    <aside className="floating-panel template-setup-panel" aria-label={t("模板配置")} data-agent-cover={coveredByAgent || undefined} data-canvas-obstacle>
      <StudioButton type="button" className="template-setup-toggle" aria-expanded={expanded} aria-controls="template-setup-list"
        onClick={() => {
          if (inspecting || coveredByAgent) onShowList();
          setCollapsed(expanded);
        }}>
        <ListChecks size={16} aria-hidden="true" />
        <strong>{t("模板配置")}</strong>
        {rows.length > 0 && <span>{t("{count} 个节点待处理", { count: rows.length })}</span>}
        {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </StudioButton>
      <div id="template-setup-list" className="template-setup-list" hidden={!expanded}>
        {rows.length > 0 && <ul>
          {rows.map(({ node, reasons }) => {
            const name = nodeDisplayName(node) || node.type;
            const locate = t("定位并配置 {name}（{slug}）", { name, slug: node.slug || node.id });
            return <li key={node.id}>
              <div>
                <strong>{name}</strong>
                <code>{node.slug || node.id}</code>
                {reasons.map((reason) => <p key={reason}>{reason}</p>)}
              </div>
              <StudioButton type="button" className="studio-icon-button" aria-label={locate} title={locate}
                onClick={() => onLocate(node.id)}><Crosshair size={16} aria-hidden="true" /></StudioButton>
            </li>;
          })}
        </ul>}
        {(waitingForCatalog || waitingForConnections) && <p className="template-setup-status" role="status">
          {waitingForCatalog ? t("等待本机节点目录，连接后将自动检查。") : t("等待本机配置列表，连接后将自动检查。")}
        </p>}
      </div>
    </aside>
  );
}
