"""Local-only inventory reads. The tool never starts, contacts or runs any app."""
import json
from pathlib import Path

import pytest

from app.orchestration.tools import microapp as facade
from app.orchestration.tools import microapp_inventory as inventory


def version(root: Path, name: str, number: str, content=None):
    folder = root / name / number
    folder.mkdir(parents=True)
    payload = content if content is not None else json.dumps({"appId": name, "version": number})
    (folder / "manifest.json").write_text(payload, encoding="utf8")
    return folder


def test_one_application_only_reads_its_best_valid_version(tmp_path, monkeypatch):
    for name in ("other", "chosen", "extra"):
        for v in ("legacy", "1.2.9", "1.2.11"):
            version(tmp_path, name, v)
    version(tmp_path, "chosen", "1.3.0", "not json")
    version(tmp_path, "chosen", "1.4.0", "[]")
    seen = []
    read = inventory._read_manifest

    def count(file):
        seen.append((file.parent.parent.name, file.parent.name))
        return read(file)

    monkeypatch.setattr(inventory, "_read_manifest", count)
    chosen = facade._find_install(tmp_path, "chosen")
    assert chosen.version == "1.2.11"
    assert seen == [("chosen", "1.4.0"), ("chosen", "1.3.0"), ("chosen", "1.2.11")]
    assert facade._pick_version_dir(tmp_path / "chosen").name == "1.4.0"
    seen.clear()
    assert facade._find_install(tmp_path, "absent") is None
    assert not seen
    apps = facade._scan_installs(tmp_path)
    assert [a.app_id for a in apps] == ["chosen", "extra", "other"]
    assert apps[0] == chosen
    assert len(seen) == 5


def test_exact_name_and_immediate_refresh_without_cached_results(tmp_path):
    version(tmp_path, "Mixed", "9.0.0")
    version(tmp_path, ".hidden", "9.0.0")
    version(tmp_path, "aa", "1.0.0")
    assert facade._find_install(tmp_path, "mixed") is None
    assert facade._find_install(tmp_path, "Mixed") is None
    assert facade._find_install(tmp_path, ".hidden") is None
    assert facade._find_install(tmp_path, "aa").version == "1.0.0"
    newer = version(tmp_path, "aa", "2.0.0")
    assert facade._find_install(tmp_path, "aa").version == "2.0.0"
    (newer / "manifest.json").write_text("{", encoding="utf8")
    assert facade._find_install(tmp_path, "aa").version == "1.0.0"


def test_unreadable_root_is_not_reported_as_an_empty_library(tmp_path, monkeypatch):
    original = inventory.os.scandir

    def denied(folder):
        if folder == tmp_path:
            raise PermissionError("synthetic permission denied")
        return original(folder)

    with monkeypatch.context() as patch:
        patch.setattr(inventory.os, "scandir", denied)
        with pytest.raises(OSError, match="库根不可读"):
            facade._find_install(tmp_path, "aa")


def test_legacy_tie_uses_enumeration_order(tmp_path, monkeypatch):
    first = version(tmp_path, "aa", "old-first")
    last = version(tmp_path, "aa", "old-last")
    original = Path.iterdir

    def order(path):
        if path == first.parent:
            return iter((last, first))
        return original(path)

    monkeypatch.setattr(Path, "iterdir", order)
    assert facade._find_install(tmp_path, "aa").version == "old-last"
    assert facade._scan_installs(tmp_path)[0].version == "old-last"


@pytest.mark.asyncio
async def test_search_projects_before_size_and_detail_reuses_snapshot(tmp_path, monkeypatch):
    from app.gateway.routers import microapps as api
    for app_id in ("other", "chosen"):
        version(tmp_path, app_id, "1.0.0")
        version(tmp_path, app_id, "1.0.1", json.dumps({
            "appId": app_id, "name": app_id.upper(), "description": "tiny canvas" if app_id == "chosen" else "",
        }))
        version(tmp_path, app_id, "1.0.2", "corrupted")
    sizes, origins = [], []
    get_size, get_origin = api._dir_size, api._read_origin

    def count_size(path):
        sizes.append((path.parent.name, path.name))
        return get_size(path)

    def count_origin(path):
        origins.append((path.parent.name, path.name))
        return get_origin(path)

    monkeypatch.setattr(api, "_dir_size", count_size)
    monkeypatch.setattr(api, "_read_origin", count_origin)
    assert api._collect(tmp_path, "not present") == [] and not sizes and not origins
    found = api._collect(tmp_path, " CANvas ")
    assert [row["appId"] for row in found] == ["chosen"]
    assert sizes == [("chosen", f"1.0.{n}") for n in range(3)]
    assert origins == [("chosen", "1.0.1")]
    sizes.clear()
    origins.clear()
    detail = await api._get_app(tmp_path, "chosen")
    assert {k: detail[k] for k in found[0]} == found[0]
    assert detail["installedVersions"] == ["1.0.0", "1.0.1", "1.0.2"]
    assert detail["sizeBytes"] == sum(v["sizeBytes"] for v in detail["versions"])
    assert sizes == origins == [("chosen", f"1.0.{n}") for n in range(3)]


def test_size_includes_nested_files_and_ignores_individually_unreadable_subtrees(tmp_path, monkeypatch):
    from app.gateway.routers import microapps as api

    for name, data in (("visible", b"ok"), ("unreadable", b"skip")):
        folder = tmp_path / name
        folder.mkdir()
        (folder / "inner").write_bytes(data)
    (tmp_path / "outer").write_bytes(b"abc")
    assert api._dir_size(tmp_path) == 9
    original = api.os.scandir

    def limited(folder):
        if Path(folder) == tmp_path / "unreadable":
            raise PermissionError("synthetic read failure")
        return original(folder)

    with monkeypatch.context() as patch:
        patch.setattr(api.os, "scandir", limited)
        assert api._dir_size(tmp_path) == 5
