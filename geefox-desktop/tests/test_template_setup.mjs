import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { prepareTemplate } from "../template-package.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const server = await createServer({
  root, configFile: false, appType: "custom", logLevel: "silent",
  resolve: { alias: {
    "@": fileURLToPath(new URL("../../geefox-orchestrator/src", import.meta.url)),
    "@protocol": fileURLToPath(new URL("../../protocol", import.meta.url)),
  } },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { checkTemplateSetup } = await server.ssrLoadModule("/src/templateSetupChecks.ts");
const { parseWorkflow, copyWorkflow } = await server.ssrLoadModule("@/engine/workflowDrafts");
const { NODE_SPEC_MAP } = await server.ssrLoadModule("@/protocol/types");
const node = (id, type, config, templateSetup = []) => ({ id, type, slug: id, label: id, config, templateSetup, position: { x: 0, y: 0 } });
const catalog = (...nodes) => ({ version: "1.0", categories: [], nodes });
const check = (nodes, specs, local = {}) => checkTemplateSetup({ nodes }, specs, local);
const profile = { id: "profile-one", name: "My connection", valid: true, isDefault: true };
const tagged = (key, kind) => [{ key, kind }];

function importSharedNodes(nodes, preserveBindings = []) {
  const prepared = prepareTemplate({
    id: randomUUID(), title: "Example", description: "Import setup test", category: "other",
    workflow: { version: "1.0", nodes, edges: [] }, preserveBindings,
  });
  return copyWorkflow(parseWorkflow(JSON.parse(prepared.workflow)));
}

test("import requires a fresh model selection while retaining prompts and their variables", () => {
  const prompts = { systemPrompt: "Summarize text", prompt: "Summarize {{ $input.article }}", temperature: 0.2 };
  const source = [
    node("explicit", "ai.llm", { profileId: "author-model", ...prompts }),
    node("implicit", "ai.llm", { profileId: "", ...prompts }),
  ];
  const imported = importSharedNodes(source, [{ nodeId: "explicit", key: "profileId" }]);
  const specs = catalog({ ...NODE_SPEC_MAP["ai.llm"], profiles: [profile] });
  assert.equal(imported.templateSetup, true);
  for (const entry of imported.nodes) {
    assert.deepEqual(entry.config, { profileId: "", ...prompts });
    assert.deepEqual(entry.templateSetup, tagged("profileId", "profile"));
  }
  assert.deepEqual(checkTemplateSetup(imported, specs, {}).rows.map(({ node }) => node.id), ["explicit", "implicit"]);
  imported.nodes[0].config.profileId = profile.id;
  assert.deepEqual(checkTemplateSetup(imported, specs, {}).rows.map(({ node }) => node.id), ["implicit"]);
  assert.equal(source[0].config.profileId, "author-model");
});

test("import accepts a shared Webhook URL but prompts for empty URLs or Redis connector IDs", () => {
  const source = "$input.results";
  const url = "https://example.org/receive";
  const nodes = [
    node("published", "output.emit", { source, outputTargets: ["webhook"], webhookUrl: url }),
    node("empty", "output.emit", { source, outputTargets: ["webhook"], webhookUrl: url }),
    node("redis", "output.emit", { source, outputTargets: ["redis_stream"], redisTargetId: "author-redis" }),
  ];
  const imported = importSharedNodes(nodes, [{ nodeId: "published", key: "webhookUrl" }, { nodeId: "redis", key: "redisTargetId" }]);
  const specs = catalog(NODE_SPEC_MAP["output.emit"]);
  const local = { outputTargets: [{ id: "local-redis", kind: "redis_stream" }, { id: "local-webhook", kind: "webhook" }] };
  assert.equal(imported.nodes[0].config.webhookUrl, url);
  assert.equal(imported.nodes[1].config.webhookUrl, "");
  assert.equal(imported.nodes[2].config.redisTargetId, "");
  assert.deepEqual(checkTemplateSetup(imported, specs, local).rows.map(({ node }) => node.id), ["empty", "redis"]);
  imported.nodes[1].config.webhookTargetId = "local-webhook";
  imported.nodes[2].config.redisTargetId = "local-redis";
  assert.deepEqual(checkTemplateSetup(imported, specs, local).rows, []);
});

test("blanked local identity names and proxy groups are resolved with recipient settings", () => {
  const imported = importSharedNodes([
    node("identity", "cloak.identity_switch", { mode: "profile", profileName: "author-name" }),
    node("proxy", "net.proxy", { action: "rotate", groupName: "author-group" }),
  ], [{ nodeId: "identity", key: "profileName" }, { nodeId: "proxy", key: "groupName" }]);
  const specs = catalog(NODE_SPEC_MAP["cloak.identity_switch"], NODE_SPEC_MAP["net.proxy"]);
  const local = { proxies: [{ enabled: true, groupName: "recipient-group" }] };
  assert.equal(imported.nodes[0].config.profileName, "");
  assert.equal(imported.nodes[1].config.groupName, "");
  assert.deepEqual(checkTemplateSetup(imported, specs, local).rows.map(({ node }) => node.id), ["identity", "proxy"]);
  imported.nodes[0].config.profileName = "new-recipient-identity";
  imported.nodes[1].config.groupName = "missing-group";
  assert.deepEqual(checkTemplateSetup(imported, specs, local).rows.map(({ node }) => node.id), ["proxy"]);
  imported.nodes[1].config.groupName = "recipient-group";
  assert.deepEqual(checkTemplateSetup(imported, specs, local).rows, []);
});

test("waits for the catalog before declaring a missing package and removes a repaired node", () => {
  const missing = node("inner", "custom.test@1", {});
  missing.parentId = "scope";
  assert.equal(check([missing], null).rows.length, 0);
  assert.equal(check([missing], null).waitingForCatalog, true);
  assert.equal(check([missing], catalog()).rows[0].node.id, "inner");
  const spec = { ...NODE_SPEC_MAP["flow.start"], type: missing.type, digest: "new" };
  missing.packageDigest = "old";
  assert.equal(check([missing], catalog(spec)).rows.length, 1);
  assert.equal(check([missing], catalog({ ...spec, digest: "old" })).rows.length, 0);
});

test("matches local profile IDs and names, checks validity and requires explicit template bindings", () => {
  const spec = { ...NODE_SPEC_MAP["io.cache"], profiles: [profile] };
  const entry = node("cache", spec.type, {}, tagged("profileId", "profile"));
  assert.equal(check([entry], catalog(spec)).rows.length, 1);
  entry.config.profileId = "gone";
  assert.equal(check([entry], catalog(spec)).rows.length, 1);
  entry.config.profileId = profile.name;
  assert.equal(check([entry], catalog(spec)).rows.length, 0);
  assert.equal(check([entry], catalog({ ...spec, profiles: [{ ...profile, valid: false }] })).rows.length, 1);
  entry.config.profileId = { $kind: "literal", value: profile.id };
  assert.equal(check([entry], catalog(spec)).rows.length, 0);
  entry.config.profileId = { $kind: "ref", path: "$input.connection" };
  assert.equal(check([entry], catalog({ ...spec, profiles: [] })).rows.length, 0);
});

test("handles simultaneous destinations, missing inventories, local target kinds and alternate Webhook inputs", () => {
  const spec = NODE_SPEC_MAP["output.emit"];
  const entry = node("emit", spec.type, { source: "$input.data", outputTargets: ["redis_stream", "webhook", "local_file"] },
    [...tagged("redisTargetId", "target"), ...tagged("webhookUrl", "value"), ...tagged("exportPath", "value")]);
  const specs = catalog(spec);
  const local = { outputTargets: [{ id: "redis", kind: "redis_stream" }, { id: "hook", kind: "webhook" }] };
  assert.equal(check([entry], specs, local).rows[0].reasons.length, 3);
  Object.assign(entry.config, { redisTargetId: "hook", webhookTargetId: "{{ $input.webhook }}", exportPath: "results.json" });
  assert.equal(check([entry], specs, local).rows[0].reasons.length, 1);
  entry.config.redisTargetId = "redis";
  assert.equal(check([entry], specs).waitingForConnections, true);
  assert.equal(check([entry], specs, local).rows.length, 0);
  entry.config.webhookTargetId = "deleted";
  assert.equal(check([entry], specs, local).rows.length, 1);
  entry.config.webhookUrl = "https://example.org/hook";
  assert.equal(check([entry], specs, local).rows.length, 0);
  entry.config.outputTargets = ["local_db"];
  assert.equal(check([entry], specs, { outputTargets: [] }).rows.length, 0);
});

test("checks enabled proxy IDs and explicit default alias, ordinary required fields and disabled nodes", () => {
  const scope = node("scope", "flow.start", { proxyMode: "profile", proxyProfileId: "__default__" }, tagged("proxyProfileId", "profile"));
  const click = node("button", "interact.click", { locator: { selector: " " } });
  const specs = catalog(NODE_SPEC_MAP[scope.type], NODE_SPEC_MAP[click.type]);
  const proxies = [{ id: "local", enabled: true, isDefault: true }];
  assert.deepEqual(check([scope, click], specs, { proxies }).rows.map((row) => row.node.id), ["button"]);
  assert.deepEqual(check([scope], specs, { proxies: [{ ...proxies[0], enabled: false }] }).rows.map((row) => row.node.id), ["scope"]);
  scope.config.proxyMode = "direct";
  click.disabled = true;
  assert.equal(check([scope, click], specs, { proxies: [] }).rows.length, 0);
  const navigate = node("legacy", "page.navigate", { action: "goto" });
  assert.equal(check([navigate], catalog(NODE_SPEC_MAP[navigate.type])).rows.length, 1);
});
