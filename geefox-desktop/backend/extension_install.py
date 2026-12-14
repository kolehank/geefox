"""Maintain a persistent, unpacked extension outside macOS bundles and Linux AppImages."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory


_MARKER = ".dscrawler-managed"
_MARKER_CONTENT = b"DsCrawler browser extension\n"


def _payload_files(root: Path, directory: Path | None = None) -> set[Path]:
    files = set()
    for path in (directory or root).iterdir():
        if path.name == ".DS_Store" or path == root / _MARKER or path == root / "_metadata":
            continue  # Finder and Chrome can add bookkeeping files to an installed copy.
        if path.is_symlink():
            raise OSError(f"Unexpected symlink in extension directory: {path}")
        if path.is_dir():
            files.update(_payload_files(root, path))
        elif path.is_file():
            files.add(path.relative_to(root))
        else:
            raise OSError(f"Unexpected file in extension directory: {path}")
    return files


def _require_managed(directory: Path) -> None:
    marker = directory / _MARKER
    if directory.is_symlink() or marker.is_symlink() or not marker.is_file() or marker.read_bytes() != _MARKER_CONTENT:
        raise OSError(f"Extension destination already exists and is not managed by DsCrawler: {directory}")


def prepare_extension_folder(source: Path, destination: Path) -> Path:
    """Publish complete bundled files at the same path across app moves and upgrades."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    previous = destination.with_name(f".{destination.name}.previous")
    with destination.with_name(f".{destination.name}.lock").open("a+b") as lock:
        if os.name == "posix":
            import fcntl

            fcntl.flock(lock, fcntl.LOCK_EX)
        if previous.exists() or previous.is_symlink():
            _require_managed(previous)
            if not destination.exists() and not destination.is_symlink():
                previous.rename(destination)  # Interrupted between the two renames.
            else:
                _require_managed(destination)
                shutil.rmtree(previous)

        files = _payload_files(source)
        if Path("manifest.json") not in files:
            raise FileNotFoundError(source / "manifest.json")
        installed = destination.exists() or destination.is_symlink()
        if installed:
            _require_managed(destination)
            if files == _payload_files(destination) and all(
                (source / file).read_bytes() == (destination / file).read_bytes() for file in files
            ):
                return destination

        with TemporaryDirectory(prefix=".dscrawler-extension-", dir=destination.parent) as temp:
            staged = Path(temp) / "extension"
            staged.mkdir()
            for file in files:
                target = staged / file
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / file, target)
            (staged / _MARKER).write_bytes(_MARKER_CONTENT)
            if installed:
                destination.rename(previous)
            try:
                staged.rename(destination)
            except OSError:
                if installed:
                    previous.rename(destination)
                raise
        if installed:
            shutil.rmtree(previous)
    return destination
