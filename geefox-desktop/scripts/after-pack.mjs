import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const KEEP_LOCALES = new Set(["en-US.pak", "zh-CN.pak", "zh-TW.pak"]);

async function waitForWritable(filePath, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let handle;
    try {
      handle = await fsp.open(filePath, "r+");
      await handle.close();
      return;
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (!["EBUSY", "EPERM", "EACCES"].includes(error.code) || Date.now() >= deadline) {
        throw error;
      }
      await delay(250);
    }
  }
}

async function resolveResourcesDir(appOutDir, electronPlatformName, packager) {
  if (electronPlatformName !== "darwin") {
    return path.join(appOutDir, "resources");
  }
  const productFilename = packager?.appInfo?.productFilename;
  if (productFilename) {
    const candidate = path.join(appOutDir, `${productFilename}.app`, "Contents", "Resources");
    if (fs.existsSync(candidate)) return candidate;
  }
  const entries = await fsp.readdir(appOutDir, { withFileTypes: true });
  const appBundle = entries.find((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
  if (!appBundle) {
    throw new Error(`[afterPack] Could not locate .app bundle under ${appOutDir}`);
  }
  return path.join(appOutDir, appBundle.name, "Contents", "Resources");
}

async function ensureExecutableIfFile(filePath) {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      await fsp.chmod(filePath, 0o755);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function ensureUnixRuntimePermissions(pythonRoot) {
  const binDir = path.join(pythonRoot, "bin");
  if (fs.existsSync(binDir)) {
    const binEntries = await fsp.readdir(binDir);
    await Promise.all(
      binEntries
        .filter((name) => name.startsWith("python"))
        .map((name) => ensureExecutableIfFile(path.join(binDir, name))),
    );
  }
  const libDir = path.join(pythonRoot, "lib");
  if (!fs.existsSync(libDir)) return;
  const libEntries = await fsp.readdir(libDir, { withFileTypes: true });
  const pyLib = libEntries.find((entry) => entry.isDirectory() && /^python3\.\d+$/.test(entry.name));
  if (!pyLib) return;
  const driverDir = path.join(libDir, pyLib.name, "site-packages", "playwright", "driver");
  await Promise.all([
    ensureExecutableIfFile(path.join(driverDir, "node")),
    ensureExecutableIfFile(path.join(driverDir, "playwright.sh")),
  ]);
}

/** Validates bundled Python runtimes across platforms, ensures POSIX execute bits, prunes locales, and waits for Windows AV locks. */
export default async function afterPack(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const resourcesDir = await resolveResourcesDir(appOutDir, electronPlatformName, packager);
  const pythonRoot = path.join(resourcesDir, "python");
  const clientId = process.env.DSCRAWLER_GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.DSCRAWLER_GITHUB_OAUTH_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) {
    await fsp.writeFile(path.join(resourcesDir, "github-oauth.json"), JSON.stringify({ clientId, clientSecret }));
  }

  if (electronPlatformName === "win32") {
    const pythonExe = path.join(pythonRoot, "python.exe");
    if (!fs.existsSync(pythonExe)) {
      throw new Error("[afterPack] Missing the Windows Python runtime. Run pnpm run build:python.");
    }
  } else if (electronPlatformName === "linux" || electronPlatformName === "darwin") {
    const python3Bin = path.join(pythonRoot, "bin", "python3");
    if (!fs.existsSync(python3Bin)) {
      const hint = electronPlatformName === "darwin" ? "pnpm run build:python:mac" : "pnpm run build:python:linux";
      throw new Error(`[afterPack] Missing the bundled Python runtime at ${python3Bin}. Run ${hint}.`);
    }
    if (process.platform !== "win32") {
      await ensureUnixRuntimePermissions(pythonRoot);
    }
  }

  const localesDir = path.join(appOutDir, "locales");
  if (fs.existsSync(localesDir)) {
    const entries = await fsp.readdir(localesDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".pak") && !KEEP_LOCALES.has(entry.name))
        .map((entry) => fsp.unlink(path.join(localesDir, entry.name))),
    );
  }

  if (electronPlatformName === "win32") {
    await waitForWritable(path.join(appOutDir, "DsCrawler.exe"));
  }
}
