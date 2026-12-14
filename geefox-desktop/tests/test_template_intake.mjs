import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createTemplateSharing } from "../template-github.mjs";
import { awaitSubmission, readSubmissionResult, requestSubmission } from "../template-intake.mjs";

const api = "/repos/kolehank/dscrawler-templates";
const web = "https://github.com/kolehank/dscrawler-templates";
const winner = { login: "alice", id: 11 };
const loser = { login: "bob", id: 12 };
const template = { templateId: "template-" + "c".repeat(64), title: "My template", sourceFork: "alice/renamed-fork" };
const branch = "dscrawler-template-" + template.templateId.slice("template-".length);
const commit = "d".repeat(40);
const bot = { id: 41898282, login: "github-actions[bot]" };
const mark = (result, user = bot) => ({ user, body: "<!-- geefox-template-result-v1 -->\n" + JSON.stringify(result) });
const claim = mark({ state: "claimed", winnerIssue: 5, owner: "alice", commit });
const pr = { state: "open", number: 12 };
const query = api + "/pulls?" + new URLSearchParams({ head: "alice:" + branch, base: "main", state: "all" });

test("a retry accepts only an existing issue from the same account, fork, fingerprint and commit across pages", async () => {
  const fingerprint = "c".repeat(64);
  const title = "DsCrawler template submission: " + fingerprint;
  const body = { protocol: "geefox-template-submission-v1", fingerprint, commit, fork: template.sourceFork };
  const issue = { title, user: winner, number: 19, body: JSON.stringify(body) };
  const other = Array.from({ length: 100 }, () => ({ ...issue, user: loser }));
  other[1] = { ...issue, body: JSON.stringify({ ...body, fork: "elsewhere/fork" }) };
  other[2] = { ...issue, body: JSON.stringify({ ...body, commit: "b".repeat(40) }) };
  other[3] = { ...issue, body: JSON.stringify({ ...body, fingerprint: "b".repeat(64) }) };
  other[4] = { ...issue, body: "legacy unstructured issue" };
  const request = async (path, options) => {
    assert.ok(!options?.method);
    assert.ok(path.startsWith(api + "/issues?creator=alice") && path.endsWith("&page=2"));
    return [issue];
  };
  assert.deepEqual(await requestSubmission(request, winner, { fingerprint }, template.sourceFork, commit, other), {
    number: 19, created: false,
  });
});

test("a lost response after creating an issue recovers the accepted issue without a second POST", async () => {
  const fingerprint = "c".repeat(64);
  let accepted, writes = 0;
  const request = async (path, options) => {
    if (options?.method === "POST") {
      writes++;
      accepted = { ...options.body, number: 23, user: winner };
      throw Object.assign(new Error("lost response"), { status: 502 });
    }
    assert.ok(path.startsWith(api + "/issues?creator=alice"));
    return [accepted];
  };
  assert.deepEqual(await requestSubmission(request, winner, { fingerprint }, template.sourceFork, commit, []), {
    number: 23, created: false,
  });
  assert.equal(writes, 1);
});

test("simultaneous claim for the same flow directs the second author to the winner's PR", async () => {
  let opened;
  const request = async (path, options) => {
    if (path.includes("/comments?")) return [claim];
    if (path === query) return opened ? [opened] : [];
    if (path === "/repos/alice/renamed-fork/git/ref/heads/" + branch) return { object: { sha: commit } };
    if (path === api + "/pulls" && options?.method === "POST") {
      assert.equal(options.body.head, "alice:" + branch);
      assert.equal(options.body.base, "main");
      assert.equal(opened, undefined);
      opened = pr;
      throw Object.assign(new Error("lost response"), { status: 502 });
    }
    assert.fail(path);
  };
  assert.deepEqual(await awaitSubmission(request, 6, loser, template, "main"), {
    state: "reserved", existing: true, url: web + "/issues/5",
  });
  assert.deepEqual(await awaitSubmission(request, 5, winner, template, "main"), {
    state: "pending", existing: false, prNumber: 12, url: web + "/pull/12",
  });
  assert.deepEqual(await awaitSubmission(request, 6, loser, template, "main"), {
    state: "pending", existing: true, prNumber: 12, url: web + "/pull/12",
  });
});

test("a changed fork head prevents the fallback from opening a different revision", async () => {
  const request = async (path) => {
    if (path.includes("/comments?")) return [claim];
    if (path === query) return [];
    if (path.includes("/git/ref/heads/")) return { object: { sha: "a".repeat(40) } };
    assert.fail(path);
  };
  await assert.rejects(awaitSubmission(request, 5, winner, template, "main"), { code: "submission_branch_unavailable" });
});

test("an unsigned or impersonated receipt never authorizes a PR", async () => {
  const request = async (path) => {
    assert.ok(path.includes("/comments?"));
    return [mark({ state: "created", prNumber: 14 }, { ...winner, login: bot.login })];
  };
  assert.deepEqual(await awaitSubmission(request, 5, winner, template, "main"), {
    state: "queued", existing: false, url: web + "/issues/5",
  });
});

test("retry after the permission changes reuses the same issue", async () => {
  const draft = { ...template, issueNumber: 5 };
  const comments = [mark({ state: "error", code: "github_permission" })];
  let writes = 0;
  const request = async (path, options) => {
    if (path.includes("/comments?")) return comments;
    assert.equal(path, api + "/issues/5/comments");
    assert.equal(options.method, "POST");
    writes++;
    comments.push({ user: winner, body: options.body.body });
  };
  await assert.rejects(readSubmissionResult(request, winner, draft, "main"), { code: "github_permission" });
  assert.equal((await readSubmissionResult(request, winner, draft, "main")).state, "queued");
  assert.equal((await readSubmissionResult(request, winner, draft, "main")).state, "queued");
  assert.equal(writes, 1);
  comments.push(mark({ state: "created", prNumber: 12 }));
  assert.deepEqual(await readSubmissionResult(request, winner, draft, "main"), {
    state: "pending", existing: false, prNumber: 12, url: web + "/pull/12",
  });
});

test("polling a queued submission only reads its receipt", async () => {
  const config = { clientId: "test" };
  const seen = [];
  let accepted = false;
  const fork = "/repos/alice/dscrawler-templates";
  const sharing = createTemplateSharing({
    config, appVersion: "0.0.6", writeSession: async () => {},
    readSession: async () => ({ clientId: "test", account: winner, accessToken: "fixture" }),
    fetch: async (url, options) => {
      const { pathname } = new URL(url);
      seen.push([options.method, pathname]);
      if (pathname === "/user") return Response.json(winner);
      if (pathname === api) return Response.json({ id: 100, default_branch: "main", has_issues: true });
      if (pathname === fork) return Response.json({ fork: true, private: false, name: "dscrawler-templates",
        owner: winner, parent: { id: 100 }, default_branch: "main" });
      if (pathname.startsWith(fork + "/git/ref/heads/")) return Response.json({ object: { sha: commit } });
      if (pathname === api + "/actions/workflows/template-submission.yml") return Response.json({ state: "active" });
      if (pathname === api + "/git/trees/main") return Response.json({ tree: [] });
      if (pathname === api + "/issues" && options.method === "POST") return Response.json({ number: 5 });
      if (pathname === api + "/issues/5/comments") return Response.json(accepted ? [mark({ state: "created", prNumber: 12 })] : []);
      if ([api + "/pulls", api + "/issues"].includes(pathname)) return Response.json([]);
      assert.fail(pathname);
    },
  });
  const draft = sharing.prepare({ id: randomUUID(), title: "Test", description: "Test", category: "other",
    workflow: { version: "1.0", nodes: [{ id: "start" }], edges: [] } });
  assert.equal((await sharing.submit(draft.id, winner.login)).state, "queued");
  accepted = true;
  seen.length = 0;
  assert.equal((await sharing.submit(draft.id, winner.login)).prNumber, 12);
  assert.deepEqual(seen, [["GET", api + "/issues/5/comments"]]);
});
