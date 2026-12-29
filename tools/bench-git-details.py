"""合成仓库双版 ASGI：提交/贮藏细节、列表、改动卡、回退和冷/热/四并发，多轮只读复验。"""
import argparse
import asyncio
from contextvars import ContextVar
from hashlib import sha256
import json
from math import ceil
import os
from pathlib import Path
import runpy
from shutil import copyfile
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
BEFORE = "788e533379394b48f07d81f08808e61e84eb9e569cfea6f745243fa32f9b7023"

TIP = "23fc970b9a83240d6627014a28dab72e50420577ea85a884bf3bbf1b9555ad1d"

CARD = "c892f4724c4579cd2c10b0c3b992c790f5bcbfe62ff172d02e6afac59c433d7e"


def seed(root, env, lists=False):
    repo = root / "repo"
    repo.mkdir()
    assert root.name.startswith("chatcoder-detail-")

    def git(*args):
        p = subprocess.run(["git", "-c", "protocol.allow=never", *args], cwd=repo,
                           env=env, stdin=subprocess.DEVNULL, timeout=30, check=True,
                           capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        return p.stdout.decode("utf8").strip()

    def commit(msg):
        git("add", "-A")
        git("commit", "--allow-empty", "-m", msg)
        return git("rev-parse", "HEAD")

    git("init", "-b", "main")
    git("config", "user.name", "fixture")
    git("config", "user.email", "qa@example.invalid")
    git("config", "core.autocrlf", "false")
    git("config", "core.quotepath", "false")
    (repo / "before.txt").write_bytes(b"before\n")
    text = repo / "中文 名.md"
    text.write_bytes("1\n2\n".encode())
    first = commit("初始")
    (repo / "before.txt").rename(repo / "after.txt")
    text.write_bytes("1\n三\n4\n".encode())
    (repo / "binary.bin").write_bytes(b"\x00\xff\x01")
    change = commit("修改与二进制\n\n第二行 \x1f 标记\n尾部")
    empty = commit("空")
    git("checkout", "-b", "side")
    (repo / "side.txt").write_bytes(b"side\n")
    commit("side")
    git("checkout", "main")
    git("merge", "--no-ff", "-m", "合并", "side")
    merge = git("rev-parse", "HEAD")
    text.write_bytes(b"x" * 255000 + b"\n")
    git("stash", "push", "-m", "large")
    text.write_bytes("贮藏\n".encode())
    (repo / "untracked.txt").write_bytes(b"untracked\n")
    (repo / "binary.bin").write_bytes(b"\x00\xff\x02")
    (repo / "side.txt").rename(repo / "renamed.txt")
    git("add", "-A", "side.txt", "renamed.txt")
    git("stash", "push", "--include-untracked", "-m", "mixed")
    ids = {"first": first, "change": change, "merge": merge, "empty": empty}
    (root / "ids.json").write_text(json.dumps(ids))
    if lists:
        for name in ("empty", "other", "plain"):
            extra = root / name
            extra.mkdir()
            if name == "plain":
                continue
            git("-C", str(extra), "init", "-b", "main")
            if name == "other":
                git("-C", str(extra), "config", "user.name", "qa")
                git("-C", str(extra), "config", "user.email", "qa@example.invalid")
                git("-C", str(extra), "commit", "--allow-empty", "-m", "initial")
                git("-C", str(extra), "branch", "topic/menu")
                git("-C", str(extra), "tag", "release/one")
                git("-C", str(extra), "remote", "add", "origin", ".")
                git("-C", str(extra), "update-ref", "refs/remotes/origin/main", "HEAD")
                (extra / "sub").mkdir()
    return git


def stats(values):
    return {"n": len(values), "p50": round(median(values), 3),
            "p95": round(sorted(values)[ceil(.95 * len(values)) - 1], 3)}


async def test(args):
    root = Path.cwd().parent.parent
    assert root.name.startswith("chatcoder-detail-") and Path.cwd() == root / args.lane / "server"
    assert not Path(".env").exists() and Path.home() == root / args.lane / "profile"
    sys.path.insert(0, str(Path.cwd()))
    from fastapi import FastAPI
    import httpx
    from sqlalchemy import event
    from app.gateway.routers import git
    from app.persistence import database as db
    from app.persistence.models.project import Project

    assert Path(db.engine.url.database).resolve() == Path.cwd() / "qa_bench.db"
    repo = root / "repo"
    ids = json.loads((root / "ids.json").read_bytes())
    await db.init_db()

    def insert(conn):
        conn.add(Project(id=1, path=str(repo), name="合成仓库"))
        if args.lists or args.cards:
            for pid, name in enumerate(("empty", "other", "plain", "other/sub", "missing"), 2):
                conn.add(Project(id=pid, path=str(root / name), name="合成项目"))
        conn.commit()

    await db.run_write_locked(insert)
    app = FastAPI()
    app.include_router(git.router, prefix="/api")
    original = asyncio.create_subprocess_exec
    ctx = ContextVar("detail")

    async def started(*cmd, **kw):
        assert cmd[0] == "git"
        assert Path(kw["cwd"]).resolve() in {repo, root / "other", root / "plain", root / "empty", root / "other/sub"}
        assert set(cmd).isdisjoint({"push", "pull", "fetch", "switch", "checkout", "commit", "add", "reset"})
        assert not ctx.get()["held"]
        ctx.get()["git"] += 1
        return await original(*cmd, **kw)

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
        async def request(label, url, status=200, pid=1):
            nonlocal calls
            state = {"git": 0, "sql": [], "held": set()}
            ctx.set(state)
            begin = perf_counter_ns()
            res = await client.get("/api/git/" + url + "&project_id=" + str(pid))
            elapsed = (perf_counter_ns() - begin) / 1e6
            assert res.status_code == status and not state["held"], (label, res.status_code)
            assert len(state["sql"]) == 1 and state["sql"][0].lstrip().startswith("SELECT")
            if pid == -1 or pid == 6:
                assert not state["git"]
            assert res.content == receipts.setdefault(label, res.content)
            calls += 1
            return elapsed, state["git"]

        cases = (("log", "log?limit=40"), ("stashes", "stashes?")) if args.lists else (
            ("change", "commit?sha=" + ids["change"]), ("stash", "stash/show?index=0"))
        if args.cards:
            cases = (("tracked", "diff-stat?"), ("clean", "diff-stat?"))
        for key, url in cases:
            pid = 3 if key == "clean" else 1
            first, processes = await request(key, url, pid=pid)
            serial, parallel = [], []
            for _ in range(args.rounds):
                ms, count = await request(key, url, pid=pid)
                assert processes == count
                serial.append(ms)
            for _ in range(ceil(args.rounds / 4)):
                for ms, count in await asyncio.gather(*(request(key, url, pid=pid) for _ in range(4))):
                    assert processes == count
                    parallel.append(ms)
            trial[key] = {"first": round(first, 3), "git": processes, "sql": 1,
                          "bytes": len(receipts[key]), "hot": stats(serial), "four": stats(parallel)}
        if args.cards:
            tracked = json.loads(receipts["tracked"])
            assert (tracked["files"], tracked["additions"], tracked["deletions"]) == (3, 3, 1), tracked
            clean = json.loads(receipts["clean"])
            assert clean["files"] == clean["additions"] == clean["deletions"] == 0
            await request("nested", "diff-stat?", pid=5)
            await request("empty", "diff-stat?", pid=2)
            await request("denied", "diff-stat?", 404, -1)
            await request("missing", "diff-stat?", 400, 6)
            await request("plain", "diff-stat?", 400, 4)
            # 两次列表之间加入未跟踪内容：读取新状态，二进制跳过，末行不必带换行。
            loose = root / "other" / "loose.txt"
            binary = repo / "loose.dat"
            assert not loose.exists() and not binary.exists()
            try:
                loose.write_bytes(b"1\n2")
                binary.write_bytes(b"\x00bin")
                await request("loose", "diff-stat?", pid=3)
                await request("mixed", "diff-stat?")
                await request("sub", "diff-stat?", pid=5)
                for label in ("loose", "sub"):
                    data = json.loads(receipts[label])
                    assert data["files"] == 1 and data["additions"] == 2 and not data["deletions"]
                mixed = json.loads(receipts["mixed"])
                assert mixed["files"] == 4 and mixed["additions"] == 3
            finally:
                assert loose.parent == root / "other" and binary.parent == repo
                loose.unlink(missing_ok=True)
                binary.unlink(missing_ok=True)
            await request("tracked", "diff-stat?")
            await request("clean", "diff-stat?", pid=3)
        elif args.lists:
            await request("orphan", "log?", pid=2)
            await request("none", "stashes?", pid=2)
            await request("refs", "log?", pid=3)
            await request("nested", "log?", pid=5)
            await request("plain", "log?", 400, 4)
            await request("missing", "log?", 400, 6)
            await request("project", "stashes?", 404, -1)
            await request("second", "log?skip=1&limit=2")
            await request("past", "log?skip=100&limit=2")
            assert not any(json.loads(receipts[key]) for key in ("orphan", "none", "past"))
            assert receipts["nested"] == receipts["refs"]
            labels = {r["name"]: r["kind"] for r in json.loads(receipts["refs"])[0]["refs"]}
            assert labels["origin/main"] == "remote" and labels["topic/menu"] == "branch"
            assert labels["release/one"] == "tag"
            assert json.loads(receipts["second"]) == json.loads(receipts["log"])[1:3]
            assert [r["index"] for r in json.loads(receipts["stashes"])] == [0, 1]
        else:
            for key in ("merge", "empty", "first"):
                await request(key, "commit?sha=" + ids[key])
            await request("short", "commit?sha=" + ids["change"][:10])
            await request("large", "stash/show?index=1")
            await request("missing", "stash/show?index=9", 400)
            await request("invalid", "commit?sha=not-a-sha", 400)
            await request("unknown", "commit?sha=" + "e" * 40, 400)
            await request("project", "stash/show?index=0", 404, -1)
            assert receipts["short"] == receipts["change"]
            assert json.loads(receipts["merge"])["merge"] and not json.loads(receipts["merge"])["files"]
            assert not json.loads(receipts["empty"])["files"]
            assert len(json.loads(receipts["first"])["files"]) == 2
            assert "\x1f" in json.loads(receipts["change"])["message"]
            assert json.loads(receipts["large"])["truncated"]
            assert "untracked.txt" in json.loads(receipts["stash"])["patch"]
    trial["calls"] = calls
    trial["receipts"] = {name: sha256(raw).hexdigest() for name, raw in receipts.items()}
    for engine in {db.engine, db.io_engine}:
        await engine.dispose()
    return trial


def main():
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--lane")
    kinds = parser.add_mutually_exclusive_group()
    kinds.add_argument("--lists", action="store_true")
    kinds.add_argument("--cards", action="store_true")
    parser.add_argument("--before", type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    args = parser.parse_args()
    if args.lane:
        print("TRIAL=" + json.dumps(asyncio.run(test(args))))
        return
    trials = []
    with tempfile.TemporaryDirectory(prefix="chatcoder-detail-") as td:
        root = Path(td).resolve()
        for i, side in enumerate("ABBA"):
            lane = root / f"{i}-{side}"
            COMMON["source"](lane, False)
            env = COMMON["isolated_env"](lane)
            env.update(GIT_USER_AGENT="isolated", GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
                       GIT_ATTR_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0",
                       GIT_AUTHOR_DATE="2026-07-01T00:00:00+00:00", GIT_COMMITTER_DATE="2026-07-01T00:00:00+00:00",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            if not i:
                git = seed(root, env, args.lists or args.cards)
                if args.cards:
                    repo = root / "repo"
                    (repo / "after.txt").write_bytes(b"one\ntwo\n")
                    (repo / "side.txt").write_bytes(b"side\nplus\n")
                    git("add", "side.txt")
                    (repo / "binary.bin").write_bytes(b"\x00bin")
                heads, status = git("show-ref"), git("status", "--porcelain")
            src = args.before if side == "A" else args.after
            path = lane / "server/app/services" / ("git_repository.py" if args.cards else "git_service.py")
            if src:
                assert (src / path.name).is_file() and not (src / path.name).is_symlink()
                copyfile(src / path.name, path)
            signature = sha256(path.read_bytes()).hexdigest()
            assert side == "B" or signature == (CARD if args.cards else TIP if args.lists else BEFORE)
            proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                   "--lane", lane.name, "--rounds", str(args.rounds), *(["--lists"] if args.lists else ["--cards"] if args.cards else [])], env=env,
                                  cwd=lane / "server", capture_output=True,
                                  stdin=subprocess.DEVNULL, timeout=420)
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace").replace(str(root), "<fixture>")[-1400:])
                raise RuntimeError(side)
            trial = json.loads(proc.stdout.decode("utf8").rsplit("TRIAL=", 1)[1])
            trial["source"] = signature
            if trials:
                assert trial["receipts"] == trials[0]["receipts"], [
                    key for key, value in trial["receipts"].items() if trials[0]["receipts"][key] != value
                ]
            assert heads == git("show-ref") and status == git("status", "--porcelain")
            keys = ("log", "stashes") if args.lists else ("tracked", "clean") if args.cards else ("change", "stash")
            print(side, {key: (trial[key]["hot"]["p95"], trial[key]["four"]["p95"],
                               trial[key]["git"]) for key in keys}, flush=True)
            trials.append(trial)
        print("WIRE_JSON=" + json.dumps(trials))


if __name__ == "__main__":
    main()
