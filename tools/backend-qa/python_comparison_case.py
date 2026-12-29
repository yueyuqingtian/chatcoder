"""仅由 bench-python-comparison.py 在隔离用户中启动，所有仓库均由脚本新建。"""
import asyncio
from contextvars import ContextVar
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import statistics
import subprocess
import sys
from time import perf_counter_ns

WORK = Path.cwd().resolve()
LANE, ROOT = WORK.parent, WORK.parent.parent
REPO = ROOT / "workspace"
SUB = REPO / "项目 A"
NAME = "预览 文本.md"
SAME = "同名 文件.txt"
LARGE = 512 * 1024
OLD, STAGED, CURRENT = "旧内容 😀\n", "已暂存\r\n新内容", "仍在修改\n"
VERSION, POSITION, ROUNDS = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
BATCH_BASELINE = bool(int(sys.argv[4]))
PIPELINE = len(sys.argv) > 5 and bool(int(sys.argv[5]))
assert ROOT.name.startswith("chatcoder-synthetic-comparison-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists()
sys.path.insert(0, str(WORK))


def local(*args, data=None):
    assert REPO.resolve().parent == ROOT
    return subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
                           "-c", "core.hooksPath=" + str(ROOT / "no-hooks"), "-c", "core.autocrlf=false",
                           "-c", "commit.gpgsign=false", "-c", "protocol.allow=never", *args],
                          cwd=REPO, input=data, capture_output=True, timeout=20,
                          check=True).stdout.strip()


def prepare():
    if POSITION:
        assert (REPO / ".git").is_dir()
        return
    assert not list(REPO.iterdir())
    local("init", "-q", "--initial-branch=main")
    SUB.mkdir()
    (SUB / NAME).write_bytes(OLD.encode())
    (SUB / SAME).write_bytes(b"same\n")
    (SUB / "原名.txt").write_bytes(b"raw text")
    (SUB / "移除.txt").write_bytes(b"deleted")
    (SUB / "冲突.txt").write_bytes(b"old\n")
    (REPO / "other.txt").write_bytes(b"outside project")
    local("add", "--", ".")
    local("commit", "-qm", "fixture")
    (SUB / NAME).write_bytes(STAGED.encode())
    (SUB / "原名.txt").rename(SUB / "新名.txt")
    (SUB / "移除.txt").unlink()
    (REPO / "other.txt").rename(SUB / "引入.txt")
    (SUB / "空.txt").write_bytes(b"")
    (SUB / "新 加.txt").write_bytes(b"abc")
    (SUB / "large.txt").write_bytes(b"x" * (LARGE + 1))
    (SUB / "limit.txt").write_bytes(b"x" * LARGE)
    (SUB / "binary.bin").write_bytes(b"x\x00y")
    (SUB / "invalid.txt").write_bytes(b"\xff")
    local("add", "-A", "--", ".")
    (SUB / NAME).write_bytes(CURRENT.encode())
    (SUB / "未追踪.txt").write_bytes(b"untracked")
    (SUB / "新 加.txt").write_bytes(b"work")
    # 无需合并分支，直接用三个不同对象构造未解决的索引项；从不接触真实仓库。
    path = "项目 A/冲突.txt".encode()
    rows = [b"0 " + b"0" * 40 + b"\t" + path]
    for i, body in enumerate((b"old\n", b"left\n", b"right\n"), 1):
        sha = local("hash-object", "-w", "--stdin", data=body)
        rows.append(b"100644 " + sha + b" " + str(i).encode() + b"\t" + path)
    local("update-index", "-z", "--index-info", data=b"\x00".join(rows) + b"\x00")


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import preview
    from app.persistence import database as db
    from app.persistence.models.collaboration import Room
    from app.persistence.models.project import Project
    from app.services import git_service as git

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()

    def seed(conn):
        project = Project(name="A", path=str(SUB))
        conn.add(project)
        conn.flush()
        room = Room(project_id=project.id, title="AA", members=[], contexts={}, updated=1)
        conn.add(room)
        conn.flush()
        params = {"room_id": room.id, "project_id": project.id}
        conn.commit()
        return params

    keys = await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(preview.router, prefix="/api")
    request_calls = ContextVar('request_calls')
    calls, writes = [], []
    request_sql = ContextVar('request_sql')
    request_checkouts = ContextVar('request_checkouts')
    checked_out = set()
    original = git._run
    spawn = asyncio.create_subprocess_exec
    fallback = False

    async def measured(cwd, *args, **kwargs):
        if fallback and any(a.startswith("--format=") for a in args):
            return 129, "", "unsupported format"
        return await original(cwd, *args, **kwargs)

    async def counted(*args, **kwargs):
        # 103 起 _run 与 _must 从独立模块导出；在实际启动边界计数以免漏掉内部调用。
        assert args[0] == "git" and Path(kwargs["cwd"]).resolve().is_relative_to(REPO)
        assert kwargs["env"]["GIT_ALLOW_PROTOCOL"] == ""
        assert kwargs["env"]["GIT_NO_LAZY_FETCH"] == "1"
        if VERSION == "B" or BATCH_BASELINE or PIPELINE:
            assert not request_checkouts.get(), "授权读取不应在执行 Git 时持有数据库连接"
        request_calls.get().append(args)
        proc = await spawn(*args, **kwargs)
        if "--batch-command" in args:
            write = proc.stdin.write

            def traced(data):
                writes.append(len(data))
                return write(data)
            proc.stdin.write = traced
        return proc

    async def old_batch(cwd, hashes, opening=None):
        return None

    git._run = measured
    asyncio.create_subprocess_exec = counted
    if BATCH_BASELINE or PIPELINE or VERSION == "B":
        from app.services import collaboration_review as review
        if VERSION == "A":
            review._MAX_PREFETCH = 0
            if BATCH_BASELINE:
                review._duplex = old_batch

    def checkout(_, entry, proxy):
        checked_out.add(entry)
        request_checkouts.get().add(entry)

    def checkin(_, entry):
        checked_out.discard(entry)
        request_checkouts.get().discard(entry)

    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *args: request_sql.get().append(args[2]))
        event.listen(engine, "checkout", checkout)
        event.listen(engine, "checkin", checkin)

    outcomes, timing, first = [], {}, {}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(name, staged, code, before=None, after=None, *, parallel=False, **extra):
            nonlocal calls
            procs, sql = [], []
            if not parallel:
                calls = procs
                writes.clear()
            request_calls.set(procs)
            request_sql.set(sql)
            request_checkouts.set(set())
            t = perf_counter_ns()
            response = await ac.get("/api/preview/comparison",
                                    params={**keys, "path": name, "staged": staged, **extra})
            ms = (perf_counter_ns() - t) / 1e6
            assert response.status_code == code, (name, staged, code, response.status_code)
            body = response.json()
            if code == 200:
                assert body == dict(before=before, after=after, path=name,
                                    deleted=after is None, truncated=False), (name, staged)
            else:
                assert isinstance(body.get("detail"), str)
            receipt = (code, hashlib.sha256(response.content).hexdigest())
            assert not request_checkouts.get()
            if not parallel:
                outcomes.append(receipt)
                assert not checked_out
            return ms, len(procs), len(sql), len(response.content), receipt

        first["modified"] = (await check(NAME, True, 200, OLD, STAGED))[0]
        first["working"] = (await check(NAME, False, 200, STAGED, CURRENT))[0]
        await check("空.txt", True, 200, None, "")
        first["added"] = (await check("新 加.txt", True, 200, None, "abc"))[0]
        await check("新 加.txt", False, 200, "abc", "work")
        await check("新名.txt", True, 200, "raw text", "raw text")
        await check("移除.txt", True, 200, "deleted", None)
        await check("未追踪.txt", False, 200, None, "untracked")
        await check(SAME, True, 409)
        await check("冲突.txt", True, 409)
        await check("冲突.txt", False, 409)
        await check("limit.txt", True, 200, None, "x" * LARGE)
        await check("引入.txt", True, 403)
        # 暂存区恢复严格串行，跨项目重命名不允许创建对象进程或发出任何查询。
        assert not writes and not any("cat-file" in c for c in calls)
        await check("large.txt", True, 413)
        assert len(writes) <= 1
        assert not any("blob" in args or "--batch" in args for args in calls)
        await check("binary.bin", True, 415)
        await check("invalid.txt", True, 415)
        await check(".git/HEAD", True, 403)
        await check("../other.txt", False, 403)
        await check(NAME, True, 403, project_id=-1)
        assert not calls
        await check(NAME, False, 404, room_id=-1)
        assert not calls
        fallback = True
        await check(NAME, False, 200, STAGED, CURRENT)
        if VERSION == "B":
            duplex, review._duplex = review._duplex, old_batch
            try:
                await check(NAME, True, 200, OLD, STAGED)
                assert any("--batch-check" in args for args in calls)
                assert any("--batch" in args for args in calls)
            finally:
                review._duplex = duplex
        else:
            await check(NAME, True, 200, OLD, STAGED)
        fallback = False
        # 再次暂存后必须立刻读到最新索引；恢复合成输入以便 ABBA 共用同一工作区。
        local("add", "--", "项目 A/" + NAME)
        await check(NAME, True, 200, OLD, CURRENT)
        (SUB / NAME).write_bytes(STAGED.encode())
        local("add", "--", "项目 A/" + NAME)
        (SUB / NAME).write_bytes(CURRENT.encode())
        await check(NAME, True, 200, OLD, STAGED)
        await check("large.txt", False, 413)
        await check("binary.bin", False, 415)

        # 旧版一侧读取失败会短暂保留另一侧任务，先等待旧请求自己结束，避免污染热轮。
        outstanding = [task for task in asyncio.all_tasks() if task.get_coro().__name__ in ("_version", "_index")]
        if outstanding:
            await asyncio.gather(*outstanding, return_exceptions=True)
        for key, args in {"modified": (NAME, True, 200, OLD, STAGED),
                          "added": ("新 加.txt", True, 200, None, "abc"),
                          "working": (NAME, False, 200, STAGED, CURRENT)}.items():
            rows = [await check(*args) for _ in range(ROUNDS)]
            samples = sorted(r[0] for r in rows)
            assert len({r[1:] for r in rows}) == 1, (key, [r[1:] for r in rows])
            if BATCH_BASELINE:
                expected = 3 if key == "working" or VERSION == "B" else 4
                assert (rows[0][1], rows[0][2]) == (expected, 1), (key, calls, rows[0])
                if key != "working" and VERSION == "B":
                    assert any("--batch-command" in c for c in calls)
            if PIPELINE:
                assert rows[0][1:3] == (3, 1)
            timing[key] = {"first": round(first[key], 3), "bytes": rows[0][3],
                           "p50": round(statistics.median(samples), 3),
                           "p95": round(samples[math.ceil(len(samples) * .95) - 1], 3),
                           "git": rows[0][1], "sql": rows[0][2]}
            if PIPELINE:
                # 四请求同时进入；每请求独立统计，按输入顺序归并响应摘要。
                trials = []
                for batch in range(math.ceil(ROUNDS / 4)):
                    group = await asyncio.gather(*(check(*args, parallel=True) for _ in range(4)))
                    assert not checked_out and not review._ACTIVE_READS
                    assert all(row[1:] == rows[0][1:] for row in group)
                    trials.extend(row[0] for row in group)
                    outcomes.extend(row[-1] for row in group)
                trials.sort()
                timing[key].update(p50x4=round(statistics.median(trials), 3),
                                   p95x4=round(trials[math.ceil(len(trials) * .95) - 1], 3),
                                   roundsx4=len(trials), samples=samples, samplesx4=trials)
        if PIPELINE:
            assert not review._PREFETCHING
    await db.io_engine.dispose()
    await db.engine.dispose()
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    prepare()
    print("RESULT=" + json.dumps(asyncio.run(run())))
