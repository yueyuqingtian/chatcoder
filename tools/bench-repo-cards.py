"""项目建树候选列表 ABBA：仅临时子仓，验证 GET 与创建前只读探测的输出边界。"""
import argparse
import asyncio
from contextvars import ContextVar
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
import runpy
from shutil import copyfile
import subprocess
import sys
import tempfile
from time import perf_counter_ns

GIT = runpy.run_path(str(Path(__file__).resolve().with_name("bench-git-details.py")))
COMMON, stats = GIT["COMMON"], GIT["stats"]
BEFORE = "71dd3d41f8f57cbf56641a4b8277d6555fae93518516bb8500be30db6496a89b"
KINDS = ["single", "multi", "single/sub", "empty", "orphan", "linked", "absent"]


def seed(root: Path, env):
    assert root.name.startswith("chatcoder-cards-")
    projects = root / "projects"
    multi = projects / "multi"
    for suffix in ("single", "multi/apps/web", "multi/api", "multi/db", "empty", "orphan"):
        repo = projects / suffix
        repo.mkdir(parents=True)
        git(repo, env, "init", "-b", "dev")
        if suffix == "empty":
            continue
        (repo / "name.txt").write_bytes(b"base\n")
        git(repo, env, "add", "-A")
        git(repo, env, "commit", "-m", "initial")
        if suffix == "single":
            git(repo, env, "worktree", "add", "-b", "linked", str(projects / "linked"))
            (repo / "sub").mkdir()
            (repo / ".chatcoder").mkdir()
            (repo / ".chatcoder/tmp.log").write_bytes(b"own")
        if suffix == "orphan":
            git(repo, env, "checkout", "--orphan", "other")
    git(multi / "db", env, "checkout", "--detach")
    (multi / "api" / "name.txt").write_bytes(b"changed\n")
    (multi / "node_modules/pkg/.git").mkdir(parents=True)
    (multi / ".hidden/.git").mkdir(parents=True)


def git(repo, env, *args):
    proc = subprocess.run(["git", "-c", "protocol.allow=never", "-c", "user.name=qa",
                           "-c", "user.email=qa@example.invalid", *args],
                          cwd=repo, stdin=subprocess.DEVNULL, capture_output=True, env=env,
                          timeout=30, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    return proc.stdout


def fingerprint(root, env):
    projects = root / "projects"
    return [(git(projects / name, env, "status", "--porcelain", "--branch"),
             git(projects / name, env, "rev-parse", "--revs-only", "HEAD"))
            for name in ("single", "multi/apps/web", "multi/api", "multi/db", "empty", "orphan", "linked")]


async def test(args):
    root = Path.cwd().parent.parent
    assert root.name.startswith("chatcoder-cards-") and Path.cwd() == root / args.lane / "server"
    assert not Path(".env").exists() and Path.home() == root / args.lane / "profile"
    sys.path.insert(0, str(Path.cwd()))
    from fastapi import FastAPI
    import httpx
    from sqlalchemy import event
    from app.core.workbench_reads import snapshots
    from app.gateway.routers import projects
    from app.persistence import database as db
    from app.persistence.models.project import Project

    assert Path(db.engine.url.database).resolve() == Path.cwd() / "qa_bench.db"
    assert not snapshots.get()
    await db.init_db()
    repos = root / "projects"

    def insert(conn):
        for idx, suffix in enumerate(KINDS, 1):
            conn.add(Project(id=idx, path=str(repos / suffix), name="project", rules_docs=["x" * 512] * 256))
        conn.commit()

    await db.run_write_locked(insert)
    app = FastAPI()
    app.include_router(projects.router, prefix="/api")
    original = asyncio.create_subprocess_exec
    ctx = ContextVar("candidate")
    active = peak = 0

    async def started(*cmd, **kw):
        nonlocal active, peak
        assert cmd[0] == "git" and Path(kw["cwd"]).resolve().is_relative_to(repos)
        assert not ctx.get()["held"]
        assert "rev-parse" in cmd or "status" in cmd
        ctx.get()["git"] += 1
        active += 1
        peak = max(peak, active)
        proc = await original(*cmd, **kw)
        communicate = proc.communicate

        async def finished(*a, **k):
            nonlocal active
            try:
                return await communicate(*a, **k)
            finally:
                active -= 1

        proc.communicate = finished
        return proc

    asyncio.create_subprocess_exec = started
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "checkout", lambda _, entry, proxy: ctx.get()["held"].add(entry))
        event.listen(engine, "checkin", lambda _, entry: ctx.get()["held"].discard(entry))
        event.listen(engine, "before_cursor_execute", lambda *a: ctx.get()["sql"].append(a[2]))
    trial = {"side": args.lane[-1]}
    receipts = {}
    calls = 0
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://test", trust_env=False) as client:
        async def request(idx, status=200):
            nonlocal calls
            state = {"git": 0, "sql": [], "held": set()}
            ctx.set(state)
            begin = perf_counter_ns()
            res = await client.get(f"/api/projects/{idx}/repo-candidates")
            elapsed = (perf_counter_ns() - begin) / 1e6
            assert res.status_code == status and not state["held"], (idx, res.status_code)
            assert len(state["sql"]) == 1 and state["sql"][0].lstrip().startswith("SELECT")
            assert ("rules_docs" in state["sql"][0]) == (trial["side"] == "A")
            if status != 200:
                assert not state["git"]
            assert res.content == receipts.setdefault(idx, res.content)
            calls += 1
            return elapsed, state["git"]

        for idx, key in enumerate(("single", "multi"), 1):
            first, count = await request(idx)
            serial, parallel = [], []
            for _ in range(args.rounds):
                ms, n = await request(idx)
                assert n == count
                serial.append(ms)
            for _ in range(ceil(args.rounds / 4)):
                for ms, n in await asyncio.gather(*(request(idx) for _ in range(4))):
                    assert n == count
                    parallel.append(ms)
            trial[key] = {"first": round(first, 3), "git": count, "sql": 1,
                          "bytes": len(receipts[idx]), "hot": stats(serial), "four": stats(parallel)}
        for idx in range(3, 7):
            await request(idx)
        await request(7, 400)
        await request(8, 400)
        assert not json.loads(receipts[1])[0]["dirty"]
        assert [(card["rel"], card["branch"], card["dirty"]) for card in json.loads(receipts[2])] == [
            ("api", "dev", True), ("apps/web", "dev", False), ("db", "HEAD", False)]
        assert json.loads(receipts[3]) == []
        for idx in (4, 5):
            card = json.loads(receipts[idx])[0]
            assert not card["has_commits"] and card["branch"] == "" and not card["dirty"]
        assert json.loads(receipts[6])[0]["branch"] == "linked"
        token = snapshots.set(True)
        try:
            await request(1)
            assert (await request(1))[1] == 0
        finally:
            snapshots.reset(token)
        assert (await request(1))[1] > 0
    assert peak <= 4 and active == 0
    trial.update(peak=peak, calls=calls, receipts={str(k): sha256(v).hexdigest() for k, v in receipts.items()})
    for engine in {db.engine, db.io_engine}:
        await engine.dispose()
    return trial


def main():
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--lane")
    parser.add_argument("--before", type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    args = parser.parse_args()
    if args.lane:
        print("TRIAL=" + json.dumps(asyncio.run(test(args))))
        return
    trials = []
    with tempfile.TemporaryDirectory(prefix="chatcoder-cards-") as td:
        root = Path(td).resolve()
        for i, side in enumerate("ABBA"):
            lane = root / f"{i}-{side}"
            COMMON["source"](lane, False)
            env = COMMON["isolated_env"](lane)
            env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_ATTR_NOSYSTEM="1",
                       GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            if not i:
                seed(root, env)
                initial = fingerprint(root, env)
            src = args.before if side == "A" else args.after
            path = lane / "server/app/services/worktree_listing.py"
            if src:
                assert (src / path.name).is_file() and not (src / path.name).is_symlink()
                copyfile(src / path.name, path)
            signature = sha256(path.read_bytes()).hexdigest()
            assert side == "B" or signature == BEFORE
            proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                   "--lane", lane.name, "--rounds", str(args.rounds)], env=env,
                                  cwd=lane / "server", capture_output=True,
                                  stdin=subprocess.DEVNULL, timeout=650)
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace").replace(str(root), "<fixture>")[-1400:])
                raise RuntimeError(side)
            trial = json.loads(proc.stdout.decode("utf8").rsplit("TRIAL=", 1)[1])
            trial["source"] = signature
            if trials:
                assert trial["receipts"] == trials[0]["receipts"], [
                    key for key, value in trial["receipts"].items() if trials[0]["receipts"][key] != value
                ]
            assert initial == fingerprint(root, env)
            print(side, {key: (trial[key]["hot"]["p95"], trial[key]["four"]["p95"],
                               trial[key]["git"]) for key in ("single", "multi")}, flush=True)
            trials.append(trial)
        print("WIRE_JSON=" + json.dumps(trials))


if __name__ == "__main__":
    main()

