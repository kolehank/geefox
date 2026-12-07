import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = "true";
      continue;
    }
    args[key] = next;
    i += 1;
  }
  return args;
}

function requiredArg(args, key) {
  const val = args[key];
  if (!val) throw new Error(`Missing required argument --${key}`);
  return val;
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return { size: buf.length, sha256: hash.digest("hex") };
}

function classifyInstaller(fileName) {
  if (/^DsCrawler-Desktop-.+-Windows-x64\.exe$/i.test(fileName)) return "win32-x64";
  if (/^DsCrawler-Desktop-.+-Windows-arm64\.exe$/i.test(fileName)) return "win32-arm64";
  if (/^DsCrawler-Desktop-.+-macOS-AppleSilicon-arm64\.dmg$/i.test(fileName)) return "darwin-arm64";
  if (/^DsCrawler-Desktop-.+-macOS-Intel-x64\.dmg$/i.test(fileName)) return "darwin-x64";
  if (/^DsCrawler-Desktop-.+-Linux-x64\.AppImage$/i.test(fileName)) return "linux-x64-appimage";
  if (/^DsCrawler-Desktop-.+-Linux-x64\.deb$/i.test(fileName)) return "linux-x64-deb";
  if (/^DsCrawler-Desktop-.+-Linux-arm64\.AppImage$/i.test(fileName)) return "linux-arm64-appimage";
  if (/^DsCrawler-Desktop-.+-Linux-arm64\.deb$/i.test(fileName)) return "linux-arm64-deb";
  return null;
}

function splitReleaseNotes(markdown) {
  const clean = markdown.trim();
  if (!clean) return { notesZh: "", notesEn: "" };
  const marker = "## English Summary";
  const idx = clean.indexOf(marker);
  if (idx === -1) {
    return { notesZh: clean, notesEn: "" };
  }
  const zh = clean.slice(0, idx).replace(/---\s*$/, "").trim();
  const en = clean.slice(idx + marker.length).trim();
  return { notesZh: zh, notesEn: en };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = path.resolve(requiredArg(args, "dir"));
  const tag = requiredArg(args, "tag");
  const version = (args.version || tag.replace(/^v/i, "")).trim();
  const repo = args.repo || "kolehank/geefox";
  const publishedAt = args["published-at"] || new Date().toISOString();
  const notesFile = args["notes-file"];

  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Assets directory not found: ${dir}`);
  }

  let notesZh = "";
  let notesEn = "";
  if (notesFile && fs.existsSync(notesFile)) {
    ({ notesZh, notesEn } = splitReleaseNotes(fs.readFileSync(notesFile, "utf8")));
  }

  const assets = {};
  const checksumLines = [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();

  for (const name of entries) {
    const key = classifyInstaller(name);
    if (!key) continue;
    const fullPath = path.join(dir, name);
    const { size, sha256 } = sha256File(fullPath);
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
    assets[key] = { file: name, url, size, sha256 };
    checksumLines.push(`${sha256}  ${name}`);
  }

  if (Object.keys(assets).length === 0) {
    throw new Error(`No normalized installer files found in ${dir}`);
  }

  const manifest = {
    version,
    tag,
    publishedAt,
    releaseUrl: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    notesZh,
    notesEn,
    assets,
  };

  fs.writeFileSync(path.join(dir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");
  console.log(`[generate-update-manifest] Wrote latest.json and SHA256SUMS.txt for ${Object.keys(assets).length} targets`);
}

main();
