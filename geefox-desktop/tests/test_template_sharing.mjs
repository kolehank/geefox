import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createTemplateSharing, publishTemplate } from "../template-github.mjs";
import { prepareTemplate } from "../template-package.mjs";
import { getTemplateConfigBindings } from "../template-bindings.mjs";

function exampleDraft() {
  return {
    id: randomUUID(),
    title: "Article list",
    description: "Collect public article titles",
    category: "web-scraping",
    usage: "Set the page address and open the run results.",
    workflow: {
      version: "1.0",
      id: "wf_local",
      name: "Original local workflow",
      inputs: [
        { name: "apiToken", type: "string", default: "private-token" },
        { name: "pageCount", type: "number", default: 2 },
      ],
      stateSchema: [{ name: "items", type: "array", initialValue: [] }],
      nodes: [{
        id: "node",
        slug: "node",
        type: "page.navigate",
        label: "Open page",
        position: { x: 80, y: 150 },
        config: {
          url: "https://example.com/articles?password=private-password&page=2",
          privateUrl: "http://127.0.0.1:8000/result",
          outputPath: "C:\\Users\\Person\\local.json",
          headers: { Authorization: "private-header", Accept: "application/json" },
        },
      }],
      edges: [],
    },
  };
}

test("export preserves author content, defaults, and graph layout without changing the local workflow", () => {
  const draft = exampleDraft();
  draft.description = "Run against http://localhost:8080.";
  draft.workflow.stateSchema.push({ name: "apiKey", type: "string", initialValue: "fixture" });
  const original = structuredClone(draft.workflow);
  const prepared = prepareTemplate(draft);
  const workflow = JSON.parse(prepared.workflow);
  assert.deepEqual(draft.workflow, original);
  assert.notEqual(workflow.id, original.id);
  assert.equal(workflow.name, draft.title);
  assert.deepEqual(workflow.nodes[0].position, original.nodes[0].position);
  assert.equal(workflow.description, draft.description);
  assert.match(prepared.readme, /http:\/\/localhost:8080/);
  assert.equal(workflow.templateSetup, true);
  assert.deepEqual(workflow.inputs, original.inputs);
  assert.deepEqual(workflow.stateSchema, original.stateSchema);
  assert.deepEqual(workflow.nodes, original.nodes);
  assert.deepEqual(prepared.bindings, []);
  assert.throws(() => prepareTemplate({ ...draft, icon: Buffer.from("plain text").toString("base64") }), /invalid_icon/);
});

test("only portable values can be kept, including when an older caller selects local IDs", () => {
  const draft = exampleDraft();
  draft.workflow.nodes = [
    { id: "notify", type: "net.notify", config: { profileId: "author", title: "Summary", content: "Keep message" } },
    { id: "sql", type: "io.database", config: { profileId: "db-author", sql: "select * from articles" } },
    { id: "output", type: "output.emit", config: {
      outputTargets: ["local_db", "kafka", "webhook"], kafkaTargetId: "author-kafka", kafkaTopic: "records",
      redisTargetId: "unused-author-redis", webhookUrl: "https://fixture.invalid/ingest",
    } },
    { id: "custom", type: "sample.custom@1.0.0", config: { account: "local-user", endpoint: "custom-value" } },
  ];
  draft.profileParams = [{ type: "sample.custom@1.0.0", key: "account", required: true }];
  draft.preserveBindings = [
    { nodeId: "notify", key: "profileId" }, { nodeId: "output", key: "webhookUrl" },
    { nodeId: "output", key: "kafkaTargetId" }, { nodeId: "output", key: "redisTargetId" },
    { nodeId: "custom", key: "account" },
  ];
  const original = structuredClone(draft.workflow);
  const result = prepareTemplate(draft);
  const workflow = JSON.parse(result.workflow);
  const [notify, sql, output, custom] = workflow.nodes;
  assert.deepEqual(draft.workflow, original);
  assert.deepEqual(notify.config, { ...original.nodes[0].config, profileId: "" });
  assert.deepEqual(notify.templateSetup, [{ key: "profileId", kind: "profile" }]);
  assert.deepEqual(sql.config, { profileId: "", sql: "select * from articles" });
  assert.deepEqual(output.config, { ...original.nodes[2].config, kafkaTargetId: "", redisTargetId: "" });
  assert.deepEqual(output.templateSetup, [{ key: "kafkaTargetId", kind: "target" }, { key: "webhookUrl", kind: "value" }]);
  assert.deepEqual(custom.config, { account: "", endpoint: "custom-value" });
  assert.deepEqual(custom.templateSetup, [{ key: "account", kind: "profile" }]);
  assert.ok(result.bindings.some(({nodeId, key}) => nodeId === "output" && key === "redisTargetId"));
  assert.ok(result.bindings.every((binding) => Object.keys(binding).sort().join() === "key,kind,nodeId"));
  assert.deepEqual(JSON.parse(prepareTemplate({ ...draft, workflow }).workflow), workflow);
  // Different authors using the same workflow produce the same fingerprint.
  draft.workflow.nodes[1].config.profileId = "another-db";
  assert.equal(prepareTemplate(draft).fingerprint, result.fingerprint);
  draft.workflow.nodes[0].config.profileId = "another-notifier";
  assert.equal(prepareTemplate(draft).fingerprint, result.fingerprint);
});

test("LLM prompts and workflow references are preserved while model selectors require recipient setup", () => {
  const draft = exampleDraft();
  const common = { systemPrompt: "Use the given format.", prompt: "List {{ $input.subject }}", temperature: 0.2 };
  const dynamic = { $kind: "ref", path: "$input.model" };
  draft.workflow.nodes = [
    { id: "explicit", type: "ai.llm", config: { ...common, profileId: "author-model" } },
    { id: "default", type: "ai.llm", config: { ...common, profileId: "" } },
    { id: "derived", type: "ai.llm", config: { ...common, profileId: dynamic } },
  ];
  const original = structuredClone(draft.workflow);
  draft.preserveBindings = draft.workflow.nodes.map(({ id: nodeId }) => ({ nodeId, key: "profileId" }));
  const [explicit, implicit, derived] = JSON.parse(prepareTemplate(draft).workflow).nodes;
  for (const node of [explicit, implicit]) {
    assert.deepEqual(node.config, { ...common, profileId: "" });
    assert.deepEqual(node.templateSetup, [{ key: "profileId", kind: "profile" }]);
  }
  assert.deepEqual(derived, original.nodes[2]);
  assert.deepEqual(draft.workflow, original);
});

test("local vault and group names and machine-specific paths cannot be retained as portable values", () => {
  const draft = exampleDraft();
  draft.workflow.nodes = [
    { id: "identity", type: "cloak.profile_scope", config: { identityMode: "vault_profile", profileName: "author-vault" } },
    { id: "swarm", type: "cloak.swarm_pool", config: { identityStrategy: "vault_profiles", profileNames: ["author-vault"], proxyStrategy: "rotate_pool", proxyGroupName: "office" } },
    { id: "proxy", type: "net.proxy", config: { action: "rotate", groupName: "author-proxies" } },
    { id: "upload", type: "interact.form", config: { controlType: "upload", filePaths: String.raw`shared/a.txt,C:\Users\Alice\b.txt` } },
    { id: "document", type: "doc.parse", config: { sourceType: "file", filePath: { $kind: "literal", value: "/home/author/docs.txt" } } },
    { id: "output", type: "output.emit", config: { outputTargets: ["local_file"], exportPath: "reports/today.csv" } },
    { id: "custom", type: "extension.sample", config: { groupName: "reusable" }, templateSetup: [{ key: "groupName", kind: "value" }] },
  ];
  draft.preserveBindings = getTemplateConfigBindings(draft.workflow.nodes);
  const [identity, swarm, proxy, upload, document, output, custom] = JSON.parse(prepareTemplate(draft).workflow).nodes;
  assert.equal(identity.config.profileName, "");
  assert.equal(swarm.config.profileNames, "");
  assert.equal(swarm.config.proxyGroupName, "");
  assert.deepEqual(proxy.templateSetup, [{ key: "groupName", kind: "value" }]);
  assert.equal(proxy.config.groupName, "");
  assert.equal(upload.config.filePaths, "");
  assert.equal(document.config.filePath, "");
  assert.equal(output.config.exportPath, "reports/today.csv");
  assert.equal(custom.config.groupName, "reusable");
});

test("legacy inline delivery and proxy modes retain their runtime intent when exported", () => {
  const draft = exampleDraft();
  draft.workflow.nodes = [
    { id: "old", type: "output.emit", config: { exportFormat: "csv", exportPath: "author.csv", webhookUrl: "https://fixture.invalid/hook" } },
    { id: "proxy", type: "flow.start", config: { proxyUrl: "http://fixture.invalid/", cookiesJson: "fixture", extraHeaders: [{key:"Example",value:"business"}] } },
    { id: "optional", type: "net.http_request", config: { method: "GET", url: "https://example.com" } },
    { id: "disabled", type: "net.notify", disabled: true, config: {profileId: "author"} },
    { id: "file", type: "io.file", config: { profileId: "author", path: "reports/today.csv" } },
  ];
  const workflow = JSON.parse(prepareTemplate(draft).workflow);
  const [legacy, proxy, optional, disabled, file] = workflow.nodes;
  assert.deepEqual(legacy.config, { exportFormat: "csv", exportPath: "", webhookUrl: "", outputTargets: ["local_db","local_file","webhook"] });
  assert.deepEqual(legacy.templateSetup, [{ key:"exportPath",kind:"value" },{ key:"webhookUrl",kind:"value" }]);
  assert.deepEqual(proxy.config, { proxyMode: "custom", proxyUrl: "", cookiesJson:"", extraHeaders: [{key:"Example",value:"business"}] });
  assert.deepEqual(proxy.templateSetup, [{ key:"cookiesJson",kind:"value" },{ key:"proxyUrl",kind:"value" }]);
  assert.equal(optional.templateSetup, undefined);
  assert.deepEqual(disabled.templateSetup, [{ key:"profileId",kind:"profile" }]);
  assert.deepEqual(disabled.config, { profileId: "" });
  assert.deepEqual(file.config, { profileId: "", path: "reports/today.csv" });
  assert.deepEqual(JSON.parse(prepareTemplate({ ...draft, workflow }).workflow), workflow);
  assert.ok(!getTemplateConfigBindings(workflow.nodes).some(({ nodeId }) => nodeId === "disabled"));
});

test("typed empty dependencies and workflow-supplied dynamic values remain distinct", () => {
  const draft = exampleDraft();
  draft.workflow.nodes = [
    {id:"external",type:"output.emit",config:{outputTargets:["redis_stream","webhook"], webhookUrl: { $kind: "ref", path:"$input.hook" }}},
    {id:"http",type:"net.http_request",config:{url:"/articles"}},
    {id:"dynamic",type:"flow.start",config:{proxyMode:"custom",proxyUrl:"{{ $input.endpoint }}"}},
    {id:"custom",type:"custom.service@1.2.3",config:{}},
    {id:"ordinary",type:"code.script",config:{code:"return {token: 'example'}",profileId:"a business field"}},
    {id:"future",type:"future.package",config:{service:"local"},templateSetup:[{key:"service",kind:"value"}]},
    {id:"literal",type:"output.emit",config:{outputTargets:["webhook"],webhookUrl:{$kind:"template",template:"https://fixture.invalid"}}},
  ];
  draft.profileParams = [{type:"custom.service@1.2.3",key:"profileId",required:true}];
  const workflow = JSON.parse(prepareTemplate(draft).workflow);
  const [external, http, dynamic, custom, ordinary, future, literal] = workflow.nodes;
  assert.deepEqual(external.templateSetup, [{ key:"redisTargetId",kind:"target" }]);
  assert.deepEqual(http.templateSetup, [{ key:"profileId",kind:"profile" }]);
  assert.deepEqual(custom.templateSetup, [{ key:"profileId",kind:"profile" }]);
  assert.deepEqual(dynamic, draft.workflow.nodes[2]);
  assert.deepEqual(ordinary, draft.workflow.nodes[4]);
  assert.deepEqual(future.config, {service:""});
  assert.deepEqual(future.templateSetup, [{key:"service",kind:"value"}]);
  assert.equal(literal.config.webhookUrl,"");
  assert.deepEqual(literal.templateSetup,[{key:"webhookUrl",kind:"value"}]);
});

test("template submissions can leave instructions blank", () => {
  const draft = exampleDraft();
  const expected = `# ${draft.title}\n\n${draft.description}\n`;
  assert.equal(prepareTemplate({ ...draft, usage: "" }).readme, expected);
  assert.equal(prepareTemplate({ ...draft, usage: undefined }).readme, expected);
  assert.equal(prepareTemplate(draft).readme, expected + "\n" + draft.usage + "\n");
});

test("a new draft or different listing metadata does not create a new workflow template", () => {
  const draft = exampleDraft();
  const first = prepareTemplate(draft);
  const copy = structuredClone(draft);
  copy.id = randomUUID();
  copy.title = "Renamed template";
  copy.description = "Another description";
  copy.workflow.id = "workflow-copy";
  copy.workflow.nodes[0].config = Object.fromEntries(Object.entries(copy.workflow.nodes[0].config).reverse());
  assert.equal(prepareTemplate(copy).templateId, first.templateId);
  copy.workflow.nodes[0].config.url = "https://example.com/news";
  assert.notEqual(prepareTemplate(copy).templateId, first.templateId);
});

test("account status reads a valid local session without contacting GitHub and clears an expired grant", async () => {
  const account = { id: 1155, login: "template-author" };
  for (const expiresAt of [null, Date.now() + 3_600_000, Date.now() - 1]) {
    let stored = { clientId: "test", accessToken: "fixture", expiresAt, account };
    const sharing = createTemplateSharing({
      config: { clientId: "test", clientSecret: "fixture" },
      readSession: async () => stored, writeSession: async (next) => { stored = next; },
      fetch: async () => assert.fail("this session does not need a token request"),
    });
    const expired = expiresAt !== null && expiresAt <= Date.now();
    assert.deepEqual(await sharing.status(), { configured: true, account: expired ? null : account });
    assert.equal(stored === null, expired);
  }
});

test("an expired renewable grant is refreshed once before reporting the account, while a rejected grant returns to authorization", async () => {
  const account = { id: 1155, login: "template-author" };
  for (const rejected of [false, true]) {
    let stored = { clientId: "test", accessToken: "old", refreshToken: "fixture", expiresAt: Date.now() - 1, account };
    let requests = 0;
    const sharing = createTemplateSharing({
      config: { clientId: "test", clientSecret: "fixture" },
      readSession: async () => stored, writeSession: async (next) => { stored = next; },
      fetch: async (_url, options) => {
        requests++;
        assert.equal(new URLSearchParams(options.body).get("grant_type"), "refresh_token");
        return Response.json(rejected ? { error: "bad_refresh_token" } : { access_token: "new", expires_in: 3600 });
      },
    });
    const expected = { configured: true, account: rejected ? null : account };
    assert.deepEqual(await Promise.all([sharing.status(), sharing.status()]), [expected, expected]);
    assert.equal(requests, 1);
    assert.equal(stored?.accessToken ?? null, rejected ? null : "new");
  }
});

test("loopback rejects incorrect state and exchanges a valid code with the PKCE verifier", async () => {
  let saved = null;
  let expectedChallenge;
  let expectedRedirect;
  let browserCheck;
  const logo = "data:image/png;base64," + await readFile(new URL("../build/icon.png", import.meta.url), "base64");
  const sharing = createTemplateSharing({
    config: { clientId: "test-client", clientSecret: "test-secret" },
    appVersion: "0.0.6",
    logo,
    readSession: async () => saved,
    writeSession: async (session) => { saved = session; },
    openExternal(uri) {
      browserCheck = checkBrowser(uri);
      return browserCheck;
    },
    async fetch(url, options) {
      if (url.endsWith("/login/oauth/access_token")) {
        const body = new URLSearchParams(options.body);
        assert.equal(body.get("code"), "authorized-code");
        assert.equal(body.get("redirect_uri"), expectedRedirect);
        assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"), expectedChallenge);
        return Response.json({ access_token: "mock-access-token", refresh_token: "mock-refresh-token", expires_in: 3600 });
      }
      assert.equal(url, "https://api.github.com/user");
      assert.equal(options.headers.Authorization, "Bearer mock-access-token");
      return Response.json({ id: 1155, login: "template-author" });
    },
  });
  async function checkBrowser(uri) {
    const url = new URL(uri);
    assert.equal(url.host, "github.com");
    assert.equal(url.pathname, "/login/oauth/authorize");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    expectedChallenge = url.searchParams.get("code_challenge");
    expectedRedirect = url.searchParams.get("redirect_uri");
    assert.match(expectedRedirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    const invalid = await fetch(`${expectedRedirect}?state=wrong&code=wrong`);
    assert.equal(invalid.status, 400);
    const reply = await fetch(`${expectedRedirect}?state=${url.searchParams.get("state")}&code=authorized-code`);
    assert.equal(reply.status, 200);
    const html = await reply.text();
    assert.ok(html.includes(`src="${logo}"`), "the callback includes the local DsCrawler logo");
    assert.match(html, /class="status" data-success/);
    assert.match(html, /<h1>GitHub 授权登录成功<\/h1>/);
    assert.match(html, /请返回 DsCrawler 继续操作。/);
    assert.equal(saved.account.login, "template-author");
  }
  assert.deepEqual(await sharing.status(), { configured: true, account: null });
  const connected = await sharing.authorize(true);
  await browserCheck;
  assert.deepEqual(connected, { account: { id: 1155, login: "template-author" } });
  assert.equal(saved.refreshToken, "mock-refresh-token");
  await sharing.disconnect();
  assert.equal(saved, null);
});

test("the callback never shows the success page when the token exchange fails", async () => {
  let browserCheck;
  const sharing = createTemplateSharing({
    config: { clientId: "test-client", clientSecret: "test-secret" },
    openExternal(uri) {
      const auth = new URL(uri);
      const callback = new URL(auth.searchParams.get("redirect_uri"));
      callback.searchParams.set("state", auth.searchParams.get("state"));
      callback.searchParams.set("code", "invalid-code");
      browserCheck = fetch(callback);
      return browserCheck;
    },
    fetch: async () => Response.json({ error: "bad_verification_code" }),
    writeSession: async () => assert.fail("a failed exchange must not save a GitHub session"),
  });
  await assert.rejects(sharing.authorize(true), /oauth_exchange_failed/);
  const reply = await browserCheck;
  assert.equal(reply.status, 400);
  const html = await reply.text();
  assert.match(html, /<h1>GitHub 授权未完成<\/h1>/);
  assert.doesNotMatch(html, /class="status" data-success|GitHub 授权登录成功/);
});

test("canceling the browser authorization returns immediately and closes the callback listener", async () => {
  let browserUrl;
  let browserStarted;
  const started = new Promise((resolve) => { browserStarted = resolve; });
  const sharing = createTemplateSharing({
    config: { clientId: "test-client", clientSecret: "test-secret" },
    appVersion: "0.0.6",
    readSession: async () => null,
    writeSession: async () => {},
    async openExternal(uri) {
      browserUrl = uri;
      browserStarted();
    },
    async fetch() {
      assert.fail("an aborted login should not call GitHub");
    },
  });
  const pending = sharing.authorize(false);
  await started;
  sharing.cancelAuthorization();
  await assert.rejects(pending, /oauth_canceled/);
  await assert.rejects(fetch(new URL(browserUrl).searchParams.get("redirect_uri")));
});

async function checkSubmission(staleFork, icon) {
  const template = prepareTemplate({ ...exampleDraft(), icon });
  const upstream = "/repos/kolehank/dscrawler-templates";
  const fork = "/repos/template-author/dscrawler-templates";
  const branch = "dscrawler-template-" + template.fingerprint;
  const pulls = `${upstream}/pulls?head=template-author%3A${branch}&state=all`;
  const missing = () => { throw Object.assign(new Error("not found"), { status: 404 }); };
  let pr = null;
  const commitSha = "1".repeat(40);
  const base = "2".repeat(40);
  const tree = "3".repeat(40);
  const common = "4".repeat(40);
  const commonTree = "5".repeat(40);
  let mutations = 0;
  let forkExists = Boolean(staleFork);
  let staging;
  let synced = false;
  let receiptReads = 0;
  const routes = {
    [`GET ${pulls}`]: () => pr ? [pr] : [],
    [`GET ${upstream}/pulls?head=kolehank%3Adscrawler-template-${template.fingerprint}&state=all`]: () => [],
    [`GET ${upstream}/pulls?head=kolehank%3Adscrawler-review-${template.fingerprint}&state=all`]: () => [],
    [`GET ${upstream}/actions/workflows/template-submission.yml`]: () => ({ state: "active" }),
    [`GET ${upstream}/issues?creator=template-author&state=all&per_page=100&page=1`]: () => [],
    [`GET ${upstream}`]: () => ({ id: 273, private: false, fork: false, default_branch: "main" }),
    [`GET ${upstream}/git/trees/main?recursive=1`]: () => ({ tree: [] }),
    [`GET ${upstream}/pulls?state=open&per_page=100&page=1`]: () => [],
    [`GET ${fork}`]: () => forkExists
      ? { name: "dscrawler-templates", default_branch: "main", fork: true, private: false, owner: { id: 1155 }, parent: { id: 273 } }
      : missing(),
    [`POST ${upstream}/forks`]: () => {
      forkExists = true;
      return { name: "dscrawler-templates" };
    },
    [`GET ${fork}/git/ref/heads/${branch}`]: missing,
    [`GET ${upstream}/branches/main`]: () => ({ commit: { sha: base, commit: { tree: { sha: tree } } } }),
    [`GET ${upstream}/compare/kolehank%3Amain...template-author%3Amain?per_page=1`]: () => ({ merge_base_commit: { sha: common } }),
    [`GET ${fork}/git/commits/${common}`]: () => ({ tree: { sha: commonTree } }),
    [`POST ${fork}/merges`]: (body) => {
      assert.ok(["denied", "workflow-scope"].includes(staleFork));
      assert.equal("refs/heads/" + body.base, staging);
      assert.match(body.base, /^dscrawler-share-base-[a-f0-9]{32}$/);
      assert.equal(body.head, base);
      if (staleFork === "workflow-scope") throw Object.assign(new Error("Fork cannot inherit updated Actions files"), { status: 403 });
      synced = true;
    },
    [`POST ${fork}/git/blobs`]: (body) => {
      assert.deepEqual(body, { encoding: "base64", content: icon });
      return { sha: "icon-blob" };
    },
    [`POST ${fork}/git/trees`]: (body) => {
      if (staleFork === "workflow-scope" && body.base_tree === tree) throw Object.assign(new Error("Fork denied upstream tree"), { status: 403 });
      assert.equal(body.base_tree, staleFork === "workflow-scope" ? commonTree : tree);
      if (staleFork === "denied" && !synced) throw Object.assign(new Error("unavailable base"), { status: 422 });
      assert.equal(body.tree.length, icon ? 4 : 3);
      const manifest = body.tree.find((entry) => entry.path === `templates/${template.templateId}/manifest.json`);
      assert.equal(JSON.parse(manifest.content).author, "template-author");
      if (icon) {
        assert.equal(JSON.parse(manifest.content).icon, "icon.webp");
        const image = body.tree.find((entry) => entry.path === `templates/${template.templateId}/icon.webp`);
        assert.equal(image.sha, "icon-blob");
      }
      return { sha: "submission-tree" };
    },
    [`POST ${fork}/git/commits`]: (body) => {
      assert.deepEqual(body.parents, [staleFork === "workflow-scope" ? common : base]);
      assert.equal(body.tree, "submission-tree");
      return { sha: commitSha };
    },
    [`POST ${fork}/git/refs`]: (body) => {
      if (body.ref.startsWith("refs/heads/dscrawler-share-base-")) {
        assert.equal(body.sha, common);
        staging = body.ref;
        return {};
      }
      assert.equal(body.ref, `refs/heads/${branch}`);
      assert.equal(body.sha, commitSha);
      return {};
    },
    [`POST ${upstream}/issues`]: (body) => {
      assert.equal(body.title, "DsCrawler template submission: " + template.fingerprint);
      assert.deepEqual(JSON.parse(body.body), { protocol: "geefox-template-submission-v1", fingerprint: template.fingerprint,
        fork: "template-author/dscrawler-templates", commit: commitSha });
      pr = { number: 51, state: "open" };
      return { number: 50 };
    },
    [`GET ${upstream}/issues/50/comments?per_page=100&page=1`]: () => { receiptReads++; return [{
      user: { id: 41898282, login: "github-actions[bot]" },
      body: '<!-- geefox-template-result-v1 -->\n{"state":"created","prNumber":51}',
    }]; },
  };
  async function call(path, { method = "GET", body } = {}) {
    if (method !== "GET") mutations++;
    if (method === "DELETE") {
      assert.equal(path, fork + "/git/" + staging);
      staging = undefined;
      return;
    }
    const handler = routes[`${method} ${path}`];
    assert.ok(handler, `unexpected API request: ${method} ${path}`);
    return handler(body);
  }
  const account = { login: "template-author", id: 1155 };
  const first = await publishTemplate(call, account, template, "0.0.6");
  assert.deepEqual(first, { state: "queued", existing: false, url: "https://github.com/kolehank/dscrawler-templates/issues/50" });
  assert.equal(receiptReads, 0);
  assert.equal(staging, undefined);
  assert.equal(synced, staleFork === "denied");
  const afterFirst = mutations;
  const result = { state: "pending", existing: false, prNumber: 51, url: "https://github.com/kolehank/dscrawler-templates/pull/51" };
  assert.deepEqual(await publishTemplate(call, account, template, "0.0.6"), result);
  assert.deepEqual(await publishTemplate(call, account, prepareTemplate(exampleDraft()), "0.0.6"), { ...result, existing: true });
  assert.equal(mutations, afterFirst);
}

test("posting creates a commit in the user's fork, targets upstream, and reuses a PR on retry", () => checkSubmission(false));
test("posting from a stale fork uses upstream's latest tree and commit", () => checkSubmission(true));
test("when the fork rejects upstream objects, it syncs only a temporary branch and retries the latest baseline", () => checkSubmission("denied"));
test("a fork that cannot inherit upstream Actions files still submits the template snapshot for review on main", () => checkSubmission("workflow-scope"));
test("the icon is referenced by the manifest and included in the submission", () =>
  checkSubmission(false, "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"));

test("a published legacy workflow and a pending submission by another author stop duplicate writes", async () => {
  const draft = exampleDraft();
  const template = prepareTemplate(draft);
  const upstream = "/repos/kolehank/dscrawler-templates";
  const account = { login: "template-author", id: 1155 };
  let checkLegacy = true;
  async function call(path, { method = "GET" } = {}) {
    assert.equal(method, "GET", `unexpected write: ${path}`);
    if (path === upstream) return { id: 273, default_branch: "main" };
    if (path.startsWith(`${upstream}/pulls?head=`)) return [];
    if (path === `${upstream}/git/trees/main?recursive=1`) return {
      tree: checkLegacy ? [{ type: "blob", path: "templates/older-template/workflow.gflow.json", sha: "b".repeat(40) }] : [],
    };
    if (path === upstream + "/git/blobs/" + "b".repeat(40)) return { encoding: "base64", content: Buffer.from(template.workflow).toString("base64") };
    if (path.startsWith(upstream + "/commits?")) return [{ sha: "merge-commit" }];
    if (path === upstream + "/commits/merge-commit/pulls") return [{ number: 13, merged_at: "today", base: { ref: "main" } }];
    if (path === `${upstream}/pulls?state=open&per_page=100&page=1`) return [
      { number: 51, state: "open", base: { ref: "main" }, head: { ref: "manual-branch" } },
    ];
    if (path === upstream + "/pulls/51/files?per_page=100&page=1") return [{ filename: "templates/manual/workflow.gflow.json", status: "added", sha: "a".repeat(40) }];
    if (path === upstream + "/git/blobs/" + "a".repeat(40)) return { encoding: "base64", content: Buffer.from(template.workflow).toString("base64") };
    assert.fail("Unexpected endpoint " + path);
  }
  const published = await publishTemplate(call, account, template, "0.0.6");
  assert.deepEqual(published, { state: "published", existing: true, prNumber: 13, url: "https://github.com/kolehank/dscrawler-templates/pull/13", matchedTemplateId: "older-template" });
  checkLegacy = false;
  const pending = await publishTemplate(call, account, template, "0.0.6");
  assert.deepEqual(pending, { state: "pending", existing: true, prNumber: 51, url: "https://github.com/kolehank/dscrawler-templates/pull/51", matchedTemplateId: "manual" });
});

test("chooses the transport that can read the authenticated repository", async () => {
  const draft = exampleDraft();
  const template = prepareTemplate(draft);
  const config = { clientId: "test-client", clientSecret: "test-secret" };
  let proxyRequests = 0;
  const sharing = createTemplateSharing({
    config,
    appVersion: "0.0.6",
    readSession: async () => ({ clientId: config.clientId, account: { login: "template-author", id: 1155 }, accessToken: "test-token" }),
    async fetch(url) {
      proxyRequests++;
      // A transport stripping Authorization can still read the public repository.
      return url.endsWith("/user") ? new Response(null, { status: 401 }) : Response.json({ id: 273, default_branch: "main" });
    },
    async fetchDirect(url, { method, headers }) {
      assert.equal(method, "GET");
      assert.equal(headers.Authorization, "Bearer test-token");
      if (url.endsWith("/user")) return Response.json({ id: 1155, login: "template-author" });
      if (url.endsWith("/repos/kolehank/dscrawler-templates")) return Response.json({ id: 273, default_branch: "main" });
      if (url.includes("/pulls?")) return Response.json([]);
      if (url.includes("/commits?path=")) return Response.json([]);
      if (url.includes("/git/blobs/")) return Response.json({ encoding: "base64", content: Buffer.from(template.workflow).toString("base64") });
      assert.ok(url.endsWith("/git/trees/main?recursive=1"));
      return Response.json({ tree: [{ type: "blob", path: `templates/${template.templateId}/workflow.gflow.json`, sha: "b".repeat(40) }] });
    },
  });
  sharing.prepare(draft);
  const result = await sharing.submit(draft.id, "template-author");
  assert.equal(result.state, "published");
  assert.equal(proxyRequests, 1);
});
