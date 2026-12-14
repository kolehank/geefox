import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getTemplateConfigBindings, isShareableTemplateValue, makeLegacyTargetsExplicit } from "./template-bindings.mjs";

const CATEGORIES = new Set(["web-scraping", "browser-automation", "data-processing", "other"]);
const MAX_WORKFLOW_BYTES = 2 * 1024 * 1024;
const MAX_ICON_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TemplateShareError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function readIcon(icon) {
  if (icon == null) return null;
  if (typeof icon !== "string" || icon.length > Math.ceil(MAX_ICON_BYTES / 3) * 4 || !/^[a-z\d+/]+={0,2}$/i.test(icon)) {
    throw new TemplateShareError("invalid_icon");
  }
  const bytes = Buffer.from(icon, "base64");
  if (bytes.length < 16 || bytes.length > MAX_ICON_BYTES || bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString("ascii", 8, 12) !== "WEBP") {
    throw new TemplateShareError("invalid_icon");
  }
  return bytes.toString("base64");
}

export function workflowFingerprint({ version, inputs, stateSchema, nodes, edges }) {
  // Keep node/edge ordering and coordinates because the executor uses both.
  const content = JSON.stringify([version, inputs ?? [], stateSchema ?? [], nodes, edges], (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
  return createHash("sha256").update(content).digest("hex");
}

let builtinProfileParams;
function builtinProfiles() {
  if (!builtinProfileParams) {
    const resource = process.resourcesPath && join(process.resourcesPath, "protocol", "node-specs.json");
    const path = resource && existsSync(resource) ? resource : new URL("../protocol/node-specs.json", import.meta.url);
    const schemas = JSON.parse(readFileSync(path, "utf8")).nodes;
    builtinProfileParams = schemas.flatMap(({ type, params }) => params
      .filter(({ kind }) => kind === "profileSelect").map(({ key, required }) => ({ type, key, required })));
  }
  return builtinProfileParams;
}

function byNode(bindings) {
  const result = new Map();
  for (const { nodeId, key, kind } of bindings) {
    if (!result.has(nodeId)) result.set(nodeId, new Map());
    result.get(nodeId).set(key, kind);
  }
  return result;
}

function prepareNodes(nodes, input) {
  const supplied = input.profileParams ?? [];
  const keep = input.preserveBindings ?? [];
  if (!Array.isArray(supplied) || supplied.some((item) => !item || typeof item.type !== "string" || typeof item.key !== "string") ||
      !Array.isArray(keep) || keep.some((item) => !item || typeof item.nodeId !== "string" || typeof item.key !== "string"))
    throw new TemplateShareError("invalid_draft");
  const ids = new Set();
  for (const node of nodes) {
    if (!node || typeof node.id !== "string" || !node.id || ids.has(node.id) ||
        (node.config != null && (typeof node.config !== "object" || Array.isArray(node.config))))
      throw new TemplateShareError("invalid_draft");
    ids.add(node.id);
  }
  const profiles = [...builtinProfiles(), ...supplied];
  const bindings = getTemplateConfigBindings(nodes, profiles, true);
  const personal = byNode(bindings);
  const kept = byNode(keep);
  // Disabled nodes still carry their setup instructions for when they are enabled.
  const setup = byNode(getTemplateConfigBindings(nodes.map((node) => node.disabled ? { ...node, disabled: false } : node), profiles));
  for (const node of nodes) {
    if (node.config) makeLegacyTargetsExplicit(node.type, node.config);
    for (const [key, kind] of personal.get(node.id) ?? []) {
      if (!Object.hasOwn(node.config ?? {}, key)) continue;
      if (!kept.get(node.id)?.has(key) || !isShareableTemplateValue({ key, kind }, node.config[key], node.type)) {
        node.config[key] = "";
      }
    }
    const fields = setup.get(node.id);
    if (fields) {
      // Canonical field order also keeps the fingerprint independent of renderer schema order.
      node.templateSetup = [...fields.keys()].sort().map((key) => ({ key, kind: fields.get(key) }));
    } else {
      delete node.templateSetup;
    }
  }
  return bindings;
}

export function prepareTemplate(input, { keepWorkflow = false } = {}) {
  if (!input || typeof input !== "object" || typeof input.id !== "string" || !UUID.test(input.id)) {
    throw new TemplateShareError("invalid_draft");
  }
  const { workflow, category } = input;
  if (!workflow || workflow.version !== "1.0" || !Array.isArray(workflow.nodes) || workflow.nodes.length === 0 ||
      !Array.isArray(workflow.edges) || !CATEGORIES.has(category)) {
    throw new TemplateShareError("invalid_draft");
  }
  let snapshot;
  try {
    snapshot = JSON.stringify(workflow);
  } catch {
    throw new TemplateShareError("invalid_draft");
  }
  if (Buffer.byteLength(snapshot) > MAX_WORKFLOW_BYTES) throw new TemplateShareError("invalid_draft");

  const fields = {};
  for (const [name, limit] of [["title", 100], ["description", 300]]) {
    if (typeof input[name] !== "string" || !input[name].trim() || input[name].length > limit) {
      throw new TemplateShareError("invalid_draft");
    }
    fields[name] = input[name].trim();
  }
  const { title, description } = fields;
  const instructions = input.usage ?? "";
  if (typeof instructions !== "string" || instructions.length > 8000) throw new TemplateShareError("invalid_draft");
  const usage = instructions.trim();
  const id = input.id.toLowerCase();
  const copy = JSON.parse(snapshot);
  const bindings = keepWorkflow ? [] : prepareNodes(copy.nodes, input);
  const publicWorkflow = {
    version: workflow.version,
    name: title,
    description,
    templateSetup: true,
    inputs: copy.inputs ?? [],
    stateSchema: copy.stateSchema ?? [],
    nodes: copy.nodes,
    edges: copy.edges,
  };
  const fingerprint = workflowFingerprint(publicWorkflow);
  const serialized = JSON.stringify({ id: `wf_${fingerprint}`, ...publicWorkflow }, null, 2) + "\n";
  if (!keepWorkflow && Buffer.byteLength(serialized) > MAX_WORKFLOW_BYTES) throw new TemplateShareError("invalid_draft");

  return {
    id, fingerprint, templateId: `template-${fingerprint}`, title, description, category,
    workflow: serialized,
    readme: [`# ${title}`, description, usage].filter(Boolean).join("\n\n") + "\n",
    icon: readIcon(input.icon),
    bindings,
  };
}

export function templateFiles(template, login, appVersion) {
  const { templateId, title, description, category, workflow, readme, icon } = template;
  const manifest = {
    id: templateId,
    title,
    description,
    category,
    author: login,
    version: "1.0.0",
    minimumDsCrawlerVersion: appVersion,
    ...(icon ? { icon: "icon.webp" } : {}),
  };
  return {
    "manifest.json": JSON.stringify(manifest, null, 2) + "\n",
    "workflow.gflow.json": workflow,
    "README.md": readme,
  };
}

