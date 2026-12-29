"""Git 工作区列表：仅在新建本地目录和 SQLite 中比较 121 版投影与候选。"""
import argparse
import asyncio
from contextvars import ContextVar
import hashlib
import json
from math import ceil
import os
from pathlib import Path
import runpy
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))


def seed(root, env):
    """两个真实项目目录、一个实际工作树入口目录。没有克隆、远端或网络。"""
    for sub in ("project", "wt", "other"):
        repo = root / sub
        repo.mkdir()
        subprocess.run(["git", "-c", "protocol.allow=never", "init", "-q", "--initial-branch=main"],
                       cwd=repo, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True)
        (repo / "readme").write_text("fixture", encoding="utf8")
    for i in range(32):
        d = root / "wt" / f"tree-{i}"
        d.mkdir()
        for j in range(80):
            (d / f"f-{j}.txt").touch()
    for name in ("node_modules", ".ignored", "dist", "target"):
        (root / "wt" / name / "x" / ".git").mkdir(parents=True)
        (root / "wt" / name / "observable.txt").write_text("visible", encoding="utf8")


def legacy(router, service):
    """重放 121 接手时的路径选择及目录枚举；保留相同 DB、Git 传输与 HTTP 序列化。"""
    from fastapi import HTTPException
    from app.services.project_service import get_project
    from app.services.session_service import get_session

    async def workspace(db, project_id, session_id=None):
        project = await get_project(db, project_id)
        if project is None:
            raise HTTPException(404, "项目不存在")
        if session_id:
            session = await get_session(db, session_id)
            wt = getattr(session, "worktree_path", None)
            if wt and session.project_id == project_id and Path(wt).is_dir():
                await db.close()
                return wt
        path = project.path
        await db.close()
        return path

    def scan(root, depth=service.REPO_SCAN_DEPTH):
        result, level = [], [root]
        for _ in range(max(0, depth)):
            nxt = []
            for folder in level:
                try:
                    children = sorted((p for p in folder.iterdir() if p.is_dir()), key=lambda p: p.name.lower())
                except OSError:
                    continue
                for child in children:
                    if child.name.startswith(".") or child.name in service._SCAN_SKIP:
                        continue
                    if service.has_git(child):
                        result.append(child)
                    else:
                        nxt.append(child)
            level = nxt
        return sorted(result, key=lambda p: p.relative_to(root).as_posix().lower())

    router._workspace = workspace
    service.find_nested_repos = scan


async def test(version, rounds, lane):
    root = Path.cwd().parent.parent
    assert root.name.startswith("chatcoder-git-124-") and Path.cwd() == root / lane / "server"
    assert not Path(".env").exists() and Path.home() == root / lane / "profile"
    sys.path.insert(0, str(Path.cwd()))
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.core.workbench_reads import snapshots
    from app.gateway.routers import git
    from app.persistence import database as db
    from app.persistence.models.message import Session
    from app.persistence.models.project import Project
    from app.services import git_repository

    base = root / "fixtures"
    assert Path(db.engine.url.database).resolve() == Path.cwd() / "qa_bench.db"
    assert not snapshots.get()
    await db.init_db()
    if version == "A":
        legacy(git, git_repository)

    def insert(conn):
        p = Project(name="qa", path=str(base / "project"), rules_docs=["x" * 256] * 128)
        other = Project(name="other", path=str(base / "other"))
        conn.add_all([p, other])
        conn.flush()
        ids = [p.id]
        for pid, folder in ((p.id, "wt"), (other.id, "other"), (p.id, "missing")):
            s = Session(project_id=pid, title="qa", worktree_path=str(base / folder),
                        fork_info={"text": "q" * 65536})
            conn.add(s)
            conn.flush()
            ids.append(s.id)
        conn.commit()
        return ids

    pid, session, foreign, stale = await db.run_write_locked(insert)
    ctx = ContextVar("snapshot")
    original = asyncio.create_subprocess_exec

    async def started(*args, **kwargs):
        assert not ctx.get()["held"]
        assert args[0] == "git" and "status" in args
        assert Path(kwargs["cwd"]).resolve().is_relative_to(base)
        ctx.get()["git"] += 1
        return await original(*args, **kwargs)

    def observe(_, __, sql, *args):
        ctx.get()["sql"].append(sql)
        if version == "B":
            assert "rules_docs" not in sql and "fork_info" not in sql

    asyncio.create_subprocess_exec = started
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", observe)
        event.listen(engine, "checkout", lambda _, entry, proxy: ctx.get()["held"].add(entry))
        event.listen(engine, "checkin", lambda _, entry: ctx.get()["held"].discard(entry))

    app = FastAPI()
    app.include_router(git.router, prefix="/api")
    outcomes = []
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        async def request(sid, *, expected="wt", project=pid, extra=0):
            args = {"project_id": project}
            if sid is not None:
                args["session_id"] = sid
            state = {"sql": [], "held": set(), "git": 0}
            ctx.set(state)
            start = perf_counter_ns()
            response = await client.get("/api/git/repos", params=args)
            elapsed = round((perf_counter_ns() - start) / 1e6, 4)
            assert not state["held"]
            if project == -1:
                assert response.status_code == 404 and not state["git"]
            else:
                body = response.raise_for_status().json()
                assert len(body) == 1 and body[0]["path"] == (base / expected).as_posix()
                assert body[0]["changes"] == (37 if expected == "wt" else 1) + extra, (expected, body[0]["changes"])
                assert state["git"] == 1
            assert len(state["sql"]) == (2 if sid and version == "A" and project != -1 else 1)
            outcomes.append(hashlib.sha256(response.content).hexdigest())
            return elapsed, len(state["sql"]), state["git"], len(response.content)

        first, sql, git_count, size = await request(session)
        for sid in (None, 0, -1, foreign, stale):
            await request(sid, expected="project")
        await request(session, project=-1)
        serial = [(await request(session))[0] for _ in range(rounds)]
        parallel = []
        for _ in range(ceil(rounds / 4)):
            batch = await asyncio.gather(*(request(session) for _ in range(4)))
            parallel.extend(row[0] for row in batch)
        # 轮间编辑立即可见；同一个合成目录复用于下一轮。
        changed = base / "wt/new.txt"
        assert not changed.exists()
        changed.write_text("added", encoding="utf8")
        try:
            await request(session, extra=1)
        finally:
            changed.unlink()
        await request(session)
    await db.engine.dispose()
    await db.io_engine.dispose()

    def summary(samples):
        return {"p50": round(median(samples), 3), "p95": sorted(samples)[ceil(len(samples) * .95) - 1],
                "samples": samples}

    return {"version": version, "first": first, "serial": summary(serial), "parallel": summary(parallel),
            "sql": sql, "git": git_count, "bytes": size, "receipts": len(outcomes),
            "sha": hashlib.sha256("".join(outcomes).encode()).hexdigest()}


def run(rounds, quick):
    with tempfile.TemporaryDirectory(prefix="chatcoder-git-124-") as tmp:
        root = Path(tmp).resolve()
        (root / "fixtures").mkdir()
        trials = []
        for index, version in enumerate("AB" if quick else "ABBA"):
            lane = root / f"{index}-{version}"
            COMMON["source"](lane, False)
            env = COMMON["isolated_env"](lane)
            env.update(GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
                       GIT_ATTR_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            if index == 0:
                seed(root / "fixtures", env)
            result = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                     "--lane", lane.name, "--rounds", str(rounds)],
                                    cwd=lane / "server", stdin=subprocess.DEVNULL, env=env,
                                    timeout=360, capture_output=True)
            if result.returncode:
                print(result.stderr.decode("utf8", "replace")[-1250:].replace(str(root), "<tmp>"))
                raise RuntimeError(version)
            data = json.loads(result.stdout.decode("utf8").rsplit("RESULT=", 1)[1])
            assert not trials or data["sha"] == trials[0]["sha"]
            print(version, data["first"], data["serial"]["p95"], data["parallel"]["p95"], flush=True)
            trials.append(data)
        print("GIT_JSON=" + json.dumps(trials))


if __name__ == "__main__":
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--lane", choices=["0-A", "1-B", "2-B", "3-A"])
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--rounds", type=int, choices=range(1, 101), default=20)
    args = parser.parse_args()
    if args.lane:
        print("RESULT=" + json.dumps(asyncio.run(test(args.lane[-1], args.rounds, args.lane))))
    else:
        run(args.rounds, args.quick)

