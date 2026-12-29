"""Local addon route timings. Invoked only by the isolated addon test harness."""
import io
import json
import math
import os
from pathlib import Path
import sqlite3
import statistics
import time
import zipfile


def profile_routes(client, profile: Path, db: Path, rounds: int):
    assert profile.name in {"rust", "python"} and profile.parent.parent.name.startswith("chatcoder-synthetic-")
    assert db == profile.parent / "server" / (profile.name + ".db")
    assert Path(os.environ["CHATCODER_CHECKPOINT_ROOT"]) == profile / "projects"
    assert 1 <= rounds <= 50
    library = profile / "library"
    source = profile / "imports"
    repo = profile / "repos/01ab23cd45ef/skills"
    result = {}
    fixtures = []

    # All repeated writes have independent *targets*: no timed response feeds another
    # request. Shared blocklist and registry edits are single samples only.
    with sqlite3.connect(db) as conn:
        for n in range(rounds + 1):
            tag = f"{n:03}"
            name = "import-" + tag
            data = dict(appId=name, version="1.0.0", name="示例", description="Benchmark",
                        entry="note.txt", runtime={}, methods=[{"name": "read"}], permissions=[])
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as z:
                z.writestr("manifest.json", json.dumps(data, ensure_ascii=False))
                z.writestr("note.txt", "Synthetic app content\n" * 128)
            # Separate pre-existing item to remove, not the timed import.
            retired = library / ("retire-" + tag) / "1.0.0"
            retired.mkdir(parents=True)
            data["appId"] = retired.parent.name
            (retired / "manifest.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            (retired / "note.txt").write_text("Synthetic app content\n" * 128, encoding="utf-8")
            doc = "# Local sample\n\n" + ("示例 Markdown\n" * 240)
            local = source / ("manual-" + tag + ".md")
            local.write_text(doc, encoding="utf-8")
            (repo / ("catalog-" + tag + ".md")).write_text(doc, encoding="utf-8")
            workspace = profile / "projects" / ("retention-" + tag)
            backup = workspace / ".chatcoder/checkpoints"
            backup.mkdir(parents=True)
            for idx in range(4):
                item = backup / f"20200101_000001_001_{idx}.txt"
                item.write_text("unused", encoding="utf-8")
                os.utime(item, (1600000000, 1600000000))
            memory_root = profile / "projects" / ("memory-" + tag)
            memory_root.mkdir()
            project_id = 4000 + n
            for index, folder in [(3000+n, workspace), (project_id, memory_root)]:
                conn.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) "
                             "VALUES(?,'sample',?,0,0,0,0)", (index, str(folder)))
            conn.execute("INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) "
                         "VALUES(?,?,'idle',0,'ask',0,'none',0)", (project_id, project_id))
            conn.executemany("INSERT INTO memory_entries(session_id,kind,text,usage_count,scope,candidate) "
                             "VALUES(?,'fact',?,?,'session',0)",
                             [(project_id, "Sample note " + str(j), j) for j in range(25)])
            fixtures.append(dict(tag=tag, zip=buf.getvalue(), app=retired.parent.name, file=str(local),
                                 repo_name="catalog-" + tag, workspace=str(workspace), project=project_id))

    plugins = profile / ".chatcoder/plugins"
    remove = plugins / "local/retire-docs"
    install = source / "new-docs"
    for path in (remove, install):
        path.mkdir(parents=True)
        (path / "plugin.json").write_text(json.dumps(dict(name=path.name, defaultEnabled=False)), encoding="utf-8")
    registry = plugins / "installed_plugins.json"
    state = json.loads(registry.read_text(encoding="utf-8"))
    assert state["plugins"] == {}
    state["plugins"]["retire-docs@local"] = [
        dict(enabled=False, installPath=str(remove), managedBy="chatcoder-local-catalog")
    ]
    registry.write_text(json.dumps(state), encoding="utf-8")

    def measure(method, key, prepare, check, scope="local", repeat=True):
        samples, sizes = [], []
        for fixture in fixtures if repeat else fixtures[:1]:
            path, kwargs = prepare(fixture)
            start = time.perf_counter_ns()
            reply = client.request(method, "/api/" + path, **kwargs)
            elapsed = (time.perf_counter_ns() - start) / 1_000_000
            assert reply.status_code == 200 and check(reply.json()), (method, key, reply.status_code)
            samples.append(elapsed)
            sizes.append(len(reply.content))
        warm = samples[1:]
        result[method + " /api/" + key] = {
            "scope": scope, "first_ms": round(samples[0], 3), "n": len(warm),
            "median_ms": round(statistics.median(warm), 3) if warm else None,
            "p95_ms": round(sorted(warm)[math.ceil(.95 * len(warm)) - 1], 3) if warm else None,
            "first_bytes": sizes[0], "bytes_min": min(sizes), "bytes_max": max(sizes),
        }

    def read(route, check, scope="local", **params):
        measure("GET", route, lambda _: (route, {"params": params}), check, scope)

    read("community/identity", lambda v: v["userId"].startswith("usr_"))
    read("community/blocklist", lambda v: not v["users"] and not v["apps"])
    read("community/list", lambda v: v["source"] == "cache" and v["count"] == 2, "offline-cache")
    read("community/detail", lambda v: v["app"]["appId"] == "demo-app", "offline-cache",
         appId="demo-app", version="1.0.0")
    read("diagnostics", lambda v: v["checks"]["backend_port"]["ok"], "environment-projection")
    measure("POST", "microapps/import",
            lambda f: ("microapps/import", {"files": {"file": ("sample.zip", f["zip"], "application/zip")}}),
            lambda v: v["ok"] and not v["enabled"])
    measure("DELETE", "microapps/{appId}/{version}", lambda f: ("microapps/" + f["app"] + "/all", {}),
            lambda v: v["ok"] and v["appRemoved"])
    measure("POST", "skills/import-local", lambda f: ("skills/import-local", {"json": {"path": f["file"]}}),
            lambda v: v["count"] == 1)
    measure("POST", "skills/repos/import", lambda f: ("skills/repos/import",
            {"json": {"repo_id": "01ab23cd45ef", "skill_name": f["repo_name"]}}), lambda v: v["ok"])
    measure("POST", "memories/consolidate", lambda f: ("memories/consolidate",
            {"params": {"session_id": f["project"], "project_id": f["project"]}}),
            lambda v: v["entries"] > 25 and bool(v["path"]))
    measure("POST", "diagnostics/checkpoints/cleanup",
            lambda f: ("diagnostics/checkpoints/cleanup", {"params": {"workspace": f["workspace"]}}),
            lambda v: len(v["results"]) == 1 and v["results"][0]["deleted"] == 4, "scoped-gc")
    measure("PUT", "community/blocklist", lambda _: ("community/blocklist", {"json": {"apps": ["moon"]}}),
            lambda v: v["apps"] == ["moon"], "shared-state", False)
    measure("DELETE", "plugins/{name}", lambda _: ("plugins/retire-docs", {}),
            lambda v: v["ok"] and not remove.exists(), "catalog-only", False)
    measure("POST", "plugins/install-dir", lambda _: ("plugins/install-dir", {"json": {"path": str(install)}}),
            lambda v: v["ok"] and v["name"] == "new-docs", "catalog-only", False)
    assert len(result) == 14
    (profile / "timing.json").write_text(json.dumps(result), encoding="utf-8")
