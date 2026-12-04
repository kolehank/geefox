from contextlib import closing
from pathlib import Path
import sqlite3

import pytest

from backend import data_migration
from backend.store import DesktopStore
from backend.task_queue import own_task_queue


def test_migration_preserves_database_artifacts_and_browser_profiles(tmp_path: Path) -> None:
    user_data = tmp_path / "desktop"
    source = user_data / "data"
    target = tmp_path / "new folder"
    target.mkdir()
    old = DesktopStore(source)
    old.set_max_parallel_tasks(5)
    old.set_default_runtime("rt_local_edge")
    relative = Path("profiles") / "edge-profile" / "profile-test.txt"
    (source / relative).parent.mkdir(parents=True)
    (source / relative).write_text("profile data", encoding="utf-8")
    artifact = source / "artifacts" / "sample.png"
    artifact.parent.mkdir()
    artifact.write_bytes(b"screenshot")
    rule = old.list_rules()[0]
    old.create_task_run(
        run_id="queued-run", rule_id=rule["id"], rule_name=rule["name"],
        runtime_id="rt_local_edge", runtime_name="Edge", workflow_snapshot=rule["workflow"],
        queued_request={"inputs": {}, "headless": True},
    )
    with closing(sqlite3.connect(old.db_path)) as connection, connection:
        outside = str(tmp_path / "external-profile")
        connection.execute("UPDATE runtime_profiles SET user_data_dir = ? WHERE id = 'rt_local_chrome'", (outside,))

    assert data_migration.migrate(user_data, target, source) == {"dataDir": str(target)}
    assert not source.exists()
    assert (user_data / data_migration.LOCATION_FILE).read_text(encoding="utf-8") == str(target)
    moved = DesktopStore(target)
    assert moved.max_parallel_tasks() == 5
    assert moved.get_runtime()["id"] == "rt_local_edge"
    assert moved.get_runtime()["userDataDir"] == str(target / relative.parent)
    assert moved.get_runtime("rt_local_chrome")["userDataDir"] == outside
    assert moved.get_task("queued-run")["status"] == "queued"
    assert moved.get_rule(rule["id"])["workflow"] == rule["workflow"]
    assert (target / relative).read_text(encoding="utf-8") == "profile data"
    assert (target / "artifacts" / "sample.png").read_bytes() == b"screenshot"


def test_migration_rejects_nonempty_nested_and_busy_directories(tmp_path: Path) -> None:
    user_data = tmp_path / "desktop"
    source = user_data / "data"
    target = tmp_path / "target"
    target.mkdir()
    DesktopStore(source)
    unrelated = target / "unrelated"
    unrelated.write_bytes(b"keep")
    with pytest.raises(ValueError, match="空目录"):
        data_migration.migrate(user_data, target)
    assert unrelated.read_bytes() == b"keep"
    nested = source / "nested"
    nested.mkdir()
    with pytest.raises(ValueError, match="包含"):
        data_migration.migrate(user_data, nested)
    unrelated.unlink()
    with own_task_queue(source):
        with pytest.raises(RuntimeError, match="后台服务使用"):
            data_migration.migrate(user_data, target)
    assert (source / data_migration.DATABASE).is_file()
    assert not (user_data / data_migration.LOCATION_FILE).exists()
    assert not any(target.iterdir())


def test_copy_failure_keeps_the_source_and_the_empty_target(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    user_data = tmp_path / "desktop"
    source = user_data / "data"
    target = tmp_path / "target"
    target.mkdir()
    DesktopStore(source)

    def corrupt_copy(*args):
        raise OSError("copy verification failed")

    monkeypatch.setattr(data_migration, "_copy_database", corrupt_copy)
    with pytest.raises(OSError, match="copy verification failed"):
        data_migration.migrate(user_data, target)
    assert (source / data_migration.DATABASE).is_file()
    assert not (user_data / data_migration.LOCATION_FILE).exists()
    assert not any(target.iterdir())
    assert not list(tmp_path.glob(".dscrawler-migration-*"))
