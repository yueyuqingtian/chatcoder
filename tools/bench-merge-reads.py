"""仅针对工作树非应用预览和三路读取，临时工作区、独立 SQLite、无外部网络。"""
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

BASE = Path(__file__).resolve().parent
DETAIL = runpy.run_path(str(BASE / "bench-git-details.py"))
COMMON = DETAIL["COMMON"]
OLD = {"projects.py": "87f067ab79230a7ab0690dbb628a9a63a5374a6b2b362e98614f828127792542",
       "worktree_preview.py": "c15859bcceb499c11e04cca1360eaa5efa3b15176e252283dab6b85e2464ca23"}
APP = ["gateway/routers/projects.py", "services/worktree_preview.py", "services/worktree_frames.py"]


def seed(root, env, count):
    assert root.name.startswith("chatcoder-merge-read-")
    repo, tree = root / "main", root / "branch"
    repo.mkdir()

    def git(path, *args):
        assert path in (repo, tree)
        return subprocess.run(["git", "-c", "protocol.allow=never", *args], cwd=path, env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                              check=True, timeout=40, creationflags=subprocess.CREATE_NO_WINDOW).stdout

    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "qa")
    git(repo, "config", "user.email", "qa@example.invalid")
    git(repo, "config", "core.autocrlf", "false")
    files = ["首 页.txt", "remove.txt", "binary.bin", *[f"slot-{i}.txt" for i in range(count - 4)]]
    for name in files:
        (repo / name).write_bytes((name + "\r\n").encode())
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "root")
    git(repo, "worktree", "add", "-b", "topic/menu", str(tree))
    for name in files:
        if name == "remove.txt":
            (tree / name).unlink()
        elif name == "binary.bin":
            (tree / name).write_bytes(b"one\0two")
        else:
            (tree / name).write_bytes(("new " + name + "\r\n").encode())
    (tree / "blank.txt").touch()
    git(tree, "add", "-A")
    git(tree, "commit", "-m", "changes")

    def stamp():
        return [(git(path, "rev-parse", "HEAD"), git(path, "status", "--porcelain"),
                 git(path, "ls-files", "--stage")) for path in (repo, tree)]

    return stamp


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

    is_new = args.lane.endswith("B")
    repo, tree = root / "main", root / "branch"

    def insert(conn):
        conn.add(Project(id=1, name="qa", path=str(repo), rules_docs=["x" * 65536]))
        conn.add(Project(id=2, name="tree", path=str(tree), parent_project_id=1, is_worktree=True,
                         worktree_branch="topic/menu", rules_docs=["x" * 65536]))
        conn.add(Project(id=3, name="orphan", path=str(root / "absent"), parent_project_id=99, is_worktree=True))
        conn.commit()

    await db.run_write_locked(insert)
    app = FastAPI()
    app.include_router(projects.router, prefix="/api")
    ctx = ContextVar("merge_reads")
    original = asyncio.create_subprocess_exec

    async def start(*cmd, **kw):
        state = ctx.get()
        cwd = Path(kw["cwd"]).resolve()
        assert cmd[0] == "git" and (cwd in (repo, tree) or
                                   (cwd.parent == home and cwd.name.startswith("chatcoder-mergefile-")))
        assert not set(cmd) & {"push", "pull", "fetch", "checkout", "merge", "reset", "commit", "update-ref"}
        if "add" in cmd or "read-tree" in cmd or "write-tree" in cmd:
            index = Path(kw["env"]["GIT_INDEX_FILE"]).resolve()
            assert index.parent.parent == home and index.parent.name.startswith("chatcoder-idx-")
        assert bool(state["held"]) != is_new
        state["commands"] += 1
        state["batches"] += int("cat-file" in cmd)
        return await original(*cmd, **kw)

    asyncio.create_subprocess_exec = start
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "checkout", lambda _, item, opt: ctx.get()["held"].add(item))
        event.listen(engine, "checkin", lambda _, item: ctx.get()["held"].discard(item))
        event.listen(engine, "before_cursor_execute", lambda *a: ctx.get()["sql"].append(a[2]))
    result = {"side": args.lane[-1], "files": args.files}
    samples, total = {}, 0
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def request(label, action, body, *, pid=2, status=200):
            nonlocal total
            state = {"commands": 0, "batches": 0, "sql": [], "held": set()}
            ctx.set(state)
            start = perf_counter_ns()
            res = await ac.post(f"/api/projects/worktrees/{pid}/merge/{action}", json=body)
            ms = (perf_counter_ns() - start) / 1e6
            assert res.status_code == status and not state["held"], (label, res.status_code)
            assert all(sql.lstrip().startswith("SELECT") for sql in state["sql"])
            if status == 200:
                assert len(state["sql"]) == (1 if is_new else 2)
                assert all(("rules_docs" not in sql) == is_new for sql in state["sql"])
                if label in ("preview", "file"):
                    assert state["batches"] == int(is_new)
            if pid != 2:
                assert not state["commands"]
            assert res.content == samples.setdefault(label, res.content), label
            total += 1
            return ms, state["commands"], len(state["sql"])

        detail = {"path": "首 页.txt"}
        for label, body in (("preview", {}), ("file", detail)):
            first, count, selects = await request(label, label, body)
            serial, parallel = [], []
            for _ in range(args.rounds):
                ms, n, _ = await request(label, label, body)
                assert count == n
                serial.append(ms)
            for _ in range(ceil(args.parallel / 4)):
                calls = (request(label, label, body) for _ in range(4))
                for ms, n, _ in await asyncio.gather(*calls):
                    assert count == n
                    parallel.append(ms)
            result[label] = {"first": round(first, 3), "sql": selects, "git": count, "bytes": len(samples[label]),
                             "serial": DETAIL["stats"](serial), "four": DETAIL["stats"](parallel)}
        preview = json.loads(samples["preview"])
        assert preview["engine"] == "git" and not preview["has_conflict"]
        assert not preview["target_dirty"] and not preview["source_dirty"]
        entries = {item["path"]: item for item in preview["files"]}
        assert len(entries) == args.files and entries["blank.txt"]["merged"] == ""
        assert entries["binary.bin"]["binary"] and entries["remove.txt"]["merged"] is None
        current = json.loads(samples["file"])
        assert current["base"] == current["ours"] == "首 页.txt\r\n"
        assert current["theirs"] == entries["首 页.txt"]["merged"] == "new 首 页.txt\r\n"
        await request("reverse", "file", dict(detail, direction="from_main"))
        assert json.loads(samples["reverse"])["ours"] == current["theirs"]
        for name in ("blank.txt", "remove.txt", "binary.bin", "missing.txt"):
            await request(name, "file", {"path": name})
        for pid in (1, 3, 999):
            await request(f"absent-{pid}", "preview", {}, status=400, pid=pid)
        await request("direction", "preview", {"direction": "invalid"}, status=400)
        await request("other", "file", dict(detail, repo="missing"), status=400)
        target = repo / "首 页.txt"
        original_bytes = target.read_bytes()
        try:
            target.write_bytes(b"ours\r\n")
            await request("dirty", "preview", {})
            await request("conflict", "file", detail)
            changed = json.loads(samples["dirty"])
            assert changed["has_conflict"] and changed["target_dirty"] and not changed["source_dirty"]
            assert json.loads(samples["conflict"])["ours"] == "ours\r\n"
        finally:
            target.write_bytes(original_bytes)
        await request("file", "file", detail)
    for engine in {db.engine, db.io_engine}:
        await engine.dispose()
    result["calls"] = total
    result["receipts"] = {k: sha256(v).hexdigest() for k, v in samples.items()}
    return result


def main():
    assert __debug__
    cli = argparse.ArgumentParser()
    cli.add_argument("--before", type=Path)
    cli.add_argument("--after", type=Path)
    cli.add_argument("--rounds", type=int, default=20, choices=(1, 4, 20, 24, 32))
    cli.add_argument("--parallel", type=int, default=20, choices=(4, 20, 24, 32))
    cli.add_argument("--files", type=int, default=4, choices=(4, 8, 16, 64))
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
                       GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", GIT_CONFIG_COUNT="0",
                       GIT_AUTHOR_DATE="2026-07-01T00:00:00+00:00", GIT_COMMITTER_DATE="2026-07-01T00:00:00+00:00",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            if not i:
                stamp = seed(root, env, args.files)
                baseline = stamp()
            src = args.before if side == "A" else args.after
            signatures = {}
            for item in APP:
                path = lane / "server/app" / item
                if side == "A" and path.name not in OLD:
                    continue
                if src:
                    assert (src / path.name).is_file() and not (src / path.name).is_symlink()
                    copyfile(src / path.name, path)
                signatures[path.name] = sha256(path.read_bytes()).hexdigest()
            assert side == "B" or signatures == OLD
            cmd = [sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()), "--lane", lane.name,
                   "--rounds", str(args.rounds), "--parallel", str(args.parallel), "--files", str(args.files)]
            proc = subprocess.run(cmd, cwd=lane / "server", env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=1800)
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace").replace(str(root), "<fixture>")[-1600:])
                raise RuntimeError(side)
            row = json.loads(proc.stdout.decode("utf8").rsplit("TRIAL=", 1)[1])
            row["source"] = signatures
            if trials:
                assert row["receipts"] == trials[0]["receipts"], [
                    k for k in row["receipts"] if row["receipts"][k] != trials[0]["receipts"][k]
                ]
            assert baseline == stamp(), "HEAD、索引或工作区发生漂移"
            print(side, {k: row[k] for k in ("preview", "file")}, flush=True)
            trials.append(row)
        print("WIRE_JSON=" + json.dumps(trials))


if __name__ == "__main__":
    main()

