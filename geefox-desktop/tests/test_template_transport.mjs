import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createTemplateSharing, shareErrorCode, shareErrorContext } from "../template-github.mjs";

const upstream = "/repos/kolehank/dscrawler-templates";
const account = { login: "test-author", id: 200 };
const config = { clientId: "test-client" };

async function submitWithResponse(respond) {
  const service = createTemplateSharing({
    config,
    appVersion: "0.0.6",
    readSession: async () => ({ clientId: config.clientId, account, accessToken: "gho_example" }),
    writeSession: async () => {},
    fetch: async (url, { method }) => respond(new URL(url), method),
  });
  const draft = service.prepare({
    id: randomUUID(), title: "Demo", description: "Test workflow", category: "other",
    workflow: { version: "1.0", nodes: [{ id: "start" }], edges: [] },
  });
  return service.submit(draft.id, account.login);
}

test("an OAuth grant lacking repository scope is caught before reading or writing a repository", async () => {
  await assert.rejects(submitWithResponse((url, method) => {
    assert.equal(url.pathname, "/user");
    assert.equal(method, "GET");
    return Response.json(account, { headers: { "x-oauth-scopes": "read:user" } });
  }), (error) => shareErrorCode(error) === "reconnect");
});

test("a missing pull listing includes its safe operation and GitHub request ID", async () => {
  await assert.rejects(submitWithResponse(({ pathname }, method) => {
    assert.equal(method, "GET");
    if (pathname === "/user") return Response.json(account);
    if (pathname === upstream) return Response.json({ id: 300, default_branch: "main" });
    assert.equal(pathname, upstream + "/pulls");
    return new Response(null, { status: 404, headers: { "x-github-request-id": "TEST-001" } });
  }), (error) => {
    assert.equal(shareErrorCode(error), "pull_lookup_unavailable");
    assert.deepEqual(shareErrorContext(error), { httpStatus: 404, operation: "GET " + upstream + "/pulls", requestId: "TEST-001" });
    return true;
  });
});

test("new submission issue permission and availability failures point to the issue endpoint", async () => {
  const fork = "/repos/test-author/dscrawler-templates";
  for (const status of [403, 404, 410]) {
    await assert.rejects(submitWithResponse(({ pathname }, method) => {
      if (method === "POST") {
        assert.equal(pathname, upstream + "/issues");
        return new Response(null, { status });
      }
      if (pathname === "/user") return Response.json(account);
      if (pathname === upstream) return Response.json({ id: 300, default_branch: "main", has_issues: true });
      if (pathname === fork) return Response.json({
        fork: true, private: false, name: "dscrawler-templates", parent: { id: 300 }, owner: account, default_branch: "main",
      });
      if (pathname.startsWith(fork + "/git/ref/heads/")) return Response.json({ object: { sha: "a".repeat(40) } });
      if (pathname === upstream + "/actions/workflows/template-submission.yml") return Response.json({ state: "active" });
      if (pathname === upstream + "/git/trees/main") return Response.json({ tree: [] });
      if ([upstream + "/pulls", upstream + "/issues"].includes(pathname)) return Response.json([]);
      assert.fail("Unexpected endpoint " + pathname);
    }), (error) => {
      assert.equal(shareErrorCode(error), "submission_issue_denied");
      assert.deepEqual(shareErrorContext(error), { httpStatus: status, operation: "POST " + upstream + "/issues" });
      return true;
    });
  }
});
