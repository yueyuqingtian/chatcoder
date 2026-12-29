"""合成审查 HTTP 回执：单次、同路径大文件多次编辑、旧记录首删。只访问本地 ASGI。"""
import argparse
import asyncio
import hashlib
import json
from math import ceil
import os
from pathlib import Path
import runpy
from shutil import copyfile
import sqlite3
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
BEFORE = "10c7d3f5ba3835c1c09a4a6d4e8cfca46e176fa374ffe5b036d8e51d9a295dfa"
PRIOR_DIFF = "37cb2c670518655f0e947ca29dd0e0fd0d96b8a7a83adf6d7f47092c351b3f04"
N = 24
EDITS = 96
BIG = 64 * 1024
PARAMS = {"turn_ids": ",".join(str(n) for n in [*range(2, N + 1), 99, 1, 7, "bad"])}
CASES = {"small": (70, {}), "large": (60, {}), "merged": (1, PARAMS)}


def timing(samples):
    return {"count": len(samples), "p50": round(median(samples), 3),
            "p95": round(sorted(samples)[ceil(.95 * len(samples)) - 1], 3)}


def seed(conn, workspace):
    from app.persistence.models.message import Message, Session
    from app.persistence.models.project import Project
    from app.persistence.models.review import FileReview
    from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
    from app.persistence.models.turn import Turn

    conn.add(Project(id=1, path=str(workspace), name="合成项目"))
    conn.flush()
    conn.add_all([Session(id=i, title="fixture", project_id=1) for i in (1, 2)])
    conn.flush()

    def record(tid, path, before, after, operation, session=1):
        conn.add(RollbackWrite(session_id=session, turn_id=tid, path=path, tool="fs_write",
                               old_content=before, new_content=after, op=operation))

    for tid in [*range(1, N + 1), 60, 70, 99]:
        sid = 2 if tid == 99 else 1
        msg = {"text": "ask", "workflow_wakeup": 1 < tid <= N or tid == 99}
        conn.add(Message(id=tid, session_id=sid, turn_id=tid, sender_type="user",
                         msg_type="text", content=msg))
        conn.add(Turn(id=tid, session_id=sid, user_message_id=tid, status="completed"))
        conn.add(TurnSnapshot(session_id=sid, turn_id=tid, file_list=[], new_files=[]))
        if tid <= N:
            path = f"docs/ch-{tid}.md"
            record(tid, path, "deleted\n", None, "delete")
        if tid == 99:
            record(tid, "unrelated.md", "foreign", None, "delete", 2)
    record(70, "tiny.md", "before\n", "after\n", "modify")
    for i in range(EDITS):
        path = ("docs/一.py", "docs\\一.py", "./docs/一.py")[i % 3]
        record(60, path, f"{i}\n" + "x" * BIG, f"{i + 1}\n" + "x" * BIG, "modify")
    conn.add(FileReview(turn_id=60, path="docs/一.py", reviewed=True))
    if "snapshot" in CASES:
        stamp = workspace.parent / "checkpoint.txt"
        stamp.write_text("timestamp only", encoding="utf8")
        conn.add(Turn(id=80, session_id=1, status="completed", started_at="2000-01-01 00:00:00"))
        files = []
        for idx in range(N):
            name = f"docs/{idx:02}.txt"
            record(80, name, "before", None, "delete")
            files.append({"path": name if idx % 2 else f"old/{idx}.txt", "ckpt": str(stamp)})
        conn.add(TurnSnapshot(session_id=1, turn_id=80, file_list=files[::-1], new_files=[]))
    conn.commit()


async def timed(req):
    # 记录 ASGI 客户端所在事件循环的最长调度间隔，含预期 sleep 的 10ms。
    start = perf_counter_ns()
    gaps = []

    async def pulse():
        previous = start
        while True:
            await asyncio.sleep(.010)
            now = perf_counter_ns()
            gaps.append((now - previous) / 1e6)
            previous = now

    task = asyncio.create_task(pulse())
    try:
        await asyncio.sleep(0)
        raw, elapsed = await req()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    remainder = (perf_counter_ns() - start) / 1e6 - sum(gaps)
    return raw, elapsed, max([remainder, *gaps])


async def run_lane(args):
    work = Path.cwd()
    root = work.parent
    assert root.name.startswith("chatcoder-summary-") and not (work / ".env").exists()
    workspace = root / "workspace"
    assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == workspace and not list(workspace.iterdir())
    sys.path.insert(0, str(work))
    from fastapi import FastAPI
    import httpx
    from sqlalchemy import event
    from app.gateway.routers import turns
    from app.persistence import database as db

    path = work / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == path and not path.exists()
    await db.init_db()
    await db.run_write_locked(lambda conn: seed(conn, workspace))
    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    statements = []
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *a: statements.append(a[2]))
    proof = {"side": args.lane}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://test", trust_env=False) as client:
        for label, (tid, params) in CASES.items():
            async def request():
                start = perf_counter_ns()
                res = await client.get(f"/api/turns/{tid}/changes", params=params)
                elapsed = (perf_counter_ns() - start) / 1e6
                return res.raise_for_status().content, elapsed

            statements.clear()
            receipt, first = await request()
            sql = len(statements)
            assert sql and all(s.lstrip().startswith("SELECT") for s in statements)
            parsed = json.loads(receipt)
            assert len(parsed) == {"merged": N, "snapshot": N // 2}.get(label, 1)
            if label == "snapshot":
                assert {it["path"] for it in parsed} == {f"docs/{i:02}.txt" for i in range(0, N, 2)}
                assert all(it["action"] == "deleted" for it in parsed)
            elif label == "merged":
                assert {it["path"] for it in parsed} == {f"docs/ch-{n}.md" for n in range(1, N + 1)}
                assert all(it["action"] == "deleted" for it in parsed)
            else:
                assert parsed[0]["additions"] == parsed[0]["deletions"] == 1
                assert parsed[0]["reviewed"] == (label == "large")
            serial, mixed, gaps = [], [], []
            for _ in range(args.rounds):
                if args.snapshots:
                    body, ms, pause = await timed(request)
                    gaps.append(pause)
                else:
                    body, ms = await request()
                assert body == receipt
                serial.append(ms)
            for _ in range(ceil(args.rounds / 4)):
                for body, ms in await asyncio.gather(*(request() for _ in range(4))):
                    assert body == receipt
                    mixed.append(ms)
            assert len(statements) == sql * (1 + len(serial) + len(mixed))
            proof[label] = {"first": round(first, 3), "hot": timing(serial), "four": timing(mixed),
                            "sql": sql, "bytes": len(receipt),
                            "sha256": hashlib.sha256(receipt).hexdigest()}
            if gaps:
                proof[label]["max_loop_gap"] = timing(gaps)
    for engine in {db.engine, db.io_engine}:
        await engine.dispose()
    assert not list(workspace.iterdir())
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    conn.close()
    return proof


def lane(args, version):
    with tempfile.TemporaryDirectory(prefix="chatcoder-summary-") as name:
        root = Path(name).resolve()
        work = root / "server"
        COMMON["source"](root, False)
        env = COMMON["isolated_env"](root)
        env.update(WORKSPACE_ROOT=str(root / "workspace"), GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
                   GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
        for item in ("profile", "roaming", "local", "workspace", "uploads"):
            (root / item).mkdir()
        chosen = args.before if version == "A" else args.after
        path = work / "app/services" / ("rollback_diff.py" if args.snapshots else "rollback_review.py")
        if chosen is not None:
            origin = chosen / path.name
            assert origin.is_file() and not origin.is_symlink()
            if version == "A":
                assert hashlib.sha256(origin.read_bytes()).hexdigest() == (PRIOR_DIFF if args.snapshots else BEFORE)
            copyfile(origin, path)
        process = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                  "--lane", version, "--rounds", str(args.rounds),
                                  *(["--snapshots"] if args.snapshots else [])],
                                 cwd=work, env=env, stdin=subprocess.DEVNULL,
                                 capture_output=True, timeout=380)
        if process.returncode:
            print(process.stderr.decode("utf8", "replace")[-1500:].replace(str(root), "<fixture>"))
            raise RuntimeError(version)
        result = json.loads(process.stdout.decode("utf8").split("RESULT=", 1)[1])
        result["source"] = hashlib.sha256(path.read_bytes()).hexdigest()
        return result


if __name__ == "__main__":
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    parser.add_argument("--lane", choices=["A", "B"])
    parser.add_argument("--snapshots", action="store_true", help="首删与快照多路径及事件循环")
    args = parser.parse_args()
    if args.snapshots:
        CASES = {"snapshot": (80, {})}
    if args.lane:
        print("RESULT=" + json.dumps(asyncio.run(run_lane(args))))
    else:
        assert args.before
        trials = []
        for version in "ABBA":
            result = lane(args, version)
            if trials:
                assert all(result[key]["sha256"] == trials[0][key]["sha256"] for key in CASES)
            print(version, {key: (result[key]["hot"]["p95"], result[key]["four"]["p95"],
                                  result[key]["sql"]) for key in CASES}, flush=True)
            trials.append(result)
        print("WIRE_JSON=" + json.dumps(trials))
