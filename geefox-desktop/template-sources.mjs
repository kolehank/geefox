import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { TemplateShareError } from "./template-package.mjs";

export const OFFICIAL_SOURCE_ID = "official";
export const OFFICIAL_OWNER = "kolehank";
export const OFFICIAL_REPO = "dscrawler-templates";
export const OFFICIAL_SELF_HOST_GUIDE_URL = "https://github.com/kolehank/geefox/blob/main/docs/template-community/self-host-community.md";

const API_HOST = "https://api.github.com";
const GITHUB_HOST = "https://github.com";
const RAW_HOST = "https://raw.githubusercontent.com";
const OWNER_PATTERN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const REPO_PATTERN = /^[a-z\d_.-]{1,100}$/i;
const BRANCH_PATTERN = /^[a-z\d][a-z\d._/-]{0,127}$/i;
const FETCH_TIMEOUT = 12_000;
const META_TIMEOUT = 5_000;
const PAGES_TIMEOUT = 4_000;

export const OFFICIAL_COMMUNITY_SOURCE = Object.freeze({
  id: OFFICIAL_SOURCE_ID,
  name: "官方社区",
  owner: OFFICIAL_OWNER,
  repo: OFFICIAL_REPO,
  branch: "",
  description: "",
  homepage: `${GITHUB_HOST}/${OFFICIAL_OWNER}/${OFFICIAL_REPO}`,
  isOfficial: true,
  defaultPublishMode: "pr",
});

function cleanText(value, maxLen) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function safeHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.href.slice(0, 300);
  } catch {
    return "";
  }
}

export function cleanBranch(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/^refs\/heads\//i, "");
  if (!trimmed) return "";
  if (trimmed.includes("..") || trimmed.startsWith("/") || trimmed.endsWith("/") ||
      trimmed.endsWith(".lock") || !BRANCH_PATTERN.test(trimmed)) {
    throw new TemplateShareError("invalid_source");
  }
  return trimmed;
}

export function parseGitHubRepoInput(raw) {
  if (typeof raw !== "string") throw new TemplateShareError("invalid_source");
  let value = raw.trim();
  if (!value) throw new TemplateShareError("invalid_source");

  let branch = "";
  const slugMatch = /^([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})(?:\.git)?$/i.exec(value);
  let owner;
  let repo;
  if (slugMatch) {
    owner = slugMatch[1];
    repo = slugMatch[2].replace(/\.git$/i, "");
  } else {
    if (/^github\.com\//i.test(value)) value = "https://" + value;
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new TemplateShareError("invalid_source");
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        (parsed.hostname.toLowerCase() !== "github.com" && parsed.hostname.toLowerCase() !== "www.github.com")) {
      throw new TemplateShareError("invalid_source");
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 2) throw new TemplateShareError("invalid_source");
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, "");
    if (parts[2] === "tree" && parts.length >= 4) {
      try {
        branch = cleanBranch(decodeURIComponent(parts.slice(3).join("/")));
      } catch {
        throw new TemplateShareError("invalid_source");
      }
    }
  }

  if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo) || repo === "." || repo === "..") {
    throw new TemplateShareError("invalid_source");
  }
  return { owner, repo, branch };
}

export function isOfficialRepo(owner, repo) {
  return String(owner ?? "").toLowerCase() === OFFICIAL_OWNER &&
    String(repo ?? "").toLowerCase() === OFFICIAL_REPO;
}

export function normalizeCommunitySource(source) {
  if (!source || typeof source !== "object") return { ...OFFICIAL_COMMUNITY_SOURCE };
  const owner = typeof source.owner === "string" && OWNER_PATTERN.test(source.owner) ? source.owner : OFFICIAL_OWNER;
  const repo = typeof source.repo === "string" && REPO_PATTERN.test(source.repo) && source.repo !== "." && source.repo !== ".."
    ? source.repo : OFFICIAL_REPO;
  const official = Boolean(source.isOfficial) || source.id === OFFICIAL_SOURCE_ID || isOfficialRepo(owner, repo);
  if (official) return { ...OFFICIAL_COMMUNITY_SOURCE };
  let branch = "";
  try {
    branch = cleanBranch(source.branch ?? "");
  } catch {
    branch = "";
  }
  const defaultPublishMode = source.defaultPublishMode === "direct" ? "direct" : "pr";
  const name = cleanText(source.name, 80) || `${owner}/${repo}`;
  return {
    id: typeof source.id === "string" && source.id.trim() ? source.id.trim() : `${owner.toLowerCase()}/${repo.toLowerCase()}`,
    name,
    owner,
    repo,
    branch,
    description: cleanText(source.description, 300),
    homepage: safeHttpsUrl(source.homepage) || `${GITHUB_HOST}/${owner}/${repo}`,
    isOfficial: false,
    defaultPublishMode,
    ...(typeof source.createdAt === "string" && source.createdAt && { createdAt: source.createdAt }),
  };
}

export function sourceUrls(source) {
  const normalized = normalizeCommunitySource(source);
  const fullName = `${normalized.owner}/${normalized.repo}`;
  const repoKey = fullName.toLowerCase();
  const branch = normalized.branch || "";
  const sourceKey = `${repoKey}@${branch || "default"}`;
  return {
    ...normalized,
    fullName,
    repoKey,
    sourceKey,
    api: `/repos/${normalized.owner}/${normalized.repo}`,
    web: `${GITHUB_HOST}/${normalized.owner}/${normalized.repo}`,
    raw: `${RAW_HOST}/${normalized.owner}/${normalized.repo}`,
    pagesIndex: `https://${normalized.owner.toLowerCase()}.github.io/${normalized.repo}/index.json`,
  };
}

function defaultState() {
  return { version: 1, activeSourceId: OFFICIAL_SOURCE_ID, customSources: [] };
}

function parseState(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.customSources)) {
    throw new Error("Invalid template community sources store");
  }
  const customSources = [];
  const seenIds = new Set([OFFICIAL_SOURCE_ID]);
  const seenRepos = new Set([`${OFFICIAL_OWNER}/${OFFICIAL_REPO}`]);
  for (const entry of parsed.customSources) {
    if (!entry || typeof entry !== "object") continue;
    const normalized = normalizeCommunitySource(entry);
    if (normalized.isOfficial) continue;
    const repoKey = `${normalized.owner}/${normalized.repo}`.toLowerCase();
    if (seenIds.has(normalized.id) || seenRepos.has(repoKey)) continue;
    seenIds.add(normalized.id);
    seenRepos.add(repoKey);
    customSources.push(normalized);
  }
  const activeSourceId = typeof parsed.activeSourceId === "string" && seenIds.has(parsed.activeSourceId)
    ? parsed.activeSourceId : OFFICIAL_SOURCE_ID;
  return { version: 1, activeSourceId, customSources };
}

export function createTemplateSourceStore(filePath) {
  let state;
  let queue = Promise.resolve();

  function serialized(work) {
    const run = queue.then(async () => {
      if (!state) {
        try {
          state = parseState(await readFile(filePath, "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT") {
            state = defaultState();
          } else {
            state = defaultState();
          }
        }
      }
      return work();
    });
    queue = run.catch(() => {});
    return run;
  }

  async function persist(next) {
    await mkdir(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: "wx" });
      await rename(temp, filePath);
      state = next;
    } finally {
      await rm(temp, { force: true });
    }
  }

  function snapshot() {
    return {
      activeSourceId: state.activeSourceId,
      sources: [{ ...OFFICIAL_COMMUNITY_SOURCE }, ...state.customSources.map((item) => ({ ...item }))],
    };
  }

  return {
    list() {
      return serialized(() => snapshot());
    },
    get(sourceId) {
      return serialized(() => {
        if (!sourceId || sourceId === OFFICIAL_SOURCE_ID) {
          if (!sourceId && state.activeSourceId !== OFFICIAL_SOURCE_ID) {
            return { ...(state.customSources.find((item) => item.id === state.activeSourceId) ?? OFFICIAL_COMMUNITY_SOURCE) };
          }
          return { ...OFFICIAL_COMMUNITY_SOURCE };
        }
        const match = state.customSources.find((item) => item.id === sourceId);
        return match ? { ...match } : { ...OFFICIAL_COMMUNITY_SOURCE };
      });
    },
    setActive(sourceId) {
      return serialized(async () => {
        if (sourceId !== OFFICIAL_SOURCE_ID && !state.customSources.some((item) => item.id === sourceId)) {
          throw new TemplateShareError("source_not_found");
        }
        if (state.activeSourceId !== sourceId) {
          await persist({ ...state, activeSourceId: sourceId });
        }
        return snapshot();
      });
    },
    save(input) {
      return serialized(async () => {
        if (!input || typeof input !== "object") throw new TemplateShareError("invalid_source");
        const repoInput = typeof input.repoInput === "string" && input.repoInput.trim()
          ? input.repoInput
          : (typeof input.owner === "string" && typeof input.repo === "string" ? `${input.owner}/${input.repo}` : "");
        const parsed = parseGitHubRepoInput(repoInput);
        if (isOfficialRepo(parsed.owner, parsed.repo)) {
          throw new TemplateShareError("source_duplicate");
        }
        const branch = input.branch !== undefined ? cleanBranch(input.branch) : parsed.branch;
        const editingId = typeof input.id === "string" && input.id.trim() && input.id !== OFFICIAL_SOURCE_ID
          ? input.id.trim() : "";
        const repoKey = `${parsed.owner}/${parsed.repo}`.toLowerCase();
        const duplicate = state.customSources.find(
          (item) => `${item.owner}/${item.repo}`.toLowerCase() === repoKey && item.id !== editingId
        );
        if (duplicate) throw new TemplateShareError("source_duplicate");

        const existingIndex = editingId ? state.customSources.findIndex((item) => item.id === editingId) : -1;
        const existing = existingIndex >= 0 ? state.customSources[existingIndex] : null;
        const defaultPublishMode = input.defaultPublishMode === "direct" ? "direct" : "pr";
        const saved = {
          id: existing ? existing.id : randomUUID(),
          name: cleanText(input.name, 80) || `${parsed.owner}/${parsed.repo}`,
          owner: parsed.owner,
          repo: parsed.repo,
          branch,
          description: cleanText(input.description, 300),
          homepage: safeHttpsUrl(input.homepage) || `${GITHUB_HOST}/${parsed.owner}/${parsed.repo}`,
          isOfficial: false,
          defaultPublishMode,
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        };
        const nextCustom = [...state.customSources];
        if (existingIndex >= 0) nextCustom[existingIndex] = saved;
        else nextCustom.push(saved);
        const activeSourceId = input.activate === true ? saved.id : state.activeSourceId;
        await persist({ version: 1, activeSourceId, customSources: nextCustom });
        return { source: { ...saved }, ...snapshot() };
      });
    },
    remove(sourceId) {
      return serialized(async () => {
        if (!sourceId || sourceId === OFFICIAL_SOURCE_ID) throw new TemplateShareError("invalid_source");
        const nextCustom = state.customSources.filter((item) => item.id !== sourceId);
        if (nextCustom.length === state.customSources.length) {
          throw new TemplateShareError("source_not_found");
        }
        const activeSourceId = state.activeSourceId === sourceId ? OFFICIAL_SOURCE_ID : state.activeSourceId;
        await persist({ version: 1, activeSourceId, customSources: nextCustom });
        return snapshot();
      });
    },
  };
}

function parseCommunityMeta(raw) {
  if (!raw) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  return {
    name: cleanText(data.name, 80),
    description: cleanText(data.description, 300),
    homepage: safeHttpsUrl(data.homepage),
    defaultPublishMode: data.defaultPublishMode === "direct" ? "direct" : (data.defaultPublishMode === "pr" ? "pr" : undefined),
  };
}

async function fetchJsonWithTransports(fetchers, url, headers, timeoutMs) {
  const controller = new AbortController();
  try {
    return await Promise.any(fetchers.map(async (fetcher) => {
      const response = await fetcher(url, {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
        headers,
      });
      if (response.status === 404) {
        const err = new Error("Not found");
        err.status = 404;
        throw err;
      }
      if (!response.ok) {
        const err = new Error(`GitHub HTTP ${response.status}`);
        err.status = response.status;
        throw err;
      }
      return await response.json();
    }));
  } catch (error) {
    const errors = error?.errors ?? [error];
    const notFound = errors.find((cause) => cause?.status === 404);
    if (notFound) throw notFound;
    const authErr = errors.find((cause) => cause?.status === 401 || cause?.status === 403 || cause?.status === 429);
    if (authErr) throw authErr;
    throw errors[0];
  } finally {
    controller.abort();
  }
}

async function fetchTextOptional(fetchers, url, timeoutMs) {
  const controller = new AbortController();
  try {
    return await Promise.any(fetchers.map(async (fetcher) => {
      const response = await fetcher(url, {
        credentials: "omit",
        cache: "no-cache",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    }));
  } catch {
    return null;
  } finally {
    controller.abort();
  }
}

export async function inspectCommunityRepository({ fetch, fetchDirect, repoInput, branch, token }) {
  const parsed = parseGitHubRepoInput(repoInput);
  const requestedBranch = branch !== undefined && String(branch).trim() ? cleanBranch(branch) : parsed.branch;
  const fetchers = fetchDirect ? [fetch, fetchDirect] : [fetch];
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "DsCrawler Desktop",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  let repo;
  try {
    repo = await fetchJsonWithTransports(fetchers, `${API_HOST}/repos/${parsed.owner}/${parsed.repo}`, headers, FETCH_TIMEOUT);
  } catch (error) {
    if (error?.status === 404) throw new TemplateShareError("source_not_found");
    if (error?.status === 403 || error?.status === 429) throw new TemplateShareError("github_permission");
    throw new TemplateShareError("network_failed");
  }

  if (!repo || typeof repo.default_branch !== "string" || !repo.owner?.login || !repo.name) {
    throw new TemplateShareError("source_not_found");
  }
  if (repo.private) throw new TemplateShareError("source_private_unsupported");
  if (repo.archived) throw new TemplateShareError("upstream_unavailable");

  const effectiveBranch = requestedBranch || repo.default_branch;
  if (requestedBranch) {
    try {
      await fetchJsonWithTransports(
        fetchers,
        `${API_HOST}/repos/${repo.owner.login}/${repo.name}/branches/${encodeURIComponent(effectiveBranch)}`,
        headers,
        FETCH_TIMEOUT
      );
    } catch (error) {
      if (error?.status === 404) throw new TemplateShareError("source_branch_not_found");
      throw new TemplateShareError("network_failed");
    }
  }

  const metaUrl = `${RAW_HOST}/${repo.owner.login}/${repo.name}/${encodeURIComponent(effectiveBranch)}/community.json`;
  const pagesUrl = `https://${repo.owner.login.toLowerCase()}.github.io/${repo.name}/index.json`;
  const [metaText, pagesText] = await Promise.all([
    fetchTextOptional(fetchers, metaUrl, META_TIMEOUT),
    fetchTextOptional(fetchers, pagesUrl, PAGES_TIMEOUT),
  ]);
  const meta = parseCommunityMeta(metaText);
  let hasPagesIndex = false;
  if (pagesText) {
    try {
      const idx = JSON.parse(pagesText);
      hasPagesIndex = idx?.schemaVersion === 1 && Array.isArray(idx.templates);
    } catch {
      hasPagesIndex = false;
    }
  }

  return {
    owner: repo.owner.login,
    repo: repo.name,
    defaultBranch: repo.default_branch,
    branch: effectiveBranch,
    isFork: Boolean(repo.fork),
    isOfficial: isOfficialRepo(repo.owner.login, repo.name),
    canPush: Boolean(repo.permissions?.push),
    hasPagesIndex,
    name: meta.name || `${repo.owner.login}/${repo.name}`,
    description: meta.description || cleanText(repo.description, 300),
    homepage: meta.homepage || safeHttpsUrl(repo.homepage) || `${GITHUB_HOST}/${repo.owner.login}/${repo.name}`,
    defaultPublishMode: meta.defaultPublishMode ?? "pr",
  };
}
