import { TemplateShareError } from "./template-package.mjs";

const API = "/repos/kolehank/dscrawler-templates";
const WEB = "https://github.com/kolehank/dscrawler-templates";
const RESULT = "<!-- geefox-template-result-v1 -->\n";
const RETRY = "<!-- geefox-template-retry-v1 -->";
const BOT_ID = 41898282;
const validNumber = (n) => Number.isSafeInteger(n) && n > 0;

export async function requireSubmissionService(request, upstream) {
  if (upstream.has_issues === false) throw new TemplateShareError("submission_service_unavailable");
  try {
    const workflow = await request(API + "/actions/workflows/template-submission.yml");
    if (workflow.state !== "active") throw new TemplateShareError("submission_service_unavailable");
  } catch (error) {
    if (error.status === 404) throw new TemplateShareError("submission_service_unavailable");
    throw error;
  }
}

export function submissionIssuePage(request, account, page = 1) {
  const query = new URLSearchParams({ creator: account.login, state: "all", per_page: "100", page: String(page) });
  return request(API + "/issues?" + query);
}

async function findIssue(request, account, title, submission, firstPage) {
  for (let page = 1; ; page++) {
    const issues = page === 1 && firstPage ? await firstPage : await submissionIssuePage(request, account, page);
    const match = issues.find((issue) => {
      if (issue.pull_request || issue.title !== title || issue.user?.id !== account.id) return false;
      try {
        const input = JSON.parse(issue.body);
        return input.protocol === submission.protocol && input.commit === submission.commit &&
          input.fingerprint === submission.fingerprint && input.baseTree === submission.baseTree &&
          input.templateId === submission.templateId && input.sourceTree === submission.sourceTree &&
          (!submission.attemptId || issue.state !== "closed" || input.attemptId === submission.attemptId) &&
          typeof input.fork === "string" && input.fork.toLowerCase() === submission.fork.toLowerCase();
      } catch { return false; }
    });
    if (match || issues.length < 100) return match;
  }
}

export async function requestSubmission(request, account, template, fork, commit, firstPage) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new TemplateShareError("submission_branch_unavailable");
  const update = template.operation === "update";
  const title = update ? "DsCrawler template update: " + template.templateId : "DsCrawler template submission: " + template.fingerprint;
  const submission = { protocol: update ? "geefox-template-update-v1" : "geefox-template-submission-v1",
    fingerprint: template.fingerprint, fork, commit,
    ...(update && { templateId: template.templateId, baseTree: template.baseTree, sourceTree: template.sourceTree, attemptId: template.id }) };
  const existing = await findIssue(request, account, title, submission, firstPage);
  if (existing) {
    if (!validNumber(existing.number)) throw new TemplateShareError("github_failed");
    return { number: existing.number, created: false };
  }
  const body = JSON.stringify(submission);
  let issue;
  try {
    issue = await request(API + "/issues", { method: "POST", body: { title, body } });
  } catch (error) {
    if (error.status && error.status < 500 && error.status !== 408) throw error;
    // A dropped response can follow a successful creation. Verify the owner's immutable request before retrying.
    const accepted = await findIssue(request, account, title, submission).catch(() => undefined);
    if (validNumber(accepted?.number)) return { number: accepted.number, created: false };
    throw error;
  }
  if (!validNumber(issue.number)) throw new TemplateShareError("github_failed");
  return { number: issue.number, created: true };
}

function submissionReceipt(comment) {
  if (comment.user?.id !== BOT_ID || comment.user.login !== "github-actions[bot]" ||
      typeof comment.body !== "string" || !comment.body.startsWith(RESULT)) return;
  let result;
  try { result = JSON.parse(comment.body.slice(RESULT.length)); } catch { return; }
  if (result?.state === "claimed" && validNumber(result.winnerIssue) && /^[a-z\d][a-z\d-]{0,38}$/i.test(result.owner) &&
      /^[a-f0-9]{40}$/.test(result.commit)) return result;
  if (result?.state === "error") {
    const allowed = ["invalid_submission", "github_permission", "github_failed", "update_forbidden", "update_stale", "update_unchanged", "update_branch_changed"];
    const error = new TemplateShareError(allowed.includes(result.code) ? result.code : "github_failed");
    if (error.code === "update_branch_changed" && validNumber(result.prNumber)) {
      error.prNumber = result.prNumber;
      error.url = WEB + "/pull/" + result.prNumber;
    }
    throw error;
  }
  const state = { created: "pending", duplicate: "pending", published: "published", closed: "closed" }[result?.state];
  if (!["pending", "published", "closed"].includes(state)) return;
  if (validNumber(result.prNumber)) return {
    state, existing: result.state !== "created", prNumber: result.prNumber, url: WEB + "/pull/" + result.prNumber,
    ...(result.code === "update_pending" && { code: "update_pending" }),
  };
  if (state === "published" && typeof result.url === "string" && result.url.startsWith(WEB + "/tree/") &&
      /^[\w./%-]+\/templates\/[\w-]+$/.test(result.url.slice(WEB.length + 6))) {
    return { state, existing: true, url: result.url };
  }
}

async function claimedPull(request, claim, issue, account, template, base) {
  const winner = claim.winnerIssue === issue && claim.owner.toLowerCase() === account.login.toLowerCase();
  const branch = "dscrawler-template-" + template.templateId.slice("template-".length);
  const head = claim.owner + ":" + branch;
  const query = new URLSearchParams({ head, base, state: "all" });
  const lookup = async () => (await request(API + "/pulls?" + query))[0];
  let pr = await lookup();
  if (!pr && winner) {
    const current = await request("/repos/" + template.sourceFork + "/git/ref/heads/" + branch);
    if (current.object?.sha !== claim.commit) throw new TemplateShareError("submission_branch_unavailable");
    try {
      pr = await request(API + "/pulls", { method: "POST", body: {
        head, base, title: "Add template: " + template.title.replace(/\s+/g, " "),
        body: "DsCrawler template submission #" + issue + "\n\nTemplate ID: `" + template.templateId + "`",
      } });
    } catch (error) {
      // A racing retry or a lost response may already have opened this exact head/base pair.
      pr = await lookup().catch(() => null);
      if (!pr) throw error;
    }
  }
  if (!pr) return;
  if (!validNumber(pr.number)) throw new TemplateShareError("github_failed");
  const state = pr.merged_at ? "published" : pr.state === "closed" ? "closed" : "pending";
  return { state, existing: !winner || state !== "pending", prNumber: pr.number, url: WEB + "/pull/" + pr.number };
}

export async function awaitSubmission(request, issue, account, template, base, { retry = false } = {}) {
  if (!validNumber(issue)) throw new TemplateShareError("invalid_submission");
  let receipt;
  for (let page = 1; ; page++) {
    const comments = await request(`${API}/issues/${issue}/comments?per_page=100&page=${page}`);
    for (const comment of comments) {
      if (comment.user?.id === BOT_ID && comment.user.login === "github-actions[bot]" && comment.body?.startsWith(RESULT)) receipt = comment;
      if (comment.user?.id === account.id && comment.body === RETRY) receipt = undefined;
    }
    if (comments.length < 100) break;
  }
  if (receipt) {
    let result;
    try {
      result = submissionReceipt(receipt);
    } catch (error) {
      if (!retry || !["github_failed", "github_permission"].includes(error.code)) throw error;
      await request(API + "/issues/" + issue + "/comments", { method: "POST", body: { body: RETRY } });
    }
    if (result?.state === "claimed") {
      const pr = await claimedPull(request, result, issue, account, template, base);
      if (pr) return pr;
      if (result.winnerIssue !== issue) return { state: "reserved", existing: true, url: WEB + "/issues/" + result.winnerIssue };
    } else if (result) {
      return result;
    }
  }
  return { state: "queued", existing: false, url: WEB + "/issues/" + issue };
}

export async function readSubmissionResult(request, account, template, base) {
  try {
    const retry = template.retryIntake === true;
    template.retryIntake = false;
    return await awaitSubmission(request, template.issueNumber, account, template, base, { retry });
  } catch (error) {
    template.retryIntake = error.code === "github_permission" || error.code === "github_failed";
    throw error;
  }
}
