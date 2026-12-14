import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { publishTemplate } from "../template-github.mjs";
import { prepareTemplate } from "../template-package.mjs";

const upstream = { id: 11, default_branch: "main" };
const repo = "/repos/kolehank/dscrawler-templates";
const account = { id: 25, login: "preview-user" };
function template(value) {
  return prepareTemplate({ id: randomUUID(), title: "Fixture", description: "Fixture description", category: "other",
    workflow: { version: "1.0", nodes: [{ id: "node", type: "flow.start", config: { value } }], edges: [] } });
}
function file(name, value) {
  const bytes = Buffer.from(value.workflow);
  return {
    entry: { type: "blob", path: `templates/${name}/workflow.gflow.json`,
      sha: createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex"), size: bytes.length },
    blob: { encoding: "base64", size: bytes.length, content: bytes.toString("base64") },
  };
}

test("reuses immutable blob fingerprints and reloads only changed content with bounded concurrency", async () => {
  const incoming = template("updated");
  const files = Array.from({ length: 5 }, (_, i) => file("older-" + i, template("old-" + i)));
  let active = 0, peak = 0, reads = 0;
  async function request(path, { method = "GET" } = {}) {
    assert.equal(method, "GET");
    if (path === repo + "/git/trees/main?recursive=1") return { tree: files.map((item) => item.entry) };
    if (path.startsWith(repo + "/pulls?") || path.startsWith(repo + "/commits?")) return [];
    if (path.startsWith(repo + "/issues?")) return [];
    if (path === "/repos/" + account.login + "/dscrawler-templates") return null;
    if (path.startsWith(repo + "/git/blobs/")) {
      reads++;
      active++;
      peak = Math.max(peak, active);
      await nextTurn();
      active--;
      return files.find((item) => path.endsWith(item.entry.sha)).blob;
    }
    if (path.endsWith("/actions/workflows/template-submission.yml")) throw new Error("reached intake");
    assert.fail(path);
  }
  const submit = () => publishTemplate(request, account, incoming, "1", upstream);
  await assert.rejects(submit(), /reached intake/);
  assert.equal(reads, 5);
  assert.equal(peak, 3);
  await assert.rejects(submit(), /reached intake/);
  assert.equal(reads, 5);
  files[4] = file("older-4", incoming);
  assert.equal((await submit()).state, "published");
  assert.equal(reads, 6);
});

test("a published match cancels an unfinished manual PR scan without blocking the receipt", async () => {
  const incoming = template("immediate");
  const published = file(incoming.templateId, incoming);
  let cancelled = false;
  async function request(path, { signal } = {}) {
    if (path.includes("head=") || path.startsWith(repo + "/commits?")) return [];
    if (path === repo + "/git/trees/main?recursive=1") {
      return { tree: [published.entry] };
    }
    if (path === repo + "/git/blobs/" + published.entry.sha) return published.blob;
    if (path.includes("state=open")) {
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => {
        cancelled = true;
        reject(signal.reason);
      }, { once: true }));
    }
    assert.fail(path);
  }
  const result = await publishTemplate(request, account, incoming, "1", upstream);
  assert.equal(result.state, "published");
  assert.equal(cancelled, true);
});

test("an existing review PR is found directly, including closed reviews", async () => {
  const incoming = template("review");
  async function request(path, { method = "GET" } = {}) {
    assert.equal(method, "GET");
    if (path.startsWith(repo + "/pulls?head=kolehank%3Adscrawler-review-" + incoming.fingerprint)) {
      return [{ number: 33, state: "closed", base: { ref: "main" } }];
    }
    if (path.startsWith(repo + "/pulls?") || path.startsWith(repo + "/issues?")) return [];
    if (path === repo + "/git/trees/main?recursive=1") return { tree: [] };
    if (path.includes("/actions/workflows")) return { state: "disabled_manually" };
    if (path === "/repos/" + account.login + "/dscrawler-templates") return null;
    assert.fail(path);
  }
  assert.deepEqual(await publishTemplate(request, account, incoming, "1", upstream), {
    state: "closed", existing: true, prNumber: 33, url: "https://github.com/kolehank/dscrawler-templates/pull/33",
  });
});

test("manual PR scans are bounded and still return the matching existing PR", async () => {
  const incoming = template("concurrent manual");
  const old = file("user-template", incoming);
  const pulls = Array.from({ length: 6 }, (_, i) => ({ number: i + 1, state: "open", base: { ref: "main" }, head: { ref: "custom" } }));
  let active = 0, peak = 0;
  async function request(path, { method = "GET" } = {}) {
    assert.equal(method, "GET");
    if (path === repo + "/git/trees/main?recursive=1") return { tree: [] };
    if (path.includes("state=open")) return pulls;
    if (path.startsWith(repo + "/pulls?") || path.startsWith(repo + "/issues?")) return [];
    if (path.includes("/actions/workflows")) return { state: "active" };
    if (path === "/repos/" + account.login + "/dscrawler-templates") return null;
    if (path.endsWith("/files?per_page=100&page=1")) {
      active++;
      peak = Math.max(peak, active);
      await nextTurn();
      active--;
      return path.includes("/pulls/4/") ? [{ filename: old.entry.path, sha: old.entry.sha, status: "added" }] : [];
    }
    if (path === repo + "/git/blobs/" + old.entry.sha) return old.blob;
    assert.fail(path);
  }
  const result = await publishTemplate(request, account, incoming, "1", upstream);
  assert.equal(result.prNumber, 4);
  assert.equal(peak, 3);
});

test("a truncated recursive tree is checked against complete trees from the same revision", async () => {
  const incoming = template("truncated");
  const old = file("legacy", incoming);
  const trees = new Map([
    ["main?recursive=1", { truncated: true, sha: "root", tree: [] }],
    ["root", { tree: [{ type: "tree", path: "templates", sha: "dirs" }] }],
    ["dirs", { tree: [{ type: "tree", path: "legacy", sha: "legacy-dir" }] }],
    ["legacy-dir", { tree: [{ ...old.entry, path: "workflow.gflow.json" }] }],
  ]);
  async function request(path) {
    if (path.startsWith(repo + "/pulls?") || path.startsWith(repo + "/commits?")) return [];
    if (path.startsWith(repo + "/git/trees/")) return trees.get(path.split("/trees/")[1]);
    if (path === repo + "/git/blobs/" + old.entry.sha) return old.blob;
    assert.fail(path);
  }
  const result = await publishTemplate(request, account, incoming, "1", upstream);
  assert.equal(result.state, "published");
  assert.ok(result.url.endsWith("/templates/legacy"));
});
