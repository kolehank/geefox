import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { awaitSubmission } from "./template-intake.mjs";
import { TemplateShareError } from "./template-package.mjs";
import { OFFICIAL_COMMUNITY_SOURCE, OFFICIAL_OWNER, OFFICIAL_REPO, sourceUrls } from "./template-sources.mjs";
import { TEMPLATE_ID } from "./template-update.mjs";

const OFFICIAL_REPO_KEY = `${OFFICIAL_OWNER}/${OFFICIAL_REPO}`;
const BOT = { login: "github-actions[bot]", id: 41898282 };
const FINGERPRINT = /^[a-f0-9]{64}$/;
const COMMIT_SHA = /^[a-f0-9]{40}$/;
const PR_ISSUE = /^DsCrawler template submission #([1-9]\d*)\s*$/m;
const PR_TEMPLATE = /^Template ID: `?(template-[a-f0-9-]+)`?\s*$/m;
const number = (value) => Number.isSafeInteger(value) && value > 0;
const isBot = (user) => user?.id === BOT.id && user.login === BOT.login;
const date = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
const cleanTitle = (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 180) : "";

function resolveTarget(target) {
  return sourceUrls(target ?? OFFICIAL_COMMUNITY_SOURCE);
}

function verifyAccount(account) {
  if (!number(account?.id) || typeof account.login !== "string" || !/^[a-z\d][a-z\d-]{0,38}$/i.test(account.login))
    throw new TemplateShareError("invalid_account");
}

function ownedFork(value, account) {
  if (typeof value !== "string") return;
  const match = /^([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})$/i.exec(value);
  if (match && match[1].toLowerCase() === account.login.toLowerCase() && ![".", ".."].includes(match[2])) return value;
}

function publicURL(url, web) {
  if (typeof url !== "string" || !url.startsWith(web + "/")) return;
  const relative = url.slice(web.length);
  if (/^\/(?:pull|issues)\/[1-9]\d*$/.test(relative) ||
      /^\/commit\/[a-f0-9]{40}$/i.test(relative) ||
      /^\/tree\/[a-z\d][a-z\d._-]*(?:%2f[a-z\d][a-z\d._-]*)*\/templates\/[a-z\d][a-z\d_-]{0,95}$/i.test(relative)) return url;
}

function displayed(rows, web) {
  const records = Object.values(rows);
  const templatesByPull = new Map();
  for (const row of records) {
    if (number(row.originPr) && typeof row.templateId === "string" && TEMPLATE_ID.test(row.templateId))
      templatesByPull.set(row.originPr, row.templateId);
  }
  return records.map(({ id, title, submittedAt, status, url, prNumber, originPr, issueNumber, templateId, matchedTemplateId, operation, code, publishMode, commitSha }) => {
    const link = publicURL(url, web);
    // Older duplicate receipts pointed at the winning PR or directory. An update
    // still belongs to the author's template even if its content matches another.
    if (status === "duplicate" && operation !== "update") {
      templateId = matchedTemplateId ?? link?.match(/\/templates\/([a-z\d_-]+)$/i)?.[1] ?? templatesByPull.get(prNumber) ?? templateId;
    }
    return { id, title, submittedAt, status, ...(link && { url: link }), ...(number(prNumber) && { prNumber }),
      ...(number(originPr) && { ownPrNumber: originPr }), ...(number(issueNumber) && { issueNumber }),
      ...(typeof templateId === "string" && TEMPLATE_ID.test(templateId) && { templateId }),
      ...(operation === "update" && { operation }),
      ...(typeof code === "string" && { code }),
      ...(["intake", "pr", "direct"].includes(publishMode) && { publishMode }),
      ...(typeof commitSha === "string" && COMMIT_SHA.test(commitSha) && { commitSha }) };
  }).sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id));
}

function submissionFields(submission, issue, web) {
  const pullURL = (n) => web + "/pull/" + n;
  const issueURL = (n) => web + "/issues/" + n;
  const { state, existing, prNumber } = submission;
  const status = state === "failed" ? "failed" : existing || state === "reserved" ? "duplicate" :
    state === "published" ? "published" : state === "closed" ? "closed" : "reviewing";
  const publishMode = ["intake", "pr", "direct"].includes(submission.publishMode) ? submission.publishMode : undefined;
  const commitSha = typeof submission.commitSha === "string" && COMMIT_SHA.test(submission.commitSha) ? submission.commitSha : undefined;
  return { status, code: submission.code, prNumber: number(prNumber) ? prNumber : undefined,
    ...(publishMode && { publishMode }),
    ...(commitSha && { commitSha }),
    url: number(prNumber) ? pullURL(prNumber) : publicURL(submission.url, web) ?? (number(issue) ? issueURL(issue) : undefined) };
}

async function* pages(request, path, params = {}) {
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ ...params, per_page: "100", page: String(page) });
    const items = await request(path + "?" + query);
    if (!Array.isArray(items)) throw new TemplateShareError("github_failed");
    yield* items;
    if (items.length < 100) return;
  }
}

async function eachBatch(items, run) {
  for (let i = 0; i < items.length; i += 4) await Promise.all(items.slice(i, i + 4).map(run));
}

function issueMetadata(issue, account) {
  if (issue.user?.id !== account.id || issue.pull_request || !number(issue.number)) return;
  let body;
  try { body = JSON.parse(issue.body); } catch { return; }
  const sourceFork = ownedFork(body?.fork, account);
  const update = body?.protocol === "geefox-template-update-v1";
  if (!sourceFork || !FINGERPRINT.test(body.fingerprint) || !/^[a-f0-9]{40}$/.test(body.commit)) return;
  if (update) {
    if (typeof body.templateId !== "string" || !TEMPLATE_ID.test(body.templateId) || !/^[a-f0-9]{40}$/.test(body.baseTree) ||
        issue.title !== "DsCrawler template update: " + body.templateId) return;
  } else if (body.protocol !== "geefox-template-submission-v1" || issue.title !== "DsCrawler template submission: " + body.fingerprint) return;
  return { id: "issue-" + issue.number, issueNumber: issue.number, templateId: update ? body.templateId : "template-" + body.fingerprint,
    ...(update && { operation: "update" }),
    sourceFork, commit: body.commit, submittedAt: date(issue.created_at), issueState: issue.state };
}

async function manifestTitle(request, row, account) {
  try {
    const file = await request("/repos/" + row.sourceFork + "/contents/templates/" + row.templateId + "/manifest.json?ref=" + row.commit);
    if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string" || file.content.length > 45000) return;
    const data = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
    if (data.id === row.templateId && String(data.author).toLowerCase() === account.login.toLowerCase()) return cleanTitle(data.title);
  } catch (error) {
    if (error.status !== 404 && !(error instanceof SyntaxError)) throw error;
  }
}

async function manualDuplicate(request, pull, api, web) {
  const pullURL = (n) => web + "/pull/" + n;
  if (pull.state !== "closed" || pull.merged_at || !/^[a-f0-9]{40}$/.test(pull.head?.sha)) return;
  for await (const comment of pages(request, api + "/issues/" + pull.number + "/comments")) {
    if (!isBot(comment.user) || !comment.body?.startsWith("<!-- dscrawler-manual-template-duplicates:v1 -->") ||
        !comment.body.includes("`" + pull.head.sha.slice(0, 8) + "`") || !comment.body.endsWith("重复分享已拒绝。")) continue;
    const links = [...comment.body.matchAll(/\]\(([^)]+)\)/g)].map((match) => publicURL(match[1], web)).filter(Boolean);
    const url = links[0] ?? pullURL(pull.number);
    return { status: "duplicate", url, prNumber: url.startsWith(web + "/pull/") ? Number(url.split("/").at(-1)) : undefined };
  }
}

function ownedIssuePull(pull, row, account, repoKey) {
  const templateId = PR_TEMPLATE.exec(pull.body ?? "")?.[1];
  if (!row || Number(PR_ISSUE.exec(pull.body ?? "")?.[1]) !== row.issueNumber ||
      templateId && templateId !== row.templateId) return false;
  if (pull.head?.ref === "dscrawler-" + row.templateId) {
    return pull.user?.id === account.id || isBot(pull.user) && pull.head?.user?.id === account.id;
  }
  return isBot(pull.user) && pull.head?.repo?.full_name?.toLowerCase() === repoKey &&
    pull.head.ref === "dscrawler-review-" + row.templateId.slice("template-".length) &&
    /^Submitted by @([a-z\d-]+)\.?\s*$/im.exec(pull.body)?.[1]?.toLowerCase() === account.login.toLowerCase();
}

async function syncAccount(account, request, base, snapshot, target) {
  const { api, web, repoKey } = resolveTarget(target);
  const pullURL = (n) => web + "/pull/" + n;
  const issueURL = (n) => web + "/issues/" + n;
  const rows = structuredClone(snapshot.rows);
  const since = { ...snapshot.since };
  const issuesToRead = new Set();
  const candidates = [];
  const pullCache = new Map();
  const pullFor = (n) => {
    if (!pullCache.has(n)) pullCache.set(n, request(api + "/pulls/" + n).then((pull) => {
      if (pull.number !== n || pull.base?.repo?.full_name?.toLowerCase() !== repoKey)
        throw new TemplateShareError("invalid_submission");
      return pull;
    }));
    return pullCache.get(n);
  };

  // The issues API includes pull requests and supports an incremental update cursor.
  // Read the bot's feed too because its merged/closed PR does not update the submitter's issue.
  for (const creator of [account.login, BOT.login]) {
    const cursorKey = creator === BOT.login ? "bot" : "account";
    const params = { creator, state: "all", sort: "updated", direction: "desc" };
    if (since[cursorKey]) params.since = new Date(Date.parse(since[cursorKey]) - 1000).toISOString();
    for await (const item of pages(request, api + "/issues", params)) {
      const updated = date(item.updated_at);
      if (updated && (!since[cursorKey] || since[cursorKey] < updated)) since[cursorKey] = updated;
      if (!number(item.number) || (creator === BOT.login ? !isBot(item.user) : item.user?.id !== account.id)) continue;
      if (item.pull_request) {
        if (creator !== BOT.login || PR_ISSUE.test(item.body ?? "")) candidates.push(item);
        continue;
      }
      const meta = issueMetadata(item, account);
      if (!meta?.submittedAt) continue;
      const prior = rows[meta.id];
      rows[meta.id] = { status: "reviewing", title: "", url: issueURL(item.number), ...prior, ...meta, issueUpdatedAt: updated };
      if (!prior || prior.issueUpdatedAt !== updated) issuesToRead.add(meta.id);
    }
  }

  // Old caches kept the PR URL for manual/fork submissions, but not the template directory.
  await eachBatch(Object.values(rows).filter((row) => row.publishMode !== "direct" && !row.templateId &&
    !row.templateIdChecked && number(row.originPr) && !candidates.some((item) => item.number === row.originPr)), async (row) => {
    const pull = await pullFor(row.originPr);
    if (pull.user?.id === account.id && pull.base.ref === base) candidates.push(pull);
    else row.templateIdChecked = true;
  });
  await eachBatch(candidates, async (item) => {
    const linked = Number(PR_ISSUE.exec(item.body ?? "")?.[1]);
    const templateId = PR_TEMPLATE.exec(item.body ?? "")?.[1];
    const linkedRow = rows["issue-" + linked];
    const linkedSubmission = linkedRow && (!templateId || linkedRow.templateId === templateId);
    if (isBot(item.user) && !linkedSubmission) return;
    const rowId = linkedSubmission ? linkedRow.id : "pr-" + item.number;
    const old = rows[rowId];
    const updated = date(item.updated_at);
    if (updated && old?.originPr === item.number && old.pullUpdatedAt === updated && (old.templateId || old.templateIdChecked)) return;
    const pull = await pullFor(item.number);
    if (pull.base.ref !== base) return;
    if (isBot(item.user) && !ownedIssuePull(pull, linkedRow, account, repoKey)) return;
    if (!isBot(item.user) && pull.user?.id !== account.id) return;
    let detectedId = templateId ?? old?.templateId;
    if (!detectedId || !old && pull.head?.ref !== "dscrawler-" + detectedId) {
      const changedTemplates = new Set();
      for await (const file of pages(request, api + "/pulls/" + item.number + "/files")) {
        const match = /^templates\/([a-z\d][a-z\d_-]{0,95})\/(manifest\.json|workflow\.gflow\.json)$/i.exec(file.filename);
        if (file.status !== "removed" && match) changedTemplates.add(match[1]);
      }
      if (!changedTemplates.size && !old) return;
      detectedId = changedTemplates.size === 1 ? [...changedTemplates][0] : old?.templateId;
    }
    const submittedAt = old?.submittedAt ?? date(pull.created_at);
    if (!submittedAt) return;
    rows[rowId] = { ...old, id: rowId, templateId: detectedId, templateIdChecked: true,
      title: old?.title || cleanTitle(pull.title?.replace(/^(Add|Update) template:\s*/i, "")) || "#" + pull.number,
      submittedAt, status: pull.merged_at ? "published" : pull.state === "closed" ? "closed" : "reviewing",
      url: pullURL(item.number), prNumber: item.number, originPr: item.number, pullUpdatedAt: updated,
      ...(!isBot(item.user) && !linkedSubmission && !old?.publishMode && { publishMode: "pr" }),
      ...await manualDuplicate(request, pull, api, web) };
  });

  // App-authored PRs need not appear in either creator's incremental issue feed.
  await eachBatch(Object.values(rows).filter((row) => row.publishMode !== "direct" && row.status === "reviewing" && number(row.originPr)), async (row) => {
    const pull = await pullFor(row.originPr);
    if (pull.base.ref !== base || pull.state !== "closed") return;
    Object.assign(row, { status: pull.merged_at ? "published" : "closed", pullUpdatedAt: date(pull.updated_at) },
      await manualDuplicate(request, pull, api, web));
  });
  for (const row of Object.values(rows)) {
    if (row.publishMode === "direct") continue;
    if (row.operation === "update" && row.status === "reviewing" && !row.originPr && number(row.issueNumber)) issuesToRead.add(row.id);
    if (number(row.issueNumber) && !row.prNumber && ["reviewing", "duplicate"].includes(row.status) &&
        (row.status === "reviewing" || row.url?.startsWith(web + "/issues/"))) issuesToRead.add(row.id);
  }
  await eachBatch([...issuesToRead], async (id) => {
    const row = rows[id];
    const fork = ownedFork(row.sourceFork, account);
    if (!fork || !TEMPLATE_ID.test(row.templateId)) return;
    if (!row.title && /^[a-f0-9]{40}$/.test(row.commit)) row.title = await manifestTitle(request, row, account);
    row.title ||= "#" + row.issueNumber;
    let result;
    try {
      result = await awaitSubmission(request, row.issueNumber, account, row, base, { target });
    } catch (error) {
      // An old winning claim may need the submitter's token to open its PR.
      // Keep it pending if that write is unavailable, while importing their other records.
      if (error.method === "POST" && error.path === api + "/pulls" && [403, 404, 409, 422].includes(error.status)) return;
      if (!(error instanceof TemplateShareError) ||
          !["invalid_submission", "github_permission", "github_failed", "submission_branch_unavailable",
            "update_forbidden", "update_stale", "update_unchanged", "update_branch_changed"].includes(error.code)) throw error;
      Object.assign(row, { status: "failed", code: error.code,
        url: number(error.prNumber) ? pullURL(error.prNumber) : issueURL(row.issueNumber), prNumber: error.prNumber });
      return;
    }
    if (result.state === "queued" && row.originPr) return;
    Object.assign(row, submissionFields(result, row.issueNumber, web));
    if (result.state === "queued" && row.issueState === "closed") row.status = "closed";
    if (!number(result.prNumber)) return;
    const pull = await pullFor(result.prNumber);
    if (pull.base.ref !== base) throw new TemplateShareError("invalid_submission");
    const owned = ownedIssuePull(pull, row, account, repoKey);
    if (!result.existing || owned) {
      row.status = pull.merged_at ? "published" : pull.state === "closed" ? "closed" : "reviewing";
      row.originPr = pull.number;
      row.pullUpdatedAt = date(pull.updated_at);
      Object.assign(row, await manualDuplicate(request, pull, api, web));
    }
    if (row.title === "#" + row.issueNumber) row.title = cleanTitle(pull.title?.replace(/^Add template:\s*/i, "")) || row.title;
  });
  return { rows, since };
}

function migrateStore(parsed) {
  if (parsed?.version === 2 && parsed.accounts && !Array.isArray(parsed.accounts) && typeof parsed.accounts === "object") {
    return parsed;
  }
  if (parsed?.version === 1 && parsed.accounts && !Array.isArray(parsed.accounts) && typeof parsed.accounts === "object") {
    const accounts = {};
    for (const [accountId, value] of Object.entries(parsed.accounts)) {
      if (!value || typeof value !== "object") continue;
      accounts[accountId] = {
        repos: {
          [OFFICIAL_REPO_KEY]: {
            rows: value.rows && typeof value.rows === "object" ? value.rows : {},
            since: value.since && typeof value.since === "object" ? value.since : {},
          },
        },
      };
    }
    return { version: 2, accounts };
  }
  throw new Error("Invalid template history");
}

export function createTemplateHistory(filePath) {
  let store;
  let queue = Promise.resolve();
  const refreshing = new Map();
  function serialized(work) {
    const run = queue.then(async () => {
      if (!store) {
        try {
          const parsed = JSON.parse(await readFile(filePath, "utf8"));
          store = migrateStore(parsed);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          store = { version: 2, accounts: {} };
        }
      }
      return work();
    });
    queue = run.catch(() => {});
    return run;
  }
  const forAccountRepo = (account, repoKey) => {
    const bucket = store.accounts[account.id]?.repos?.[repoKey];
    return bucket ? bucket : { rows: {}, since: {} };
  };
  async function persist(account, repoKey, state) {
    const existingAccount = store.accounts[account.id] ?? { repos: {} };
    const next = {
      version: 2,
      accounts: {
        ...store.accounts,
        [account.id]: {
          repos: {
            ...existingAccount.repos,
            [repoKey]: state,
          },
        },
      },
    };
    await mkdir(dirname(filePath), { recursive: true });
    const temp = filePath + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      await rename(temp, filePath);
      store = next;
    } finally {
      await rm(temp, { force: true });
    }
  }
  return {
    async record(account, draft, submission, target) {
      verifyAccount(account);
      const resolved = resolveTarget(target);
      if (!FINGERPRINT.test(draft.fingerprint) || !cleanTitle(draft.title)) throw new TemplateShareError("invalid_draft");
      const issue = number(draft.issueNumber) ? draft.issueNumber : undefined;
      const attempt = draft.id ?? draft.fingerprint;
      const isDirect = submission.publishMode === "direct" && typeof submission.commitSha === "string" && COMMIT_SHA.test(submission.commitSha);
      const id = isDirect ? "commit-" + submission.commitSha.slice(0, 12)
        : issue ? "issue-" + issue : submission.existing ? "duplicate-" + attempt :
          number(submission.prNumber) ? "pr-" + submission.prNumber : "attempt-" + attempt;
      return serialized(async () => {
        const state = forAccountRepo(account, resolved.repoKey);
        const old = state.rows[id];
        if (old?.prNumber && submission.state === "queued") return;
        const row = { ...old, id, title: cleanTitle(draft.title), submittedAt: old?.submittedAt ?? new Date().toISOString(),
          templateId: draft.templateId ?? "template-" + draft.fingerprint, sourceFork: ownedFork(draft.sourceFork, account), issueNumber: issue,
          ...(typeof submission.matchedTemplateId === "string" && TEMPLATE_ID.test(submission.matchedTemplateId) &&
            { matchedTemplateId: submission.matchedTemplateId }),
          ...(!submission.existing && submission.state === "pending" && number(submission.prNumber) && { originPr: submission.prNumber }),
          ...(draft.operation === "update" && { operation: "update" }),
          ...(typeof draft.sourceWorkflowId === "string" && draft.sourceWorkflowId.length <= 128 && { sourceWorkflowId: draft.sourceWorkflowId }),
          ...submissionFields(submission, issue, resolved.web) };
        await persist(account, resolved.repoKey, { ...state, rows: { ...state.rows, [id]: row } });
      });
    },
    async list(account, target) {
      verifyAccount(account);
      const resolved = resolveTarget(target);
      return serialized(() => displayed(forAccountRepo(account, resolved.repoKey).rows, resolved.web));
    },
    async linkedTemplate(account, workflowId, target) {
      verifyAccount(account);
      const resolved = resolveTarget(target);
      if (typeof workflowId !== "string" || !workflowId) return;
      return serialized(() => Object.values(forAccountRepo(account, resolved.repoKey).rows)
        .filter((row) => row.sourceWorkflowId === workflowId && row.status !== "duplicate" && row.status !== "failed")
        .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0]?.templateId);
    },
    async refresh(account, request, upstream, target) {
      verifyAccount(account);
      const resolved = resolveTarget(target);
      if (!upstream?.default_branch) throw new TemplateShareError("upstream_unavailable");
      const refreshKey = `${account.id}:${resolved.repoKey}`;
      if (refreshing.has(refreshKey)) return refreshing.get(refreshKey);
      const update = (async () => {
        const snapshot = await serialized(() => forAccountRepo(account, resolved.repoKey));
        const result = await syncAccount(account, request, upstream.default_branch, snapshot, resolved);
        return serialized(async () => {
          const current = forAccountRepo(account, resolved.repoKey);
          // Preserve submissions written locally while this network request was running.
          for (const [id, row] of Object.entries(current.rows)) {
            if (row !== snapshot.rows[id]) result.rows[id] = row;
          }
          if (JSON.stringify(result) !== JSON.stringify(current)) await persist(account, resolved.repoKey, result);
          return displayed(result.rows, resolved.web);
        });
      })().finally(() => refreshing.delete(refreshKey));
      refreshing.set(refreshKey, update);
      return update;
    },
  };
}
