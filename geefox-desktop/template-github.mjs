import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { TemplateShareError, prepareTemplate, templateFiles, workflowFingerprint } from "./template-package.mjs";
import { hasSubmissionService, readSubmissionResult, requestSubmission, requireSubmissionService, submissionIssuePage } from "./template-intake.mjs";
import { OFFICIAL_COMMUNITY_SOURCE, sourceUrls } from "./template-sources.mjs";
import { catalogFingerprint, directorySha, gitTreeForFiles, ownedCatalog, prepareUpdate, readUpdateBase, TEMPLATE_ID } from "./template-update.mjs";

const API_HOST = "https://api.github.com";
const OAUTH_HOST = "https://github.com";
const CALLBACK_PATH = "/oauth/callback";
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const REPO_NAME = /^[a-z\d_.-]+$/i;
const COMMIT_SHA = /^[a-f\d]{40}$/;
const AUTH_TIMEOUT = 180_000;
const FETCH_TIMEOUT = 15_000;

function resolveTarget(target) {
  return sourceUrls(target ?? OFFICIAL_COMMUNITY_SOURCE);
}

class GitHubError extends Error {
  constructor(response, method, path) {
    super(`GitHub HTTP ${response.status}`);
    this.status = response.status;
    this.method = method;
    this.path = path.split("?")[0];
    this.requestId = response.headers.get("x-github-request-id");
  }
}

async function api(fetch, path, token, { method = "GET", body, raw = false, signal } = {}) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT);
  const response = await fetch(API_HOST + path, {
    method,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "DsCrawler Desktop",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new GitHubError(response, method, path);
  if (path === "/user" && token.startsWith("gho_")) {
    const scopes = response.headers.get("x-oauth-scopes");
    if (scopes !== null && !scopes.split(",").some((scope) => ["public_repo", "repo"].includes(scope.trim()))) {
      throw new TemplateShareError("reconnect");
    }
  }
  if (response.status === 204) return;
  return raw ? response.text() : response.json();
}

async function getIfExists(request, path, options) {
  try {
    return await request(path, options);
  } catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

async function tokenRequest(fetch, config, fields, signal) {
  const response = await fetch(OAUTH_HOST + "/login/oauth/access_token", {
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT)]) : AbortSignal.timeout(FETCH_TIMEOUT),
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...fields }).toString(),
  });
  const result = await response.json().catch(() => ({}));
  if (result.error === "bad_refresh_token" || (fields.grant_type === "refresh_token" && response.status === 401)) {
    throw new TemplateShareError("reconnect");
  }
  if (!response.ok || typeof result.access_token !== "string") throw new TemplateShareError("oauth_exchange_failed");
  const now = Date.now();
  return {
    accessToken: result.access_token,
    expiresAt: Number.isFinite(result.expires_in) ? now + result.expires_in * 1000 : null,
    refreshToken: typeof result.refresh_token === "string" ? result.refresh_token : null,
  };
}

function respond(response, status, html, fullPage = false) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Connection": "close",
  });
  response.end(fullPage ? html : `<!doctype html><meta charset="utf-8"><title>DsCrawler / GitHub</title><p>${html}</p>`);
}

function authorizationResult(response, { zh, logo, success }) {
  const title = success
    ? (zh ? "GitHub 授权登录成功" : "GitHub authorization successful")
    : (zh ? "GitHub 授权未完成" : "GitHub authorization was not completed");
  const detail = success
    ? (zh ? "请返回 DsCrawler 继续操作。" : "Return to DsCrawler to continue.")
    : (zh ? "请返回 DsCrawler 后重试。" : "Return to DsCrawler and try again.");
  const indicator = success ? '<path d="m5 12 4 4L19 6"/>' : '<path d="M12 7v6m0 4h.01"/>';
  const brandLogo = logo ? `<img src="${logo}" alt="" width="34" height="34">` : "";
  const html = `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · DsCrawler</title>
  <style>
    :root {
      color-scheme: light dark;
      --page: #f4f6fa;
      --panel: #fff;
      --line: #e3e8f1;
      --text: #152033;
      --muted: #59677d;
      --success: #22724f;
      --success-bg: #e3f2e8;
      --neutral: #5a6c87;
      --neutral-bg: #e9edf5;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --page: #151a24;
        --panel: #1e2532;
        --line: #323d50;
        --text: #edf1f8;
        --muted: #a6b3c6;
        --success: #98d8ad;
        --success-bg: #253a2c;
        --neutral: #acb8cd;
        --neutral-bg: #323d50;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--page);
      color: var(--text);
      font: 14px/1.55 Inter, "Segoe UI Variable", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    main {
      width: min(100%, 440px);
      padding: 26px 26px 36px;
      border: 1px solid var(--line);
      border-radius: 16px;
      background: var(--panel);
      box-shadow: 0 16px 42px #07112512;
      text-align: center;
    }
    .brand {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 8px;
      font-size: 17px;
      font-weight: 650;
    }
    .brand img { object-fit: contain; }
    .status {
      display: grid;
      place-items: center;
      width: 62px;
      height: 62px;
      margin: 24px auto 14px;
      border-radius: 50%;
      color: var(--neutral);
      background: var(--neutral-bg);
    }
    .status[data-success] { color: var(--success); background: var(--success-bg); }
    h1 { margin: 0; font-size: 20px; line-height: 1.35; font-weight: 650; }
    p { margin: 8px 0 0; color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <div class="brand">${brandLogo}<span>DsCrawler</span></div>
    <div class="status"${success ? " data-success" : ""} aria-hidden="true">
      <svg width="29" height="29" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${indicator}</svg>
    </div>
    <h1>${title}</h1>
    <p>${detail}</p>
  </main>
</body>
</html>`;
  respond(response, success ? 200 : 400, html, true);
}

async function authorizeBrowser({ config, openExternal, fetch, signal, acceptSession, logo, zh }) {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  let complete;
  let fail;
  const callback = new Promise((resolve, reject) => {
    complete = resolve;
    fail = reject;
  });
  // Cancellation and a callback can happen while the system browser is opening.
  void callback.catch(() => {});
  let used = false;
  const server = createServer((request, response) => {
    let url;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      respond(response, 400, "Invalid request.");
      return;
    }
    if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      respond(response, 404, "Not found.");
      return;
    }
    if (used || url.searchParams.get("state") !== state) {
      respond(response, 400, "Invalid or expired authorization request.");
      return;
    }
    const code = url.searchParams.get("code");
    if (!code && !url.searchParams.has("error")) {
      respond(response, 400, "Missing authorization code.");
      return;
    }
    used = true;
    if (!code) {
      authorizationResult(response, { zh, logo, success: false });
      fail(new TemplateShareError("oauth_denied"));
      return;
    }
    complete({ code, response });
  });
  const abort = () => fail(new TemplateShareError("oauth_canceled"));
  signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => fail(new TemplateShareError("oauth_timeout")), AUTH_TIMEOUT);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    if (signal.aborted) throw new TemplateShareError("oauth_canceled");
    const redirectUri = `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`;
    const authorize = new URL(OAUTH_HOST + "/login/oauth/authorize");
    authorize.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      scope: "public_repo",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
    }).toString();
    void Promise.resolve().then(() => openExternal(authorize.href)).catch(fail);
    const { code, response } = await callback;
    try {
      const tokens = await tokenRequest(fetch, config, { code, redirect_uri: redirectUri, code_verifier: verifier }, signal);
      const account = verifiedAccount(await api(fetch, "/user", tokens.accessToken));
      if (signal.aborted) throw new TemplateShareError("oauth_canceled");
      await acceptSession({ ...tokens, clientId: config.clientId, account });
      authorizationResult(response, { zh, logo, success: true });
      return account;
    } catch (error) {
      authorizationResult(response, { zh, logo, success: false });
      throw error;
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    const teardown = () => {
      server.close();
      server.closeIdleConnections();
    };
    if (used) {
      // A keep-alive client may still be draining the (potentially large) callback body
      // when the response finishes (Connection: close + large icon HTML). Defer teardown
      // briefly so the connection never closes mid-stream.
      const teardownTimer = setTimeout(teardown, 250);
      teardownTimer.unref?.();
    } else {
      teardown();
    }
  }
}

function verifiedAccount(user) {
  if (typeof user?.login !== "string" || !LOGIN.test(user.login) || !Number.isSafeInteger(user.id)) {
    throw new TemplateShareError("invalid_account");
  }
  return { login: user.login, id: user.id };
}

function verifiedFork(repo, upstream, account) {
  const sameNetwork = repo.parent?.id === upstream.id || repo.source?.id === upstream.id ||
    (Number.isSafeInteger(upstream.source?.id) && repo.source?.id === upstream.source.id);
  if (!repo?.fork || repo.private || repo.owner?.id !== account.id || !sameNetwork ||
      typeof repo.name !== "string" || !REPO_NAME.test(repo.name)) {
    throw new TemplateShareError("fork_conflict");
  }
  if (repo.permissions?.push === false || repo.archived || repo.disabled) {
    throw new TemplateShareError("fork_write_denied");
  }
  return { path: `/repos/${account.login}/${repo.name}`, defaultBranch: repo.default_branch };
}

async function ensureFork(request, upstream, account, previous, target) {
  const resolved = resolveTarget(target);
  const defaultPath = `/repos/${account.login}/${resolved.repo}`;
  if (previous) return verifiedFork(previous, upstream, account);
  let created;
  try {
    created = await request(resolved.api + "/forks", { method: "POST", body: { default_branch_only: true } });
  } catch (error) {
    if (error.status !== 422) throw error;
    const existing = await getIfExists(request, defaultPath);
    if (existing) return verifiedFork(existing, upstream, account);
    throw error;
  }
  const forkPath = typeof created?.name === "string" && REPO_NAME.test(created.name)
    ? `/repos/${account.login}/${created.name}` : defaultPath;
  for (let attempt = 0; attempt < 12; attempt++) {
    const fork = await getIfExists(request, forkPath);
    if (fork?.parent || fork?.source) return verifiedFork(fork, upstream, account);
    await delay(1_500);
  }
  throw new TemplateShareError("fork_pending");
}

function prResult(pr, target) {
  const resolved = resolveTarget(target);
  if (!Number.isSafeInteger(pr?.number) || pr.number < 1) throw new TemplateShareError("github_failed");
  return {
    state: pr.merged_at ? "published" : pr.state === "closed" ? "closed" : "pending",
    existing: true, prNumber: pr.number,
    url: `${resolved.web}/pull/${pr.number}`,
  };
}

async function upstreamBase(request, upstream, target) {
  const resolved = resolveTarget(target);
  const tip = (await request(`${resolved.api}/branches/${encodeURIComponent(upstream.default_branch)}`))?.commit;
  if (!COMMIT_SHA.test(tip?.sha) || !COMMIT_SHA.test(tip?.commit?.tree?.sha)) {
    throw new TemplateShareError("upstream_unavailable");
  }
  return { parent: tip.sha, tree: tip.commit.tree.sha };
}

// GitHub can read upstream objects across a fork network before it allows writes referencing them.
async function withSyncedBase(request, upstream, account, fork, write, target) {
  const resolved = resolveTarget(target);
  if (!fork.defaultBranch) throw new TemplateShareError("fork_pending");
  const compare = [
    `${resolved.owner}:${upstream.default_branch}`, `${account.login}:${fork.defaultBranch}`,
  ].map(encodeURIComponent).join("...");
  const shared = (await request(`${resolved.api}/compare/${compare}?per_page=1`)).merge_base_commit?.sha;
  if (!COMMIT_SHA.test(shared)) throw new TemplateShareError("fork_pending");
  // Only this short-lived, randomly named branch is synced. User changes on their default branch stay intact.
  const staging = "dscrawler-share-base-" + randomBytes(16).toString("hex");
  const snapshot = await upstreamBase(request, upstream, resolved);
  let created = false;
  try {
    await request(fork.path + "/git/refs", { method: "POST", body: { ref: "refs/heads/" + staging, sha: shared } });
    created = true;
    await request(fork.path + "/merges", { method: "POST", body: { base: staging, head: snapshot.parent } });
    return await write(snapshot);
  } catch (error) {
    if (shared === snapshot.parent || ![403, 404, 409, 422].includes(error.status)) throw error;
    // A public_repo grant can be denied when the upstream update contains new
    // Actions files. Stage only the template on the shared revision. The receiver
    // copies its validated files onto current main to build the actual review PR.
    const ancestor = await request(fork.path + "/git/commits/" + shared);
    if (!COMMIT_SHA.test(ancestor.tree?.sha)) throw error;
    return await write({ parent: shared, tree: ancestor.tree.sha });
  } finally {
    // A cleanup failure must not hide an already created submission commit.
    if (created) await request(fork.path + "/git/refs/heads/" + staging, { method: "DELETE" }).catch(() => {});
  }
}

async function getTemplateRepository(request, signal, target) {
  const resolved = resolveTarget(target);
  const upstream = await request(resolved.api, { signal });
  if (!upstream || upstream.private || (resolved.isOfficial && upstream.fork) || upstream.archived ||
      !Number.isSafeInteger(upstream.id) || typeof upstream.default_branch !== "string") {
    throw new TemplateShareError(upstream?.private ? "source_private_unsupported" : "upstream_unavailable");
  }
  if (resolved.branch && resolved.branch !== upstream.default_branch) {
    const branchInfo = await getIfExists(request, `${resolved.api}/branches/${encodeURIComponent(resolved.branch)}`, { signal });
    if (!branchInfo) throw new TemplateShareError("source_branch_not_found");
    return { ...upstream, _repoDefaultBranch: upstream.default_branch, default_branch: resolved.branch };
  }
  return upstream;
}

async function connectTemplateRepository(fetchers, session, target) {
  const resolved = resolveTarget(target);
  const controller = new AbortController();
  try {
    // Probe both the system-proxy and direct transports before choosing one for writes.
    return await Promise.any(fetchers.map(async (fetch) => {
      const request = (path, options) => api(fetch, path, session.accessToken, options);
      const user = verifiedAccount(await request("/user", { signal: controller.signal }));
      if (user.id !== session.account.id || user.login.toLowerCase() !== session.account.login.toLowerCase()) {
        throw new TemplateShareError("reconnect");
      }
      return { request, upstream: await getTemplateRepository(request, controller.signal, resolved) };
    }));
  } catch (error) {
    throw error.errors.find((cause) => cause.code === "reconnect")
      ?? error.errors.find((cause) => cause.status === 401)
      ?? error.errors.find((cause) => cause instanceof GitHubError)
      ?? error.errors.find((cause) => cause instanceof TemplateShareError)
      ?? error.errors[0];
  } finally {
    controller.abort();
  }
}

const blobFingerprints = new Map();
const READ_BATCH = 3;
const MAX_WORKFLOW_BYTES = 2 * 1024 * 1024;
const WORKFLOW_PATH = /^templates\/([a-z\d][a-z\d_-]{0,95})\/workflow\.gflow\.json$/i;

async function blobFingerprint(request, sha, headRepo, target) {
  const resolved = resolveTarget(target);
  if (!COMMIT_SHA.test(sha)) return;
  if (blobFingerprints.has(sha)) return blobFingerprints.get(sha);
  const path = "/git/blobs/" + sha;
  const owner = headRepo?.owner?.login;
  const name = headRepo?.name;
  let blob;
  if (typeof owner === "string" && LOGIN.test(owner) && typeof name === "string" &&
      REPO_NAME.test(name) && name !== "." && name !== ".." && `/repos/${owner}/${name}` !== resolved.api) {
    blob = await getIfExists(request, `/repos/${owner}/${name}` + path);
  }
  blob ??= await request(resolved.api + path);
  if (blob?.encoding !== "base64" || typeof blob.content !== "string" || blob.size > MAX_WORKFLOW_BYTES) return;
  let workflow;
  try { workflow = JSON.parse(Buffer.from(blob.content, "base64").toString("utf8")); } catch { return; }
  if (workflow?.version !== "1.0" || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges)) return;
  const fingerprint = workflowFingerprint(workflow);
  // A blob SHA identifies immutable bytes, independent of branch, author or PR state.
  if (blobFingerprints.size >= 512) blobFingerprints.delete(blobFingerprints.keys().next().value);
  blobFingerprints.set(sha, fingerprint);
  return fingerprint;
}

async function matchingPublishedTemplate(request, upstream, template, target) {
  const resolved = resolveTarget(target);
  const trees = resolved.api + "/git/trees/";
  const snapshot = await request(trees + encodeURIComponent(upstream.default_branch) + "?recursive=1");
  let files = snapshot.tree;
  const known = new Set();
  function matchesDirectory(id, sha) {
    const digest = catalogFingerprint(sha);
    if (digest) known.add(id);
    return digest === template.fingerprint;
  }
  if (snapshot.truncated) {
    // Traverse only template directories at the same revision when GitHub truncates the recursive tree.
    const listTree = async (sha) => {
      const listing = await request(trees + sha);
      if (listing.truncated) throw new TemplateShareError("github_failed");
      return listing.tree;
    };
    const root = await listTree(snapshot.sha);
    const folder = root.find((entry) => entry.type === "tree" && entry.path === "templates");
    if (!folder) return;
    const directories = (await listTree(folder.sha)).filter((entry) => entry.type === "tree" &&
      TEMPLATE_ID.test(entry.path));
    const match = directories.find((dir) => matchesDirectory(dir.path, dir.sha));
    if (match) return match.path;
    files = [];
    const unindexed = directories.filter((dir) => !known.has(dir.path));
    for (let i = 0; i < unindexed.length; i += READ_BATCH) {
      const batches = await Promise.all(unindexed.slice(i, i + READ_BATCH).map(async (dir) =>
        (await listTree(dir.sha)).filter((file) => file.path === "workflow.gflow.json")
          .map((file) => ({ ...file, path: `templates/${dir.path}/${file.path}` }))));
      for (const batch of batches) files.push(...batch);
    }
  } else {
    for (const file of files) {
      const match = /^templates\/([a-z\d][a-z\d_-]{0,95})$/i.exec(file.path);
      if (file.type === "tree" && match && matchesDirectory(match[1], file.sha)) return match[1];
    }
  }
  const candidates = files.filter((file) => file.type === "blob" && (file.size ?? 0) <= MAX_WORKFLOW_BYTES &&
    WORKFLOW_PATH.test(file.path) && !known.has(file.path.split("/")[1]));
  for (let i = 0; i < candidates.length; i += READ_BATCH) {
    const batch = candidates.slice(i, i + READ_BATCH);
    const fingerprints = await Promise.all(batch.map((file) => blobFingerprint(request, file.sha, undefined, resolved)));
    const match = fingerprints.indexOf(template.fingerprint);
    if (match >= 0) return batch[match].path.split("/")[1];
  }
}

async function publishedReceipt(request, upstream, published, target) {
  const resolved = resolveTarget(target);
  const path = `templates/${published}/workflow.gflow.json`;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ path, sha: upstream.default_branch, per_page: "100", page: String(page) });
    const commits = await request(`${resolved.api}/commits?${params}`);
    for (const commit of commits) {
      const prs = await request(`${resolved.api}/commits/${commit.sha}/pulls`);
      const merged = prs.find((pr) => pr.merged_at && pr.base?.ref === upstream.default_branch);
      if (merged) return prResult(merged, resolved);
    }
    if (commits.length < 100) break;
  }
  return { state: "published", existing: true,
    url: `${resolved.web}/tree/${encodeURIComponent(upstream.default_branch)}/templates/${encodeURIComponent(published)}` };
}

async function matchingOpenPullRequest(request, template, upstream, target) {
  const resolved = resolveTarget(target);
  async function matchesPull(pull) {
    if (pull.head.repo?.id === upstream.id && pull.head.ref === "dscrawler-review-" + template.fingerprint) return template.templateId;
    // Manual submissions and older desktop builds can choose any branch and directory name.
    for (let page = 1; ; page++) {
      const files = await request(`${resolved.api}/pulls/${pull.number}/files?per_page=100&page=${page}`);
      for (const file of files) {
        if (file.status === "removed" || !/^templates\/[a-z\d_-]+\/workflow\.gflow\.json$/i.test(file.filename) ||
            !COMMIT_SHA.test(file.sha)) continue;
        if (await blobFingerprint(request, file.sha, pull.head.repo, resolved) === template.fingerprint) return file.filename.split("/")[1];
      }
      if (files.length < 100) return false;
    }
  }
  for (let page = 1; ; page++) {
    const pulls = await request(`${resolved.api}/pulls?state=open&per_page=100&page=${page}`);
    const candidates = pulls.filter((pull) => pull.base?.ref === upstream.default_branch);
    for (let i = 0; i < candidates.length; i += READ_BATCH) {
      const batch = candidates.slice(i, i + READ_BATCH);
      const reads = batch.map(matchesPull);
      void Promise.allSettled(reads);
      for (let j = 0; j < reads.length; j++) {
        const matchedTemplateId = await reads[j];
        if (matchedTemplateId) return { ...prResult(batch[j], resolved), matchedTemplateId };
      }
    }
    if (pulls.length < 100) break;
  }
}

async function findExistingSubmission(request, account, template, upstream, branch, target) {
  const resolved = resolveTarget(target);
  const controller = new AbortController();
  const read = async (path) => {
    controller.signal.throwIfAborted();
    return request(path, { signal: controller.signal });
  };
  const pullsFrom = (head) => read(`${resolved.api}/pulls?${new URLSearchParams({ head, state: "all" })}`);
  const previous = pullsFrom(`${account.login}:${branch}`);
  const published = matchingPublishedTemplate(read, upstream, template, resolved);
  const canonical = pullsFrom(`${resolved.owner}:dscrawler-review-${template.fingerprint}`);
  const canonicalCurrent = pullsFrom(`${resolved.owner}:dscrawler-template-${template.fingerprint}`);
  const manual = matchingOpenPullRequest(read, template, upstream, resolved);
  // An early match cancels lower-priority reads; always observe their rejections.
  void Promise.allSettled([previous, published, canonical, canonicalCurrent, manual]);
  try {
    const prior = (await previous)[0];
    if (prior && (prior.merged_at || prior.state !== "closed")) return prResult(prior, resolved);
    const id = await published;
    if (id) return { ...await publishedReceipt(request, upstream, id, resolved), matchedTemplateId: id };
    const known = (await canonical).find((pull) => pull.base?.ref === upstream.default_branch);
    if (known) return prResult(known, resolved);
    const knownCurrent = (await canonicalCurrent).find((pull) => pull.base?.ref === upstream.default_branch);
    if (knownCurrent) return prResult(knownCurrent, resolved);
    const pending = await manual;
    if (pending) return pending;
    if (prior) return prResult(prior, resolved);
  } finally {
    controller.abort();
  }
}

async function buildTemplateTreeEntries(request, repoPath, template, account, appVersion, update) {
  const directory = `templates/${template.templateId}`;
  let treeEntries;
  if (update) {
    const entries = await Promise.all(Object.entries(template.files).map(async ([name, bytes]) => {
      const blob = await request(repoPath + "/git/blobs", { method: "POST", body: { encoding: "base64", content: bytes.toString("base64") } });
      return { path: name, mode: "100644", type: "blob", sha: blob.sha };
    }));
    const folder = await request(repoPath + "/git/trees", { method: "POST", body: { tree: entries } });
    if (folder.sha !== template.sourceTree) throw new TemplateShareError("invalid_submission");
    treeEntries = [{ path: directory, mode: "040000", type: "tree", sha: folder.sha }];
  } else {
    treeEntries = Object.entries(templateFiles(template, account.login, appVersion)).map(([file, content]) => ({
      path: `${directory}/${file}`, mode: "100644", type: "blob", content,
    }));
  }
  if (!update && template.icon) {
    const blob = await request(`${repoPath}/git/blobs`, { method: "POST", body: { encoding: "base64", content: template.icon } });
    treeEntries.push({ path: `${directory}/icon.webp`, mode: "100644", type: "blob", sha: blob.sha });
  }
  return treeEntries;
}

async function publishDirectToMain(request, account, template, appVersion, upstream, resolved) {
  if (!upstream.permissions?.push) throw new TemplateShareError("direct_push_denied");
  const update = template.operation === "update";
  if (update) template.sourceTree = gitTreeForFiles(template.files);

  if (!update) {
    const published = await matchingPublishedTemplate(request, upstream, template, resolved);
    if (published) return { ...await publishedReceipt(request, upstream, published, resolved), matchedTemplateId: published };
  }

  const base = await upstreamBase(request, upstream, resolved);
  if (update && await directorySha(request, base.tree, template.templateId, resolved) !== template.baseTree) {
    throw new TemplateShareError("update_stale");
  }

  const treeEntries = await buildTemplateTreeEntries(request, resolved.api, template, account, appVersion, update);
  const tree = await request(`${resolved.api}/git/trees`, { method: "POST", body: { base_tree: base.tree, tree: treeEntries } });
  const title = template.title.replace(/\s+/g, " ").trim().slice(0, 120);
  const commit = await request(`${resolved.api}/git/commits`, {
    method: "POST",
    body: {
      message: `${update ? "Update" : "Add"} template: ${title}`,
      tree: tree.sha,
      parents: [base.parent],
    },
  });
  const refPath = `${resolved.api}/git/refs/heads/${encodeURIComponent(upstream.default_branch)}`;
  try {
    await request(refPath, { method: "PATCH", body: { sha: commit.sha, force: false } });
  } catch (error) {
    if (error instanceof GitHubError && [403, 409, 422].includes(error.status)) {
      const latest = await upstreamBase(request, upstream, resolved).catch(() => null);
      if (latest && latest.parent !== base.parent) throw new TemplateShareError("direct_push_conflict");
      throw new TemplateShareError("branch_protected");
    }
    throw error;
  }
  return {
    state: "published",
    existing: false,
    publishMode: "direct",
    commitSha: commit.sha,
    url: `${resolved.web}/tree/${encodeURIComponent(upstream.default_branch)}/templates/${encodeURIComponent(template.templateId)}`,
  };
}

async function findOpenUpdatePr(request, template, upstream, resolved) {
  const pulls = await request(`${resolved.api}/pulls?state=open&per_page=100`);
  for (const pull of pulls) {
    if (pull.base?.ref !== upstream.default_branch) continue;
    if (pull.head?.ref === `dscrawler-update-${template.templateId}` ||
        pull.head?.ref?.startsWith(`dscrawler-update-${template.templateId}-`)) {
      return pull;
    }
    if (pull.body?.includes(`Template ID: \`${template.templateId}\``)) return pull;
  }
  return null;
}

async function publishStandardPR(request, account, template, appVersion, upstream, resolved) {
  const update = template.operation === "update";
  if (update) template.sourceTree = gitTreeForFiles(template.files);
  const sameRepo = Boolean(upstream.permissions?.push);
  const branch = update
    ? `dscrawler-update-${template.templateId}-${template.sourceTree.slice(0, 8)}`
    : `dscrawler-template-${template.fingerprint}`;

  if (update) {
    const open = await findOpenUpdatePr(request, template, upstream, resolved);
    if (open) return { ...prResult(open, resolved), publishMode: "pr", code: "update_pending" };
  } else {
    const existing = await findExistingSubmission(request, account, template, upstream, branch, resolved);
    if (existing) return existing;
  }

  const base = await upstreamBase(request, upstream, resolved);
  if (update && await directorySha(request, base.tree, template.templateId, resolved) !== template.baseTree) {
    throw new TemplateShareError("update_stale");
  }

  let writeRepoPath = resolved.api;
  let headOwner = resolved.owner;
  let fork;
  if (!sameRepo) {
    const previousFork = await getIfExists(request, `/repos/${account.login}/${resolved.repo}`);
    fork = await ensureFork(request, upstream, account, previousFork, resolved);
    writeRepoPath = fork.path;
    headOwner = account.login;
    template.sourceFork = fork.path.slice("/repos/".length);
  }

  const branchPath = `${writeRepoPath}/git/ref/heads/${encodeURIComponent(branch)}`;
  const existingRef = await getIfExists(request, branchPath);
  if (!existingRef?.object?.sha) {
    const treeEntries = await buildTemplateTreeEntries(request, writeRepoPath, template, account, appVersion, update);
    async function write(snapshot) {
      const tree = await request(`${writeRepoPath}/git/trees`, { method: "POST", body: { base_tree: snapshot.tree, tree: treeEntries } });
      const commit = await request(`${writeRepoPath}/git/commits`, {
        method: "POST",
        body: { message: `${update ? "Update" : "Add"} workflow template ${template.templateId}`, tree: tree.sha, parents: [snapshot.parent] },
      });
      try {
        await request(`${writeRepoPath}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
        return commit.sha;
      } catch (error) {
        if (error.status !== 422) throw error;
        const winningHead = (await getIfExists(request, branchPath))?.object?.sha;
        if (!winningHead) throw error;
        return winningHead;
      }
    }
    try {
      await write(base);
    } catch (error) {
      if (sameRepo || ![403, 404, 409, 422].includes(error.status)) throw error;
      await withSyncedBase(request, upstream, account, fork, write, resolved);
    }
  }

  const headRef = sameRepo ? branch : `${headOwner}:${branch}`;
  const cleanTitle = template.title.replace(/\s+/g, " ").trim().slice(0, 120);
  const bodyLines = [
    template.description?.trim() || "",
    "",
    `Template ID: \`${template.templateId}\``,
    `Submitted by @${account.login}.`,
  ].filter((line, idx) => idx > 0 || line !== "");

  let pr;
  try {
    pr = await request(`${resolved.api}/pulls`, {
      method: "POST",
      body: {
        title: `${update ? "Update" : "Add"} template: ${cleanTitle}`,
        head: headRef,
        base: upstream.default_branch,
        body: bodyLines.join("\n"),
      },
    });
  } catch (error) {
    if (error.status !== 422) throw error;
    const query = new URLSearchParams({ head: `${headOwner}:${branch}`, base: upstream.default_branch, state: "open" });
    pr = (await request(`${resolved.api}/pulls?${query}`))[0];
    if (!pr) throw error;
  }
  return { ...prResult(pr, resolved), existing: false, publishMode: "pr" };
}

async function publishViaIntake(request, account, template, appVersion, upstream, resolved) {
  if (template.issueNumber) return readSubmissionResult(request, account, template, upstream.default_branch, resolved);
  const update = template.operation === "update";
  if (update && template.ownerId !== account.id) throw new TemplateShareError("update_forbidden");
  if (update) template.sourceTree = gitTreeForFiles(template.files);
  const branch = update ? "dscrawler-update-source-" + template.sourceTree : `dscrawler-template-${template.fingerprint}`;
  const controller = new AbortController();
  const read = async (path) => request(path, { signal: controller.signal });
  const preflight = Promise.all([
    requireSubmissionService(read, upstream, resolved),
    getIfExists(read, `/repos/${account.login}/${resolved.repo}`),
    submissionIssuePage(read, account, 1, resolved),
  ]);
  // Existing templates still have a usable receipt if the submission service is disabled or unreachable.
  void preflight.catch(() => {});
  let previousFork, firstIssues;
  try {
    if (update) {
      const query = new URLSearchParams({ head: resolved.owner + ":dscrawler-update-" + template.templateId, base: upstream.default_branch, state: "open" });
      const open = (await read(resolved.api + "/pulls?" + query)).find((pull) => pull.head?.repo?.id === upstream.id);
      if (open) return { ...prResult(open, resolved), code: "update_pending" };
    } else {
      const existing = await findExistingSubmission(request, account, template, upstream, branch, resolved);
      if (existing) return existing;
    }
    [, previousFork, firstIssues] = await preflight;
  } finally {
    controller.abort();
  }

  const base = upstreamBase(request, upstream, resolved);
  void base.catch(() => {});
  if (update && await directorySha(request, (await base).tree, template.templateId, resolved) !== template.baseTree)
    throw new TemplateShareError("update_stale");
  const fork = await ensureFork(request, upstream, account, previousFork, resolved);
  const forkPath = fork.path;
  const branchPath = `${forkPath}/git/ref/heads/${branch}`;
  let headSha = (await getIfExists(request, branchPath))?.object?.sha;
  if (!headSha) {
    const treeEntries = await buildTemplateTreeEntries(request, forkPath, template, account, appVersion, update);
    async function write(base) {
      const tree = await request(`${forkPath}/git/trees`, { method: "POST", body: { base_tree: base.tree, tree: treeEntries } });
      const commit = await request(`${forkPath}/git/commits`, {
        method: "POST",
        body: { message: `${update ? "Update" : "Add"} workflow template ${template.templateId}`, tree: tree.sha, parents: [base.parent] },
      });
      try {
        await request(`${forkPath}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
        return commit.sha;
      } catch (error) {
        if (error.status !== 422) throw error;
        const winningHead = (await getIfExists(request, branchPath))?.object?.sha;
        if (!winningHead) throw error;
        firstIssues = undefined; // Refresh owner issues after losing the create-ref race.
        return winningHead;
      }
    }
    const snapshot = await base;
    try {
      headSha = await write(snapshot);
    } catch (error) {
      if (![403, 404, 409, 422].includes(error.status)) throw error;
      headSha = await withSyncedBase(request, upstream, account, fork, write, resolved);
    }
  }

  template.sourceFork = forkPath.slice("/repos/".length);
  const issue = await requestSubmission(request, account, template, template.sourceFork, headSha, firstIssues, resolved);
  template.issueNumber = issue.number;
  if (!issue.created) return readSubmissionResult(request, account, template, upstream.default_branch, resolved);
  return { state: "queued", existing: false, url: `${resolved.web}/issues/${issue.number}` };
}

export async function publishTemplate(request, account, template, appVersion, verifiedUpstream, options = {}) {
  const resolved = resolveTarget(options.target ?? OFFICIAL_COMMUNITY_SOURCE);
  const upstream = verifiedUpstream ?? await getTemplateRepository(request, undefined, resolved);
  if (resolved.isOfficial) {
    return publishViaIntake(request, account, template, appVersion, upstream, resolved);
  }
  const publishMode = options.publishMode === "direct" ? "direct" : "pr";
  if (publishMode === "direct") {
    return publishDirectToMain(request, account, template, appVersion, upstream, resolved);
  }
  if (!upstream.permissions?.push && await hasSubmissionService(request, upstream, resolved)) {
    return publishViaIntake(request, account, template, appVersion, upstream, resolved);
  }
  return publishStandardPR(request, account, template, appVersion, upstream, resolved);
}

export function createTemplateSharing({ config, fetch, fetchDirect, openExternal, readSession, writeSession, appVersion, logo, historyStore, sourceStore }) {
  let session;
  let loginController;
  let currentDraft;
  let receiptConnection;
  let previewConnections = new Map();
  let historyConnections = new Map();
  let historySyncs = new Map();
  let catalogCaches = new Map();
  let updateBase;
  let pendingTimer;
  let disposed = false;
  let refreshingToken;
  let submittingAccountId;
  let submitting = false;

  async function resolveSource(sourceId) {
    if (sourceStore) return resolveTarget(await sourceStore.get(sourceId));
    return resolveTarget(OFFICIAL_COMMUNITY_SOURCE);
  }

  async function save(value) {
    receiptConnection = undefined;
    previewConnections.clear();
    historyConnections.clear();
    catalogCaches.clear();
    updateBase = undefined;
    clearTimeout(pendingTimer);
    session = value;
    // An unavailable system keychain leaves the session usable in memory.
    await writeSession(value).catch(() => {});
  }

  async function loadSession() {
    if (session === undefined) {
      const saved = await readSession().catch(() => null);
      if (session === undefined) session = saved?.clientId === config?.clientId ? saved : null;
    }
    return session;
  }

  const transports = fetchDirect ? [fetch, fetchDirect] : [fetch];
  function warmPreviewConnection(targetPromise) {
    const draft = currentDraft;
    if (!draft || !config) return;
    const promise = (async () => {
      const resolved = await targetPromise;
      const active = await loadSession();
      if (!active || draft !== currentDraft || active.expiresAt && active.expiresAt <= Date.now() + 60_000) return;
      try {
        return { active, sourceKey: resolved.sourceKey, connection: await connectTemplateRepository(transports, active, resolved), checkedAt: Date.now() };
      } catch (error) {
        return { active, sourceKey: resolved.sourceKey, error, checkedAt: Date.now() };
      }
    })().catch(() => undefined);
    previewConnections.set(draft.id, promise);
  }

  async function activeSession() {
    await loadSession();
    if (session?.expiresAt && session.expiresAt <= Date.now() + 60_000) {
      const previous = session;
      if (refreshingToken?.session !== previous) {
        const promise = (async () => {
          let next = null;
          if (previous.refreshToken) {
            try {
              const refreshed = await tokenRequest(fetch, config, { grant_type: "refresh_token", refresh_token: previous.refreshToken });
              next = { ...previous, ...refreshed };
            } catch (error) {
              if (error.code !== "reconnect" && error.status !== 401) throw error;
            }
          }
          if (session === previous) await save(next);
        })().finally(() => { if (refreshingToken?.session === previous) refreshingToken = undefined; });
        refreshingToken = { session: previous, promise };
      }
      await refreshingToken.promise;
    }
    return session;
  }

  async function localHistory(sourceId) {
    const resolved = await resolveSource(sourceId);
    const active = config && await loadSession();
    const records = active && historyStore ? await historyStore.list(active.account, resolved) : [];
    return active && active === session ? { account: active.account, records } : { account: null, records: [] };
  }

  async function targetsFor(active, resolved, connection) {
    const cached = catalogCaches.get(resolved.sourceKey);
    if (cached?.session === active && Date.now() - cached.time < 15_000) return cached.entries;
    const conn = connection ?? historyConnections.get(resolved.sourceKey);
    const entries = await ownedCatalog(transports, active.account, resolved, resolved.isOfficial ? {} : {
      request: conn?.request,
      upstream: conn?.upstream,
    });
    if (active !== session) throw new TemplateShareError("reconnect");
    catalogCaches.set(resolved.sourceKey, { session: active, time: Date.now(), entries });
    return entries;
  }

  async function refreshHistory(sourceId) {
    const resolved = await resolveSource(sourceId);
    const active = config && await activeSession();
    if (!active || !historyStore) return localHistory(sourceId);
    const syncKey = `${active.account.id}:${resolved.sourceKey}`;
    const existing = historySyncs.get(syncKey);
    if (existing?.session === active) return existing.promise;
    const promise = (async () => {
      const connection = historyConnections.get(resolved.sourceKey) ?? await connectTemplateRepository(transports, active, resolved);
      const request = (path, options) => {
        if (disposed || session !== active) throw new TemplateShareError("reconnect");
        return connection.request(path, options);
      };
      if (active !== session) return localHistory(sourceId);
      historyConnections.set(resolved.sourceKey, connection);
      const records = await historyStore.refresh(active.account, request, connection.upstream, resolved);
      return active === session ? { account: active.account, records } : localHistory(sourceId);
    })().catch(async (error) => {
      if (active !== session) return localHistory(sourceId);
      historyConnections.delete(resolved.sourceKey);
      if (error.status === 401) {
        await save(null);
        throw new TemplateShareError("reconnect");
      }
      throw error;
    }).finally(() => {
      if (historySyncs.get(syncKey)?.session === active) historySyncs.delete(syncKey);
    });
    historySyncs.set(syncKey, { session: active, promise });
    return promise;
  }

  // Some cross-fork PRs require the winning author's grant. Finish those
  // submissions even after the sharing dialog closes or DsCrawler restarts.
  function resumePending(wait = 3500) {
    clearTimeout(pendingTimer);
    if (!historyStore || disposed || !config) return;
    pendingTimer = setTimeout(async () => {
      try {
        const pending = (records) => records.some((row) => row.publishMode !== "direct" && row.issueNumber && !row.prNumber &&
          (row.status === "reviewing" || row.status === "duplicate" && row.url?.includes("/issues/")));
        if (!pending((await localHistory()).records)) return;
        if (!pending((await refreshHistory()).records)) return;
      } catch {
        // Retain the last known receipt when GitHub or the system proxy is offline.
      }
      if (!disposed && session) resumePending(Math.min(wait * 2, 120_000));
    }, wait);
    pendingTimer.unref();
  }

  return {
    history: localHistory,
    refreshHistory,
    async currentAccessToken() {
      const active = config && await activeSession();
      return active?.accessToken ?? null;
    },
    async repoCapabilities(sourceId) {
      const resolved = await resolveSource(sourceId);
      const active = config && await activeSession();
      if (!active) {
        return {
          sourceId: resolved.id,
          isOfficial: resolved.isOfficial,
          canPush: false,
          defaultBranch: resolved.branch || "main",
        };
      }
      const connection = historyConnections.get(resolved.sourceKey) ?? await connectTemplateRepository(transports, active, resolved);
      historyConnections.set(resolved.sourceKey, connection);
      return {
        sourceId: resolved.id,
        isOfficial: resolved.isOfficial,
        canPush: Boolean(connection.upstream.permissions?.push),
        defaultBranch: connection.upstream.default_branch,
      };
    },
    async updateTargets(workflow, sourceId) {
      const resolved = await resolveSource(sourceId);
      const active = config && await activeSession();
      if (!active) return { templates: [] };
      let connection = historyConnections.get(resolved.sourceKey);
      if (!resolved.isOfficial && !connection) {
        connection = await connectTemplateRepository(transports, active, resolved);
        historyConnections.set(resolved.sourceKey, connection);
      }
      const entries = await targetsFor(active, resolved, connection);
      const linked = await historyStore?.linkedTemplate?.(active.account, workflow?.id, resolved);
      const fingerprint = workflow?.version === "1.0" && Array.isArray(workflow.nodes) && Array.isArray(workflow.edges)
        ? workflowFingerprint(workflow) : undefined;
      const suggested = entries.find((entry) => entry.id === linked) ?? entries.find((entry) => entry.fingerprint === fingerprint);
      if (active !== session) throw new TemplateShareError("reconnect");
      return { templates: entries.map(({ id, title, version }) => ({ id, title, version })), suggestedId: suggested?.id };
    },
    async loadUpdate(id, sourceId) {
      const resolved = await resolveSource(sourceId);
      if (!TEMPLATE_ID.test(id)) throw new TemplateShareError("invalid_draft");
      const active = config && await activeSession();
      if (!active) throw new TemplateShareError("reconnect");
      let connection = historyConnections.get(resolved.sourceKey);
      if (!connection) {
        connection = await connectTemplateRepository(transports, active, resolved);
        historyConnections.set(resolved.sourceKey, connection);
      }
      const target = (await targetsFor(active, resolved, connection)).find((entry) => entry.id === id);
      if (!target) throw new TemplateShareError("update_forbidden");
      const baseline = await readUpdateBase(connection.request, target, resolved);
      if (session !== active) throw new TemplateShareError("reconnect");
      // Several selections can be in flight. Each prepared draft binds to the exact directory revision.
      updateBase ??= new Map();
      if (updateBase.size >= 6) updateBase.delete(updateBase.keys().next().value);
      updateBase.set(`${resolved.sourceKey}:${target.baseTree}`, baseline);
      return baseline.header;
    },
    resumePending,
    dispose() {
      disposed = true;
      clearTimeout(pendingTimer);
      loginController?.abort();
    },
    async status() {
      return { configured: Boolean(config), account: config ? (await activeSession())?.account ?? null : null };
    },
    async authorize(zh) {
      if (!config) throw new TemplateShareError("not_configured");
      if (loginController || submitting) throw new TemplateShareError("busy");
      const controller = new AbortController();
      loginController = controller;
      try {
        const account = await authorizeBrowser({
          config, openExternal, fetch, signal: controller.signal, acceptSession: save, logo, zh,
        });
        if (currentDraft) warmPreviewConnection(resolveSource(currentDraft.sourceId));
        resumePending();
        return { account };
      } catch (error) {
        if (controller.signal.aborted) throw new TemplateShareError("oauth_canceled");
        throw error;
      } finally {
        loginController = undefined;
      }
    },
    cancelAuthorization() {
      loginController?.abort();
      return {};
    },
    async disconnect() {
      if (submitting || loginController) throw new TemplateShareError("busy");
      try {
        await writeSession(null);
      } catch {
        throw new TemplateShareError("disconnect_failed");
      }
      session = null;
      catalogCaches.clear();
      updateBase = undefined;
      receiptConnection = undefined;
      previewConnections.clear();
      historyConnections.clear();
      clearTimeout(pendingTimer);
      return {};
    },
    prepare(input) {
      if (submitting) throw new TemplateShareError("busy");
      const sourceId = typeof input?.sourceId === "string" ? input.sourceId : undefined;
      let baseline;
      if (input?.update && updateBase) {
        const suffix = ":" + input.update.baseTree;
        for (const [key, value] of updateBase) {
          if (key.endsWith(suffix)) {
            baseline = value;
            break;
          }
        }
      }
      currentDraft = input?.update ? prepareUpdate(input, baseline, session?.account) : prepareTemplate(input);
      currentDraft.sourceId = sourceId;
      if (!input?.update?.keepWorkflow && typeof input?.workflow?.id === "string") currentDraft.sourceWorkflowId = input.workflow.id;
      receiptConnection = undefined;
      submittingAccountId = undefined;
      warmPreviewConnection(resolveSource(sourceId));
      return {
        id: currentDraft.id,
        title: currentDraft.title,
        description: currentDraft.description,
        bindings: currentDraft.bindings,
      };
    },
    async submit(id, login, options = {}) {
      if (submitting || loginController) throw new TemplateShareError("busy");
      if (!config) throw new TemplateShareError("not_configured");
      if (!currentDraft || id !== currentDraft.id) throw new TemplateShareError("invalid_draft");
      const resolved = await resolveSource(options?.sourceId ?? currentDraft.sourceId);
      const publishMode = resolved.isOfficial ? "pr" : (options?.publishMode === "direct" ? "direct" : "pr");
      let author;
      submitting = true;
      try {
        const active = await activeSession();
        if (!active || active.account.login !== login) throw new TemplateShareError("reconnect");
        if (submittingAccountId !== undefined && submittingAccountId !== active.account.id) {
          throw new TemplateShareError("submission_account_mismatch");
        }
        author = active.account;
        submittingAccountId = active.account.id;
        const warm = await previewConnections.get(currentDraft.id);
        previewConnections.delete(currentDraft.id);
        const recent = warm?.active === active && warm?.sourceKey === resolved.sourceKey && Date.now() - warm.checkedAt < 60_000;
        if (recent && warm.error && Date.now() - warm.checkedAt < 1000) throw warm.error;
        const connection = receiptConnection ?? (recent && warm.connection ? warm.connection : await connectTemplateRepository(transports, active, resolved));
        const result = await publishTemplate(connection.request, active.account, currentDraft, appVersion, connection.upstream, {
          target: resolved,
          publishMode,
        });
        receiptConnection = ["queued", "reserved"].includes(result.state) ? connection : undefined;
        if (result.publishMode === "direct" && result.state === "published") {
          catalogCaches.delete(resolved.sourceKey);
        }
        if (historyStore) {
          historyConnections.set(resolved.sourceKey, connection);
          // A confirmed GitHub submission remains accepted if the local cache
          // cannot be saved. The next history sync can recover it from GitHub.
          await historyStore.record(active.account, currentDraft, result, resolved).catch(() => {});
          if (receiptConnection) resumePending();
        }
        return result;
      } catch (error) {
        receiptConnection = undefined;
        if (error.code === "update_stale") catalogCaches.delete(resolved.sourceKey);
        if (historyStore && author && currentDraft.issueNumber) {
          const state = ["invalid_submission", "update_unchanged", "update_stale", "update_forbidden", "update_branch_changed"].includes(error.code) ? "failed" : "queued";
          await historyStore.record(author, currentDraft, { state, code: error.code, prNumber: error.prNumber, url: error.url }, resolved).catch(() => {});
          if (state === "queued") resumePending();
        }
        if (error.status === 401) {
          await save(null);
          throw new TemplateShareError("reconnect");
        }
        throw error;
      } finally {
        submitting = false;
      }
    },
    discard(id) {
      if (!submitting && currentDraft?.id === id) {
        currentDraft = undefined;
        receiptConnection = undefined;
        previewConnections.delete(id);
      }
      return {};
    },
  };
}

export function shareErrorCode(error) {
  if (error instanceof TemplateShareError) return error.code;
  if (error instanceof GitHubError && error.method === "POST" && error.path.endsWith("/merges")) {
    if (error.status === 403) return "fork_write_denied";
    if ([404, 409, 422].includes(error.status)) return "submission_branch_unavailable";
  }
  if (error instanceof GitHubError && [403, 404, 410].includes(error.status) &&
      /^\/repos\/[^/]+\/[^/]+\/issues$/.test(error.path) && error.method === "POST") return "submission_issue_denied";
  if (error instanceof GitHubError && error.status === 404) {
    if (/^\/repos\/[^/]+\/[^/]+\/forks$/.test(error.path) && error.method === "POST") return "fork_creation_denied";
    if (/^\/repos\/[^/]+\/[^/]+$/.test(error.path)) return "upstream_unavailable";
    if (/^\/repos\/[^/]+\/[^/]+\/(?:branches|compare)\//.test(error.path)) {
      return "submission_branch_unavailable";
    }
    if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(error.path)) return error.method === "POST" ? "pull_creation_denied" : "pull_lookup_unavailable";
    if (/^\/repos\/[^/]+\/[^/]+\/(?:pulls\/|issues$|issues\/|commits\/)/.test(error.path)) {
      return "pull_lookup_unavailable";
    }
    if (error.path.includes("/git/") && error.method !== "GET") return "fork_write_denied";
    if (error.path.includes("/git/ref/heads/")) return "submission_branch_unavailable";
  }
  if (error?.status === 403 || error?.status === 429) return "github_permission";
  if (error?.status === 404) return "github_not_found";
  if (error instanceof GitHubError) return "github_failed";
  return "network_failed";
}

export function shareErrorContext(error) {
  if (error instanceof TemplateShareError && error.code === "update_branch_changed" && Number.isSafeInteger(error.prNumber) && error.prNumber > 0)
    return { prNumber: error.prNumber, ...(error.url && { url: error.url }) };
  if (!(error instanceof GitHubError)) return {};
  return {
    httpStatus: error.status,
    operation: `${error.method} ${error.path}`,
    ...(error.requestId && { requestId: error.requestId }),
  };
}
