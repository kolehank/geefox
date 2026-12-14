import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTemplateHistory } from "../template-history.mjs";

const repo = "kolehank/dscrawler-templates";
const api = "/repos/" + repo;
const web = "https://github.com/" + repo;
const alice = { login: "alice", id: 10 };
const bob = { login: "bob", id: 20 };
const bot = { login: "github-actions[bot]", id: 41898282 };
const digest = "a".repeat(64);
const commit = "f".repeat(40);
const templateId = "template-" + digest;
const upstream = { default_branch: "main" };
const stamp = "2026-12-09T09:00:00Z";
const draft = { fingerprint: digest, title: "Example", sourceFork: "alice/renamed-fork", issueNumber: 5 };
function issue(n, owner = alice) {
  return { number: n, title: "DsCrawler template submission: " + digest, state: "closed", user: owner,
    body: JSON.stringify({ protocol: "geefox-template-submission-v1", commit, fingerprint: digest, fork: owner.login + "/renamed-fork" }),
    created_at: stamp, updated_at: stamp };
}
function pull(n, author, head, body, state = "open", merged_at = null) {
  return { number: n, title: "Add template: Example " + n, user: author, head: { ...head, sha: commit },
    base: { ref: "main", repo: { full_name: repo } }, body, created_at: stamp, updated_at: stamp, state, merged_at };
}
const marker = (result) => ({ user: bot, body: "<!-- geefox-template-result-v1 -->\n" + JSON.stringify(result) });
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "geefox-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "history.json");
  return { file, history: createTemplateHistory(file) };
}

test("durable account isolation, safe links, atomic concurrent records, metadata only", async (t) => {
  const { file, history } = await fixture(t);
  await Promise.all([
    history.record(alice, { ...draft, workflow: "sensitive graph data", icon: "large image bytes" },
      { state: "queued", url: "https://invalid.example/fake" }),
    history.record(bob, { ...draft, issueNumber: undefined }, { state: "pending", existing: true, prNumber: 12 }),
  ]);
  const reopened = createTemplateHistory(file);
  assert.deepEqual((await reopened.list(alice)).map((r) => [r.status, r.url, r.issueNumber]), [["reviewing", web + "/issues/5", 5]]);
  assert.deepEqual((await reopened.list(bob)).map((r) => [r.status, r.url]), [["duplicate", web + "/pull/12"]]);
  const data = await readFile(file, "utf8");
  assert.doesNotMatch(data, /sensitive graph data|large image bytes|invalid\.example/);
  await assert.rejects(reopened.list({ id: 10 }), { code: "invalid_account" });
});

test("keeps distinct attempts and groups by the matched template without relabelling rejected updates", async (t) => {
  const { file, history } = await fixture(t);
  const local = { ...draft, templateId: "renamed-template", issueNumber: undefined };
  const review = { state: "pending", existing: false, prNumber: 23 };
  await history.record(alice, local, review);
  const duplicate = { state: "pending", existing: true, prNumber: 23 };
  const attempt = { ...draft, issueNumber: undefined, id: "first-attempt" };
  await history.record(alice, attempt, duplicate);
  await history.record(alice, attempt, duplicate);
  await history.record(alice, { ...attempt, id: "second-attempt" }, { ...duplicate, matchedTemplateId: local.templateId });
  await history.record(alice, { ...attempt, id: "update-attempt", templateId: "different-template", operation: "update" }, duplicate);
  const rows = await createTemplateHistory(file).list(alice);
  assert.equal(rows.length, 4);
  assert.equal(rows.find((row) => row.id === "pr-23").ownPrNumber, 23);
  const rejected = rows.filter((row) => row.status === "duplicate");
  assert.ok(rejected.every((row) => row.prNumber === 23 && !row.ownPrNumber));
  assert.deepEqual(rejected.map((row) => row.templateId).sort(), ["different-template", "renamed-template", "renamed-template"]);
});

test("checks an App-authored PR for its latest status even when no corresponding issue was updated", async (t) => {
  const { history } = await fixture(t);
  await history.record(alice, draft, { state: "pending", existing: false, prNumber: 53 });
  const app = { id: 1001, login: "template-app[bot]" };
  const merged = pull(53, app, { ref: "dscrawler-review-" + digest }, "DsCrawler template submission #5", "closed", stamp);
  const request = async (path) => {
    if (path.startsWith(api + "/issues?")) return [];
    if (path === api + "/pulls/53") return merged;
    assert.fail(path);
  };
  const [row] = await history.refresh(alice, request, upstream);
  assert.equal(row.status, "published");
  assert.equal(row.ownPrNumber, 53);
});

test("manual duplicate review exposes its original PR and the bot's matched PR separately", async (t) => {
  const { history } = await fixture(t);
  await history.record(alice, { ...draft, templateId: "actual-template", issueNumber: undefined },
    { state: "pending", existing: false, prNumber: 23 });
  const existing = pull(23, alice, { ref: "dscrawler-actual-template" }, "", "closed", stamp);
  const rejected = pull(30, alice, { ref: "handmade" }, "", "closed");
  const request = async (path) => {
    if (path.startsWith(api + "/issues?"))
      return new URL("https://api.github.com" + path).searchParams.get("creator") === alice.login ? [{ ...rejected, pull_request: {} }] : [];
    if (path === api + "/pulls/23") return existing;
    if (path === api + "/pulls/30") return rejected;
    if (path.startsWith(api + "/pulls/30/files?")) return [{ filename: "templates/alternate/workflow.gflow.json", status: "added" }];
    if (path.startsWith(api + "/issues/30/comments?")) return [{ user: bot,
      body: "<!-- dscrawler-manual-template-duplicates:v1 -->\n`ffffffff` [PR #23](" + web + "/pull/23) 重复分享已拒绝。" }];
    assert.fail(path);
  };
  const rows = await history.refresh(alice, request, upstream);
  const duplicate = rows.find((row) => row.status === "duplicate");
  assert.equal(duplicate.ownPrNumber, 30);
  assert.equal(duplicate.prNumber, 23);
  assert.equal(duplicate.templateId, "actual-template");
});

test("recovers legacy merged/closed PRs and bot-owned review PRs, without crediting a duplicate submitter", async (t) => {
  const { history } = await fixture(t);
  const uuid = "template-d58cbe53-fd85-4aeb-9610-2e89aeeb7990";
  const oldBody = "Workflow template submitted from DsCrawler Desktop.\n\nTemplate ID: `" + uuid + "`";
  const mine = [pull(2, alice, { ref: "dscrawler-template-" + uuid.slice("template-".length) }, oldBody, "closed", stamp),
    pull(4, alice, { ref: "dscrawler-template-" + uuid.slice("template-".length) }, oldBody, "closed")];
  const robot = pull(6, bot, { ref: "dscrawler-review-" + digest, repo: { full_name: repo } },
    "DsCrawler template submission #5\n\nSubmitted by @alice");
  const prs = [...mine, robot];
  const seen = [];
  const fake = (account) => async (path) => {
    const url = new URL("https://api.github.com" + path);
    const route = url.pathname.slice(api.length);
    seen.push([route, url.searchParams.get("since")]);
    if (route === "/issues") {
      if (url.searchParams.has("since")) return url.searchParams.get("creator") === bot.login ? [{ ...robot, pull_request: {} }] : [];
      return url.searchParams.get("creator") === bot.login ? [{ ...robot, pull_request: {} }] :
        account === alice ? [issue(5), ...mine.map((p) => ({ ...p, pull_request: {} })), issue(11, bob)] : [issue(11, bob)];
    }
    if (route.startsWith("/pulls/")) return prs.find((p) => "/pulls/" + p.number === route);
    if (route === "/issues/4/comments") return [];
    if (route === "/issues/5/comments") return [marker({ state: "created", prNumber: 6 })];
    if (route === "/issues/11/comments") return [marker({ state: "duplicate", prNumber: 6 })];
    if (path.includes("/contents/templates/")) throw Object.assign(new Error("fork unavailable"), { status: 404 });
    assert.fail(path);
  };
  let rows = await history.refresh(alice, fake(alice), upstream);
  assert.deepEqual(rows.map((r) => [r.prNumber, r.status]).sort((a,b) => a[0]-b[0]), [[2,"published"],[4,"closed"],[6,"reviewing"]]);
  assert.equal(rows.find((r) => r.prNumber === 6).issueNumber, 5);
  assert.deepEqual((await history.refresh(bob, fake(bob), upstream)).map((r) => [r.prNumber,r.issueNumber,r.status]), [[6,11,"duplicate"]]);
  robot.state = "closed"; robot.merged_at = "2026-12-10T01:00:00Z"; robot.updated_at = robot.merged_at;
  seen.length = 0;
  rows = await history.refresh(alice, fake(alice), upstream);
  assert.equal(rows.find((r) => r.prNumber === 6).status, "published");
  assert.ok(seen.filter(([p]) => p === "/issues").every(([,since]) => !!since));
  assert.ok(!seen.some(([p]) => ["/pulls/2","/pulls/4","/issues/5/comments"].includes(p)));
});

test("a persisted winning claim can finish with the account token after restart; repeated refresh creates one PR", async (t) => {
  const { file, history } = await fixture(t);
  await history.record(alice, draft, { state: "queued" });
  const resumed = createTemplateHistory(file);
  let writes = 0;
  let opened;
  const body = "DsCrawler template submission #5\n\nTemplate ID: `" + templateId + "`";
  const request = async (path, options) => {
    if (path.startsWith(api + "/issues?")) return [];
    if (path.includes("/issues/5/comments?")) return [marker({ state:"claimed", owner:"alice", winnerIssue:5, commit })];
    if (path.startsWith(api + "/pulls?")) return opened ? [opened] : [];
    if (path.startsWith("/repos/alice/renamed-fork/git/ref/heads/dscrawler-template-" + templateId.slice("template-".length))) return { object: { sha: commit } };
    if (path === api + "/pulls" && options?.method === "POST") {
      writes++;
      assert.equal(options.body.head, "alice:dscrawler-template-" + templateId.slice("template-".length));
      opened = pull(12, alice, { ref: "dscrawler-template-" + templateId.slice("template-".length) }, body);
      return opened;
    }
    if (path === api + "/pulls/12") return opened;
    assert.fail(path);
  };
  await Promise.all([resumed.refresh(alice, request, upstream), resumed.refresh(alice, request, upstream)]);
  assert.equal(writes, 1);
  assert.deepEqual((await resumed.list(alice)).map((r) => [r.status, r.url]), [["reviewing", web + "/pull/12"]]);
  await assert.rejects(resumed.refresh(alice, async () => { throw new Error("offline"); }, upstream), /offline/);
  assert.equal((await resumed.list(alice))[0].status, "reviewing");
});

test("walks every page and accepts a signed failure without persisting a network failure", async (t) => {
  const { history } = await fixture(t);
  const requested = [];
  const apiRequest = (offline) => async (path) => {
    if (path.includes("/contents/templates/")) throw Object.assign(new Error("gone"), { status: 404 });
    if (path.includes("/issues/5/comments?")) {
      if (offline) throw new Error("network disconnected");
      return [marker({ state:"error", code:"invalid_submission" })];
    }
    const params = new URL("https://api.github.com" + path).searchParams;
    if (params.get("creator") === bot.login) return [];
    if (params.get("page") === "1") return Array.from({length:100}, (_,n) => ({number:n+400,user:alice,title:"General",updated_at:stamp}));
    requested.push(params.get("page"));
    return [issue(5)];
  };
  await history.record(alice, draft, {state:"queued"});
  await assert.rejects(history.refresh(alice, apiRequest(true), upstream), /network disconnected/);
  assert.equal((await history.list(alice))[0].status,"reviewing");
  assert.equal((await history.refresh(alice, apiRequest(false), upstream))[0].status,"failed");
  assert.deepEqual(requested,["2","2"]);
});

test("a denied legacy claim write keeps that issue reviewing and still imports other history", async (t) => {
  const { history } = await fixture(t);
  await history.record(alice, draft, {state:"queued"});
  const legacy = pull(4, alice, {ref:"dscrawler-template-" + templateId.slice("template-".length)}, "Template ID: " + templateId, "closed", stamp);
  const request = async (path, options) => {
    if (path.startsWith(api + "/issues?")) {
      return new URL("https://api.github.com" + path).searchParams.get("creator") === alice.login ? [{ ...legacy, pull_request:{} }] : [];
    }
    if (path === api + "/pulls/4") return legacy;
    if (path.includes("/issues/5/comments?")) return [marker({state:"claimed", winnerIssue:5, owner:"alice", commit})];
    if (path.includes("/git/ref/heads/")) return {object:{sha:commit}};
    if (path.startsWith(api + "/pulls?")) return [];
    if (path === api + "/pulls" && options?.method === "POST")
      throw Object.assign(new Error("forbidden"), {status:403, method:"POST", path});
    assert.fail(path);
  };
  const rows = await history.refresh(alice, request, upstream);
  assert.equal(rows.find((row) => row.issueNumber === 5).status,"reviewing");
  assert.equal(rows.find((row) => row.prNumber === 4).status,"published");
});
