import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const core = path.resolve(desktop, "..");
const build = path.resolve(desktop, "build");
const PYTHON_VERSION = "3.13";

const TARGETS = {
  "linux-x64": {
    platform: "linux",
    arch: "x64",
    uvTarget: "cpython-3.13-linux-x86_64-gnu",
    pipPlatform: "x86_64-unknown-linux-gnu",
    outputName: "linux-python-x64",
  },
  "linux-arm64": {
    platform: "linux",
    arch: "arm64",
    uvTarget: "cpython-3.13-linux-aarch64-gnu",
    pipPlatform: "aarch64-unknown-linux-gnu",
    outputName: "linux-python-arm64",
  },
  "mac-arm64": {
    platform: "mac",
    arch: "arm64",
    uvTarget: "cpython-3.13-macos-aarch64-none",
    pipPlatform: "aarch64-apple-darwin",
    outputName: "mac-python-arm64",
  },
  "mac-x64": {
    platform: "mac",
    arch: "x64",
    uvTarget: "cpython-3.13-macos-x86_64-none",
    pipPlatform: "x86_64-apple-darwin",
    outputName: "mac-python-x64",
  },
};

function parseArgs(argv) {
  let platform = process.platform === "darwin" ? "mac" : "linux";
  let arch = process.arch === "arm64" ? "arm64" : "x64";
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--platform" || arg.startsWith("--platform=")) {
      const value = arg.includes("=") ? arg.split("=", 2)[1] : argv[++i];
      if (!value) throw new Error("Missing value for --platform.");
      platform = value === "darwin" ? "mac" : value;
    } else if (arg === "--arch" || arg.startsWith("--arch=")) {
      const value = arg.includes("=") ? arg.split("=", 2)[1] : argv[++i];
      if (!value) throw new Error("Missing value for --arch.");
      arch = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (platform !== "linux" && platform !== "mac") {
    throw new Error(`Unsupported --platform "${platform}". Expected linux or mac.`);
  }
  const archList = arch === "all"
    ? (platform === "mac" ? ["arm64", "x64"] : ["x64", "arm64"])
    : [arch];

  return {
    dryRun,
    targets: archList.map((item) => {
      const key = `${platform}-${item}`;
      const target = TARGETS[key];
      if (!target) {
        throw new Error(`Unsupported target "${key}". Supported: ${Object.keys(TARGETS).join(", ")}`);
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

function removeDirectoryInside(directory, allowedParent) {
  if (!fs.existsSync(directory)) return;
  const resolvedParent = fs.realpathSync(allowedParent);
  const resolved = fs.realpathSync(directory);
  if (path.dirname(resolved) !== resolvedParent) {
    throw new Error(`Refusing to delete unexpected directory: ${directory}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

function pruneCompiledCaches(rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__") {
        fs.rmSync(fullPath, { recursive: true, force: true });
      } else {
        pruneCompiledCaches(fullPath);
      }
    } else if (entry.isFile() && (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo"))) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

function ensureExecutable(filePath) {
  if (!fs.existsSync(filePath)) return;
  const stat = fs.lstatSync(filePath);
  if (!stat.isSymbolicLink() && stat.isFile()) {
    fs.chmodSync(filePath, 0o755);
  }
}

function canExecuteTarget(target) {
  const hostPlatform = process.platform === "darwin" ? "mac" : process.platform === "linux" ? "linux" : process.platform;
  const hostArch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : process.arch;
  return hostPlatform === target.platform && hostArch === target.arch;
}

function buildTargetBundle(target, requirementsPath, dryRun) {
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
    console.log(`[dry-run] Verified wheels for ${target.platform}/${target.arch} (${target.pipPlatform}).`);
    return;
  }

  fs.mkdirSync(build, { recursive: true });
  const stage = fs.mkdtempSync(path.join(build, "python-stage-"));
  try {
    const pyInstallDir = path.join(stage, "py-install");
    const bundle = path.join(stage, "python");
    fs.mkdirSync(pyInstallDir, { recursive: true });

    run("uv", [
      "python", "install",
      "--install-dir", pyInstallDir,
      "--no-bin",
      "--no-registry",
      "--reinstall",
      target.uvTarget,
    ]);

    const installed = fs.readdirSync(pyInstallDir, { withFileTypes: true })
      .find((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name.startsWith("cpython-3.13"));
    if (!installed) {
      throw new Error(`Expected cpython-3.13 runtime in ${pyInstallDir}`);
    }
    const installedPath = fs.realpathSync(path.join(pyInstallDir, installed.name));
    fs.renameSync(installedPath, bundle);

    const libDir = path.join(bundle, "lib");
    const pyLibEntry = fs.readdirSync(libDir, { withFileTypes: true })
      .find((entry) => entry.isDirectory() && /^python3\.\d+$/.test(entry.name));
    if (!pyLibEntry) {
      throw new Error(`Could not locate lib/python3.x under ${bundle}`);
    }
    const pyLibDir = path.join(libDir, pyLibEntry.name);
    const sitePackages = path.join(pyLibDir, "site-packages");
    fs.mkdirSync(sitePackages, { recursive: true });

    run("uv", [
      "pip", "install",
      "--target", sitePackages,
      "--python-version", PYTHON_VERSION,
      "--python-platform", target.pipPlatform,
      "--only-binary", ":all:",
      "--require-hashes",
      "--no-deps",
      "--requirement", requirementsPath,
    ]);

    // Resolve resources/ and resources/python_src/ relative to resources/python/lib/python3.x/site-packages.
    fs.writeFileSync(path.join(sitePackages, "dscrawler_paths.pth"), "../../../..\n../../../../python_src\n", "utf8");

    const binDir = path.join(bundle, "bin");
    const python3Bin = path.join(binDir, "python3");
    const pythonBin = path.join(binDir, "python");
    if (!fs.existsSync(python3Bin)) {
      throw new Error(`Missing python3 binary at ${python3Bin}`);
    }
    if (!fs.existsSync(pythonBin)) {
      fs.symlinkSync("python3", pythonBin);
    }
    for (const entry of fs.readdirSync(binDir)) {
      if (entry.startsWith("python")) {
        ensureExecutable(path.join(binDir, entry));
      }
    }
    ensureExecutable(path.join(sitePackages, "playwright", "driver", "node"));
    ensureExecutable(path.join(sitePackages, "playwright", "driver", "playwright.sh"));

    for (const dirName of ["test", "idlelib", "turtledemo", "tkinter", "ensurepip", "lib2to3"]) {
      fs.rmSync(path.join(pyLibDir, dirName), { recursive: true, force: true });
    }
    for (const extraDir of [
      path.join(sitePackages, "bin"),
      path.join(sitePackages, "Scripts"),
      path.join(bundle, "include"),
      path.join(bundle, "share"),
    ]) {
      fs.rmSync(extraDir, { recursive: true, force: true });
    }
    pruneCompiledCaches(bundle);

    if (canExecuteTarget(target)) {
      run(python3Bin, [
        "-X", "utf8", "-I", "-B", "-c",
        "import fastapi, httpx, jmespath, openai, playwright.async_api, pymysql, pg8000, redis, socksio, sqlite3, uvicorn, uvloop, websockets",
      ]);
    } else {
      for (const requiredPath of [
        python3Bin,
        path.join(sitePackages, "fastapi"),
        path.join(sitePackages, "playwright", "driver", "node"),
      ]) {
        if (!fs.existsSync(requiredPath)) {
          throw new Error(`Cross-target bundle validation failed; missing ${requiredPath}`);
        }
      }
    }

    const output = path.join(build, target.outputName);
    removeDirectoryInside(output, build);
    fs.renameSync(bundle, output);
    console.log(`Built ${target.platform}/${target.arch} Python runtime at ${output}.`);
  } finally {
    removeDirectoryInside(stage, build);
  }
}

const { dryRun, targets } = parseArgs(process.argv.slice(2));
if (!dryRun && process.platform === "win32") {
  throw new Error("Building Linux/macOS bundled Python runtimes requires a Linux or macOS host (or pass --dry-run to validate dependencies).");
}

if (!dryRun) fs.mkdirSync(build, { recursive: true });
const exportDir = dryRun
  ? fs.mkdtempSync(path.join(os.tmpdir(), "dscrawler-unix-python-dry-"))
  : fs.mkdtempSync(path.join(build, "python-export-"));

try {
  const requirements = path.join(exportDir, "requirements.txt");
  run("uv", [
    "export", "--locked", "--all-packages", "--no-dev", "--no-emit-workspace", "--no-header",
    "--output-file", requirements,
  ], core, "ignore");

  for (const target of targets) {
    buildTargetBundle(target, requirements, dryRun);
  }
} finally {
  fs.rmSync(exportDir, { recursive: true, force: true });
}
