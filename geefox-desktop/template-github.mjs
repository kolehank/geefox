import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { TemplateShareError, prepareTemplate, templateFiles, workflowFingerprint } from "./template-package.mjs";
import { readSubmissionResult, requestSubmission, requireSubmissionService, submissionIssuePage } from "./template-intake.mjs";
import { catalogFingerprint, directorySha, gitTreeForFiles, ownedCatalog, prepareUpdate, readUpdateBase, TEMPLATE_ID } from "./template-update.mjs";

const OWNER = "kolehank";
const REPOSITORY = "dscrawler-templates";
const UPSTREAM = `/repos/${OWNER}/${REPOSITORY}`;
const API_HOST = "https://api.github.com";
const OAUTH_HOST = "https://github.com";
const CALLBACK_PATH = "/oauth/callback";
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const REPO_NAME = /^[a-z\d_.-]+$/i;
const AUTH_TIMEOUT = 180_000;
const FETCH_TIMEOUT = 15_000;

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
  if (!repo?.fork || repo.private || repo.owner?.id !== account.id ||
      (repo.parent?.id !== upstream.id && repo.source?.id !== upstream.id) ||
      typeof repo.name !== "string" || !REPO_NAME.test(repo.name)) {
    throw new TemplateShareError("fork_conflict");
  }
  if (repo.permissions?.push === false || repo.archived || repo.disabled) {
    throw new TemplateShareError("fork_write_denied");
  }
  return { path: `/repos/${account.login}/${repo.name}`, defaultBranch: repo.default_branch };
}

async function ensureFork(request, upstream, account, previous) {
  const defaultPath = `/repos/${account.login}/${REPOSITORY}`;
  if (previous) return verifiedFork(previous, upstream, account);
  let created;
  try {
    created = await request(UPSTREAM + "/forks", { method: "POST", body: { default_branch_only: true } });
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

function prResult(pr) {
  if (!Number.isSafeInteger(pr?.number) || pr.number < 1) throw new TemplateShareError("github_failed");
  return {
    state: pr.merged_at ? "published" : pr.state === "closed" ? "closed" : "pending",
    existing: true, prNumber: pr.number,
    url: `${OAUTH_HOST}/${OWNER}/${REPOSITORY}/pull/${pr.number}`,
  };
}

async function upstreamBase(request, upstream) {
  const tip = (await request(`${UPSTREAM}/branches/${encodeURIComponent(upstream.default_branch)}`))?.commit;
  if (!/^[a-f\d]{40}$/.test(tip?.sha) || !/^[a-f\d]{40}$/.test(tip?.commit?.tree?.sha)) {
    throw new TemplateShareError("upstream_unavailable");
  }
  return { parent: tip.sha, tree: tip.commit.tree.sha };
}

// GitHub can read upstream objects across a fork network before it allows writes referencing them.
async function withSyncedBase(request, upstream, account, fork, write) {
  if (!fork.defaultBranch) throw new TemplateShareError("fork_pending");
  const compare = [
    `${OWNER}:${upstream.default_branch}`, `${account.login}:${fork.defaultBranch}`,
  ].map(encodeURIComponent).join("...");
  const shared = (await request(`${UPSTREAM}/compare/${compare}?per_page=1`)).merge_base_commit?.sha;
  if (!/^[a-f\d]{40}$/.test(shared)) throw new TemplateShareError("fork_pending");
  // Only this short-lived, randomly named branch is synced. User changes on their default branch stay intact.
  const staging = "dscrawler-share-base-" + randomBytes(16).toString("hex");
  const snapshot = await upstreamBase(request, upstream);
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
    if (!/^[a-f\d]{40}$/.test(ancestor.tree?.sha)) throw error;
    return await write({ parent: shared, tree: ancestor.tree.sha });
  } finally {
    // A cleanup failure must not hide an already created submission commit.
    if (created) await request(fork.path + "/git/refs/heads/" + staging, { method: "DELETE" }).catch(() => {});
  }
}

async function getTemplateRepository(request, signal) {
  const upstream = await request(UPSTREAM, { signal });
  if (!upstream || upstream.private || upstream.fork || upstream.archived ||
      !Number.isSafeInteger(upstream.id) || typeof upstream.default_branch !== "string") {
    throw new TemplateShareError("upstream_unavailable");
  }
  return upstream;
}

async function connectTemplateRepository(fetchers, session) {
  const controller = new AbortController();
  try {
    // Probe both the system-proxy and direct transports before choosing one for writes.
    return await Promise.any(fetchers.map(async (fetch) => {
      const request = (path, options) => api(fetch, path, session.accessToken, options);
      const user = verifiedAccount(await request("/user", { signal: controller.signal }));
      if (user.id !== session.account.id || user.login.toLowerCase() !== session.account.login.toLowerCase()) {
        throw new TemplateShareError("reconnect");
      }
      return { request, upstream: await getTemplateRepository(request, controller.signal) };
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

async function blobFingerprint(request, sha, headRepo) {
  if (!/^[a-f\d]{40}$/.test(sha)) return;
  if (blobFingerprints.has(sha)) return blobFingerprints.get(sha);
  const path = "/git/blobs/" + sha;
  const owner = headRepo?.owner?.login;
  const name = headRepo?.name;
  let blob;
  if (typeof owner === "string" && LOGIN.test(owner) && typeof name === "string" &&
      REPO_NAME.test(name) && name !== "." && name !== ".." && `/repos/${owner}/${name}` !== UPSTREAM) {
    blob = await getIfExists(request, `/repos/${owner}/${name}` + path);
  }
  blob ??= await request(UPSTREAM + path);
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

async function matchingPublishedTemplate(request, upstream, template) {
  const trees = UPSTREAM + "/git/trees/";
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
    const fingerprints = await Promise.all(batch.map((file) => blobFingerprint(request, file.sha)));
    const match = fingerprints.indexOf(template.fingerprint);
    if (match >= 0) return batch[match].path.split("/")[1];
  }
}

async function publishedReceipt(request, upstream, published) {
  const path = `templates/${published}/workflow.gflow.json`;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ path, sha: upstream.default_branch, per_page: "100", page: String(page) });
    const commits = await request(`${UPSTREAM}/commits?${params}`);
    for (const commit of commits) {
      const prs = await request(`${UPSTREAM}/commits/${commit.sha}/pulls`);
      const merged = prs.find((pr) => pr.merged_at && pr.base?.ref === upstream.default_branch);
      if (merged) return prResult(merged);
    }
    if (commits.length < 100) break;
  }
  return { state: "published", existing: true,
    url: `${OAUTH_HOST}/${OWNER}/${REPOSITORY}/tree/${encodeURIComponent(upstream.default_branch)}/templates/${encodeURIComponent(published)}` };
}

async function matchingOpenPullRequest(request, template, upstream) {
  async function matchesPull(pull) {
    if (pull.head.repo?.id === upstream.id && pull.head.ref === "dscrawler-review-" + template.fingerprint) return template.templateId;
    // Manual submissions and older desktop builds can choose any branch and directory name.
    for (let page = 1; ; page++) {
      const files = await request(`${UPSTREAM}/pulls/${pull.number}/files?per_page=100&page=${page}`);
      for (const file of files) {
        if (file.status === "removed" || !/^templates\/[a-z\d_-]+\/workflow\.gflow\.json$/i.test(file.filename) ||
            !/^[a-f\d]{40}$/.test(file.sha)) continue;
        if (await blobFingerprint(request, file.sha, pull.head.repo) === template.fingerprint) return file.filename.split("/")[1];
      }
      if (files.length < 100) return false;
    }
  }
  for (let page = 1; ; page++) {
    const pulls = await request(`${UPSTREAM}/pulls?state=open&per_page=100&page=${page}`);
    const candidates = pulls.filter((pull) => pull.base?.ref === upstream.default_branch);
    for (let i = 0; i < candidates.length; i += READ_BATCH) {
      const batch = candidates.slice(i, i + READ_BATCH);
      const reads = batch.map(matchesPull);
      void Promise.allSettled(reads);
      for (let j = 0; j < reads.length; j++) {
        const matchedTemplateId = await reads[j];
        if (matchedTemplateId) return { ...prResult(batch[j]), matchedTemplateId };
      }
    }
    if (pulls.length < 100) break;
  }
}

async function findExistingSubmission(request, account, template, upstream, branch) {
  const controller = new AbortController();
  const read = async (path) => {
    controller.signal.throwIfAborted();
    return request(path, { signal: controller.signal });
  };
  const pullsFrom = (head) => read(`${UPSTREAM}/pulls?${new URLSearchParams({ head, state: "all" })}`);
  const previous = pullsFrom(`${account.login}:${branch}`);
  const published = matchingPublishedTemplate(read, upstream, template);
  const canonical = pullsFrom(`${OWNER}:dscrawler-review-${template.fingerprint}`);
  const manual = matchingOpenPullRequest(read, template, upstream);
  // An early match cancels lower-priority reads; always observe their rejections.
  void Promise.allSettled([previous, published, canonical, manual]);
  try {
    const prior = (await previous)[0];
    if (prior && (prior.merged_at || prior.state !== "closed")) return prResult(prior);
    const id = await published;
    if (id) return { ...await publishedReceipt(request, upstream, id), matchedTemplateId: id };
    const known = (await canonical).find((pull) => pull.base?.ref === upstream.default_branch);
    if (known) return prResult(known);
    const pending = await manual;
    if (pending) return pending;
    if (prior) return prResult(prior);
  } finally {
    controller.abort();
  }
}

export async function publishTemplate(request, account, template, appVersion, verifiedUpstream) {
  const upstream = verifiedUpstream ?? await getTemplateRepository(request);
  if (template.issueNumber) return readSubmissionResult(request, account, template, upstream.default_branch);
  const update = template.operation === "update";
  if (update && template.ownerId !== account.id) throw new TemplateShareError("update_forbidden");
  if (update) template.sourceTree = gitTreeForFiles(template.files);
  const branch = update ? "dscrawler-update-source-" + template.sourceTree : "dscrawler-review-" + template.fingerprint;
  const controller = new AbortController();
  const read = async (path) => request(path, { signal: controller.signal });
  const preflight = Promise.all([
    requireSubmissionService(read, upstream),
    getIfExists(read, `/repos/${account.login}/${REPOSITORY}`),
    submissionIssuePage(read, account),
  ]);
  // Existing templates still have a usable receipt if the submission service is disabled or unreachable.
  void preflight.catch(() => {});
  let previousFork, firstIssues;
  try {
    if (update) {
      const query = new URLSearchParams({ head: OWNER + ":dscrawler-update-" + template.templateId, base: upstream.default_branch, state: "open" });
      const open = (await read(UPSTREAM + "/pulls?" + query)).find((pull) => pull.head?.repo?.id === upstream.id);
      if (open) return { ...prResult(open), code: "update_pending" };
    } else {
      const existing = await findExistingSubmission(request, account, template, upstream, branch);
      if (existing) return existing;
    }
    [, previousFork, firstIssues] = await preflight;
  } finally {
    controller.abort();
  }

  const base = upstreamBase(request, upstream);
  void base.catch(() => {});
  if (update && await directorySha(request, (await base).tree, template.templateId) !== template.baseTree)
    throw new TemplateShareError("update_stale");
  const fork = await ensureFork(request, upstream, account, previousFork);
  const forkPath = fork.path;
  const branchPath = `${forkPath}/git/ref/heads/${branch}`;
  let headSha = (await getIfExists(request, branchPath))?.object?.sha;
  if (!headSha) {
    const directory = `templates/${template.templateId}`;
    let treeEntries;
    if (update) {
      const entries = await Promise.all(Object.entries(template.files).map(async ([name, bytes]) => {
        const blob = await request(forkPath + "/git/blobs", { method: "POST", body: { encoding: "base64", content: bytes.toString("base64") } });
        return { path: name, mode: "100644", type: "blob", sha: blob.sha };
      }));
      const folder = await request(forkPath + "/git/trees", { method: "POST", body: { tree: entries } });
      if (folder.sha !== template.sourceTree) throw new TemplateShareError("invalid_submission");
      treeEntries = [{ path: directory, mode: "040000", type: "tree", sha: folder.sha }];
    } else treeEntries = Object.entries(templateFiles(template, account.login, appVersion)).map(([file, content]) => ({
      path: `${directory}/${file}`, mode: "100644", type: "blob", content,
    }));
    if (!update && template.icon) {
      const blob = await request(`${forkPath}/git/blobs`, { method: "POST", body: { encoding: "base64", content: template.icon } });
      treeEntries.push({ path: `${directory}/icon.webp`, mode: "100644", type: "blob", sha: blob.sha });
    }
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
      headSha = await withSyncedBase(request, upstream, account, fork, write);
    }
  }

  template.sourceFork = forkPath.slice("/repos/".length);
  const issue = await requestSubmission(request, account, template, template.sourceFork, headSha, firstIssues);
  template.issueNumber = issue.number;
  if (!issue.created) return readSubmissionResult(request, account, template, upstream.default_branch);
  return { state: "queued", existing: false, url: `${OAUTH_HOST}/${OWNER}/${REPOSITORY}/issues/${issue.number}` };
}

export function createTemplateSharing({ config, fetch, fetchDirect, openExternal, readSession, writeSession, appVersion, logo, historyStore }) {
  let session;
  let loginController;
  let currentDraft;
  let receiptConnection;
  let previewConnection;
  let historyConnection;
  let historySync;
  let catalogCache;
  let updateBase;
  let pendingTimer;
  let disposed = false;
  let refreshingToken;
  let submittingAccountId;
  let submitting = false;

  async function save(value) {
    receiptConnection = undefined;
    previewConnection = undefined;
    historyConnection = undefined;
    catalogCache = undefined;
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
  function warmPreviewConnection() {
    const draft = currentDraft;
    if (!draft || !config) return;
    previewConnection = loadSession().then(async (active) => {
      if (!active || draft !== currentDraft || active.expiresAt && active.expiresAt <= Date.now() + 60_000) return;
      try {
        return { active, connection: await connectTemplateRepository(transports, active), checkedAt: Date.now() };
      } catch (error) {
        return { active, error, checkedAt: Date.now() };
      }
    }).catch(() => undefined);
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

  async function localHistory() {
    const active = config && await loadSession();
    const records = active && historyStore ? await historyStore.list(active.account) : [];
    return active && active === session ? { account: active.account, records } : { account: null, records: [] };
  }

  async function targetsFor(active) {
    if (catalogCache?.session === active && Date.now() - catalogCache.time < 15_000) return catalogCache.entries;
    const entries = await ownedCatalog(transports, active.account);
    if (active !== session) throw new TemplateShareError("reconnect");
    catalogCache = { session: active, time: Date.now(), entries };
    return entries;
  }

  async function refreshHistory() {
    const active = config && await activeSession();
    if (!active || !historyStore) return localHistory();
    if (historySync?.session === active) return historySync.promise;
    const promise = (async () => {
      const connection = historyConnection ?? await connectTemplateRepository(transports, active);
      const request = (path, options) => {
        if (disposed || session !== active) throw new TemplateShareError("reconnect");
        return connection.request(path, options);
      };
      if (active !== session) return localHistory();
      historyConnection = connection;
      const records = await historyStore.refresh(active.account, request, connection.upstream);
      return active === session ? { account: active.account, records } : localHistory();
    })().catch(async (error) => {
      if (active !== session) return localHistory();
      historyConnection = undefined;
      if (error.status === 401) {
        await save(null);
        throw new TemplateShareError("reconnect");
      }
      throw error;
    }).finally(() => {
      if (historySync?.session === active) historySync = undefined;
    });
    historySync = { session: active, promise };
    return promise;
  }

  // Some cross-fork PRs require the winning author's grant. Finish those
  // submissions even after the sharing dialog closes or DsCrawler restarts.
  function resumePending(wait = 3500) {
    clearTimeout(pendingTimer);
    if (!historyStore || disposed || !config) return;
    pendingTimer = setTimeout(async () => {
      try {
        const pending = (records) => records.some((row) => row.issueNumber && !row.prNumber &&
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
    async updateTargets(workflow) {
      const active = config && await activeSession();
      if (!active) return { templates: [] };
      const entries = await targetsFor(active);
      const linked = await historyStore?.linkedTemplate?.(active.account, workflow?.id);
      const fingerprint = workflow?.version === "1.0" && Array.isArray(workflow.nodes) && Array.isArray(workflow.edges)
        ? workflowFingerprint(workflow) : undefined;
      const suggested = entries.find((entry) => entry.id === linked) ?? entries.find((entry) => entry.fingerprint === fingerprint);
      if (active !== session) throw new TemplateShareError("reconnect");
      return { templates: entries.map(({ id, title, version }) => ({ id, title, version })), suggestedId: suggested?.id };
    },
    async loadUpdate(id) {
      if (!TEMPLATE_ID.test(id)) throw new TemplateShareError("invalid_draft");
      const active = config && await activeSession();
      if (!active) throw new TemplateShareError("reconnect");
      const target = (await targetsFor(active)).find((entry) => entry.id === id);
      if (!target) throw new TemplateShareError("update_forbidden");
      const connection = historyConnection ?? await connectTemplateRepository(transports, active);
      const baseline = await readUpdateBase(connection.request, target);
      if (session !== active) throw new TemplateShareError("reconnect");
      historyConnection = connection;
      // Several selections can be in flight. Each prepared draft binds to the exact directory revision.
      updateBase ??= new Map();
      if (updateBase.size >= 6) updateBase.delete(updateBase.keys().next().value);
      updateBase.set(target.baseTree, baseline);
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
        warmPreviewConnection();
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
      catalogCache = undefined;
      updateBase = undefined;
      receiptConnection = undefined;
      previewConnection = undefined;
      historyConnection = undefined;
      clearTimeout(pendingTimer);
      return {};
    },
    prepare(input) {
      if (submitting) throw new TemplateShareError("busy");
      currentDraft = input?.update ? prepareUpdate(input, updateBase?.get(input.update.baseTree), session?.account) : prepareTemplate(input);
      if (!input?.update?.keepWorkflow && typeof input?.workflow?.id === "string") currentDraft.sourceWorkflowId = input.workflow.id;
      receiptConnection = undefined;
      submittingAccountId = undefined;
      warmPreviewConnection();
      return {
        id: currentDraft.id,
        title: currentDraft.title,
        description: currentDraft.description,
        bindings: currentDraft.bindings,
      };
    },
    async submit(id, login) {
      if (submitting || loginController) throw new TemplateShareError("busy");
      if (!config) throw new TemplateShareError("not_configured");
      if (!currentDraft || id !== currentDraft.id) throw new TemplateShareError("invalid_draft");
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
        const warm = await previewConnection;
        previewConnection = undefined;
        const recent = warm?.active === active && Date.now() - warm.checkedAt < 60_000;
        if (recent && warm.error && Date.now() - warm.checkedAt < 1000) throw warm.error;
        const connection = receiptConnection ?? (recent && warm.connection ? warm.connection : await connectTemplateRepository(transports, active));
        const result = await publishTemplate(connection.request, active.account, currentDraft, appVersion, connection.upstream);
        receiptConnection = ["queued", "reserved"].includes(result.state) ? connection : undefined;
        if (historyStore) {
          historyConnection = connection;
          // A confirmed GitHub submission remains accepted if the local cache
          // cannot be saved. The next history sync can recover it from GitHub.
          await historyStore.record(active.account, currentDraft, result).catch(() => {});
          if (receiptConnection) resumePending();
        }
        return result;
      } catch (error) {
        receiptConnection = undefined;
        if (error.code === "update_stale") catalogCache = undefined;
        if (historyStore && author && currentDraft.issueNumber) {
          const state = ["invalid_submission", "update_unchanged", "update_stale", "update_forbidden", "update_branch_changed"].includes(error.code) ? "failed" : "queued";
          await historyStore.record(author, currentDraft, { state, code: error.code, prNumber: error.prNumber, url: error.url }).catch(() => {});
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
        previewConnection = undefined;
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
      error.path === UPSTREAM + "/issues" && error.method === "POST") return "submission_issue_denied";
  if (error instanceof GitHubError && error.status === 404) {
    if (error.path === UPSTREAM + "/forks" && error.method === "POST") return "fork_creation_denied";
    if (error.path === UPSTREAM) return "upstream_unavailable";
    if (error.path.startsWith(UPSTREAM + "/branches/") || error.path.startsWith(UPSTREAM + "/compare/")) {
      return "submission_branch_unavailable";
    }
    if (error.path === UPSTREAM + "/pulls") return error.method === "POST" ? "pull_creation_denied" : "pull_lookup_unavailable";
    if (error.path.startsWith(UPSTREAM + "/pulls/") || error.path === UPSTREAM + "/issues" ||
        error.path.startsWith(UPSTREAM + "/issues/") || error.path.startsWith(UPSTREAM + "/commits/")) {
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
    return { prNumber: error.prNumber, url: OAUTH_HOST + "/" + OWNER + "/" + REPOSITORY + "/pull/" + error.prNumber };
  if (!(error instanceof GitHubError)) return {};
  return {
    httpStatus: error.status,
    operation: `${error.method} ${error.path}`,
    ...(error.requestId && { requestId: error.requestId }),
  };
}
