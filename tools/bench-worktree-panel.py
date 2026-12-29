"""工作树与仓库列表：离线真 Git、ASGI、合成 SQLite，检查进程数、连接和返回字节。"""
import argparse
import asyncio
from contextvars import ContextVar
from hashlib import sha256
import json
from pathlib import Path
import runpy
from shutil import copyfile
import subprocess
import sys
import tempfile
from time import perf_counter_ns

HARNESS = runpy.run_path(str(Path(__file__).resolve().with_name("bench-merge-reads.py")))
COMMON = HARNESS["COMMON"]
OLD = {"worktree_listing.py": "94d9f36e660e98995f472e51b2b99daedfe5b3c462426ecaa830351687853a39",
       "worktree_status.py": "8db928160101c54acbb8b65de998cbd43c2acb7e26091cb6598a57d436dd42eb"}


async def check(args):
    root = Path.cwd().parent.parent
    home = root / args.lane
    assert root.name.startswith("chatcoder-merge-read-")
    assert Path.cwd() == home / "server" and not Path(".env").exists()
    assert Path.home() == home / "profile"
    sys.path.insert(0, str(Path.cwd()))
    import httpx
    from fastapi import FastAPI
    from sqlalchemy import event
    from app.gateway.routers import projects
    from app.persistence import database as db
    from app.persistence.models.project import Project
    assert Path(db.engine.url.database).resolve() == Path.cwd() / "qa_bench.db"
    await db.init_db()

    candidate = args.lane.endswith("B")
    repo, tree = root / "main", root / "branch"

    def insert(conn):
        conn.add(Project(id=1, name="qa", path=str(repo)))
        conn.add(Project(id=2, name="linked", path=str(tree), parent_project_id=1, is_worktree=True,
                         worktree_branch="topic/menu"))
        conn.add(Project(id=3, name="gone", path=str(root / "gone"), parent_project_id=1, is_worktree=True))
        conn.commit()

    await db.run_write_locked(insert)
    app = FastAPI()
    app.include_router(projects.router, prefix="/api")
    ctx = ContextVar("worktree_list")
    original = asyncio.create_subprocess_exec

    async def start(*cmd, **kw):
        state = ctx.get()
        assert cmd[0] == "git" and Path(kw["cwd"]).resolve() in {repo, tree}
        assert "--no-optional-locks" in cmd and set(cmd) & {"rev-parse", "rev-list", "status"}
        assert bool(state["held"]) != candidate
        state["git"] += 1
        return await original(*cmd, **kw)

    asyncio.create_subprocess_exec = start
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "checkout", lambda _, conn, opt: ctx.get()["held"].add(conn))
        event.listen(engine, "checkin", lambda _, conn: ctx.get()["held"].discard(conn))
        event.listen(engine, "before_cursor_execute", lambda *a: ctx.get()["sql"].append(a[2]))
    result = {"side": args.lane[-1]}
    samples = {}
    total = 0
    listing, detail = "1/worktrees", "worktrees/2/repos"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def request(label, path, status=200):
            nonlocal total
            state = {"git": 0, "sql": [], "held": set()}
            ctx.set(state)
            start = perf_counter_ns()
            res = await ac.get("/api/projects/" + path)
            elapsed = (perf_counter_ns() - start) / 1e6
            assert not state["held"] and res.status_code == status
            assert len(state["sql"]) == 1 and state["sql"][0].lstrip().startswith("SELECT")
            assert "rules_docs" not in state["sql"][0]
            assert res.content == samples.setdefault(label, res.content), label
            total += 1
            return elapsed, state["git"]

        for label, path in (("list", listing), ("detail", detail)):
            first, n = await request(label, path)
            assert n == ((3 if candidate else 4) if label == "list" else 2)
            serial, parallel = [], []
            for _ in range(args.rounds):
                ms, count = await request(label, path)
                assert count == n
                serial.append(ms)
            for _ in range(args.rounds // 4):
                for ms, count in await asyncio.gather(*(request(label, path) for _ in range(4))):
                    assert count == n
                    parallel.append(ms)
            result[label] = {"first": round(first, 3), "git": n, "sql": 1, "bytes": len(samples[label]),
                             "serial": HARNESS["DETAIL"]["stats"](serial), "four": HARNESS["DETAIL"]["stats"](parallel)}
        rows = json.loads(samples["list"])
        assert [r["id"] for r in rows] == [2, 3] and rows[1]["repos"] == []
        assert rows[0]["ahead"] == 1 and not rows[0]["behind"] and not rows[0]["dirty"]
        assert json.loads(samples["detail"])[0]["branch"] == "topic/menu"
        await request("missing", "worktrees/999/repos", 400)
        await request("not-tree", "worktrees/1/repos", 400)
        await request("absent", "worktrees/3/repos")
        await request("empty", "999/worktrees")
        assert samples["absent"] == samples["empty"] == b"[]"
        extra = tree / "new.txt"
        assert not extra.exists()
        try:
            extra.write_bytes(b"new")
            await request("dirty-list", listing)
            await request("dirty-detail", detail)
            assert all(json.loads(samples[k])[0]["dirty"] for k in ("dirty-list", "dirty-detail"))
        finally:
            extra.unlink(missing_ok=True)
        await request("list", listing)
        await request("detail", detail)
    result["calls"] = total
    result["receipts"] = {k: sha256(v).hexdigest() for k, v in samples.items()}
    for engine in {db.engine, db.io_engine}:
        await engine.dispose()
    return result


def main():
    assert __debug__
    cli = argparse.ArgumentParser()
    cli.add_argument("--before", type=Path)
    cli.add_argument("--after", type=Path)
    cli.add_argument("--rounds", type=int, default=20, choices=(4, 20, 24, 32))
    cli.add_argument("--lane")
    args = cli.parse_args()
    if args.lane:
        print("TRIAL=" + json.dumps(asyncio.run(check(args))))
        return
    trials = []
    with tempfile.TemporaryDirectory(prefix="chatcoder-merge-read-") as name:
        root = Path(name).resolve()
        for i, side in enumerate("ABBA"):
            lane = root / f"{i}-{side}"
            COMMON["source"](lane, False)
            env = COMMON["isolated_env"](lane)
            env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_ATTR_NOSYSTEM="1",
                       GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0",
                       GIT_AUTHOR_DATE="2026-07-01T00:00:00+00:00", GIT_COMMITTER_DATE="2026-07-01T00:00:00+00:00",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            if not i:
                stamp = HARNESS["seed"](root, env, 4)
                baseline = stamp()
            src = args.before if side == "A" else args.after
            signatures = {}
            for name in OLD:
                path = lane / "server/app/services" / name
                if src:
                    assert (src / name).is_file() and not (src / name).is_symlink()
                    copyfile(src / name, path)
                signatures[name] = sha256(path.read_bytes()).hexdigest()
            assert side == "B" or signatures == OLD
            cmd = [sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()), "--lane", lane.name,
                   "--rounds", str(args.rounds)]
            proc = subprocess.run(cmd, cwd=lane / "server", env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=480)
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace").replace(str(root), "<fixture>")[-1200:])
                raise RuntimeError(side)
            row = json.loads(proc.stdout.decode("utf8").rsplit("TRIAL=", 1)[1])
            row["source"] = signatures
            if trials:
                assert row["receipts"] == trials[0]["receipts"]
            assert baseline == stamp()
            print(side, {k: row[k] for k in ("list", "detail")}, flush=True)
            trials.append(row)
        print("WIRE_JSON=" + json.dumps(trials))


if __name__ == "__main__":
    main()

