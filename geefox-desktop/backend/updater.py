"""GitHub Releases auto-updater service for DsCrawler Desktop."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import re
import shutil
import time
from typing import Any
from urllib.parse import urlparse
from urllib.request import getproxies

import httpx

GITHUB_UNREACHABLE_ERROR = "检查更新失败，无法连接更新源"
# 白标后自更新默认停用：仅在设置 DSCRAWLER_UPDATE_MANIFEST_URL 指向自有更新清单时启用。
DEFAULT_MANIFEST_URL = os.environ.get("DSCRAWLER_UPDATE_MANIFEST_URL", "").strip()
GITHUB_API_LATEST_URL = os.environ.get("DSCRAWLER_UPDATE_LATEST_API", "").strip()

CHECK_RETRY_DELAYS = (0.8, 2.0)
DOWNLOAD_RETRY_DELAYS = (1.0, 2.5, 5.0)


def _allowed_download_prefixes() -> tuple[str, ...]:
    prefixes = [
        "https://objects.githubusercontent.com/",
        "https://release-assets.githubusercontent.com/",
    ]
    if DEFAULT_MANIFEST_URL:
        parsed = urlparse(DEFAULT_MANIFEST_URL)
        if parsed.scheme and parsed.netloc:
            prefixes.append(f"{parsed.scheme}://{parsed.netloc}/")
    return tuple(prefixes)

_RETRYABLE_STATUS_CODES = {408, 429, 500, 502, 503, 504}
_URL_RE = re.compile(r"https?://[^\s)]+", re.IGNORECASE)
_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$")

_TARGET_ASSET_PATTERNS: dict[str, re.Pattern[str]] = {
    "win32-x64": re.compile(r"^DsCrawler-Desktop-.+-Windows-x64\.exe$", re.IGNORECASE),
    "win32-arm64": re.compile(r"^DsCrawler-Desktop-.+-Windows-arm64\.exe$", re.IGNORECASE),
    "darwin-arm64": re.compile(r"^DsCrawler-Desktop-.+-macOS-AppleSilicon-arm64\.dmg$", re.IGNORECASE),
    "darwin-x64": re.compile(r"^DsCrawler-Desktop-.+-macOS-Intel-x64\.dmg$", re.IGNORECASE),
    "linux-x64-appimage": re.compile(r"^DsCrawler-Desktop-.+-Linux-x64\.AppImage$", re.IGNORECASE),
    "linux-x64-deb": re.compile(r"^DsCrawler-Desktop-.+-Linux-x64\.deb$", re.IGNORECASE),
    "linux-arm64-appimage": re.compile(r"^DsCrawler-Desktop-.+-Linux-arm64\.AppImage$", re.IGNORECASE),
    "linux-arm64-deb": re.compile(r"^DsCrawler-Desktop-.+-Linux-arm64\.deb$", re.IGNORECASE),
}


def parse_semver(raw: str) -> tuple[tuple[int, int, int], int, tuple[tuple[int, int | str], ...]]:
    text = (raw or "").strip()
    m = _SEMVER_RE.match(text)
    if not m:
        raise ValueError(f"Invalid semantic version: {raw!r}")
    core = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    pre_raw = m.group(4)
    if not pre_raw:
        return core, 1, ()
    parts: list[tuple[int, int | str]] = []
    for token in pre_raw.split("."):
        if token.isdigit():
            parts.append((0, int(token)))
        else:
            parts.append((1, token))
    return core, 0, tuple(parts)


def is_newer_version(remote: str, current: str) -> bool:
    try:
        return parse_semver(remote) > parse_semver(current)
    except ValueError:
        return False


def sanitize_error_message(error: object, max_length: int = 220) -> str:
    raw = str(error or "").strip()
    redacted = _URL_RE.sub("[URL]", raw)
    compact = re.sub(r"\s+", " ", redacted).strip()
    if len(compact) <= max_length:
        return compact
    return f"{compact[:max_length]}..."


def _normalize_proxy_url(raw: str | None) -> str | None:
    if not raw:
        return None
    val = raw.strip()
    if not val:
        return None
    if val.startswith("socks="):
        val = "socks5://" + val[len("socks="):]
    elif "://" not in val:
        val = f"http://{val}"
    elif val.startswith("socks://"):
        val = "socks5://" + val[len("socks://"):]
    return val


def resolve_system_proxy() -> str | None:
    proxies = getproxies()
    for key in ("https", "http", "all"):
        candidate = _normalize_proxy_url(proxies.get(key))
        if candidate:
            return candidate
    return None


def _is_localhost_url(url: str) -> bool:
    parsed = urlparse(url)
    return parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost")


def is_allowed_download_url(url: str, manifest_override: str | None = None) -> bool:
    if any(url.startswith(prefix) for prefix in _allowed_download_prefixes()):
        return True
    if manifest_override and _is_localhost_url(manifest_override) and _is_localhost_url(url):
        return urlparse(url).port == urlparse(manifest_override).port
    return False


def _is_retryable_exception(exc: Exception) -> bool:
    if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code in _RETRYABLE_STATUS_CODES
    return False


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _split_release_notes(markdown: str) -> tuple[str, str]:
    clean = (markdown or "").strip()
    if not clean:
        return "", ""
    marker = "## English Summary"
    idx = clean.find(marker)
    if idx == -1:
        return clean, ""
    zh = re.sub(r"---\s*$", "", clean[:idx]).strip()
    en = clean[idx + len(marker):].strip()
    return zh, en


def _parse_checksum_sums(text: str) -> dict[str, str]:
    sums: dict[str, str] = {}
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and re.fullmatch(r"[0-9a-fA-F]{64}", parts[0]):
            sums[parts[-1].lstrip("*")] = parts[0].lower()
    return sums


class DesktopUpdaterService:
    """Manages update checks, resumable verified downloads, and cleanup."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = Path(data_dir).resolve()
        self.updates_dir = self.data_dir / "updates"
        self._lock = asyncio.Lock()
        self._download_file_lock = asyncio.Lock()
        self._download_task: asyncio.Task[None] | None = None
        self._cancel_requested = False
        self._state: dict[str, Any] = {
            "status": "idle",
            "source": None,
            "currentVersion": "0.0.10",
            "targetKey": "",
            "networkMode": "system",
            "latest": None,
            "percent": 0,
            "downloadedBytes": 0,
            "totalBytes": 0,
            "speedBytesPerSec": 0,
            "retryAttempt": 0,
            "retryTotal": 0,
            "installerPath": None,
            "error": None,
            "errorDetail": None,
            "checkedAt": None,
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            **self._state,
            "latest": dict(self._state["latest"]) if isinstance(self._state["latest"], dict) else None,
        }

    def _build_client(self, network_mode: str, *, download: bool = False) -> httpx.AsyncClient:
        timeout = (
            httpx.Timeout(connect=15.0, read=60.0, write=15.0, pool=15.0)
            if download
            else httpx.Timeout(connect=10.0, read=15.0, write=10.0, pool=10.0)
        )
        if network_mode == "direct":
            return httpx.AsyncClient(proxy=None, trust_env=False, follow_redirects=True, timeout=timeout)
        proxy_url = resolve_system_proxy()
        return httpx.AsyncClient(proxy=proxy_url, trust_env=True, follow_redirects=True, timeout=timeout)

    async def _download_file_op(self, operation: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        # Cancellation must not close or delete a file while a worker is still writing or hashing it.
        async with self._download_file_lock:
            return await asyncio.to_thread(operation, *args, **kwargs)

    async def _fetch_manifest(self, client: httpx.AsyncClient, target_key: str) -> dict[str, Any]:
        override = (os.environ.get("DSCRAWLER_UPDATE_MANIFEST_URL") or "").strip() or None
        primary_url = override or DEFAULT_MANIFEST_URL

        last_exc: Exception | None = None
        for attempt in range(len(CHECK_RETRY_DELAYS) + 1):
            try:
                resp = await client.get(primary_url, headers={"Accept": "application/json", "Cache-Control": "no-cache"})
                if resp.status_code == 404 and not override:
                    return await self._fetch_from_github_api(client, target_key)
                resp.raise_for_status()
                data = resp.json()
                if not isinstance(data, dict) or not data.get("version"):
                    raise ValueError("更新清单格式无效。")
                return self._extract_manifest_release(data, target_key)
            except Exception as exc:
                last_exc = exc
                if attempt < len(CHECK_RETRY_DELAYS) and _is_retryable_exception(exc):
                    await asyncio.sleep(CHECK_RETRY_DELAYS[attempt])
                    continue
                raise
        assert last_exc is not None
        raise last_exc

    async def _fetch_from_github_api(self, client: httpx.AsyncClient, target_key: str) -> dict[str, Any]:
        if not GITHUB_API_LATEST_URL:
            raise ValueError("未配置更新源。")
        resp = await client.get(
            GITHUB_API_LATEST_URL,
            headers={"Accept": "application/vnd.github+json", "User-Agent": "DsCrawler-Desktop-Updater"},
        )
        resp.raise_for_status()
        rel = resp.json()
        tag = str(rel.get("tag_name") or "").strip()
        version = tag.lstrip("vV")
        pattern = _TARGET_ASSET_PATTERNS.get(target_key)
        assets_list = rel.get("assets") or []
        matched = None
        sums_url = None
        for item in assets_list:
            name = str(item.get("name") or "")
            if name == "SHA256SUMS.txt":
                sums_url = item.get("browser_download_url")
            if pattern and pattern.match(name):
                matched = item
        if matched is None:
            raise ValueError(f"当前发布版本暂未包含适用安装包 ({target_key})。")
        sha256 = None
        if isinstance(sums_url, str):
            try:
                sum_resp = await client.get(sums_url)
                if sum_resp.is_success:
                    sha256 = _parse_checksum_sums(sum_resp.text).get(str(matched.get("name") or ""))
            except Exception:
                sha256 = None
        notes_zh, notes_en = _split_release_notes(str(rel.get("body") or ""))
        return {
            "version": version,
            "tag": tag or f"v{version}",
            "publishedAt": rel.get("published_at") or "",
            "releaseUrl": rel.get("html_url") or "",
            "notesZh": notes_zh,
            "notesEn": notes_en,
            "asset": {
                "file": str(matched.get("name") or ""),
                "url": str(matched.get("browser_download_url") or ""),
                "size": int(matched.get("size") or 0),
                "sha256": sha256,
            },
        }

    def _extract_manifest_release(self, data: dict[str, Any], target_key: str) -> dict[str, Any]:
        version = str(data.get("version") or "").strip().lstrip("vV")
        tag = str(data.get("tag") or f"v{version}").strip()
        assets = data.get("assets")
        if not isinstance(assets, dict) or target_key not in assets or not isinstance(assets[target_key], dict):
            raise ValueError(f"当前发布清单中未找到适配安装包 ({target_key})。")
        entry = assets[target_key]
        url = str(entry.get("url") or "").strip()
        file_name = str(entry.get("file") or Path(urlparse(url).path).name).strip()
        if not url or not file_name:
            raise ValueError(f"安装包下载地址配置不完整 ({target_key})。")
        manifest_sha = str(entry.get("sha256") or "").strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", manifest_sha):
            raise ValueError(f"更新清单缺少有效的安装包 SHA-256 校验值 ({target_key})，已拒绝更新。")
        return {
            "version": version,
            "tag": tag,
            "publishedAt": str(data.get("publishedAt") or ""),
            "releaseUrl": str(data.get("releaseUrl") or ""),
            "notesZh": str(data.get("notesZh") or ""),
            "notesEn": str(data.get("notesEn") or ""),
            "asset": {
                "file": file_name,
                "url": url,
                "size": int(entry.get("size") or 0),
                "sha256": manifest_sha,
            },
        }

    def _safe_installer_dest(self, version: str, file_name: str) -> Path:
        safe_ver = re.sub(r"[^0-9A-Za-z._-]", "_", version.strip()) or "latest"
        safe_name = Path(file_name).name
        if not safe_name or safe_name in (".", ".."):
            raise ValueError("无效的安装包文件名。")
        dest_dir = (self.updates_dir / safe_ver).resolve()
        if dest_dir.parent != self.updates_dir:
            raise ValueError("非法的更新目录路径。")
        return dest_dir / safe_name

    async def check_for_updates(
        self,
        *,
        current_version: str,
        target_key: str,
        network_mode: str = "system",
        source: str = "manual",
    ) -> dict[str, Any]:
        mode = "direct" if network_mode == "direct" else "system"
        if not (DEFAULT_MANIFEST_URL or (os.environ.get("DSCRAWLER_UPDATE_MANIFEST_URL") or "").strip()):
            self._state.update(
                {
                    "status": "error",
                    "source": source,
                    "currentVersion": current_version,
                    "targetKey": target_key,
                    "networkMode": mode,
                    "error": "软件更新未配置（此构建已停用自动更新）。",
                    "errorDetail": None,
                    "retryAttempt": 0,
                    "retryTotal": 0,
                }
            )
            return self.snapshot()
        async with self._lock:
            if self._download_task is not None and not self._download_task.done():
                self._state["networkMode"] = mode
                return self.snapshot()
            self._state.update(
                {
                    "status": "checking",
                    "source": source,
                    "currentVersion": current_version,
                    "targetKey": target_key,
                    "networkMode": mode,
                    "error": None,
                    "errorDetail": None,
                    "retryAttempt": 0,
                    "retryTotal": 0,
                }
            )

        checked_at = datetime.now(timezone.utc).isoformat()
        try:
            async with await asyncio.to_thread(self._build_client, mode) as client:
                release_info = await self._fetch_manifest(client, target_key)
        except Exception as exc:
            is_network_err = isinstance(exc, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError))
            if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code >= 500:
                is_network_err = True
            message = GITHUB_UNREACHABLE_ERROR if is_network_err else f"检查更新失败：{sanitize_error_message(exc)}"
            async with self._lock:
                self._state.update(
                    {
                        "status": "error",
                        "checkedAt": checked_at,
                        "error": message,
                        "errorDetail": sanitize_error_message(exc),
                    }
                )
                return self.snapshot()

        remote_ver = release_info["version"]
        async with self._lock:
            self._state["checkedAt"] = checked_at
            self._state["latest"] = release_info
            if not is_newer_version(remote_ver, current_version):
                self._state.update(
                    {
                        "status": "up_to_date",
                        "percent": 0,
                        "downloadedBytes": 0,
                        "totalBytes": 0,
                        "speedBytesPerSec": 0,
                        "installerPath": None,
                    }
                )
                return self.snapshot()

            dest = await asyncio.to_thread(self._safe_installer_dest, remote_ver, release_info["asset"]["file"])
            expected_sha = release_info["asset"].get("sha256")
            if not expected_sha:
                raise ValueError("更新清单缺少安装包 SHA-256 校验值，已拒绝更新。")
            if await asyncio.to_thread(dest.is_file):
                matches = (await asyncio.to_thread(_sha256_file, dest)) == expected_sha
                if matches:
                    size = (await asyncio.to_thread(dest.stat)).st_size
                    self._state.update(
                        {
                            "status": "ready",
                            "percent": 100,
                            "downloadedBytes": size,
                            "totalBytes": size,
                            "speedBytesPerSec": 0,
                            "installerPath": str(dest),
                        }
                    )
                    return self.snapshot()
                await asyncio.to_thread(dest.unlink, missing_ok=True)

            self._state.update(
                {
                    "status": "available",
                    "percent": 0,
                    "downloadedBytes": 0,
                    "totalBytes": int(release_info["asset"].get("size") or 0),
                    "speedBytesPerSec": 0,
                    "installerPath": None,
                }
            )
            return self.snapshot()

    async def start_download(self, *, network_mode: str | None = None) -> dict[str, Any]:
        async with self._lock:
            if network_mode in ("system", "direct"):
                self._state["networkMode"] = network_mode
            latest = self._state.get("latest")
            if not isinstance(latest, dict):
                raise ValueError("尚未检测到可下载的新版本，请先检查更新。")
            if self._download_task is not None and not self._download_task.done():
                return self.snapshot()
            asset = latest["asset"]
            url = str(asset.get("url") or "")
            expected_sha = str(asset.get("sha256") or "").strip().lower()
            if not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
                raise ValueError("更新清单缺少安装包 SHA-256 校验值，已拒绝下载。")
            override = (os.environ.get("DSCRAWLER_UPDATE_MANIFEST_URL") or "").strip() or None
            if not is_allowed_download_url(url, override):
                raise ValueError("拦截到非官方受信任域名，已拒绝下载安装包。")
            dest = await asyncio.to_thread(self._safe_installer_dest, latest["version"], asset["file"])
            if self._state.get("status") == "ready" and await asyncio.to_thread(dest.is_file):
                return self.snapshot()

            self._cancel_requested = False
            self._state.update(
                {
                    "status": "downloading",
                    "percent": 0,
                    "downloadedBytes": 0,
                    "totalBytes": int(asset.get("size") or 0),
                    "speedBytesPerSec": 0,
                    "retryAttempt": 0,
                    "retryTotal": len(DOWNLOAD_RETRY_DELAYS),
                    "installerPath": None,
                    "error": None,
                    "errorDetail": None,
                }
            )
            mode = str(self._state.get("networkMode") or "system")
            self._download_task = asyncio.create_task(self._download_worker(latest, dest, mode))
            return self.snapshot()

    async def _download_worker(self, latest: dict[str, Any], dest: Path, network_mode: str) -> None:
        asset = latest["asset"]
        url = str(asset["url"])
        expected_sha = str(asset.get("sha256") or "").strip().lower()
        expected_size = int(asset.get("size") or 0)
        if not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
            raise ValueError("安装包缺少 SHA-256 校验值，已拒绝下载。")
        part_path = Path(f"{dest}.part")

        try:
            for attempt in range(len(DOWNLOAD_RETRY_DELAYS) + 1):
                if self._cancel_requested:
                    return
                async with self._lock:
                    self._state["retryAttempt"] = attempt
                try:
                    await self._download_file_op(dest.parent.mkdir, parents=True, exist_ok=True)
                    try:
                        existing_bytes = (await self._download_file_op(part_path.stat)).st_size
                    except FileNotFoundError:
                        existing_bytes = 0
                    req_headers = {"Range": f"bytes={existing_bytes}-"} if existing_bytes > 0 else {}
                    async with await asyncio.to_thread(self._build_client, network_mode, download=True) as client:
                        async with client.stream("GET", url, headers=req_headers) as resp:
                            if resp.status_code == 416:
                                await self._download_file_op(part_path.unlink, missing_ok=True)
                                existing_bytes = 0
                                resp.raise_for_status()
                            resp.raise_for_status()
                            append_mode = resp.status_code == 206 and existing_bytes > 0
                            if not append_mode:
                                existing_bytes = 0
                            content_len = int(resp.headers.get("content-length") or 0)
                            total_bytes = (existing_bytes + content_len) if content_len > 0 else expected_size
                            downloaded = existing_bytes
                            async with self._lock:
                                self._state["totalBytes"] = total_bytes
                                self._state["downloadedBytes"] = downloaded
                                if total_bytes > 0:
                                    self._state["percent"] = min(99, int((downloaded * 100) / total_bytes))

                            last_sample_at = time.monotonic()
                            last_sample_bytes = downloaded
                            file_mode = "ab" if append_mode else "wb"
                            fp = await self._download_file_op(part_path.open, file_mode)
                            try:
                                async for chunk in resp.aiter_bytes(chunk_size=131072):
                                    if self._cancel_requested:
                                        return
                                    if not chunk:
                                        continue
                                    await self._download_file_op(fp.write, chunk)
                                    downloaded += len(chunk)
                                    now = time.monotonic()
                                    elapsed = now - last_sample_at
                                    if elapsed >= 0.25 or (total_bytes > 0 and downloaded >= total_bytes):
                                        speed = int((downloaded - last_sample_bytes) / max(elapsed, 0.05))
                                        last_sample_at = now
                                        last_sample_bytes = downloaded
                                        pct = min(99, int((downloaded * 100) / total_bytes)) if total_bytes > 0 else min(95, self._state["percent"] + 1)
                                        async with self._lock:
                                            self._state["downloadedBytes"] = downloaded
                                            self._state["totalBytes"] = max(total_bytes, downloaded)
                                            self._state["speedBytesPerSec"] = max(0, speed)
                                            self._state["percent"] = pct
                            finally:
                                await self._download_file_op(fp.close)

                    if self._cancel_requested:
                        return

                    async with self._lock:
                        self._state["status"] = "verifying"
                        self._state["speedBytesPerSec"] = 0
                        self._state["percent"] = 100

                    actual_sha = await self._download_file_op(_sha256_file, part_path)
                    if actual_sha != expected_sha:
                        await self._download_file_op(part_path.unlink, missing_ok=True)
                        raise ValueError("Checksum mismatch: 安装包 SHA-256 校验未通过，已自动删除损坏文件。")

                    await self._download_file_op(part_path.replace, dest)
                    final_size = downloaded
                    async with self._lock:
                        self._state.update(
                            {
                                "status": "ready",
                                "percent": 100,
                                "downloadedBytes": final_size,
                                "totalBytes": final_size,
                                "speedBytesPerSec": 0,
                                "retryAttempt": 0,
                                "installerPath": str(dest),
                                "error": None,
                                "errorDetail": None,
                            }
                        )
                    return
                except Exception as exc:
                    if self._cancel_requested:
                        return
                    if attempt < len(DOWNLOAD_RETRY_DELAYS) and _is_retryable_exception(exc):
                        await asyncio.sleep(DOWNLOAD_RETRY_DELAYS[attempt])
                        continue
                    is_net = isinstance(exc, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError))
                    err_msg = GITHUB_UNREACHABLE_ERROR if is_net else f"下载安装包失败：{sanitize_error_message(exc)}"
                    async with self._lock:
                        self._state.update(
                            {
                                "status": "error",
                                "speedBytesPerSec": 0,
                                "error": err_msg,
                                "errorDetail": sanitize_error_message(exc),
                            }
                        )
                    return
        except asyncio.CancelledError:
            await self._download_file_op(part_path.unlink, missing_ok=True)
            raise

    async def cancel_download(self) -> dict[str, Any]:
        task = self._download_task
        if task is None or task.done():
            return self.snapshot()
        async with self._download_file_lock:
            if task.done():
                return self.snapshot()
            if not self._cancel_requested:
                self._cancel_requested = True
                task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        async with self._lock:
            if task is not self._download_task:
                return self.snapshot()
            latest = self._state.get("latest")
            if isinstance(latest, dict):
                try:
                    dest = await asyncio.to_thread(self._safe_installer_dest, latest["version"], latest["asset"]["file"])
                    await asyncio.to_thread(Path(f"{dest}.part").unlink, missing_ok=True)
                except Exception:
                    pass
                self._state.update(
                    {
                        "status": "available",
                        "percent": 0,
                        "downloadedBytes": 0,
                        "totalBytes": int(latest["asset"].get("size") or 0),
                        "speedBytesPerSec": 0,
                        "retryAttempt": 0,
                        "installerPath": None,
                        "error": None,
                        "errorDetail": None,
                    }
                )
            else:
                self._state["status"] = "idle"
            return self.snapshot()

    def cleanup_old_updates(self, current_version: str) -> dict[str, Any]:
        removed = 0
        if not self.updates_dir.is_dir():
            return {"removed": 0}
        for child in self.updates_dir.iterdir():
            if not child.is_dir():
                continue
            try:
                if not is_newer_version(child.name, current_version):
                    shutil.rmtree(child, ignore_errors=True)
                    removed += 1
            except Exception:
                continue
        return {"removed": removed}
