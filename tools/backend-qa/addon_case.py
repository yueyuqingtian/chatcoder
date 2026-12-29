"""Launched only by tools/bench-addon-local.py; all mutable files are synthetic."""
import datetime as dt
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import socket
import sys
import time
import zipfile

import httpx
from differential import ROOT, HERE, start

profile = Path.home()
assert ROOT.parent.name.startswith("chatcoder-synthetic-")
assert profile.parent == ROOT and profile.name in ("python", "rust")
lib = Path(os.environ["CHATCODER_MICROAPP_ROOT"])
sources = Path(os.environ["CHATCODER_ADDON_SOURCE_ROOT"])
assert lib == profile / "library" and sources == profile / "imports"
assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{profile.name}.db"
db = HERE / (profile.name + ".db")
events = []


def clean(value):
    if isinstance(value, str):
        return value.replace(str(profile), "$PROFILE").replace(profile.as_posix(), "$PROFILE")
    if isinstance(value, list):
        return [clean(v) for v in value]
    if not isinstance(value, dict):
        return value
    row = {}
    for key, item in value.items():
        if key in ("importedAt", "createdAt", "installedAt") and item:
            assert dt.datetime.fromisoformat(item).tzinfo is not None
            row[key] = "$TIME"
        elif key == "userId":
            assert re.fullmatch(r"usr_[0-9a-f]{12}", item)
            row[key] = "$UID"
        else:
            row[key] = clean(item)
    return row


def exercise(client):
    def request(method, route, code=200, **kw):
        result = client.request(method, "/api/" + route, **kw)
        assert result.status_code == code, (route, code, result.status_code, result.text[:550])
        obj = result.json()
        events.append([method, route, result.status_code, clean(obj)])
        return obj

    def upload(content, code=200):
        return request("POST", "microapps/import", code, files={"file": ("demo.zip", content, "application/zip")})

    def archive(**changes):
        manifest = dict(appId="demo-app", version="1.0.0", name="合成测试", description="QA",
                        entry="note.txt", runtime={}, methods=[{"name": "preview"}], permissions=[])
        manifest.update(changes)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as package:
            package.writestr("repo/wrapped/manifest.json", json.dumps(manifest, ensure_ascii=False))
            package.writestr("repo/wrapped/note.txt", "只读说明 / synthetic")
        return buf.getvalue()

    directory = lib / ".community"
    directory.mkdir(parents=True)
    cache = dict(schemaVersion=1, updatedAt="2026-01-01T00:00:00Z", _cachedAt=time.time()+90,
                 apps=[dict(appId=k, name=n, desc="Test data", version="1.0.0", authorId=u)
                       for k, n, u in [("demo-app", "示例", "alice"), ("night", "Moon", "bob")]])
    (directory / "cache.json").write_text(json.dumps(cache), encoding="utf-8")
    identity = request("GET", "community/identity")
    assert identity == request("GET", "community/identity")
    assert identity == json.loads((directory / "identity.json").read_text(encoding="utf-8"))
    detail = "community/detail?appId=demo-app&version=1.0.0"
    request("GET", "community/list?q=MOON")
    request("GET", "community/list?q=TeSt")
    assert request("GET", "community/list?refresh=true")["stale"]
    request("GET", "community/list?refresh=invalid", 422)
    assert not request("GET", detail)["installed"]
    request("GET", "community/detail", 404)
    request("GET", "community/detail?appId=night&version=bad", 404)
    request("GET", "community/detail?appId=absent&version=1.0.0", 404)
    block = "community/blocklist"
    request("GET", block)
    request("PUT", block, json={"users": [" alice ", "", "alice", "x"*65], "apps": ["night", "night", "BAD"]})
    assert request("GET", "community/list")["count"] == 0
    request("GET", detail, 404)
    request("PUT", block, json={"apps": [], "users": None})
    request("GET", "community/list")
    request("PUT", block, 422, json={"apps": [42], "users": "broken"})
    request("PUT", block, json={"users": []})
    assert request("GET", block) == json.loads((directory / "blocklist.json").read_text(encoding="utf-8"))

    request("POST", "microapps/import", 422)
    upload(b"", 422)
    upload(b"plain text", 422)
    upload(archive(appId="INVALID"), 422)
    upload(archive(version="bad"), 422)
    upload(archive(methods=[], entry="missing.txt"), 422)
    assert not (lib / "demo-app").exists()
    first = upload(archive())
    assert not first["enabled"]
    installed = lib / "demo-app/1.0.0"
    assert (installed / "note.txt").read_text(encoding="utf-8") == "只读说明 / synthetic"
    assert first["origin"] == json.loads((installed / ".origin.json").read_text(encoding="utf-8"))
    assert request("GET", detail)["installed"]
    request("GET", "microapps/demo-app")
    upload(archive(), 409)
    for version in ("1.10.0", "1.3.0"):
        upload(archive(version=version))
    request("DELETE", "microapps/INVALID/all", 400)
    request("DELETE", "microapps/demo-app/not-semver", 400)
    assert request("DELETE", "microapps/demo-app/1.0.0")["remainingVersions"] == ["1.3.0", "1.10.0"]
    request("DELETE", "microapps/demo-app/1.0.0", 404)
    assert request("DELETE", "microapps/demo-app/all")["appRemoved"]
    request("DELETE", "microapps/demo-app/all", 404)
    assert not (lib / "demo-app").exists()
    assert not any((lib / ".import-tmp").iterdir())

    sources.mkdir()
    (sources / "none").mkdir()
    (sources / "notes.txt").write_text("example", encoding="utf-8")
    (sources / "guide_one.md").write_text("# 说明\n\n示例\n", encoding="utf-8")
    (sources / "nested").mkdir()
    (sources / "nested/SKILL.md").write_text(
        "---\nname: '文档'\ndesc: 示例工具\ntool: read, list\nwhen: demo\nautoload: off\n---\n\n正文", encoding="utf-8"
    )
    path = "skills/import-local"
    request("POST", path, 422, json={})
    for name, code in [("absent", 404), ("notes.txt", 400), ("none", 400)]:
        request("POST", path, code, json={"path": str(sources / name)})
    request("POST", path, json={"path": str(sources / "guide_one.md"), "mode": "link"})
    request("POST", path, json={"path": str(sources), "mode": "copy"})
    request("POST", path, json={"path": str(sources / "nested")})
    with sqlite3.connect(db) as conn:
        rows = conn.execute("SELECT name,display_name,description,source,path,content,[trigger],tools,is_active,auto_load "
                            "FROM skills WHERE source='local' ORDER BY name").fetchall()
    assert len(rows) == 2 and rows[0][5] is None and rows[1][5] == "正文"
    events.append(["persisted", clean([list(r[:7])+[json.loads(r[7]) if r[7] else None]+list(r[8:]) for r in rows])])

    if os.environ.get("CHECK_ADDON_PLUGINS") == "1":
        plugin_cycle(request, client)
    if os.environ.get("CHECK_ADDON_DIAGNOSTICS") == "1":
        diagnostic_cycle(request, client)
    if os.environ.get('CHECK_ADDON_EXPORTS') == '1':
        export_cycle(request, client)
    if os.environ.get("CHECK_ADDON_MARKET") == "1":
        from addon_cache_case import verify as cache
        cache(request, client, events, clean, profile, db)
    if os.environ.get('CHECK_ADDON_SCAN') == '1':
        from addon_scan_case import verify
        verify(request, client, events, clean, profile, db)


def plugin_cycle(request, client):
    folder = sources / "safe-plugin"
    (folder / "skills/outline").mkdir(parents=True)
    (folder / "skills/outline/SKILL.md").write_text(
        "---\ndescription: 大纲\ntrigger: demo\n---\n\n# Example\n", encoding="utf-8"
    )
    manifest = dict(name="sample", displayName="文档示例", description="Offline", version="1.2.3",
                    defaultEnabled=False, marketId="sample-alias", skills="skills", tags=["docs"],
                    mcpServers={"view": {"url": "http://127.0.0.1:30180/metadata", "type": "http"}})
    (folder / "plugin.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    route = "plugins/install-dir"
    request("POST", route, 400, json={"path": str(sources / "missing")})
    request("POST", route, 400, json={"path": str(sources / "none")})
    request("POST", route, 422, json={})
    request("DELETE", "plugins/missing", 404)
    result = request("POST", route, json={"path": str(folder)})
    assert result["skills"] == result["connectorCount"] == 1
    path = Path(result["path"])
    assert path == profile / ".chatcoder/plugins/local/sample" and path.is_dir()
    installed = request("GET", "plugins/installed")
    assert len(installed) == 1 and installed[0]["enabled"] is False
    assert installed[0]["marketId"] == "sample-alias"
    assert request("GET", "market/installed")["counts"]["plugin"] == len(installed), "market-plugin-count"
    if os.environ.get("CHECK_ADDON_MARKET") == "1":
        from addon_cache_case import verify_plugin_alias
        verify_plugin_alias(request, profile)
    # 必须在第一次 PATCH 前检查，避免手动停用掩盖插件初始状态与贡献项不一致。
    for resource, expected in (("skills", "sample:outline"), ("mcp-servers", "sample:view")):
        uri = f"/api/{resource}?summary=true&source=plugin"
        reply = client.get(uri)
        assert reply.status_code == 200
        rows = [row for row in reply.json() if row["name"] == expected]
        assert len(rows) == 1, resource
        first = rows[0]
        assert first["is_active"] is False, f"plugin-first-read:{resource}"
        assert not {"content", "path", "env", "args", "command", "tools"} & first.keys()
        events.append(["GET", uri.removeprefix("/api/"), reply.status_code, {"name": expected, "is_active": False}])
    if profile.name == "rust":
        assert client.post("/api/" + route, json={"path": str(folder)}).status_code == 409
        assert client.post("/api/" + route, json={"path": str(profile)}).status_code == 403
        with sqlite3.connect(db) as conn:
            assert conn.execute("SELECT is_active FROM skills WHERE source='plugin'").fetchall() == [(0,)]
    request("PATCH", "plugins/sample/enabled", json={"enabled": False})
    with sqlite3.connect(db) as conn:
        for table, fields in [("skills", "content, [trigger], path"), ("mcp_servers", "transport, url, command")]:
            rows = conn.execute(f"SELECT name,display_name,description,is_active,meta,{fields} FROM {table} WHERE source='plugin'").fetchall()
            assert len(rows) == 1 and rows[0][3] == 0
            events.append(["sqlite", table, clean([list(r[:4]) + [json.loads(r[4])] + list(r[5:]) for r in rows])])
    request("DELETE", "plugins/sample")
    assert not path.exists() and folder.is_dir()
    request("DELETE", "plugins/sample", 404)
    assert request("GET", "plugins/installed") == []
    if os.environ.get("CHECK_ADDON_MARKET") == "1":
        from addon_cache_case import verify_uninstalled_alias
        verify_uninstalled_alias(request)
    with sqlite3.connect(db) as conn:
        for table in ("skills", "mcp_servers"):
            assert conn.execute(f"SELECT count(*) FROM {table} WHERE source='plugin'").fetchone() == (0,)
    assert not list((profile / ".chatcoder/plugins").glob(".stage-*"))


def diagnostic_cycle(request, client):
    project = profile / "projects/fixture"
    ckpts = project / ".chatcoder/checkpoints"
    ckpts.mkdir(parents=True)
    refs = []
    for i, name in enumerate(("lost", "old", "overflow", "keep")):
        file = ckpts / ("20200101_121314_123_" + name + ".txt")
        file.write_text("checkpoint " + name, encoding="utf-8")
        stamp = time.time() - (20 * 86400 if i == 1 else 3600 - 10 * i)
        os.utime(file, (stamp, stamp))
        if i:
            refs.append({"ckpt": str(file), "path": name})
    refs.append({"path": "new"})
    with sqlite3.connect(db) as conn:
        conn.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(901,'qa',?,0,0,0,0)", (str(project),))
        conn.execute("INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) VALUES(901,901,'idle',0,'ask',0,'none',0)")
        conn.execute("INSERT INTO turns(id,session_id,status,token_usage) VALUES(901,901,'completed',0)")
        conn.execute("INSERT INTO turn_snapshots(id,session_id,turn_id,rolled_back,file_list) VALUES(901,901,901,0,?)", (json.dumps(refs),))

    def diagnostic():
        reply = client.get("/api/diagnostics")
        assert reply.status_code == 200, reply.text[:420]
        data = reply.json()
        assert Path(data["database"]["path"]) == db
        # The two SQLite drivers genuinely use different lock timeouts.
        assert data["database"]["busy_timeout_ms"] == (1200 if profile.name == "rust" else 10000)
        assert data["database"]["kind"] == "sqlite" and data["database"]["wal"]
        checks = data["checks"]
        assert checks["backend_port"] == {"ok": True, "detail": f"127.0.0.1:{client.base_url.port} 端口可连接"}
        assert checks["workspace_writable"]["ok"]
        assert checks["git"]["detail"].startswith("git version")
        assert data["ok"]
        # Compare OS family only (Rust reports architecture; Python reports release).
        fields = {name: row["ok"] for name, row in checks.items()}
        events.append(["diagnostic projection", fields, checks["platform"]["detail"].split()[0],
                       checks["git"], clean(data["checkpoints"])])
        return data["checkpoints"]

    assert diagnostic()[0]["orphan_count"] == 1
    route = "diagnostics/checkpoints/cleanup"
    with sqlite3.connect(db) as conn:
        conn.execute("UPDATE turn_snapshots SET file_list='invalid' WHERE id=901")
    request("POST", route, 503)
    assert len(list(ckpts.glob("*.txt"))) == 4
    with sqlite3.connect(db) as conn:
        conn.execute("UPDATE turn_snapshots SET file_list=? WHERE id=901", (json.dumps(refs),))
    if profile.name == "rust":
        assert client.post("/api/" + route, params={"workspace": str(profile)}).status_code == 403
    result = request("POST", route)
    assert result["results"][0] == dict(workspace=str(project), deleted=3, orphans=1, expired=1, overflow=1, kept=1)
    assert sorted(p.name for p in ckpts.iterdir()) == ["20200101_121314_123_keep.txt"]
    with sqlite3.connect(db) as conn:
        remaining = json.loads(conn.execute("SELECT file_list FROM turn_snapshots WHERE id=901").fetchone()[0])
    assert remaining == refs[2:]
    events.append(["snapshots", clean(remaining)])
    assert request("POST", route, params={"workspace": str(project)})["results"][0]["deleted"] == 0
    assert diagnostic()[0]["file_count"] == 1
    assert not list((project / ".chatcoder").glob(".gc-*"))


def export_cycle(request, client):
    repo = profile / "repos" / "01ab23cd45ef"
    (repo / "skills/tree").mkdir(parents=True)
    raw = "---\nname: 标注\ndescription: 摘要\ntrigger: qa\n---\n\n说明文字\n"
    (repo / "skills/guide.md").write_text(raw, encoding="utf-8")
    (repo / "skills/tree/SKILL.md").write_text("第一行\n第二行", encoding="utf-8")
    (repo / "skills/empty.md").write_text("   \n", encoding="utf-8")
    plain = profile / "repos" / "f0e1d2c3b4a5"
    plain.mkdir()
    (plain / "simple.md").write_text("# Example\nBody\n", encoding="utf-8")
    path = "skills/repos/import"
    request("POST", path, 422, json={})
    request("POST", path, 422, json={"repo_id": 42, "skill_name": False})
    request("POST", path, 404, json={"repo_id": "bbbbbbbbbbbb", "skill_name": "x"})
    for name, code in [("missing", 404), ("empty", 404), ("guide", 200), ("guide", 400), ("tree", 200)]:
        request("POST", path, code, json={"repo_id": repo.name, "skill_name": name})
    request("POST", path, json={"repo_id": plain.name, "skill_name": "simple"})
    with sqlite3.connect(db) as conn:
        rows = conn.execute("SELECT name,display_name,description,source,path,content,[trigger],tools,is_active,auto_load "
                            "FROM skills WHERE source='repo' ORDER BY name").fetchall()
        assert len(rows) == 3 and rows[0][5] == "说明文字"
        events.append(["repo skills", [list(row) for row in rows]])
    project = profile / "projects/memory_project"
    project.mkdir(parents=True)
    with sqlite3.connect(db) as conn:
        conn.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(951,'qa',?,0,0,0,0)", (str(project),))
        conn.execute("INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) VALUES(951,951,'idle',0,'ask',0,'none',0)")
    path = "memories/consolidate"
    request("POST", path, 422)
    request("POST", path, 422, params={"session_id": "abc", "project_id": "not-an-id"})
    pair = {"session_id": 951, "project_id": 951}
    assert request("POST", path, params=pair) == {"ok": True, "path": "", "entries": 0}
    with sqlite3.connect(db) as conn:
        conn.executemany("INSERT INTO memory_entries(session_id,kind,text,usage_count,scope,candidate) VALUES(951,?,?,?,?,?)", [
            ("fact", "观察一", 10, "session", 0),
            ("convention", "约定", 9, "project", 0),
            ("fact", "观察二", 8, "session", 0),
            ("decision", "记录\n多行", 7, "global", 0),
            ("pitfall", "待确认", 99, "global", 1),
        ])
    assert request("POST", path, params={"session_id": 951, "project_id": 999})["path"] == ""
    for _ in range(2):
        report = request("POST", path, params=pair)
        assert Path(report["path"]) == project / ".chatcoder/memory/MEMORY.md"
        file = Path(report["path"]).read_text(encoding="utf-8")
        assert len(file.splitlines()) == report["entries"] and "待确认" not in file
        assert file.index("观察一") < file.index("观察二") < file.index("约定")
        events.append(["memory file", file])
    assert not list((project / ".chatcoder/memory").glob(".memory-*.tmp"))
    if profile.name == "rust" and os.environ.get("CHECK_ADDON_DIAGNOSTICS") == "1":
        reply = client.post("/api/" + path, params={"session_id": 951, "project_id": 901})
        assert reply.status_code == 403


def serve():
    import uvicorn
    from app.core.config import settings
    from app.main import app

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        # The old route uses settings.server_port for its own loopback check.
        settings.server_port = listener.getsockname()[1]
        print(json.dumps({"event": "ready", "port": settings.server_port, "pid": os.getpid()}), flush=True)
        uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=settings.server_port, lifespan="off",
                                      log_level="error", access_log=False)).run(sockets=[listener])


def main():
    side, exe = sys.argv[1:]
    assert side == profile.name and not db.exists()
    with start("fresh", {}, [exe, "--init-empty"], db):
        pass
    cmd = [sys.executable, "-B", "-u", __file__, "serve"] if side == "python" else [exe, "--writable"]
    from contextlib import nullcontext
    fixture = nullcontext
    if os.environ.get("CHECK_ADDON_PROVIDER") == "1":
        from addon_provider_case import fixture, verify as check_provider
    with fixture() as models, start(side, {}, cmd, db) as url:
        with httpx.Client(base_url=url, trust_env=False, timeout=12) as client:
            exercise(client)
            if models is not None:
                check_provider(models, client, events, db, profile)
            if side == "rust" and os.environ.get("CHECK_ADDON_STRESS") == "1":
                from addon_gc_stress import verify
                verify(client, profile, db)
    rounds = int(os.environ.get("ADDON_TIMING_ROUNDS", "0"))
    if rounds:
        from addon_timing import profile_routes
        with start(side, {}, cmd, db) as url:
            with httpx.Client(base_url=url, trust_env=False, timeout=25) as client:
                profile_routes(client, profile, db, rounds)
    if side == "rust":
        with start("readonly", {}, [exe], db) as url:
            with httpx.Client(base_url=url, trust_env=False) as client:
                assert client.get("/api/community/identity").status_code == 200
                assert client.put("/api/community/blocklist", json={"users": ["x"]}).status_code == 403
                assert client.delete("/api/microapps/demo-app/all").status_code == 403
                assert client.post("/api/microapps/import").status_code == 403
                assert client.post("/api/skills/import-local", json={"path": str(sources)}).status_code == 403
    (profile / "results.json").write_text(json.dumps(events, ensure_ascii=False), encoding="utf-8")
    print(side, len(events), "verified")


if __name__ == "__main__":
    if sys.argv[1] == "serve":
        from app.services import community_service

        async def offline(*_):
            raise community_service.CommunityNetworkError("offline fixture")

        # Never contact GitHub; the Python reference falls back to its synthetic local index.
        community_service._fetch_raw = community_service._fetch_api = offline
        if os.environ.get("CHECK_ADDON_SCAN") == "1":
            from app.services import mcp_scan
            mcp_scan._candidate_paths = lambda: [profile / "selected" / f for f in ("first.json", "second.json")]
        if os.environ.get("CHECK_ADDON_MARKET") == "1":
            from addon_cache_case import offline_reference
            offline_reference(profile)
        serve()
    else:
        main()
