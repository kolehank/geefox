// The renderer and the main process use the same definition of a personal
// binding. Only node parameters named here or declared by a node schema are
// considered. Node manager profiles and connector settings are never loaded.
const REQUIRED_PROFILES = new Set([
  "net.notify", "io.cache", "ai.llm", "doc.ocr", "io.file", "io.database", "system.shell",
]);
const PROXY_MODE_NODES = new Set(["flow.start", "net.http_request", "cloak.profile_scope"]);
const OUTPUT_CONNECTIONS = {
  kafkaTargetId: "kafka", rabbitmqTargetId: "rabbitmq", redisTargetId: "redis_stream", webhookTargetId: "webhook",
};
const BINDING_VALUE_FIELDS = { ref: "path", expr: "expr", template: "template", literal: "value" };
// These fields use names to select entries in the author's local stores.
// Keep their existing "value" setup kind so imported templates use the correct editor.
const LOCAL_NAME_FIELDS = new Set([
  "net.proxy:groupName", "cloak.identity_switch:profileName", "cloak.profile_scope:profileName",
  "cloak.swarm_pool:profileNames", "cloak.swarm_pool:proxyGroupName",
]);
const PATH_FIELDS = new Set([
  "doc.parse:filePath", "doc.ocr:filePath", "interact.form:filePaths", "output.emit:exportPath",
]);
// Fields with empty fallbacks only need setup when the author actually used one.
const VALUE_FIELDS = new Map([
  ["flow.start", [["cookiesJson"]]],
  ["data.text_parse", [["secretKey", "operation", "hmac"]]],
  ["interact.form", [["filePaths", "controlType", "upload", true]]],
  ["doc.parse", [["filePath", "sourceType", "file", true]]],
  ["doc.ocr", [["filePath", "sourceType", "file", true]]],
  ["net.proxy", [["groupName", "action", "rotate"]]],
  ["cloak.identity_switch", [["profileName", "mode", "profile", true]]],
  ["cloak.profile_scope", [["profileName", "identityMode", "vault_profile", true]]],
  ["cloak.swarm_pool", [
    ["profileNames", "identityStrategy", "vault_profiles", true],
    ["proxyList", "proxyStrategy", "custom_list", true],
    ["proxyGroupName", "proxyStrategy", "rotate_pool"],
  ]],
]);

export function hasTemplateConfigValue(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object" && typeof value.$kind === "string" && Object.hasOwn(BINDING_VALUE_FIELDS, value.$kind))
    return hasTemplateConfigValue(value[BINDING_VALUE_FIELDS[value.$kind]]);
  return value != null && (typeof value !== "object" || Object.keys(value).length > 0);
}

export function isComputedTemplateValue(value) {
  if (value && typeof value === "object") {
    if (value.$kind === "template") value = value.template;
    else return (value.$kind === "ref" || value.$kind === "expr") && hasTemplateConfigValue(value);
  }
  // A whole-field shorthand reference is supplied by the workflow at runtime.
  // A literal endpoint that also uses interpolation remains author-configured.
  return typeof value === "string" && /^\s*(?:\{\{\s*[^{}]+?\s*\}\}|\$\{[^{}]+\})\s*$/.test(value);
}

export function isShareableTemplateValue({ kind, key }, value, nodeType) {
  if (kind !== "value" || !hasTemplateConfigValue(value) || isComputedTemplateValue(value)) return false;
  const field = nodeType + ":" + key;
  if (LOCAL_NAME_FIELDS.has(field)) return false;
  if (!PATH_FIELDS.has(field)) return true;

  let raw = value;
  if (value?.$kind === "literal") raw = value.value;
  if (value?.$kind === "template") raw = value.template;
  // The upload node also accepts an array or comma-separated list of paths.
  if (key === "filePaths" && typeof raw === "string") raw = raw.split(",");
  const paths = (Array.isArray(raw) ? raw : [raw]).filter(hasTemplateConfigValue);
  return paths.length > 0 && paths.every((path) =>
    typeof path === "string" && !/^(?:[a-z]:|[\\/]|~(?:[\\/]|$)|file:)/i.test(path.trim()));
}

function outputTargets(config) {
  if (Array.isArray(config.outputTargets)) return config.outputTargets;
  const targets = ["local_db"];
  if (["json", "jsonl", "csv", "xlsx"].includes(config.exportFormat)) targets.push("local_file");
  if (hasTemplateConfigValue(config.webhookUrl)) targets.push("webhook");
  return targets;
}

function proxyMode(type, config) {
  if (type === "net.proxy") return config.action || "profile";
  if (type !== "cloak.profile_scope" && !Object.hasOwn(config, "proxyMode") && hasTemplateConfigValue(config.proxyUrl))
    return "custom";
  return config.proxyMode || "inherit";
}

export function makeLegacyTargetsExplicit(type, config) {
  if (type === "output.emit" && !Array.isArray(config.outputTargets)) {
    const targets = outputTargets(config);
    if (targets.length > 1) config.outputTargets = targets;
  }
  if ((type === "flow.start" || type === "net.http_request") && !Object.hasOwn(config, "proxyMode") && hasTemplateConfigValue(config.proxyUrl))
    config.proxyMode = "custom";
}

export function getTemplateConfigBindings(nodes, profileParams = [], includeInactive = false) {
  const profiles = new Map();
  for (const { type, key, required } of profileParams) {
    if (typeof type !== "string" || !validKey(key)) continue;
    if (!profiles.has(type)) profiles.set(type, new Map());
    const fields = profiles.get(type);
    fields.set(key, fields.get(key) || required === true);
  }
  const bindings = [];
  for (const node of nodes) {
    const { id: nodeId, type } = node;
    const config = node.config ?? {};
    const prior = new Map((Array.isArray(node.templateSetup) ? node.templateSetup : [])
      .filter((item) => item && validKey(item.key) && ["profile", "target", "value"].includes(item.kind))
      .map(({ key, kind }) => [key, kind]));
    const fields = new Map();
    const known = new Set();
    function consider(key, kind, active = true, required = false) {
      known.add(key);
      if ((!active || node.disabled) && !includeInactive) return;
      if (isComputedTemplateValue(config[key])) return;
      if (hasTemplateConfigValue(config[key]) || (active && (required || prior.has(key))))
        fields.set(key, { nodeId, key, kind });
    }

    for (const [key, required] of profiles.get(type) ?? []) consider(key, "profile", true, required);
    if (REQUIRED_PROFILES.has(type)) consider("profileId", "profile", true, true);
    if (type === "net.http_request") {
      const relativeUrl = typeof config.url === "string" && /^(?:\/|\.\.?\/|\?)/.test(config.url.trim());
      consider("profileId", "profile", true, relativeUrl);
    }
    // Versioned packages inject profileId into their node parameters when a
    // package or node owns a connection. Preserve the contract if the package
    // is currently uninstalled and its catalog entry is unavailable.
    if (typeof type === "string" && type.includes("@")) {
      consider("profileId", "profile");
    }
    if (PROXY_MODE_NODES.has(type) || type === "net.proxy") {
      const mode = proxyMode(type, config);
      consider("proxyProfileId", "profile", mode === "profile", true);
      consider("proxyUrl", "value", mode === "custom", true);
    }
    if (type === "output.emit") {
      const targets = outputTargets(config);
      const usesUrl = hasTemplateConfigValue(config.webhookUrl) || prior.has("webhookUrl");
      for (const [key, target] of Object.entries(OUTPUT_CONNECTIONS)) {
        consider(key, "target", targets.includes(target), target !== "webhook" || !usesUrl);
      }
      consider("webhookUrl", "value", targets.includes("webhook"));
      consider("exportPath", "value", targets.includes("local_file"));
    }
    for (const [key, modeKey, mode, required] of VALUE_FIELDS.get(type) ?? []) {
      consider(key, "value", !modeKey || config[modeKey] === mode, required);
    }
    // A previously published extension can declare bindings whose schema is
    // missing locally. Keep those field names and types across import/export.
    for (const [key, kind] of prior) if (!known.has(key)) consider(key, kind);
    bindings.push(...fields.values());
  }
  return bindings;
}

function validKey(key) {
  return typeof key === "string" && key.trim().length > 0 && !["constructor", "prototype", "__proto__"].includes(key);
}
