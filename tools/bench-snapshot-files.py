"""只读快照响应的兼容性回归。只接受本地待验后端程序，不接受数据库或工作区路径。"""
import argparse
import asyncio
import ast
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
PREFIX = "chatcoder-synthetic-snapshots-"
NAME = "qa_bench.db"
HIDDEN = "fixture-internal-storage"
CASES = {
    1: ["legacy.md", "legacy.md"],
    2: [{"path": "目录/摘要.txt", "ckpt": HIDDEN}],
    3: ["先前.md", {"path": "src/main.py", "ckpt": HIDDEN}, "先前.md"],
    4: None,
    5: [],
    6: [{"ckpt": HIDDEN}, None, {"path": ""}, {"path": 0}, {"path": "later.js"}],
}
EXPECTED = {
    1: ["legacy.md", "legacy.md"], 2: ["目录/摘要.txt"], 3: ["先前.md", "src/main.py", "先前.md"],
    4: None, 5: [], 6: ["later.js"],
}
ROUTES = [*(f"/api/turns/{k}/snapshot" for k in CASES),
          "/api/turns/sessions/1/snapshots", "/api/turns/sessions/2/snapshots",
          "/api/turns/999/snapshot", "/api/turns/sessions/999/snapshots"]


def assert_contract(rows, *, reference=False):
    assert len(rows) == len(ROUTES)
    for index, (code, body) in enumerate(rows):
        if index == 8:
            assert code == 404
            continue
        assert code == 200, (index, code)
        if index < 6:
            items, ids = [body], [index + 1]
        else:
            items = body
            ids = {6: [6, 5, 4, 3, 2, 1], 7: [], 9: []}[index]
        assert [row["turn_id"] for row in items] == ids
        for row in items:
            tid = row["turn_id"]
            assert row["id"] == tid and row["session_id"] == 1
            assert row["new_files"] == [f"new-{tid}.txt"]
            assert row["rolled_back"] is (tid == 3)
            assert row["file_list"] == (CASES if reference else EXPECTED)[tid], tid
    if not reference:
        assert HIDDEN not in json.dumps(rows)


def digest(rows):
    return sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()


def stored_rows(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        return conn.execute("SELECT * FROM turn_snapshots ORDER BY id").fetchall()


async def python_routes(legacy):
    root = Path.cwd().resolve()
    assert root.name == "server" and root.parent.name.startswith(PREFIX)
    assert root.parent == Path(os.environ["TEMP"]).resolve()
    assert root.parent / "profile" == Path(os.environ["HOME"]).resolve()
    assert not (root / ".env").exists()
    sys.path.insert(0, str(root))
    import httpx
    from sqlalchemy import event
    from app.main import app
    from app.persistence import database as db
    from app.persistence.models.message import Session
    from app.persistence.models.rollback import TurnSnapshot

    path = root / NAME
    assert Path(db.engine.url.database).resolve() == path == Path(db.io_engine.url.database).resolve()
    assert path.exists() is legacy
    if not legacy:
        await db.init_db()

        def seed(conn):
            conn.add_all([Session(id=i, title=f"case {i}") for i in (1, 2)])
            conn.flush()
            for tid, files in CASES.items():
                conn.add(TurnSnapshot(id=tid, session_id=1, turn_id=tid, git_head="synthetic",
                                     file_list=files, new_files=[f"new-{tid}.txt"], rolled_back=tid == 3,
                                     created_at="2026-01-01 00:00:00"))
            conn.commit()

        await db.run_write_locked(seed)
    before = stored_rows(path)
    assert len(before) == 6
    seen = []
    for engine in (db.engine, db.io_engine):
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: seen.append(a[2]))
    rows = []
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
                                 base_url="http://127.0.0.1", trust_env=False) as client:
        for endpoint in ROUTES:
            resp = await client.get(endpoint)
            rows.append([resp.status_code, None if resp.status_code == 500 else resp.json()])
    assert seen and all(q.lstrip().upper().startswith("SELECT") for q in seen)
    assert db.engine.pool.checkedout() == 0
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert before == stored_rows(path)
    if legacy:
        assert [r[0] for r in rows] == [200, 500, 500, 200, 200, 500, 500, 200, 404, 200]
    else:
        assert_contract(rows)
    return rows


def python_trial(tmp, env, legacy):
    server = tmp / "server"
    if legacy:
        # 只在临时副本中恢复旧的出参模型，其他处理器与生产源码一致。
        schema = server / "app/gateway/schemas.py"
        source = schema.read_text(encoding="utf-8-sig")
        node = next(n for n in ast.parse(source).body if isinstance(n, ast.ClassDef)
                    and n.name == "TurnSnapshotOut")
        old = """class TurnSnapshotOut(BaseModel):
    id: int
    session_id: int
    turn_id: int
    user_message_id: int | None = None
    git_head: str | None = None
    file_list: list[str] | None = None
    new_files: list[str] | None = None
    rolled_back: bool = False
    created_at: str | None = None"""
        new = "\n".join(source.splitlines()[node.lineno - 1:node.end_lineno])
        assert source.count(new) == 1 and "_public_files" in new
        assert old.splitlines()[1:] == [line for line in new.splitlines() if ": " in line and
                                        line.startswith("    ") and not line.startswith("        ")
                                        and not line.lstrip().startswith("def ")]
        schema.write_text(source.replace(new, old), encoding="utf8")
    cmd = [sys.executable, "-I", "-B", "-X", "utf8", "-u", str(Path(__file__).resolve()),
           "_legacy" if legacy else "_candidate"]
    proc = subprocess.run(cmd, cwd=server, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=120)
    if proc.returncode:
        print(proc.stderr.decode("utf-8", "replace").replace(str(tmp), "<synthetic>")[-1500:], file=sys.stderr)
        raise RuntimeError("只读 HTTP 检查失败")
    answers = [s for s in proc.stdout.decode("utf-8").splitlines() if s.startswith("CHECK=")]
    assert len(answers) == 1
    return json.loads(answers[0].split("=", 1)[1])


def native_trial(exe, tmp, env, reference):
    path = tmp / NAME
    before = stored_rows(path)
    settings = dict(env, CHATCODER_SQLITE=str(path), SERVER_PORT="0",
                    CHATCODER_USER_CONFIG=str(tmp / "fixture.json"))
    rows = []
    with subprocess.Popen([exe], cwd=tmp, env=settings, stdout=subprocess.PIPE,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                          stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        with ThreadPoolExecutor(max_workers=1) as pool:
            try:
                hello = json.loads(pool.submit(proc.stdout.readline).result(timeout=30))
                assert hello["engine"] == "rust" and hello["pid"] == proc.pid
                assert not hello["writable"] and 0 < hello["port"] < 65536
                with closing(HTTPConnection("127.0.0.1", hello["port"], timeout=12)) as client:
                    client.request("GET", "/api/health")
                    resp = client.getresponse()
                    health = json.loads(resp.read())
                    assert resp.status == 200 and Path(health["database"]["path"]).resolve() == path
                    for endpoint in ROUTES:
                        client.request("GET", endpoint)
                        resp = client.getresponse()
                        rows.append([resp.status, json.loads(resp.read())])
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=12)
    assert stored_rows(path) == before
    assert_contract(rows, reference=reference)
    return rows


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    if sys.argv[1:] in (["_candidate"], ["_legacy"]):
        print("CHECK=" + json.dumps(asyncio.run(python_routes(sys.argv[1] == "_legacy"))))
        return
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path)
    parser.add_argument("--reference", type=Path, help="可选：重放本地历史冻结构建 111")
    args = parser.parse_args()
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix=PREFIX) as directory:
        tmp = Path(directory).resolve()
        common["source"](tmp, False)
        env = common["isolated_env"](tmp)
        for name in ("profile", "roaming", "local", "uploads", "workspace"):
            (tmp / name).mkdir()
        new = python_trial(tmp, env, False)
        old = python_trial(tmp, env, True)
        for prior, row in zip(old, new):
            if prior[0] != 500:
                assert prior == row
        report = {"cases": len(new), "python": digest(new), "legacy_500": sum(r[0] == 500 for r in old)}
        parent = tmp / "server" / NAME
        target = tmp / NAME
        with closing(sqlite3.connect(parent.as_uri() + "?mode=ro", uri=True)) as src:
            with closing(sqlite3.connect(target)) as dest:
                src.backup(dest)
        assert stored_rows(parent) == stored_rows(target)
        if args.reference:
            exe = args.reference.resolve(strict=True)
            sha = sha256(exe.read_bytes()).hexdigest()
            assert sha.upper() == "5BBF4580C0F3DDA2942F2B9F229C490904148389B3BD74ACA84AB6682281682D"
            rows = native_trial(exe, tmp, env, True)
            report.update(reference=sha, reference_mismatch=sum(a != b for a, b in zip(rows, new)))
            assert report["reference_mismatch"] == report["legacy_500"]
        if args.exe:
            exe = args.exe.resolve(strict=True)
            rows = native_trial(exe, tmp, env, False)
            assert rows == new
            report.update(exe=sha256(exe.read_bytes()).hexdigest(), native=digest(rows))
        assert not list((tmp / "workspace").iterdir())
        print("SNAPSHOT_JSON=" + json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
