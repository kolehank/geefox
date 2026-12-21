import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const core = path.resolve(desktop, "..");
const build = path.resolve(desktop, "build");
const PYTHON_VERSION = "3.13";
const EMBED_VERSION = "3.13.17";

const TARGETS = {
  x64: {
    arch: "x64",
    archiveName: `python-${EMBED_VERSION}-embed-amd64.zip`,
    archiveHash: "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38",
    pipPlatform: "x86_64-pc-windows-msvc",
    outputName: "windows-python-x64",
  },
  arm64: {
    arch: "arm64",
    archiveName: `python-${EMBED_VERSION}-embed-arm64.zip`,
    archiveHash: "7b58787a047b400edbfcb539aa3cdb4e2ed77bf0f22cae42b7c01cedd7dd6614",
    pipPlatform: "aarch64-pc-windows-msvc",
    outputName: "windows-python-arm64",
  },
};

function parseArgs(argv) {
  let arch = "x64";
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--arch" || arg.startsWith("--arch=")) {
      const value = arg.includes("=") ? arg.split("=", 2)[1] : argv[++i];
      if (!value) throw new Error("Missing value for --arch.");
      arch = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const archList = arch === "all" ? ["x64", "arm64"] : [arch];
  return {
    dryRun,
    targets: archList.map((item) => {
      const target = TARGETS[item];
      if (!target) {
        throw new Error(`Unsupported Windows arch "${item}". Expected x64, arm64, or all.`);
      }
      return target;
    }),
  };
}

function run(command, args, cwd = desktop, stdout = "inherit") {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, UV_CACHE_DIR: path.join(build, "uv-cache") },
    stdio: ["ignore", stdout, "inherit"],
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with code ${result.status}`);
}

function removeBuildDirectory(directory, allowedParent = build) {
  if (!fs.existsSync(directory)) return;
  const resolvedParent = fs.realpathSync(allowedParent);
  const resolved = fs.realpathSync(directory);
  if (path.dirname(resolved) !== resolvedParent) {
    throw new Error(`Unexpected build directory: ${directory}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

async function buildTargetBundle(target, requirementsPath, dryRun) {
  if (dryRun) {
    const dryTargetDir = path.join(path.dirname(requirementsPath), `dry-${target.outputName}`);
    run("uv", [
      "pip", "install", "--dry-run",
      "--target", dryTargetDir,
      "--python-version", PYTHON_VERSION,
      "--python-platform", target.pipPlatform,
      "--only-binary", ":all:",
      "--require-hashes",
      "--no-deps",
      "--requirement", requirementsPath,
    ]);
    console.log(`[dry-run] Verified wheels for win/${target.arch} (${target.pipPlatform}).`);
    return;
  }

  fs.mkdirSync(build, { recursive: true });
  const work = fs.mkdtempSync(path.join(build, "python-stage-"));
  try {
    const archive = path.join(work, target.archiveName);
    const response = await fetch(`https://www.python.org/ftp/python/${EMBED_VERSION}/${target.archiveName}`, {
      signal: AbortSignal.timeout(120000),
    });
    if (!response.ok) throw new Error(`Python download returned HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== target.archiveHash) {
      throw new Error(`Checksum mismatch for ${target.archiveName}`);
    }
    fs.writeFileSync(archive, bytes);

    const bundle = path.join(work, "python");
    const packages = path.join(bundle, "Lib", "site-packages");
    fs.mkdirSync(packages, { recursive: true });
    run("tar.exe", ["-xf", archive, "-C", bundle]);
    fs.writeFileSync(path.join(bundle, "python313._pth"), [
      "python313.zip", ".", "Lib\\site-packages", "..", "..\\python_src", "",
    ].join("\r\n"));

    const python = path.join(bundle, "python.exe");
    const uvInstallArgs = [
      "pip", "install",
      "--target", packages,
      "--python-version", PYTHON_VERSION,
      "--python-platform", target.pipPlatform,
      "--only-binary", ":all:",
      "--require-hashes",
      "--no-deps",
      "--requirement", requirementsPath,
    ];
    run("uv", uvInstallArgs);

    const playwrightNodeExe = path.join(packages, "playwright", "driver", "node.exe");
    if (!fs.existsSync(playwrightNodeExe)) {
      console.warn(`[build-windows-python] Missing ${playwrightNodeExe}; refreshing playwright wheel from cache...`);
      run("uv", [
        ...uvInstallArgs,
        "--refresh-package", "playwright",
        "--reinstall-package", "playwright",
      ]);
    }

    for (const requiredPath of [
      python,
      path.join(bundle, "python313._pth"),
      path.join(packages, "fastapi"),
      playwrightNodeExe,
    ]) {
      if (!fs.existsSync(requiredPath)) {
        throw new Error(`Windows Python bundle validation failed; missing ${requiredPath}`);
      }
    }

    if (process.arch === target.arch) {
      run(python, [
        "-X", "utf8", "-I", "-B", "-c",
        "import fastapi, httpx, jmespath, openai, playwright.async_api, pymysql, pg8000, redis, socksio, sqlite3, uvicorn, websockets; from playwright._impl._driver import compute_driver_executable; compute_driver_executable()",
      ]);
    }

    const output = path.join(build, target.outputName);
    removeBuildDirectory(output, build);
    fs.renameSync(bundle, output);
    console.log(`Built Windows ${target.arch} Python ${EMBED_VERSION} runtime at ${output}.`);
  } finally {
    removeBuildDirectory(work, build);
  }
}

const { dryRun, targets } = parseArgs(process.argv.slice(2));
if (!dryRun && process.platform !== "win32") {
  throw new Error("The Windows Python bundle must be prepared on Windows (or pass --dry-run to validate dependencies).");
}

if (!dryRun) fs.mkdirSync(build, { recursive: true });
const exportDir = dryRun
  ? fs.mkdtempSync(path.join(os.tmpdir(), "dscrawler-win-python-dry-"))
  : fs.mkdtempSync(path.join(build, "python-export-"));

try {
  const requirements = path.join(exportDir, "requirements.txt");
  run("uv", [
    "export", "--locked", "--all-packages", "--no-dev", "--no-emit-workspace", "--no-header",
    "--output-file", requirements,
  ], core, "ignore");

  for (const target of targets) {
    await buildTargetBundle(target, requirements, dryRun);
  }
} finally {
  fs.rmSync(exportDir, { recursive: true, force: true });
}
