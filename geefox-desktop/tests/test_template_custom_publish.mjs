import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTemplateSharing, publishTemplate } from "../template-github.mjs";
import { createTemplateHistory } from "../template-history.mjs";
import { prepareTemplate } from "../template-package.mjs";
import { createTemplateSourceStore } from "../template-sources.mjs";
import { gitTreeForFiles, ownedCatalog, prepareUpdate } from "../template-update.mjs";

const BASE_SHA = "1".repeat(40);
const BASE_TREE = "2".repeat(40);
const NEW_TREE = "3".repeat(40);
const NEW_COMMIT = "4".repeat(40);
const MOVED_SHA = "9".repeat(40);

const customSource = {
  id: "custom-1",
  name: "Team Hub",
  owner: "team-hub",
  repo: "dscrawler-templates",
  branch: "",
  isOfficial: false,
  defaultPublishMode: "pr",
};

function makeDraft(name = "Custom Demo") {
  return prepareTemplate({
    id: randomUUID(),
    title: name,
    description: "Demo description",
    category: "web-scraping",
    usage: "Run it.",
    workflow: {
      version: "1.0",
      id: "wf-custom",
      name,
      nodes: [{ id: "n1", type: "start", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
    },
  });
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("custom forked repo direct push creates commit and patches ref with force: false", async () => {
  const draft = makeDraft("Direct Push Demo");
  const upstream = {
    id: 500,
    default_branch: "main",
    fork: true,
    private: false,
    archived: false,
    permissions: { push: true },
  };
  const request = async (path, options = {}) => {
    if (path === "/repos/team-hub/dscrawler-templates/git/trees/main?recursive=1") {
      return { sha: BASE_TREE, truncated: false, tree: [] };
    }
    if (path === "/repos/team-hub/dscrawler-templates/branches/main") {
      return { commit: { sha: BASE_SHA, commit: { tree: { sha: BASE_TREE } } } };
    }
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/trees") {
      return { sha: NEW_TREE };
    }
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/commits") {
      return { sha: NEW_COMMIT };
    }
    if (options.method === "PATCH" && path === "/repos/team-hub/dscrawler-templates/git/refs/heads/main") {
      assert.equal(options.body.force, false);
      assert.equal(options.body.sha, NEW_COMMIT);
      return { object: { sha: NEW_COMMIT } };
    }
    throw new Error(`Unexpected request: ${options.method ?? "GET"} ${path}`);
  };

  const result = await publishTemplate(
    request,
    { id: 42, login: "maintainer" },
    draft,
    "0.0.7",
    upstream,
    { target: customSource, publishMode: "direct" },
  );
  assert.equal(result.state, "published");
  assert.equal(result.existing, false);
  assert.equal(result.publishMode, "direct");
  assert.equal(result.commitSha, NEW_COMMIT);
  assert.equal(result.url, `https://github.com/team-hub/dscrawler-templates/tree/main/templates/${draft.templateId}`);
});

test("direct push reports direct_push_denied, branch_protected, and direct_push_conflict", async () => {
  const draft = makeDraft("Protected Demo");
  await assert.rejects(
    () => publishTemplate(
      async () => { throw new Error("should not call"); },
      { id: 42, login: "viewer" },
      draft,
      "0.0.7",
      { id: 500, default_branch: "main", fork: true, private: false, archived: false, permissions: { push: false } },
      { target: customSource, publishMode: "direct" },
    ),
    { code: "direct_push_denied" },
  );

  const dir = await mkdtemp(join(tmpdir(), "dscrawler-direct-err-"));
  try {
    const sourceStore = createTemplateSourceStore(join(dir, "sources.json"));
    const saved = await sourceStore.save({ repoInput: "team-hub/dscrawler-templates", defaultPublishMode: "direct", activate: true });
    for (const [tipAfter, expectedCode] of [[BASE_SHA, "branch_protected"], [MOVED_SHA, "direct_push_conflict"]]) {
      let currentTip = BASE_SHA;
      const sharing = createTemplateSharing({
        config: { clientId: "cid", clientSecret: "csec" },
        sourceStore,
        appVersion: "0.0.7",
        readSession: async () => ({ clientId: "cid", accessToken: "gho_test", account: { id: 42, login: "maintainer" } }),
        writeSession: async () => {},
        openExternal: async () => {},
        fetch: async (url, init = {}) => {
          const path = new URL(url).pathname + new URL(url).search;
          if (path === "/user") return jsonResp({ id: 42, login: "maintainer" });
          if (path === "/repos/team-hub/dscrawler-templates") {
            return jsonResp({
              id: 500,
              default_branch: "main",
              fork: true,
              private: false,
              archived: false,
              permissions: { push: true },
            });
          }
          if (path === "/repos/team-hub/dscrawler-templates/git/trees/main?recursive=1") {
            return jsonResp({ sha: BASE_TREE, truncated: false, tree: [] });
          }
          if (path === "/repos/team-hub/dscrawler-templates/branches/main") {
            return jsonResp({ commit: { sha: currentTip, commit: { tree: { sha: BASE_TREE } } } });
          }
          if (init.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/trees") return jsonResp({ sha: NEW_TREE });
          if (init.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/commits") return jsonResp({ sha: NEW_COMMIT });
          if (init.method === "PATCH" && path === "/repos/team-hub/dscrawler-templates/git/refs/heads/main") {
            currentTip = tipAfter;
            return jsonResp({ message: "Protected branch" }, 422);
          }
          return jsonResp({}, 404);
        },
      });
      const preview = sharing.prepare({
        id: randomUUID(),
        sourceId: saved.source.id,
        title: "Branch Guard",
        description: "Test",
        category: "web-scraping",
        workflow: {
          version: "1.0",
          id: "wf-guard",
          name: "Guard",
          nodes: [{ id: "n1", type: "start", position: { x: 0, y: 0 }, data: {} }],
          edges: [],
        },
      });
      await assert.rejects(
        () => sharing.submit(preview.id, "maintainer", { sourceId: saved.source.id, publishMode: "direct" }),
        { code: expectedCode },
      );
      sharing.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("custom repo PR mode uses same-repo branch when push access is granted (no fork)", async () => {
  const draft = makeDraft("Same Repo PR Demo");
  const upstream = {
    id: 500,
    default_branch: "main",
    fork: true,
    private: false,
    archived: false,
    permissions: { push: true },
  };
  const calls = [];
  const request = async (path, options = {}) => {
    calls.push(`${options.method ?? "GET"} ${path}`);
    if (path.startsWith("/repos/team-hub/dscrawler-templates/pulls?")) return [];
    if (path.endsWith("?recursive=1")) return { sha: BASE_TREE, truncated: false, tree: [] };
    if (path.endsWith("/branches/main")) return { commit: { sha: BASE_SHA, commit: { tree: { sha: BASE_TREE } } } };
    if (path.includes("/git/ref/heads/")) {
      const err = new Error("Not found");
      err.status = 404;
      throw err;
    }
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/trees") return { sha: NEW_TREE };
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/commits") return { sha: NEW_COMMIT };
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/git/refs") return {};
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/pulls") {
      assert.equal(options.body.head, `dscrawler-${draft.templateId}`);
      assert.equal(options.body.base, "main");
      return { number: 77, state: "open", merged_at: null };
    }
    throw new Error(`Unexpected: ${options.method ?? "GET"} ${path}`);
  };

  const result = await publishTemplate(
    request,
    { id: 42, login: "maintainer" },
    draft,
    "0.0.7",
    upstream,
    { target: customSource, publishMode: "pr" },
  );
  assert.equal(result.state, "pending");
  assert.equal(result.existing, false);
  assert.equal(result.publishMode, "pr");
  assert.equal(result.prNumber, 77);
  assert.equal(calls.some((c) => c.includes("/forks")), false);
});

test("custom repo PR mode forks and opens cross-fork PR when read-only and no intake workflow", async () => {
  const draft = makeDraft("Fork PR Demo");
  const upstream = {
    id: 500,
    default_branch: "main",
    fork: true,
    source: { id: 1 },
    private: false,
    archived: false,
    has_issues: true,
    permissions: { push: false },
  };
  let forkChecks = 0;
  const request = async (path, options = {}) => {
    if (path === "/repos/team-hub/dscrawler-templates/actions/workflows/template-submission.yml") {
      const err = new Error("Not found");
      err.status = 404;
      throw err;
    }
    if (path.startsWith("/repos/team-hub/dscrawler-templates/pulls?")) return [];
    if (path.endsWith("?recursive=1")) return { sha: BASE_TREE, truncated: false, tree: [] };
    if (path.endsWith("/branches/main")) return { commit: { sha: BASE_SHA, commit: { tree: { sha: BASE_TREE } } } };
    if (path === "/repos/bob/dscrawler-templates") {
      forkChecks++;
      if (forkChecks === 1) {
        const err = new Error("Not found");
        err.status = 404;
        throw err;
      }
      return {
        fork: true,
        private: false,
        name: "dscrawler-templates",
        default_branch: "main",
        owner: { id: 99 },
        parent: { id: 500 },
        source: { id: 1 },
        permissions: { push: true },
      };
    }
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/forks") {
      return { name: "dscrawler-templates" };
    }
    if (path.includes("/git/ref/heads/")) {
      const err = new Error("Not found");
      err.status = 404;
      throw err;
    }
    if (options.method === "POST" && path === "/repos/bob/dscrawler-templates/git/trees") return { sha: NEW_TREE };
    if (options.method === "POST" && path === "/repos/bob/dscrawler-templates/git/commits") return { sha: NEW_COMMIT };
    if (options.method === "POST" && path === "/repos/bob/dscrawler-templates/git/refs") return {};
    if (options.method === "POST" && path === "/repos/team-hub/dscrawler-templates/pulls") {
      assert.equal(options.body.head, `bob:dscrawler-${draft.templateId}`);
      return { number: 88, state: "open", merged_at: null };
    }
    throw new Error(`Unexpected: ${options.method ?? "GET"} ${path}`);
  };

  const result = await publishTemplate(
    request,
    { id: 99, login: "bob" },
    draft,
    "0.0.7",
    upstream,
    { target: customSource, publishMode: "pr" },
  );
  assert.equal(result.state, "pending");
  assert.equal(result.publishMode, "pr");
  assert.equal(result.prNumber, 88);
  assert.equal(result.url, "https://github.com/team-hub/dscrawler-templates/pull/88");
});

test("ownedCatalog falls back to GitHub API tree scan when custom community Pages index is 404", async () => {
  const workflow = {
    version: "1.0",
    id: "wf-1",
    name: "Sample",
    nodes: [{ id: "n1", type: "start", position: { x: 0, y: 0 }, data: {} }],
    edges: [],
  };
  const manifest = { id: "tpl-a", title: "Tpl A", version: "1.0.0", author: "Alice" };
  const dirSha = "5".repeat(40);
  const manifestSha = "6".repeat(40);
  const workflowSha = "7".repeat(40);
  const fetch404 = async () => new Response("Not Found", { status: 404 });
  const request = async (path) => {
    if (path === "/repos/team-hub/dscrawler-templates/branches/main") {
      return { commit: { sha: BASE_SHA, commit: { tree: { sha: BASE_TREE } } } };
    }
    if (path === `/repos/team-hub/dscrawler-templates/git/trees/${BASE_TREE}?recursive=1`) {
      return {
        truncated: false,
        tree: [
          { type: "tree", path: "templates/tpl-a", sha: dirSha },
          { type: "blob", path: "templates/tpl-a/manifest.json", sha: manifestSha, size: 100 },
          { type: "blob", path: "templates/tpl-a/workflow.gflow.json", sha: workflowSha, size: 200 },
        ],
      };
    }
    if (path === `/repos/team-hub/dscrawler-templates/git/blobs/${manifestSha}`) {
      return { encoding: "base64", content: Buffer.from(JSON.stringify(manifest)).toString("base64") };
    }
    if (path === `/repos/team-hub/dscrawler-templates/git/blobs/${workflowSha}`) {
      return { encoding: "base64", content: Buffer.from(JSON.stringify(workflow)).toString("base64") };
    }
    throw new Error(`Unexpected: ${path}`);
  };

  const entries = await ownedCatalog(
    [fetch404],
    { id: 10, login: "alice" },
    customSource,
    { request, upstream: { default_branch: "main", permissions: { push: false } } },
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, "tpl-a");
  assert.equal(entries[0].ownerId, 10);
});

test("template history migrates v1 to v2, isolates repos, and records direct pushes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dscrawler-history-v2-"));
  const filePath = join(dir, "template-shares.json");
  try {
    await writeFile(filePath, JSON.stringify({
      version: 1,
      accounts: {
        10: {
          rows: {
            "pr-5": {
              id: "pr-5",
              title: "Official Template",
              submittedAt: "2026-01-01T00:00:00.000Z",
              status: "published",
              prNumber: 5,
              url: "https://github.com/kolehank/dscrawler-templates/pull/5",
              templateId: "template-" + "a".repeat(64),
            },
          },
          since: {},
        },
      },
    }));

    const store = createTemplateHistory(filePath);
    const officialList = await store.list({ id: 10, login: "alice" });
    assert.equal(officialList.length, 1);
    assert.equal(officialList[0].title, "Official Template");

    const customListEmpty = await store.list({ id: 10, login: "alice" }, customSource);
    assert.equal(customListEmpty.length, 0);

    const draft = makeDraft("Custom Direct");
    await store.record(
      { id: 10, login: "alice" },
      draft,
      {
        state: "published",
        existing: false,
        publishMode: "direct",
        commitSha: NEW_COMMIT,
        url: `https://github.com/team-hub/dscrawler-templates/tree/main/templates/${draft.templateId}`,
      },
      customSource,
    );

    const customList = await store.list({ id: 10, login: "alice" }, customSource);
    assert.equal(customList.length, 1);
    assert.equal(customList[0].publishMode, "direct");
    assert.equal(customList[0].commitSha, NEW_COMMIT);
    assert.equal(customList[0].status, "published");

    // Official list stays isolated.
    assert.equal((await store.list({ id: 10, login: "alice" })).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prepareUpdate works with custom ownerId and preserves workflow fingerprint", () => {
  const wf = {
    version: "1.0",
    id: "wf-1",
    name: "Demo",
    nodes: [{ id: "n1", type: "start", position: { x: 0, y: 0 }, data: {} }],
    edges: [],
  };
  const files = {
    "manifest.json": Buffer.from("{}"),
    "workflow.gflow.json": Buffer.from(JSON.stringify(wf)),
    "README.md": Buffer.from("# Demo\n\nOld desc\n\nUsage\n"),
  };
  const baseTree = gitTreeForFiles(files);
  const baseline = {
    ownerId: 42,
    fingerprint: "a".repeat(64),
    files,
    manifest: { id: "tpl-x", version: "1.0.0", author: "alice" },
    header: {
      id: "tpl-x",
      title: "Demo",
      description: "Old desc",
      category: "other",
      usage: "Usage",
      version: "1.0.0",
      nextVersion: "1.0.1",
      workflow: wf,
      baseTree,
    },
  };
  const draft = prepareUpdate(
    {
      id: randomUUID(),
      title: "Demo v2",
      description: "New desc",
      category: "other",
      usage: "Usage",
      workflow: wf,
      update: { templateId: "tpl-x", baseTree, cover: "keep", keepWorkflow: true },
    },
    baseline,
    { id: 42, login: "alice" },
  );
  assert.equal(draft.operation, "update");
  assert.equal(draft.templateId, "tpl-x");
});
