import { createHash } from "node:crypto";
import { TemplateShareError, prepareTemplate, workflowFingerprint } from "./template-package.mjs";

const API = "/repos/kolehank/dscrawler-templates";
const INDEX = "https://kolehank.github.io/dscrawler-templates/index.json";
export const TEMPLATE_ID = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const SHA = /^[a-f0-9]{40}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const limits = { "manifest.json": 8192, "workflow.gflow.json": 2 * 1024 * 1024, "README.md": 48 * 1024,
  "icon.webp": 256 * 1024, "icon.png": 256 * 1024 };

const directoryFingerprints = new Map();
export const catalogFingerprint = (directorySha) => directoryFingerprints.get(directorySha);

export async function ownedCatalog(fetchers, account) {
  const controller = new AbortController();
  try {
    return await Promise.any(fetchers.map(async (fetch) => {
      const response = await fetch(INDEX, { credentials: "omit", redirect: "error", cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
      if (!response.ok) throw new Error("index unavailable");
      const data = await response.json();
      if (data?.schemaVersion !== 1 || !SHA.test(data.commit) || !Array.isArray(data.templates)) throw new Error("invalid index");
      const verified = data.templates.filter((entry) => typeof entry?.id === "string" && TEMPLATE_ID.test(entry.id) &&
        SHA.test(entry.baseTree) && FINGERPRINT.test(entry.fingerprint) && typeof entry.title === "string" &&
        typeof entry.version === "string");
      directoryFingerprints.clear();
      for (const entry of verified) directoryFingerprints.set(entry.baseTree, entry.fingerprint);
      return verified.filter((entry) => entry.ownerId === account.id);
    }));
  } catch { throw new TemplateShareError("update_unavailable"); }
  finally { controller.abort(); }
}

export async function directorySha(request, rootTree, id) {
  if (!SHA.test(rootTree) || !TEMPLATE_ID.test(id)) throw new TemplateShareError("invalid_draft");
  let sha = rootTree;
  for (const name of ["templates", id]) {
    const tree = await request(API + "/git/trees/" + sha);
    if (tree.truncated) throw new TemplateShareError("update_unavailable");
    sha = tree.tree?.find((entry) => entry.type === "tree" && entry.path === name)?.sha;
    if (!SHA.test(sha)) return null;
  }
  return sha;
}

export async function readUpdateBase(request, entry) {
  const tree = await request(API + "/git/trees/" + entry.baseTree);
  if (tree.sha !== entry.baseTree || tree.truncated || !Array.isArray(tree.tree) || tree.tree.length > 4)
    throw new TemplateShareError("update_unavailable");
  const pairs = await Promise.all(tree.tree.map(async ({type, mode, path, size, sha}) => {
    if (!Object.hasOwn(limits, path) || type !== "blob" || mode !== "100644" || !SHA.test(sha) ||
        !Number.isSafeInteger(size) || size < 0 || size > limits[path]) throw new TemplateShareError("update_unavailable");
    const blob = await request(API + "/git/blobs/" + sha);
    if (blob.encoding !== "base64" || blob.size !== size || typeof blob.content !== "string" ||
        blob.content.length > size * 2 + 16) throw new TemplateShareError("update_unavailable");
    const bytes = Buffer.from(blob.content, "base64");
    if (bytes.length !== size) throw new TemplateShareError("update_unavailable");
    return [path, bytes];
  }));
  const files = Object.fromEntries(pairs);
  const manifest = JSON.parse(files["manifest.json"]?.toString() ?? "null");
  const workflow = JSON.parse(files["workflow.gflow.json"]?.toString() ?? "null");
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(manifest?.version);
  if (manifest?.id !== entry.id || manifest.version !== entry.version || !version ||
      !Number.isSafeInteger(Number(version[3]) + 1) || !workflow || workflow.version !== "1.0" || !Array.isArray(workflow.nodes) ||
      !Array.isArray(workflow.edges) || !files["README.md"] || workflowFingerprint(workflow) !== entry.fingerprint ||
      (manifest.icon && (!["icon.png", "icon.webp"].includes(manifest.icon) || !files[manifest.icon])))
    throw new TemplateShareError("update_unavailable");
  const sections = files["README.md"].toString().replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  if (sections[0] === "# " + manifest.title) sections.shift();
  if (sections[0] === manifest.description) sections.shift();
  const header = { id: entry.id, title: manifest.title, description: manifest.description, category: manifest.category,
    usage: sections.join("\n\n").trim(), version: manifest.version, nextVersion: version[1]+"."+version[2]+"."+(Number(version[3])+1),
    workflow, baseTree: entry.baseTree, ...(manifest.icon && {
      cover: "data:image/" + (manifest.icon === "icon.png" ? "png" : "webp") + ";base64," + files[manifest.icon].toString("base64"),
    }) };
  return { ownerId: entry.ownerId, fingerprint: entry.fingerprint, files, manifest, header };
}

export function prepareUpdate(input, baseline, account) {
  const { update } = input;
  if (!account || baseline?.ownerId !== account.id) throw new TemplateShareError("update_forbidden");
  const old = baseline.header;
  if (update.templateId !== old.id || update.baseTree !== old.baseTree) throw new TemplateShareError("update_stale");
  if (!["keep", "replace", "remove"].includes(update.cover) || (update.cover === "replace" && !input.icon))
    throw new TemplateShareError("invalid_draft");
  const unchangedUsage = old.usage === (input.usage ?? "").trim();
  const draft = prepareTemplate({ ...input, usage: unchangedUsage ? "" : input.usage, workflow: update.keepWorkflow ? old.workflow : input.workflow,
    icon: update.cover === "replace" ? input.icon : undefined }, { keepWorkflow: update.keepWorkflow });
  const files = { ...baseline.files };
  const { title, description, category } = draft;
  const next = { ...baseline.manifest, title, description, category };
  const preserveWorkflow = update.keepWorkflow || draft.fingerprint === baseline.fingerprint;
  if (preserveWorkflow) {
    draft.workflow = baseline.files["workflow.gflow.json"].toString("utf8");
    draft.fingerprint = baseline.fingerprint;
  }
  else files["workflow.gflow.json"] = Buffer.from(draft.workflow);
  if (old.title !== title || old.description !== description || !unchangedUsage) {
    const readme = unchangedUsage ? ["# " + title, description, old.usage].filter(Boolean).join("\n\n") + "\n" : draft.readme;
    files["README.md"] = Buffer.from(readme);
    if (files["README.md"].length > limits["README.md"]) throw new TemplateShareError("invalid_draft");
  }
  if (update.cover !== "keep") {
    delete files["icon.webp"];
    delete files["icon.png"];
    delete next.icon;
    if (update.cover === "replace") {
      files["icon.webp"] = Buffer.from(draft.icon, "base64");
      next.icon = "icon.webp";
    }
  }
  const changed = old.title !== title || old.description !== description || old.category !== category ||
    Object.keys({ ...files, ...baseline.files }).some((name) => !files[name]?.equals(baseline.files[name] ?? Buffer.alloc(0)));
  if (!changed) throw new TemplateShareError("update_unchanged");
  next.author = account.login;
  next.version = old.nextVersion;
  next.fingerprint = draft.fingerprint;
  files["manifest.json"] = Buffer.from(JSON.stringify(next, null, 2) + "\n");
  return { ...draft, templateId: old.id, operation: "update", baseTree: old.baseTree, ownerId: account.id, files,
    sourceWorkflowId: !update.keepWorkflow ? input.workflow?.id : undefined };
}

export function gitTreeForFiles(files) {
  const entries = Object.entries(files).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([name, bytes]) => {
    const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest();
    return Buffer.concat([Buffer.from("100644 " + name + "\0"), blob]);
  });
  const tree = Buffer.concat(entries);
  return createHash("sha1").update("tree " + tree.length + "\0").update(tree).digest("hex");
}
