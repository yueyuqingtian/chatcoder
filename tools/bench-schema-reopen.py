"""plan-20261216-native-qa：历史 WAL 快照升级副本，轮流使用真实 Rust HTTP 与本地 Python ASGI。
只接受待测程序而不接受数据库路径。原件从夹具生成；各次写入均限新建的目标副本。
"""
import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
NAME = "upgraded.db"
PREFIX = "chatcoder-synthetic-schema-"
URL = "sqlite+aiosqlite:///./" + NAME
READ = "/api/sessions/1"
FIRST = "新版写入 · 合成"
SECOND = "旧版写回 · 合成"


def verify_root():
    root = Path.cwd().resolve()
    assert root.name.startswith(PREFIX) and root == Path(os.environ["TEMP"]).resolve()
    assert root / "profile" == Path(os.environ["HOME"]).resolve()
    db = root / NAME
    assert db.is_file() and db.resolve() == db and not db.is_symlink()
    assert os.environ["DATABASE_URL"] == URL
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("SELECT note FROM fixture_notes WHERE id=80").fetchone() == ("extra value",)
    return db


async def old_process():
    db = verify_root()
    import httpx
    from app.main import app
    from app.persistence.database import engine, io_engine
    assert Path(engine.url.database).resolve() == db == Path(io_engine.url.database).resolve()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://127.0.0.1", trust_env=False) as client:
        first = await client.get(READ)
        assert first.status_code == 200 and first.json()["title"] == FIRST
        assert first.json()["pinned"] is True
        result = await client.patch(READ, json={"title": SECOND, "pinned": False})
        assert result.status_code == 200 and result.json()["title"] == SECOND
        assert result.json()["pinned"] is False
        last = await client.get(READ)
        assert last.json()["title"] == SECOND
    await engine.dispose()
    if io_engine is not engine:
        await io_engine.dispose()


def request(client, method, path, body=None, status=200):
    data = json.dumps(body, ensure_ascii=True) if body else None
    client.request(method, path, data, {"Content-Type": "application/json"})
    response = client.getresponse()
    value = json.loads(response.read())
    assert response.status == status, (method, path, response.status)
    assert float(response.getheader("X-Process-Time-Ms")) >= 0
    return value


def native(exe, tmp, env, before, after=None):
    args = [exe, "--writable"] if after else [exe]
    with subprocess.Popen(args, cwd=tmp, env=env, stdout=subprocess.PIPE,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                          stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        with ThreadPoolExecutor(max_workers=1) as pool:
            try:
                hello = json.loads(pool.submit(proc.stdout.readline).result(timeout=20))
                assert hello["engine"] == "rust" and hello["pid"] == proc.pid
                assert hello["writable"] == bool(after) and 0 < hello["port"] < 65536
                with closing(HTTPConnection("127.0.0.1", hello["port"], timeout=12)) as client:
                    health = request(client, "GET", "/api/health")
                    assert Path(health["database"]["path"]).resolve() == tmp / NAME
                    assert request(client, "GET", READ)["title"] == before
                    if after:
                        changed = request(client, "PATCH", READ, {"title": after, "pinned": True})
                        assert changed["title"] == after and changed["pinned"] is True
                    else:
                        request(client, "PATCH", READ, {"title": "不应写入"}, status=403)
                    for _ in range(20):
                        row = request(client, "GET", READ)
                        assert row["title"] == (after or before)
                        assert row["pinned"] == bool(after)
                    stats = request(client, "GET", "/api/diagnostics/performance")
                    route = "GET /api/sessions/{session_id}"
                    assert route in stats["warm_order"] and READ not in json.dumps(stats)
                    entry = next(v for v in stats["http"] if v["route"] == route)
                    assert entry["warm_count"] == 20 and entry["direct_ok"] == 21
                    assert entry["warm_rankable"] and entry["warm_p95_ms"] >= entry["warm_p50_ms"]
                    assert entry["bytes_known"] and entry["bytes"] > 0
                    return entry["warm_p95_ms"]
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=12)


def verify_copy(db, title, pinned):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert c.execute("PRAGMA foreign_key_check").fetchall() == []
        assert c.execute("SELECT title,pinned FROM sessions WHERE id=1").fetchone() == (title, pinned)
        assert [r[0] for r in c.execute("SELECT permission_mode FROM sessions ORDER BY id")] == [
            "default", "accept_edits", "plan", "readonly"]
        assert c.execute("SELECT count(*) FROM messages").fetchone() == (1,)
        assert c.execute("SELECT count(*) FROM tasks").fetchone() == (1,)
        assert c.execute("SELECT note FROM fixture_notes WHERE id=80").fetchone() == ("extra value",)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    digest = sha256(exe.read_bytes()).hexdigest()
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    fixture = runpy.run_path(str(TOOLS / "bench-addon-schema.py"))
    case = next(c for c in fixture["cases"]() if c.name == "expanded-wal")
    with tempfile.TemporaryDirectory(prefix=PREFIX) as folder:
        root = Path(folder).resolve()
        fixture["assert_root"](root)
        common["source"](root, False)
        env = common["isolated_env"](root)
        db, source = root / NAME, root / "old.db"
        assert not source.exists() and not db.exists()
        env.update(CHATCODER_SQLITE=str(db), SERVER_PORT="0", DATABASE_URL=URL)
        with closing(sqlite3.connect(source)) as conn:
            conn.execute("PRAGMA foreign_keys=ON")
            assert conn.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
            conn.execute("PRAGMA wal_autocheckpoint=0")
            fixture["build"](conn, case)
            before = fixture["source_bytes"](source)
            title = fixture["WAL_TITLE"]
            assert title.encode() not in source.read_bytes()
            assert title.encode() in Path(str(source) + "-wal").read_bytes()
            plan = fixture["cli"](exe, source, "--upgrade-schema", target=db)
            assert plan["supported"] and plan["changed"]
            assert sorted(plan["added_columns"]) == sorted(fixture["SAFE"])
            verify_copy(db, title, False)
            writable_ms = native(exe, root, env, title, FIRST)
            verify_copy(db, FIRST, True)
            subprocess.run([sys.executable, "-B", "-u", str(Path(__file__).resolve()), "--legacy-fixture"],
                           cwd=root, env=env, check=True, timeout=90)
            verify_copy(db, SECOND, False)
            readonly_ms = native(exe, root, env, SECOND)
            verify_copy(db, SECOND, False)
            assert fixture["source_bytes"](source) == before
            assert fixture["cli"](exe, db, "--schema-check")["schema_status"] == "current"
    assert digest == sha256(exe.read_bytes()).hexdigest()
    print(json.dumps({"sha256": digest, "order": ["Rust write", "Python write", "Rust read-only"],
                      "integrity_checks": 4, "session_20_p95_handler_ms": [writable_ms, readonly_ms]}))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("需要开启断言")
    if sys.argv[1:] == ["--legacy-fixture"]:
        asyncio.run(old_process())
    else:
        main()
