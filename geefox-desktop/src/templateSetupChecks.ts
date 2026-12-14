import { missingNodeParameters, needsNodePackage } from "@/engine/diagnostics";
import { getLocale, t, translateRuntimeMessage } from "@/i18n";
import { localizeNodeSpec } from "@/i18n/nodeSpecsI18n";
import { NODE_SPEC_MAP, type GFlowNode, type GFlowWorkflow, type NodeCatalog, type NodeSpec } from "@/protocol/types";
import { getTemplateConfigBindings, hasTemplateConfigValue, isComputedTemplateValue, type TemplateConfigBinding, type TemplateProfileParam } from "../template-bindings.mjs";
import type { OutputTargetKind, OutputTargetProfile } from "./dataCenterTypes";
import type { DesktopProxyProfile } from "./proxyTypes";

export interface TemplateLocalConnections {
  outputTargets?: readonly OutputTargetProfile[];
  proxies?: readonly DesktopProxyProfile[];
}

export function templateProfileParams(spec: NodeSpec): TemplateProfileParam[] {
  const scoped = spec.configScope === "node" || spec.configScope === "package";
  const usesProfile = spec.requiresConfig || (scoped && Boolean(spec.profiles?.length));
  const fields = spec.params.filter((param) => param.kind === "profileSelect").map((param) => ({
    type: spec.type, key: param.key, required: Boolean(param.required || (param.key === "profileId" && usesProfile)),
  }));
  if (!fields.length && scoped && spec.requiresConfig) fields.push({ type: spec.type, key: "profileId", required: true });
  return fields;
}

export const outputKinds: Record<string, OutputTargetKind> = {
  kafkaTargetId: "kafka", rabbitmqTargetId: "rabbitmq", redisTargetId: "redis_stream",
  webhookTargetId: "webhook", webhookUrl: "webhook",
};

function literalId(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && "$kind" in value) {
    if (value.$kind === "literal" && "value" in value) return literalId(value.value);
    if (value.$kind === "template" && "template" in value) return literalId(value.template);
  }
  return "";
}

function bindingAvailable(
  node: GFlowNode, binding: TemplateConfigBinding, spec: NodeSpec | undefined, local: TemplateLocalConnections,
): boolean | undefined {
  const { key, kind } = binding;
  const value = node.config[key];
  const tagged = node.templateSetup?.some((item) => item.key === key);
  const id = literalId(value);
  if (node.type === "output.emit" && Object.hasOwn(outputKinds, key)) {
    const webhook = outputKinds[key] === "webhook";
    if (webhook && hasTemplateConfigValue(node.config.webhookUrl)) return true;
    const targetId = webhook ? node.config.webhookTargetId : value;
    // Bound expressions are resolved from workflow data at execution time.
    if (webhook && isComputedTemplateValue(targetId)) return true;
    const explicit = literalId(targetId);
    const requiresSelection = tagged || (webhook && node.templateSetup?.some((item) => item.key === "webhookTargetId" || item.key === "webhookUrl"));
    if (!explicit && requiresSelection) return false;
    return local.outputTargets?.some((target) => target.kind === outputKinds[key] && (!explicit || target.id === explicit));
  }
  if (key === "proxyProfileId" && kind === "profile") {
    if (!id) return false;
    return local.proxies?.some((proxy) => proxy.enabled && (id === "__default__" ? proxy.isDefault : proxy.id === id));
  }
  if (kind === "profile") {
    if (!id && tagged) return false;
    const profiles = spec?.profiles;
    if (!profiles) return undefined;
    const profile = id ? profiles.find((item) => item.id === id || item.name === id)
      : profiles.find((item) => item.isDefault) ?? profiles[0];
    return Boolean(profile?.valid);
  }
  if ((node.type === "net.proxy" && key === "groupName") || (node.type === "cloak.swarm_pool" && key === "proxyGroupName")) {
    if (!id) return false;
    return local.proxies?.some((proxy) => proxy.enabled && proxy.groupName === id);
  }
  return hasTemplateConfigValue(value);
}

export interface TemplateSetupRow {
  node: GFlowNode;
  reasons: string[];
}

export function checkTemplateSetup(workflow: GFlowWorkflow, catalog: NodeCatalog | null, local: TemplateLocalConnections) {
  const rows: TemplateSetupRow[] = [];
  let waitingForConnections = false;
  const live = new Map(catalog?.nodes.map((spec) => [spec.type, spec]));
  const locale = getLocale();
  for (const node of workflow.nodes) {
    if (node.disabled) continue;
    const spec = catalog ? live.get(node.type) : NODE_SPEC_MAP[node.type];
    const reasons = new Set<string>();
    if (catalog && !spec) {
      reasons.add(t("本机缺少节点 {type}", { type: node.type }));
    } else {
      if (catalog && spec && needsNodePackage(node, spec)) reasons.add(t("请安装此节点所需的依赖和版本。"));
      const availability = catalog && spec?.availability;
      if (availability && !availability.usable && !(availability.status === "missing_dependency" && reasons.size)) {
        reasons.add(availability.reason ? translateRuntimeMessage(availability.reason) : t("请在节点管理器中配置并启用。"));
      }
      const localized = spec && localizeNodeSpec(spec, locale);
      const bindings = getTemplateConfigBindings([node], spec ? templateProfileParams(spec) : []);
      const bindingKeys = new Set(bindings.map((binding) => binding.key));
      for (const field of localized ? missingNodeParameters(node, localized) : []) {
        if (!bindingKeys.has(field.key)) reasons.add(t("请填写{field}", { field: field.label }));
      }
      for (const binding of bindings) {
        const field = localized?.params.find((param) => param.key === binding.key);
        if (node.type !== "output.emit" && field?.showWhen && !Object.entries(field.showWhen).every(([key, allowed]) => {
          const value = node.config[key] ?? spec?.defaultConfig[key];
          return Array.isArray(value) ? value.some((entry) => allowed.includes(entry)) : allowed.includes(String(value));
        })) continue;
        const available = bindingAvailable(node, binding, catalog ? spec : undefined, local);
        if (available === undefined) {
          waitingForConnections = true;
        } else if (!available) {
          const label = field?.label || binding.key;
          if (binding.kind === "target" || (node.type === "output.emit" && binding.key === "webhookUrl")) {
            const name = { kafka: "Kafka", rabbitmq: "RabbitMQ", redis_stream: "Redis Stream", webhook: "Webhook" }[outputKinds[binding.key]];
            reasons.add(t("请配置 {name} 连接器", { name: name || label }));
          } else if (binding.kind === "profile") {
            reasons.add(t("请选择有效的本机配置（{field}）", { field: label }));
          } else {
            reasons.add(t("请填写{field}", { field: label }));
          }
        }
      }
    }
    if (reasons.size) rows.push({ node, reasons: [...reasons] });
  }
  return { rows, waitingForCatalog: !catalog, waitingForConnections };
}
