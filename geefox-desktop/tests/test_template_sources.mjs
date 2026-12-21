import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createTemplateSourceStore,
  inspectCommunityRepository,
  OFFICIAL_SOURCE_ID,
  parseGitHubRepoInput,
  sourceUrls,
} from "../template-sources.mjs";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("parseGitHubRepoInput parses slugs, URLs, .git suffix, and /tree/branch", () => {
  assert.deepEqual(parseGitHubRepoInput("my-org/dscrawler-templates"), {
    owner: "my-org",
    repo: "dscrawler-templates",
    branch: "",
  });
  assert.deepEqual(parseGitHubRepoInput("https://github.com/my-org/my-templates.git"), {
    owner: "my-org",
    repo: "my-templates",
    branch: "",
  });
  assert.deepEqual(parseGitHubRepoInput("https://github.com/my-org/my-templates/tree/release/v2"), {
    owner: "my-org",
    repo: "my-templates",
    branch: "release/v2",
  });
  assert.throws(() => parseGitHubRepoInput("https://gitlab.com/my-org/templates"), { code: "invalid_source" });
  assert.throws(() => parseGitHubRepoInput("only-one-part"), { code: "invalid_source" });
  assert.throws(() => parseGitHubRepoInput("my-org/.."), { code: "invalid_source" });
});

test("createTemplateSourceStore supports CRUD, dedup, official protection, and persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dscrawler-sources-"));
  const filePath = join(dir, "template-communities.json");
  try {
    const store = createTemplateSourceStore(filePath);
    const initial = await store.list();
    assert.equal(initial.activeSourceId, OFFICIAL_SOURCE_ID);
    assert.equal(initial.sources.length, 1);
    assert.equal(initial.sources[0].isOfficial, true);

    await assert.rejects(() => store.remove(OFFICIAL_SOURCE_ID), { code: "invalid_source" });
    await assert.rejects(() => store.save({ repoInput: "kolehank/dscrawler-templates" }), { code: "source_duplicate" });

    const created = await store.save({
      repoInput: "https://github.com/team-a/dscrawler-templates",
      name: "Team A",
      defaultPublishMode: "direct",
      activate: true,
    });
    assert.equal(created.activeSourceId, created.source.id);
    assert.equal(created.source.owner, "team-a");
    assert.equal(created.source.defaultPublishMode, "direct");

    await assert.rejects(() => store.save({ repoInput: "TEAM-A/dscrawler-templates" }), { code: "source_duplicate" });

    const updated = await store.save({
      id: created.source.id,
      repoInput: "team-a/dscrawler-templates",
      name: "Team A Updated",
      branch: "community",
      defaultPublishMode: "pr",
    });
    assert.equal(updated.source.name, "Team A Updated");
    assert.equal(updated.source.branch, "community");
    assert.equal(updated.source.defaultPublishMode, "pr");

    // Reopen from disk to confirm persistence.
    const reopened = createTemplateSourceStore(filePath);
    const list = await reopened.list();
    assert.equal(list.activeSourceId, created.source.id);
    assert.equal(list.sources.length, 2);
    assert.equal(sourceUrls(list.sources[1]).sourceKey, "team-a/dscrawler-templates@community");

    const afterDelete = await reopened.remove(created.source.id);
    assert.equal(afterDelete.activeSourceId, OFFICIAL_SOURCE_ID);
    assert.equal(afterDelete.sources.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspectCommunityRepository handles public fork, community.json, private rejection, and missing branch", async () => {
  const mockFetch = async (url) => {
    if (url === "https://api.github.com/repos/alice/dscrawler-templates") {
      return jsonResponse({
        owner: { login: "alice" },
        name: "dscrawler-templates",
        default_branch: "main",
        private: false,
        fork: true,
        archived: false,
        description: "Fallback description",
        permissions: { push: true },
      });
    }
    if (url === "https://api.github.com/repos/alice/dscrawler-templates/branches/missing") {
      return jsonResponse({ message: "Not Found" }, 404);
    }
    if (url === "https://raw.githubusercontent.com/alice/dscrawler-templates/main/community.json") {
      return jsonResponse({
        schemaVersion: 1,
        name: "Alice Hub",
        description: "Custom hub",
        homepage: "https://alice.example.com",
        defaultPublishMode: "direct",
      });
    }
    if (url === "https://alice.github.io/dscrawler-templates/index.json") {
      return jsonResponse({ schemaVersion: 1, commit: "a".repeat(40), templates: [] });
    }
    if (url === "https://api.github.com/repos/corp/private-templates") {
      return jsonResponse({
        owner: { login: "corp" },
        name: "private-templates",
        default_branch: "main",
        private: true,
      });
    }
    return jsonResponse({}, 404);
  };

  const info = await inspectCommunityRepository({ fetch: mockFetch, repoInput: "alice/dscrawler-templates" });
  assert.equal(info.isFork, true);
  assert.equal(info.canPush, true);
  assert.equal(info.hasPagesIndex, true);
  assert.equal(info.name, "Alice Hub");
  assert.equal(info.description, "Custom hub");
  assert.equal(info.defaultPublishMode, "direct");

  await assert.rejects(
    () => inspectCommunityRepository({ fetch: mockFetch, repoInput: "corp/private-templates" }),
    { code: "source_private_unsupported" },
  );
  await assert.rejects(
    () => inspectCommunityRepository({ fetch: mockFetch, repoInput: "alice/dscrawler-templates", branch: "missing" }),
    { code: "source_branch_not_found" },
  );
});
