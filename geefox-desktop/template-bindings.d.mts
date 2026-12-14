export type TemplateConfigKind = "profile" | "target" | "value";
export interface TemplateConfigBinding {
  nodeId: string;
  key: string;
  kind: TemplateConfigKind;
}
export interface TemplateProfileParam {
  type: string;
  key: string;
  required?: boolean;
}
interface TemplateNode {
  id: string;
  type: string;
  config?: Record<string, unknown>;
  disabled?: boolean;
  templateSetup?: Array<{key: string; kind: TemplateConfigKind}>;
}
export function hasTemplateConfigValue(value: unknown): boolean;
export function isComputedTemplateValue(value: unknown): boolean;
export function isShareableTemplateValue(binding: Pick<TemplateConfigBinding, "key" | "kind">, value: unknown, nodeType: string): boolean;
export function getTemplateConfigBindings(nodes: readonly TemplateNode[], profileParams?: readonly TemplateProfileParam[], includeInactive?: boolean): TemplateConfigBinding[];
export function makeLegacyTargetsExplicit(type: string, config: Record<string, unknown>): void;
