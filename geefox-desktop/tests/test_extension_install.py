from pathlib import Path
from unittest.mock import patch

import pytest

from backend.extension_install import prepare_extension_folder


@pytest.fixture
def folders(tmp_path):
    source = tmp_path / "DsCrawler.app" / "Contents" / "Resources" / "extension"
    source.mkdir(parents=True)
    (source / "manifest.json").write_text('{"manifest_version":3,"version":"1.0.0","name":"DsCrawler"}')
    (source / "_locales" / "zh_CN").mkdir(parents=True)
    (source / "_locales" / "zh_CN" / "messages.json").write_text("{}")
    (source / "background.js").write_text("// original")
    return source, tmp_path / "Application Support" / "DsCrawler" / "Browser Extension"


def test_install_reuse_and_upgrade(folders):
    source, target = folders
    assert prepare_extension_folder(source, target) == target
    assert (target / "_locales/zh_CN/messages.json").read_text() == "{}"
    (target / "_metadata").mkdir()
    (target / "_metadata" / "browser-generated").touch()
    (target / ".DS_Store").touch()
    with patch("backend.extension_install.shutil.copyfile", side_effect=AssertionError("redundant copy")):
        assert prepare_extension_folder(source, target) == target

    (source / "_locales/zh_CN/messages.json").unlink()
    (source / "background.js").write_text("// revision")
    (target / "unexpected.js").touch()
    assert prepare_extension_folder(source, target) == target
    assert (target / "background.js").read_text() == "// revision"
    assert not (target / "_locales/zh_CN/messages.json").exists()
    assert not (target / "unexpected.js").exists()


def test_preserve_unmanaged_directory(folders):
    source, target = folders
    target.mkdir(parents=True)
    (target / "notes.txt").write_text("private notes")
    with pytest.raises(OSError):
        prepare_extension_folder(source, target)
    assert list(target.iterdir()) == [target / "notes.txt"]


def test_preserve_previous_installation_on_failure(folders, monkeypatch):
    source, target = folders
    prepare_extension_folder(source, target)
    (source / "background.js").write_text("// changed")
    original_rename = Path.rename

    def fail_publication(path, destination):
        if path.name == "extension" and destination == target:
            raise OSError("simulated publication failure")
        return original_rename(path, destination)

    with monkeypatch.context() as patcher:
        patcher.setattr(Path, "rename", fail_publication)
        with pytest.raises(OSError, match="publication failure"):
            prepare_extension_folder(source, target)
    assert (target / "background.js").read_text() == "// original"

    # An abrupt exit can leave the previous installation in its rollback location.
    target.rename(target.with_name(f".{target.name}.previous"))
    assert prepare_extension_folder(source, target) == target
    assert (target / "background.js").read_text() == "// changed"
