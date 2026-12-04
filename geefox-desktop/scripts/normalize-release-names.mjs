import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultReleaseDir = path.resolve(__dirname, "..", "release");

const args = process.argv.slice(2);
let releaseDir = defaultReleaseDir;
const dirFlagIndex = args.indexOf("--dir");
if (dirFlagIndex !== -1 && args[dirFlagIndex + 1]) {
  releaseDir = path.resolve(args[dirFlagIndex + 1]);
}

const RENAMES = [
  [/^DsCrawler-Desktop-(.+)-macOS-arm64\.(dmg(?:\.blockmap)?)$/, "DsCrawler-Desktop-$1-macOS-AppleSilicon-arm64.$2"],
  [/^DsCrawler-Desktop-(.+)-macOS-x64\.(dmg(?:\.blockmap)?)$/, "DsCrawler-Desktop-$1-macOS-Intel-x64.$2"],
  [/^DsCrawler-Desktop-(.+)-Linux-x86_64\.AppImage$/, "DsCrawler-Desktop-$1-Linux-x64.AppImage"],
  [/^DsCrawler-Desktop-(.+)-Linux-amd64\.deb$/, "DsCrawler-Desktop-$1-Linux-x64.deb"],
];

if (!fs.existsSync(releaseDir)) {
  console.log(`[normalize-release-names] Release directory not found: ${releaseDir}`);
  process.exit(0);
}

const entries = fs.readdirSync(releaseDir, { withFileTypes: true }).filter((entry) => entry.isFile());
for (const entry of entries) {
  const oldName = entry.name;
  let newName = oldName;
  for (const [pattern, replacement] of RENAMES) {
    if (pattern.test(oldName)) {
      newName = oldName.replace(pattern, replacement);
      break;
    }
  }
  if (newName !== oldName) {
    const src = path.join(releaseDir, oldName);
    const dst = path.join(releaseDir, newName);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { force: true });
    }
    fs.renameSync(src, dst);
    console.log(`[normalize-release-names] ${oldName} -> ${newName}`);
  }
}

const installers = fs
  .readdirSync(releaseDir, { withFileTypes: true })
  .filter((e) => e.isFile() && /\.(exe|AppImage|deb|dmg)$/.test(e.name))
  .map((e) => e.name)
  .sort();
console.log(`[normalize-release-names] Final installers: ${installers.join(", ")}`);
