import { useMemo } from "react";
import { useNodeCatalog } from "@/engine/nodePackages";
import { useI18n } from "@/i18n";
import { localizeNodeSpec } from "@/i18n/nodeSpecsI18n";
import { NODE_SPEC_MAP, nodeDisplayName, type GFlowWorkflow } from "@/protocol/types";
import { getTemplateConfigBindings, hasTemplateConfigValue, isShareableTemplateValue, type TemplateConfigBinding, type TemplateProfileParam } from "../template-bindings.mjs";
import { templateProfileParams } from "./templateSetupChecks";
import "./templateShareBindings.css";

interface ShareBindingChoice extends TemplateConfigBinding {
  id: string;
  nodeName: string;
  slug: string;
  field: string;
}

export function useTemplateShareBindings(workflow?: GFlowWorkflow) {
  const catalog = useNodeCatalog();
  const { locale } = useI18n();
  return useMemo(() => {
    const profileParams: TemplateProfileParam[] = [];
    const choices: ShareBindingChoice[] = [];
    let hasLocalSettings = false;
    if (!workflow) return { profileParams, choices, hasLocalSettings };

    const liveSpecs = new Map(catalog?.nodes.map((spec) => [spec.type, spec]));
    const labels = new Map<string, Map<string, string>>();
    for (const type of new Set(workflow.nodes.map((node) => node.type))) {
      const spec = liveSpecs.get(type) ?? NODE_SPEC_MAP[type];
      if (!spec) continue;
      profileParams.push(...templateProfileParams(spec));
      labels.set(type, new Map(localizeNodeSpec(spec, locale).params.map((param) => [param.key, param.label])));
    }

    const nodes = new Map(workflow.nodes.map((node) => [node.id, node]));
    for (const binding of getTemplateConfigBindings(workflow.nodes, profileParams, true)) {
      const node = nodes.get(binding.nodeId);
      if (!node) continue;
      const value = node.config?.[binding.key];
      if (!isShareableTemplateValue(binding, value, node.type)) {
        if (binding.kind !== "value" || hasTemplateConfigValue(value)) hasLocalSettings = true;
        continue;
      }
      choices.push({
        ...binding, id: JSON.stringify([binding.nodeId, binding.key]), nodeName: nodeDisplayName(node) || node.type,
        slug: node.slug || node.id, field: labels.get(node.type)?.get(binding.key) || binding.key,
      });
    }
    return { profileParams, choices, hasLocalSettings };
  }, [catalog, workflow, locale]);
}

export function TemplateShareBindings({ choices, hasLocalSettings, preserved, disabled, onToggle }: {
  choices: ShareBindingChoice[];
  hasLocalSettings: boolean;
  preserved: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (id: string, checked: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="desktop-template-bindings">
      {choices.length > 0 && <fieldset>
        <legend>{t("随模板公开的配置值")}</legend>
        <p>{t("勾选要公开的值。未勾选的值留空，由使用者导入后填写。")}</p>
        <div className="desktop-template-binding-list">
          {choices.map((choice) => (
            <label className="desktop-template-binding" key={choice.id}>
              <input type="checkbox" disabled={disabled} checked={preserved.has(choice.id)}
                onChange={(event) => onToggle(choice.id, event.currentTarget.checked)} />
              <span>
                <strong>{choice.nodeName}</strong> <small>{choice.slug}</small>
                <span className="desktop-template-binding-field">{choice.field}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>}
      {hasLocalSettings && <p>{t("本机配置会自动留空。导入后，DsCrawler 会提示使用者补齐所需配置。")}</p>}
      <p>{t("提示词等流程参数会随模板公开。分享前请检查请求头、网址和输入默认值中是否含有密钥或个人信息。")}</p>
    </section>
  );
}
