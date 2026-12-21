import { parseWorkflow } from "@/engine/workflowDrafts";
import type { TemplateCommunitySource, TemplatePublishMode } from "./templateSharingTypes";

export const OFFICIAL_SOURCE_ID = "official";
export const OFFICIAL_SELF_HOST_GUIDE_URL = "https://github.com/kolehank/geefox/blob/main/docs/template-community/self-host-community.md";
// 模板社区总开关：社区基础设施就绪后置为 true。
export const TEMPLATE_COMMUNITY_ENABLED = true;

export const TEMPLATE_REPOSITORY = "https://github.com/kolehank/dscrawler-templates";

export const OFFICIAL_COMMUNITY_SOURCE: TemplateCommunitySource = {
  id: OFFICIAL_SOURCE_ID,
  name: "官方社区",
  owner: "kolehank",
  repo: "dscrawler-templates",
  branch: "",
  description: "",
  homepage: TEMPLATE_REPOSITORY,
  isOfficial: true,
  defaultPublishMode: "pr",
};

const CACHE_PREFIX = "dscrawler.template-community.catalog.v2.";
const LEGACY_CACHE_KEY = "dscrawler.template-community.catalog.v1";
const COMMIT = /^[a-f0-9]{40}$/;
const TEMPLATE_ID = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const WORKFLOW_DIGEST = /^[a-f0-9]{64}$/;

export interface CommunityTemplate {
  id: string;
  title: string;
  description: string;
  category: string;
  author: string;
  version: string;
  minimumDsCrawlerVersion?: string;
  icon?: "icon.png" | "icon.webp";
  publishedAt?: string;
  updatedAt?: string;
  downloadCount?: number;
  workflowSha256?: string;
}

export interface CommunityMeta {
  name?: string;
  description?: string;
  homepage?: string;
  defaultPublishMode?: TemplatePublishMode;
}

export type TemplateSort = "published" | "downloads";

export interface TemplateCatalog {
  schemaVersion: 1;
  commit: string;
  templates: CommunityTemplate[];
  meta?: CommunityMeta;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveSource(source?: TemplateCommunitySource | null): TemplateCommunitySource {
  return source && source.owner && source.repo ? source : OFFICIAL_COMMUNITY_SOURCE;
}

export function sourceRepositoryUrl(source?: TemplateCommunitySource | null) {
  const s = resolveSource(source);
  return `https://github.com/${s.owner}/${s.repo}`;
}

export function sourceApiUrl(source?: TemplateCommunitySource | null) {
  const s = resolveSource(source);
  return `https://api.github.com/repos/${s.owner}/${s.repo}`;
}

export function sourceRawBase(source?: TemplateCommunitySource | null) {
  const s = resolveSource(source);
  return `https://raw.githubusercontent.com/${s.owner}/${s.repo}`;
}

export function sourcePagesIndexUrl(source?: TemplateCommunitySource | null) {
  const s = resolveSource(source);
  return `https://${s.owner.toLowerCase()}.github.io/${s.repo}/index.json`;
}

function cacheKeyFor(source?: TemplateCommunitySource | null) {
  const s = resolveSource(source);
  return `${CACHE_PREFIX}${s.owner.toLowerCase()}/${s.repo.toLowerCase()}@${s.branch || "default"}`;
}

export function invalidateTemplateCatalogCache(source?: TemplateCommunitySource | null) {
  try {
    const s = resolveSource(source);
    localStorage.removeItem(cacheKeyFor(s));
    if (s.isOfficial) localStorage.removeItem(LEGACY_CACHE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function manifest(value: unknown): CommunityTemplate | null {
  if (!isRecord(value)) return null;
  const { id, title, description, author, category, version, minimumDsCrawlerVersion, minimumGeeFoxVersion, icon } = value;
  if (typeof id !== "string" || !TEMPLATE_ID.test(id) || typeof title !== "string" || !title.trim() ||
      typeof description !== "string" || typeof author !== "string" || typeof category !== "string" ||
      typeof version !== "string") return null;
  return {
    id, title: title.trim(), description: description.trim(), author, category, version,
    minimumDsCrawlerVersion: typeof minimumDsCrawlerVersion === "string" ? minimumDsCrawlerVersion
      : (typeof minimumGeeFoxVersion === "string" ? minimumGeeFoxVersion : undefined),
    icon: icon === "icon.png" || icon === "icon.webp" ? icon : undefined,
  };
}

function parseMeta(raw: string | null): CommunityMeta | undefined {
  if (!raw) return undefined;
  try {
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data)) return undefined;
    const meta: CommunityMeta = {};
    if (typeof data.name === "string" && data.name.trim()) meta.name = data.name.trim().slice(0, 80);
    if (typeof data.description === "string" && data.description.trim()) meta.description = data.description.trim().slice(0, 300);
    if (typeof data.homepage === "string" && /^https?:\/\//i.test(data.homepage.trim())) meta.homepage = data.homepage.trim().slice(0, 300);
    if (data.defaultPublishMode === "pr" || data.defaultPublishMode === "direct") meta.defaultPublishMode = data.defaultPublishMode;
    return Object.keys(meta).length ? meta : undefined;
  } catch {
    return undefined;
  }
}

function parseCatalog(raw: string): TemplateCatalog {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.commit !== "string" ||
      !COMMIT.test(value.commit) || !Array.isArray(value.templates)) {
    throw new Error("Invalid template catalog");
  }
  const templates = new Map<string, CommunityTemplate>();
  for (const entry of value.templates) {
    const template = manifest(entry);
    if (!template || !isRecord(entry)) continue;
    if (typeof entry.publishedAt === "string" && Number.isFinite(Date.parse(entry.publishedAt))) {
      template.publishedAt = entry.publishedAt;
    }
    if (typeof entry.updatedAt === "string" && Number.isFinite(Date.parse(entry.updatedAt))) {
      template.updatedAt = entry.updatedAt;
    }
    if (typeof entry.downloadCount === "number" && Number.isSafeInteger(entry.downloadCount) && entry.downloadCount >= 0) {
      template.downloadCount = entry.downloadCount;
    }
    if (typeof entry.workflowSha256 === "string" && WORKFLOW_DIGEST.test(entry.workflowSha256)) {
      template.workflowSha256 = entry.workflowSha256;
    }
    templates.set(template.id, template);
  }
  const meta = isRecord(value.meta) ? parseMeta(JSON.stringify(value.meta)) : undefined;
  return { schemaVersion: 1, commit: value.commit, templates: [...templates.values()], ...(meta && { meta }) };
}

export function searchCommunityTemplates(templates: readonly CommunityTemplate[], query: string, category: string, sort: TemplateSort) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return templates.filter((entry) => {
    if (category && entry.category !== category) return false;
    const searchable = [entry.title, entry.author, entry.description].join(" ").toLowerCase();
    return terms.every((term) => searchable.includes(term));
  }).sort((first, second) => {
    if (sort === "downloads") {
      const rank = (second.downloadCount ?? -1) - (first.downloadCount ?? -1);
      if (rank) return rank;
    }
    const publishedFirst = first.publishedAt ? Date.parse(first.publishedAt) : 0;
    const publishedSecond = second.publishedAt ? Date.parse(second.publishedAt) : 0;
    return publishedSecond - publishedFirst || first.id.localeCompare(second.id);
  });
}

export function readCachedTemplateCatalog(source?: TemplateCommunitySource | null): TemplateCatalog | null {
  const s = resolveSource(source);
  try {
    const raw = localStorage.getItem(cacheKeyFor(s)) ?? (s.isOfficial ? localStorage.getItem(LEGACY_CACHE_KEY) : null);
    return parseCatalog(raw ?? "");
  } catch {
    return null;
  }
}

async function readText(url: string, signal: AbortSignal, allowMissing = false, pinned = false): Promise<string | null> {
  const response = await fetch(url, {
    cache: pinned ? "force-cache" : "no-cache",
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw new Error(`Template request failed (${response.status})`);
  return response.text();
}

async function githubCatalog(signal: AbortSignal, cached: TemplateCatalog | null, source: TemplateCommunitySource): Promise<TemplateCatalog> {
  const apiBase = sourceApiUrl(source);
  let branchName = source.branch?.trim() || (source.isOfficial ? "main" : "");
  if (!branchName) {
    const repoInfo = JSON.parse(await readText(apiBase, signal) ?? "");
    if (typeof repoInfo?.default_branch !== "string" || !repoInfo.default_branch) {
      throw new Error("Invalid repository default branch");
    }
    branchName = repoInfo.default_branch;
  }
  const branch = JSON.parse(await readText(`${apiBase}/branches/${encodeURIComponent(branchName)}`, signal) ?? "");
  const commit = branch?.commit?.sha;
  const treeSha = branch?.commit?.commit?.tree?.sha;
  if (typeof commit !== "string" || typeof treeSha !== "string" || !COMMIT.test(commit) || !COMMIT.test(treeSha)) {
    throw new Error("Invalid repository revision");
  }
  if (cached?.commit === commit) return cached;

  const directory = JSON.parse(await readText(`${apiBase}/git/trees/${treeSha}?recursive=1`, signal) ?? "");
  if (!Array.isArray(directory.tree) || directory.truncated) throw new Error("Incomplete template tree");
  const files = new Set<string>(directory.tree.flatMap((file: unknown) =>
    isRecord(file) && file.type === "blob" && typeof file.path === "string" ? [file.path] : []));
  const ids: string[] = [];
  for (const path of files) {
    const match = /^templates\/([^/]+)\/manifest\.json$/.exec(path);
    if (match && TEMPLATE_ID.test(match[1]) && files.has(`templates/${match[1]}/workflow.gflow.json`)) ids.push(match[1]);
  }

  let meta: CommunityMeta | undefined;
  if (!source.isOfficial && files.has("community.json")) {
    const metaRaw = await readText(`${sourceRawBase(source)}/${commit}/community.json`, signal, true, true).catch(() => null);
    meta = parseMeta(metaRaw);
  }

  const templates: CommunityTemplate[] = [];
  for (let start = 0; start < ids.length; start += 8) {
    const batch = await Promise.all(ids.slice(start, start + 8).map(async (id) => {
      const text = await readText(rawTemplateFile(commit, id, "manifest.json", source), signal, false, true);
      try {
        const entry = manifest(JSON.parse(text ?? ""));
        if (entry?.id !== id) return null;
        if (entry.icon && !files.has(`templates/${id}/${entry.icon}`)) delete entry.icon;
        return entry;
      } catch {
        return null;
      }
    }));
    templates.push(...batch.filter((entry): entry is CommunityTemplate => entry !== null));
  }
  return { schemaVersion: 1, commit, templates, ...(meta && { meta }) };
}

export async function loadTemplateCatalog(signal: AbortSignal, source?: TemplateCommunitySource | null): Promise<TemplateCatalog> {
  const s = resolveSource(source);
  const cached = readCachedTemplateCatalog(s);
  let catalog: TemplateCatalog;
  try {
    const readIndex = window.dsCrawlerDesktop?.readTemplateCommunityIndex;
    const index = readIndex ? await readIndex(s.id) : await readText(sourcePagesIndexUrl(s), signal, true);
    signal.throwIfAborted();
    catalog = parseCatalog(index ?? "");
  } catch {
    signal.throwIfAborted();
    catalog = await githubCatalog(signal, cached, s);
  }
  signal.throwIfAborted();
  try {
    localStorage.setItem(cacheKeyFor(s), JSON.stringify(catalog));
  } catch {
    // Browsing works when the local cache is unavailable.
  }
  return catalog;
}

export function rawTemplateFile(commit: string, id: string, file: string, source?: TemplateCommunitySource | null) {
  return `${sourceRawBase(source)}/${commit}/templates/${encodeURIComponent(id)}/${file}`;
}

export function templateSource(commit: string, id: string, source?: TemplateCommunitySource | null) {
  return `${sourceRepositoryUrl(source)}/tree/${commit}/templates/${encodeURIComponent(id)}`;
}

export async function loadTemplateWorkflow(commit: string, id: string, signal: AbortSignal, source?: TemplateCommunitySource | null) {
  const content = await readText(rawTemplateFile(commit, id, "workflow.gflow.json", source), signal, false, true);
  return parseWorkflow(JSON.parse(content ?? ""));
}

export async function downloadTemplateWorkflow(template: CommunityTemplate, source?: TemplateCommunitySource | null) {
  const s = resolveSource(source);
  if (!s.isOfficial) return null;
  const readDownload = window.dsCrawlerDesktop?.downloadCommunityTemplate;
  if (!readDownload || !template.workflowSha256) return null;
  try {
    const content = await readDownload(template.id, template.workflowSha256, s.id);
    return content ? parseWorkflow(JSON.parse(content)) : null;
  } catch {
    // The already loaded preview is an editable copy of the same published commit.
    return null;
  }
}

export async function loadTemplateInstructions(commit: string, entry: CommunityTemplate, signal: AbortSignal, source?: TemplateCommunitySource | null) {
  const readme = await readText(rawTemplateFile(commit, entry.id, "README.md", source), signal, true, true);
  if (!readme) return "";
  const sections = readme.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  if (sections[0] === `# ${entry.title}`) sections.shift();
  if (sections[0] === entry.description) sections.shift();
  return sections.join("\n\n").trim();
}
