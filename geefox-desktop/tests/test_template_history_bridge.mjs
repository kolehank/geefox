import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTemplateSharing } from "../template-github.mjs";

const account = { login: "author", id: 100 };
const pending = { id: "i9", title: "Template", issueNumber: 9, status: "reviewing" };

function fixture(historyStore, authenticated = true) {
  const seen = [];
  const sharing = createTemplateSharing({
    config: { clientId: "test" }, historyStore,
    readSession: async () => authenticated ? { clientId: "test", accessToken: "fixture", account } : null,
    writeSession: async () => {},
    fetch: async (url) => {
      const path = new URL(url).pathname;
      seen.push(path);
      if (path === "/user") return Response.json(account);
      if (path === "/repos/kolehank/dscrawler-templates") return Response.json({ id: 1, default_branch: "main" });
      assert.fail(path);
    },
  });
  return { sharing, seen };
}

test("history reads the current account's local cache without contacting GitHub", async () => {
  const store = { list: async (user) => { assert.deepEqual(user, account); return [pending]; } };
  const saved = fixture(store);
  assert.deepEqual(await saved.sharing.history(), { account, records: [pending] });
  assert.deepEqual(saved.seen, []);
  const guest = fixture(store, false);
  assert.deepEqual(await guest.sharing.refreshHistory(), { account: null, records: [] });
  assert.deepEqual(guest.seen, []);
});

test("startup resolves accepted submissions without any open sharing window", async () => {
  const completion = Promise.withResolvers();
  const ready = { ...pending, prNumber: 10 };
  let rows = [pending];
  const { sharing } = fixture({
    list: async () => rows,
    refresh: async (user, _request, repo) => {
      assert.equal(user.id, account.id);
      assert.equal(repo.default_branch, "main");
      rows = [ready];
      completion.resolve();
      return rows;
    },
  });
  try {
    sharing.resumePending(1);
    const controller = new AbortController();
    try {
      await Promise.race([completion.promise, delay(2000, null, { signal: controller.signal }).then(() => assert.fail("refresh timed out"))]);
    } finally { controller.abort(); }
    assert.deepEqual(await sharing.history(), { account, records: [ready] });
  } finally { sharing.dispose(); }
});

test("overlapping refreshes share a single request and cannot return a signed-out user's records", async () => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let refreshes = 0;
  const { sharing } = fixture({
    list: async () => [pending],
    refresh: async () => { refreshes++; started.resolve(); return response.promise; },
  });
  const a = sharing.refreshHistory();
  const b = sharing.refreshHistory();
  await started.promise;
  await sharing.disconnect();
  response.resolve([pending]);
  const empty = { account: null, records: [] };
  assert.deepEqual(await a, empty);
  assert.deepEqual(await b, empty);
  assert.equal(refreshes, 1);
  sharing.dispose();
});
