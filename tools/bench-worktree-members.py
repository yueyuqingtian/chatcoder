"""只在全新本地合成工作树核验按成员查看列表、差异和三路文件。"""

import argparse
import hashlib
import json
import os
import runpy
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
SUMMARY = "projects/1/worktrees"
SCOPE = "projects/worktrees/2/"
DETAIL = SCOPE + "repos"
PREVIEW = SCOPE + "merge/preview"
FILE = SCOPE + "merge/file"
TARGETS = ("apps/web", "backend", "tools/端 A")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def git(cwd, *args):
    assert cwd.resolve().is_relative_to(Path.home() / "project")
    cmd = [
        "git",
        "-c",
        "user.email=qa@localhost",
        "-c",
        "user.name=QA",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.autocrlf=false",
        *args,
    ]
    return (
        subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            check=True,
            stdin=subprocess.DEVNULL,
            timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        .stdout.decode()
        .strip()
    )


def seed(root, db, with_root):
    dest = root / ".chatcoder/worktrees/qa"
    for rel in (("",) if with_root else ()) + TARGETS:
        src, wt = root / rel, dest / rel
        src.mkdir(exist_ok=True, parents=True)
        git(src, "init", "-q", "-b", "trunk")
        (src / ".gitignore").write_text(
            ".chatcoder/\n" + ("apps/\nbackend/\ntools/\n" if not rel else ""), encoding="utf-8"
        )
        (src / "data.txt").write_bytes((rel + " baseline\n").encode())
        git(src, "add", "--", ".gitignore", "data.txt")
        git(src, "commit", "-qm", "seed")
        wt.parent.mkdir(exist_ok=True, parents=True)
        git(src, "worktree", "add", "-q", "-b", "qa", str(wt), "HEAD")
        if rel == "apps/web":
            (wt / "data.txt").write_bytes(b"web member\n")
            git(wt, "commit", "-qam", "ahead")
        elif rel == "backend":
            (src / "server.md").write_bytes(b"server local\n")
            git(src, "add", "--", "server.md")
            git(src, "commit", "-qm", "behind")
        elif rel:
            (wt / ".chatcoder").mkdir()
            (wt / ".chatcoder/stamp").write_bytes(b"internal")
            (wt / "scratch.md").write_bytes(b"untracked tools\n")
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,"
            "is_worktree) VALUES(1,'qa',?,0,0,0,0)",
            [str(root)],
        )
        conn.execute(
            "INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,"
            "is_worktree,parent_project_id,worktree_branch) "
            "VALUES(2,'wt',?,0,0,0,1,1,'qa')",
            [str(dest)],
        )
    return dest


def feed(seed_root):
    # 仅在合成仓库生成的文本、提交引用、工作树索引；不取任意用户目录。
    return {
        p.relative_to(seed_root).as_posix(): sha(p)
        for p in seed_root.rglob("*")
        if p.is_file()
        and not p.name.endswith(".lock")
        and "objects" not in p.relative_to(seed_root).parts
    }


def summary(samples):
    return {
        "n": len(samples),
        "p50": round(statistics.median(samples), 3),
        "p95": round(sorted(samples)[(len(samples) * 95 + 99) // 100 - 1], 3),
    }


def exercise(client, root, dest, rounds, with_root):
    items = ([""] if with_root else []) + list(TARGETS)
    expected = {"ahead": 1, "behind": 1, "dirty": True}
    elapsed = {SUMMARY: [], DETAIL: []}
    log = []

    def call(url, body=None, status=200, measure=False):
        start = time.perf_counter()
        reply = client.get(url) if body is None else client.post(url, json=body)
        ms = (time.perf_counter() - start) * 1000
        data = reply.json()
        if measure:
            elapsed[url].append(ms)
        clean = json.loads(
            json.dumps(data, ensure_ascii=False)
            .replace(json.dumps(str(root))[1:-1], "$ROOT")
            .replace(root.as_posix(), "$ROOT")
        )
        assert reply.status_code == status, (url, status, reply.status_code, clean)
        log.append([url, body, status, clean])
        return clean

    original = feed(root)
    for k in range(rounds + 1):
        tree = call(SUMMARY, measure=k != 0)
        assert len(tree) == 1 and all(tree[0][key] == v for key, v in expected.items()), tree
        members = tree[0]["repos"]
        assert [r["rel"] for r in members] == items, members
        detail = call(DETAIL, measure=k != 0)
        assert [r["rel"] for r in detail] == items
        for rel, a, b in zip(items, members, detail, strict=True):
            assert a["branch"] == b["branch"] == "qa"
            assert a["dirty"] == b["dirty"] == (rel == "tools/端 A")
            assert a["ahead"] == int(rel == "apps/web") and a["behind"] == int(rel == "backend")
            assert b["source"] == "$ROOT" + ("/" + rel if rel else ""), b

    before = feed(root)
    assert before == original, "listing changed the index or worktree"
    call(PREVIEW, {}, 400)
    call(FILE, {"repo": "web", "path": "data.txt"}, 400)
    for repo in (["."] if with_root else []) + ["apps/web", "backend"]:
        for direction in ["to_main", "from_main"] if repo == "apps/web" else ["to_main"]:
            opts = {"repo": repo, "direction": direction}
            data = call(PREVIEW, opts)
            assert data["direction"] == direction and data["engine"] == "git"
            assert data["base_branch"] == "trunk" and data["branch"] == "qa"
            assert "preview_id" not in data and "apply_disabled" not in data
            data = call(FILE, {**opts, "path": "data.txt"})
            if repo == "apps/web":
                expected_text = "web member\n"
                assert data["theirs" if direction == "to_main" else "ours"] == expected_text, data
    assert before == feed(root), "read-only preview mutated visible state or index"
    (dest / "backend/data.txt").write_bytes(b"changed after first query\n")
    tree = call(SUMMARY)[0]
    assert next(x for x in tree["repos"] if x["rel"] == "backend")["dirty"]
    assert next(x for x in call(DETAIL) if x["rel"] == "backend")["dirty"]
    # 主仓游离 HEAD 后子工作树的 HEAD 不能被误当作主仓的 HEAD。
    git(root / "backend", "checkout", "-q", "--detach", "HEAD")
    git(dest / TARGETS[-1], "checkout", "-q", "--detach", "HEAD")
    frozen = feed(root)
    detached = call(SUMMARY)[0]
    changed = next(x for x in detached["repos"] if x["rel"] == "backend")
    secondary = next(x for x in call(DETAIL) if x["rel"] == TARGETS[-1])
    assert secondary["branch"] is None and secondary["dirty"]
    assert (changed["ahead"], changed["behind"]) == (0, 1), changed
    assert (detached["ahead"], detached["behind"]) == (1, 1), detached
    assert feed(root) == frozen
    print(
        json.dumps(
            {
                "detached_counts": [changed["ahead"], changed["behind"]],
                "total": [detached["ahead"], detached["behind"]],
            }
        ),
        flush=True,
    )
    return {"cases": log, "stats": {k: summary(v) for k, v in elapsed.items()}}


def probe(side, exe, rounds, with_root):
    import httpx

    sys.path.insert(0, str(TOOLS / "backend-qa"))
    import differential as qa

    home = Path.home()
    db = qa.HERE / (side + ".db")
    root = home / "project"
    assert side in {"python", "rust"} and home.name == side and home.parent == qa.ROOT
    assert not root.exists() and not db.exists()
    assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
    with qa.start("fresh", {}, [str(exe), "--init-empty"], db):
        pass
    dest = seed(root, db, with_root)
    cmd = [sys.executable, "-u", "-B", qa.__file__, "serve"] if side == "python" else [str(exe)]
    with (
        qa.start(side, {}, cmd, db) as base,
        httpx.Client(base_url=base + "/api/", trust_env=False, timeout=40) as client,
    ):
        result = exercise(client, root, dest, rounds, with_root)
    with closing(sqlite3.connect(db)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    (home / "out.json").write_text(json.dumps(result), encoding="utf8")


def run(args):
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    result = []
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
        root = Path(folder).resolve() / "diff"
        common["source"](root, False)
        if args.service:
            for name in ("worktree_listing.py", "worktree_status.py"):
                path = args.service / "app/services" / name
                if not path.exists() and name.endswith("_status.py"):
                    continue
                dst = root / "server/app/services" / name
                assert path.is_file() and not path.is_symlink() and dst.is_relative_to(root)
                dst.write_bytes(path.read_bytes())
                assert sha(dst) == sha(path)
        for side in ("python", "rust"):
            profile = root / side
            profile.mkdir()
            env = common["isolated_env"](root)
            env.update(
                HOME=str(profile),
                USERPROFILE=str(profile),
                GIT_NO_LAZY_FETCH="1",
                GIT_ALLOW_PROTOCOL="",
                DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db",
                GIT_OPTIONAL_LOCKS="0",
                GIT_AUTHOR_DATE="2026-01-01T12:00:00+0800",
                GIT_COMMITTER_DATE="2026-01-01T12:00:00+0800",
            )
            cmd = [
                sys.executable,
                "-I",
                "-B",
                "-u",
                str(Path(__file__).resolve()),
                "--probe",
                side,
                "--exe",
                str(args.exe),
                "--rounds",
                str(args.rounds),
            ]
            if args.root:
                cmd.append("--root")
            subprocess.run(
                cmd,
                env=env,
                cwd=root / "server",
                stdin=subprocess.DEVNULL,
                check=True,
                timeout=260,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            result.append(json.loads((profile / "out.json").read_text(encoding="utf8")))
        a, b = result
        assert len(a["cases"]) == len(b["cases"])
        mismatch = [(x, y) for x, y in zip(a["cases"], b["cases"], strict=True) if x != y]
        assert not mismatch, mismatch[:1]
        print(
            json.dumps(
                {
                    "members": 3 + int(args.root),
                    "same": len(a["cases"]),
                    "sha256": sha(args.exe),
                    "python": a["stats"],
                    "rust": b["stats"],
                }
            )
        )


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("请启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--probe", choices=("python", "rust"))
    parser.add_argument("--root", action="store_true")
    parser.add_argument("--rounds", type=int, choices=range(1, 31), default=1)
    parser.add_argument("--service", type=Path)
    args = parser.parse_args()
    args.exe = args.exe.resolve(strict=True)
    if args.probe:
        probe(args.probe, args.exe, args.rounds, args.root)
    else:
        run(args)
