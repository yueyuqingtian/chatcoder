"""默认项目浏览与工作树搜索 ABBA。仅随机夹具，不读取真实项目文件或用户数据库。"""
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
BEFORE = "c01bf497b4cd2831d09c9a689b209ab2dc17af9200abe444dcbd5d3d84e5cfc2"
PATHS = {
    "stat": "1/stat?path=read.ts",
    "file": "1/read-file?path=read.ts",
    "large": "1/read-file?path=large.txt",
    "tree": "1/tree?depth=1",
    "worktree": "1/files/search?q=needle&session_id=1&extension=.TS",
    "plain": "1/files/search?q=needle&session_id=1&extension=.TS",
}
CASES = {
    "nested": ("1/files/search?q=part/needle&session_id=1", 200),
    "hidden": ("1/files/search?q=hidden&show_hidden=1", 200),
    "omit": ("1/files/search?q=hidden", 200),
    "content": ("1/files/search?q=lorem&mode=content&extension=.ts", 200),
    "fallback": ("1/files/search?q=read.ts&session_id=2", 200),
    "empty": ("1/files/search?q=%20&session_id=1", 200),
    "missing": ("1/files/search?q=needle&session_id=9", 404),
    "foreign": ("1/files/search?q=needle&session_id=3", 403),
    "stale": ("1/files/search?q=needle&session_id=4", 404),
    "unknown": ("12/files/search?q=needle&session_id=3", 404),
    "no-file": ("1/read-file?path=nothing", 404),
    "folder": ("1/read-file?path=src", 404),
    "not-project": ("12/stat?path=read.ts", 404),
    "invalid": ("1/files/search?q=needle&limit=600", 422),
}


def seed(root, count):
    assert root.name.startswith("chatcoder-views-")
    p, w = root / "project", root / "work"
    (p / "src").mkdir(parents=True)
    (p / "read.ts").write_bytes("lorem\n中文\n".encode())
    (p / "large.txt").write_bytes(b"x" * (540 * 1024))
    (p / ".hidden").write_bytes(b"hidden")
    (p / "node_modules").mkdir()
    (p / "node_modules/.hidden").write_bytes(b"hidden")
    for i in range(count):
        folder = w / f"part{i // 128}"
        if i % 128 == 0:
            folder.mkdir(parents=True)
        (folder / f"view{i}.ts").touch()
    (w / "part").mkdir()
    (w / "part/needle.ts").write_bytes(b"needle")


async def test(args):
    root = Path.cwd().parent.parent
    assert root.name.startswith("chatcoder-views-") and Path.cwd() == root / args.lane / "server"
    assert not Path(".env").exists() and Path.home() == root / args.lane / "profile"
    sys.path.insert(0, str(Path.cwd()))
    from fastapi import FastAPI
    import httpx
    from sqlalchemy import event
    from app.core.workbench_reads import snapshots
    from app.gateway.routers import projects
    from app.persistence import database as db
    from app.persistence.models.message import Session
    from app.persistence.models.project import Project

    assert Path(db.engine.url.database).resolve() == Path.cwd() / "qa_bench.db"
    assert not snapshots.get()
    await db.init_db()
    repo = root / "project"

    def insert(conn):
        conn.add(Project(id=1, name="main", path=str(repo), rules_docs=["x" * 1024] * args.kb))
        conn.add(Project(id=2, name="other", path=str(root / "other")))
        conn.flush()
        for idx, (pid, path) in enumerate(((1, "work"), (1, ""), (2, "other"), (1, "gone")), 1):
            conn.add(Session(id=idx, project_id=pid, title="qa", worktree_path=str(root / path) if path else None,
                             fork_info={"text": "z" * (1024 * args.kb)}))
        conn.commit()

    await db.run_write_locked(insert)
    app = FastAPI()
    app.include_router(projects.router, prefix="/api")
    ctx = ContextVar("view_paths")
    assert projects.locate_ripgrep() is not None
    rg_call = projects._search_project_rg
    is_b = args.lane.endswith("B")

    # 测试子进程内仅控制 project_tree 的池选择。不改变用户配置或生产进程。
    original_tree = "project_tree" in db._SHORT_READS["projects"]
    if args.short_tree or args.borrow_tree:
        group = db._SHORT_READS["projects"] - {"project_tree"}
        db._SHORT_READS["projects"] = group | {"project_tree"} if is_b and args.short_tree else group
        ref = ("app.gateway.routers.projects", "project_tree")
        db._BORROWERS = db._BORROWERS - {ref}
        if is_b and args.borrow_tree:
            db._BORROWERS |= {ref}
    trial_tree = "project_tree" in db._SHORT_READS["projects"]
    borrow = ("app.gateway.routers.projects", "project_tree") in db._BORROWERS

    def search(*a, **kw):
        assert a[0] in (repo, root / "work")
        assert not ctx.get()["held"]
        result = rg_call(*a, **kw)
        assert result is not None
        ctx.get()["rg"] += 1
        return result

    projects._search_project_rg = search
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "checkout", lambda _, entry, proxy: ctx.get()["held"].add(entry))
        event.listen(engine, "checkin", lambda _, entry: ctx.get()["held"].discard(entry))
        event.listen(engine, "before_cursor_execute", lambda *a: ctx.get()["sql"].append(a[2]))
    trial = {"side": args.lane[-1], "installed_tree": original_tree, "short_tree": trial_tree, "borrow_tree": borrow}
    calls, receipts = 0, {}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://test", trust_env=False) as client:
        async def request(label, url, status=200):
            nonlocal calls
            state = {"rg": 0, "sql": [], "held": set()}
            ctx.set(state)
            start = perf_counter_ns()
            res = await client.get("/api/projects/" + url)
            took = (perf_counter_ns() - start) / 1e6
            assert res.status_code == status and not state["held"], (label, res.status_code)
            if status != 422:
                assert all(q.lstrip().startswith("SELECT") for q in state["sql"])
                assert ("rules_docs" in state["sql"][0]) != is_b
                if is_b:
                    assert len(state["sql"]) == 1 and "fork_info" not in state["sql"][0]
            if label in ("worktree", "plain"):
                assert state["rg"] == (label == "worktree")
                assert res.json() == ["part/needle.ts"]
            assert res.content == receipts.setdefault(label, res.content)
            calls += 1
            return took, len(state["sql"])

        for key, url in PATHS.items():
            projects.settings.enhanced_search = key != "plain"
            first, sql = await request(key, url)
            serial, parallel = [], []
            for _ in range(args.rounds):
                ms, cnt = await request(key, url)
                assert cnt == sql
                serial.append(ms)
            for _ in range(ceil(args.rounds / 4)):
                for ms, cnt in await asyncio.gather(*(request(key, url) for _ in range(4))):
                    assert cnt == sql
                    parallel.append(ms)
            trial[key] = {"first": round(first, 3), "sql": sql, "bytes": len(receipts[key]),
                          "hot": stats(serial), "four": stats(parallel)}
        if args.short_tree or args.borrow_tree:
            mixed = {"stat": [], "tree": []}
            labels = ["stat", "tree", "tree", "tree", "tree"]
            for _ in range(args.rounds):
                jobs = (request(label, PATHS[label]) for label in labels)
                for key, (ms, cnt) in zip(labels, await asyncio.gather(*jobs)):
                    assert cnt == 1
                    mixed[key].append(ms)
                labels.append(labels.pop(0))
            trial["mixed"] = {label: stats(samples) for label, samples in mixed.items()}
        for enabled in (True, False):
            projects.settings.enhanced_search = enabled
            for key, (url, status) in CASES.items():
                await request(key, url, status)
        assert json.loads(receipts["large"])["truncated"]
        assert json.loads(receipts["content"]) == json.loads(receipts["fallback"]) == ["read.ts"]
        assert json.loads(receipts["nested"]) == ["part/needle.ts"]
        assert json.loads(receipts["hidden"]) == [".hidden"] and json.loads(receipts["omit"]) == []
    trial.update(calls=calls, receipts={k: sha256(v).hexdigest() for k, v in receipts.items()})
    for engine in {db.engine, db.io_engine}:
        await engine.dispose()
    return trial


def main():
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--lane")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--short-tree", action="store_true")
    group.add_argument("--borrow-tree", action="store_true")
    parser.add_argument("--before", type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    parser.add_argument("--kb", type=int, default=256, choices=(0, 4, 256))
    parser.add_argument("--files", type=int, default=4096, choices=(32, 4096, 8192))
    args = parser.parse_args()
    if args.lane:
        print("TRIAL=" + json.dumps(asyncio.run(test(args))))
        return
    trials = []
    with tempfile.TemporaryDirectory(prefix="chatcoder-views-") as td:
        root = Path(td).resolve()
        seed(root, args.files)
        for i, side in enumerate("ABBA"):
            lane = root / f"{i}-{side}"
            COMMON["source"](lane, False)
            env = COMMON["isolated_env"](lane)
            env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            src = args.before if side == "A" else args.after
            path = lane / "server/app/gateway/routers/projects.py"
            if src:
                assert (src / path.name).is_file() and not (src / path.name).is_symlink()
                copyfile(src / path.name, path)
            decoder = lane / "server/app/services/preview_service.py"
            if src:
                assert (src / decoder.name).is_file() and not (src / decoder.name).is_symlink()
                copyfile(src / decoder.name, decoder)
            decoder_hash = sha256(decoder.read_bytes()).hexdigest()
            assert side == "B" or decoder_hash == "ae522f1835d188b20e8065da456902b106763d21f1fbaff03b75aeb083e67d68"
            signature = sha256(path.read_bytes()).hexdigest()
            assert side == "B" or signature == BEFORE
            proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                   "--lane", lane.name, "--rounds", str(args.rounds), "--kb", str(args.kb),
                                   *(["--short-tree"] if args.short_tree else ["--borrow-tree"] if args.borrow_tree else [])],
                                  env=env, cwd=lane / "server", capture_output=True,
                                  stdin=subprocess.DEVNULL, timeout=480)
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace").replace(str(root), "<fixture>")[-1300:])
                raise RuntimeError(side)
            trial = json.loads(proc.stdout.decode("utf8").rsplit("TRIAL=", 1)[1])
            trial.update(source=signature, decoder=decoder_hash, files=args.files, kb=args.kb)
            if trials:
                assert trial["receipts"] == trials[0]["receipts"], [
                    key for key, value in trial["receipts"].items() if trials[0]["receipts"][key] != value
                ]
            print(side, {key: (trial[key]["hot"]["p95"], trial[key]["four"]["p95"])
                         for key in PATHS}, flush=True)
            if args.short_tree or args.borrow_tree:
                print("mixed", trial["mixed"], flush=True)
            trials.append(trial)
        print("WIRE_JSON=" + json.dumps(trials))


if __name__ == "__main__":
    main()

