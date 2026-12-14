import { parseWorkflow } from "@/engine/workflowDrafts";

export const TEMPLATE_REPOSITORY = "https://github.com/kolehank/dscrawler-templates";

// 模板社区总开关：白标默认隐藏入口，社区基础设施就绪（kolehank/dscrawler-templates + OAuth）后置为 true。
export const TEMPLATE_COMMUNITY_ENABLED = false;
const REPOSITORY_API = "https://api.github.com/repos/kolehank/dscrawler-templates";
const RAW_REPOSITORY = "https://raw.githubusercontent.com/kolehank/dscrawler-templates";
const PAGES_INDEX = "https://kolehank.github.io/dscrawler-templates/index.json";
const CACHE_KEY = "{{SECRET_acb39218}}";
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

export type TemplateSort = "published" | "downloads";

export interface TemplateCatalog {
  schemaVersion: 1;
  commit: string;
  templates: CommunityTemplate[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function manifest(value: unknown): CommunityTemplate | null {
  if (!isRecord(value)) return null;
  const { id, title, description, author, category, version, minimumDsCrawlerVersion, icon } = value;
  if (typeof id !== "string" || !TEMPLATE_ID.test(id) || typeof title !== "string" || !title.trim() ||
      typeof description !== "string" || typeof author !== "string" || typeof category !== "string" ||
      typeof version !== "string") return null;
  return {
    id, title: title.trim(), description: description.trim(), author, category, version,
    minimumDsCrawlerVersion: typeof minimumDsCrawlerVersion === "string" ? minimumDsCrawlerVersion : undefined,
    icon: icon === "icon.png" || icon === "icon.webp" ? icon : undefined,
  };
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
  return { schemaVersion: 1, commit: value.commit, templates: [...templates.values()] };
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

export function readCachedTemplateCatalog(): TemplateCatalog | null {
  try {
    return parseCatalog(localStorage.getItem(CACHE_KEY) ?? "");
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

async function githubCatalog(signal: AbortSignal, cached: TemplateCatalog | null): Promise<TemplateCatalog> {
  const branch = JSON.parse(await readText(REPOSITORY_API + "/branches/main", signal) ?? "");
  const commit = branch?.commit?.sha;
  const treeSha = branch?.commit?.commit?.tree?.sha;
  if (typeof commit !== "string" || typeof treeSha !== "string" || !COMMIT.test(commit) || !COMMIT.test(treeSha)) {
    throw new Error("Invalid repository revision");
  }
  if (cached?.commit === commit) return cached;

  const directory = JSON.parse(await readText(`${REPOSITORY_API}/git/trees/${treeSha}?recursive=1`, signal) ?? "");
  if (!Array.isArray(directory.tree) || directory.truncated) throw new Error("Incomplete template tree");
  const files = new Set<string>(directory.tree.flatMap((file: unknown) =>
    isRecord(file) && file.type === "blob" && typeof file.path === "string" ? [file.path] : []));
  const ids: string[] = [];
  for (const path of files) {
    const match = /^templates\/([^/]+)\/manifest\.json$/.exec(path);
    if (match && TEMPLATE_ID.test(match[1]) && files.has(`templates/${match[1]}/workflow.gflow.json`)) ids.push(match[1]);
  }

  const templates: CommunityTemplate[] = [];
  for (let start = 0; start < ids.length; start += 8) {
    const batch = await Promise.all(ids.slice(start, start + 8).map(async (id) => {
      const text = await readText(rawTemplateFile(commit, id, "manifest.json"), signal, false, true);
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
  return { schemaVersion: 1, commit, templates };
}

export async function loadTemplateCatalog(signal: AbortSignal): Promise<TemplateCatalog> {
  const cached = readCachedTemplateCatalog();
  let catalog: TemplateCatalog;
  try {
    const readIndex = window.dsCrawlerDesktop?.readTemplateCommunityIndex;
    const index = readIndex ? await readIndex() : await readText(PAGES_INDEX, signal, true);
    signal.throwIfAborted();
    catalog = parseCatalog(index ?? "");
  } catch {
    signal.throwIfAborted();
    catalog = await githubCatalog(signal, cached);
  }
  signal.throwIfAborted();
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(catalog));
  } catch {
    // Browsing works when the local cache is unavailable.
  }
  return catalog;
}

export function rawTemplateFile(commit: string, id: string, file: string) {
  return `${RAW_REPOSITORY}/${commit}/templates/${encodeURIComponent(id)}/${file}`;
}

export function templateSource(commit: string, id: string) {
  return `${TEMPLATE_REPOSITORY}/tree/${commit}/templates/${encodeURIComponent(id)}`;
}

export async function loadTemplateWorkflow(commit: string, id: string, signal: AbortSignal) {
  const content = await readText(rawTemplateFile(commit, id, "workflow.gflow.json"), signal, false, true);
  return parseWorkflow(JSON.parse(content ?? ""));
}

export async function downloadTemplateWorkflow(template: CommunityTemplate) {
  const readDownload = window.dsCrawlerDesktop?.downloadCommunityTemplate;
  if (!readDownload || !template.workflowSha256) return null;
  try {
    const content = await readDownload(template.id, template.workflowSha256);
    return content ? parseWorkflow(JSON.parse(content)) : null;
  } catch {
    // The already loaded preview is an editable copy of the same published commit.
    return null;
  }
}

export async function loadTemplateInstructions(commit: string, entry: CommunityTemplate, signal: AbortSignal) {
  const readme = await readText(rawTemplateFile(commit, entry.id, "README.md"), signal, true, true);
  if (!readme) return "";
  const sections = readme.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  if (sections[0] === `# ${entry.title}`) sections.shift();
  if (sections[0] === entry.description) sections.shift();
  return sections.join("\n\n").trim();
}
