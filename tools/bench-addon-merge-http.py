"""Real loopback HTTP contracts with fresh authorized synthetic Git worktree pairs only."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time

TOOLS = Path(__file__).resolve().parent
SUITES = ("lifecycle", "guards", "limit")


class Case:
    def __init__(self, helpers, linked, project):
        self.main = helpers["main"]
        self.source = linked
        self.branch = f"projects/worktrees/{project}/merge/"
        self.git = helpers["git"]
        self.commit = helpers["commit"]
        self.state = helpers["state"]
        self.marks = {}
        self.wall = []

    def put(self, tree, path, data):
        (tree / path).write_bytes(data)

    def snapshot(self):
        snapshots = []
        for root in (self.main, self.source):
            git_dir = Path(os.fsdecode(self.git(root, "rev-parse", "--absolute-git-dir")).strip())
            ix = git_dir / "index"
            assert git_dir.is_relative_to(self.main), "only synthetic worktree indexes"
            snapshots.append((self.state(root), hashlib.sha256(ix.read_bytes()).digest(),
                              tuple(p.name for p in git_dir.glob("chatcoder-merge-*"))))
        return tuple(snapshots)

    def post(self, client, action, payload):
        start = time.monotonic()
        result = client.post(self.branch + action, json=payload)
        self.wall.append((action, result.status_code, round(time.monotonic() - start, 3)))
        return result

    def preview(self, client, **fields):
        response = self.post(client, "preview", fields)
        assert response.status_code == 200, (response.status_code, response.text[:300])
        return response.json()

    def token(self, client, names):
        seen = self.preview(client, for_apply=True)
        assert sorted(item["path"] for item in seen["files"]) == sorted(names), seen["files"][:3]
        token = seen.get("preview_id")
        assert isinstance(token, str) and len(token) == 43, seen.get("apply_disabled")
        return token

    def rejected(self, client, token, files, *, codes=(409,)):
        before = self.snapshot()
        res = self.post(client, "apply", {"preview_id": token, "files": files})
        assert res.status_code in codes, (res.status_code, res.text[:300])
        assert res.headers.get("X-ChatCoder-Merge-State") is None, "ordinary refusal is not a recovery case"
        assert self.snapshot() == before, "rejected request changed heads, files, indexes, or journals"
        return res.status_code

    def published(self, client, token, files):
        before = self.snapshot()
        res = self.post(client, "apply", {"preview_id": token, "files": files})
        assert res.status_code == 200, (res.status_code, res.text[:300])
        got = res.json()
        names = sorted(row["path"] for row in files)
        assert got["ok"] is True and got["committed"] is True and sorted(got["written"]) == names, got
        assert self.git(self.main, "rev-parse", "HEAD^") == before[0][0][0]
        changed = self.git(self.main, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD")
        assert sorted(changed.decode().split("\0")[:-1]) == names, changed
        after = self.snapshot()
        assert before[1] == after[1], "publication changed the source repository"
        assert not after[0][2], "successful publication retained a recovery directory"

    def start_lifecycle(self, client):
        self.put(self.source, "data.txt", b"incoming\r\n")
        self.commit(self.source, ["data.txt"])
        before = self.snapshot()
        old = self.preview(client)
        assert [item["path"] for item in old["files"]] == ["data.txt"]
        assert "preview_id" not in old and "apply_disabled" not in old
        self.rejected(client, None, [{"path": "data.txt", "content": "incoming\n"}])
        assert self.snapshot() == before
        self.marks["ordinary_preview_never_authorizes"] = True
        return self.token(client, ["data.txt"])

    def finish_lifecycle(self, client, expired):
        changes = [{"path": "data.txt", "content": "incoming\n"}]
        self.rejected(client, expired, changes)
        self.marks["old_process_ticket_rejected"] = True
        token = self.token(client, ["data.txt"])
        self.git(self.source, "-c", "user.name=QA", "-c", "user.email=qa@localhost",
                 "commit", "--allow-empty", "-m", "synthetic later parent")
        # Tracked file contents are byte-identical, but the source ref changed.
        assert (self.source / "data.txt").read_bytes() == b"incoming\r\n"
        self.rejected(client, token, changes)
        self.marks["late_source_commit_rejected_without_byte_change"] = True
        self.published(client, self.token(client, ["data.txt"]),
                       [{"path": "data.txt", "content": "", "allow_empty": True}])
        assert (self.main / "data.txt").exists() and (self.main / "data.txt").stat().st_size == 0
        assert self.git(self.main, "show", "HEAD:data.txt") == b""
        self.marks["explicit_empty_published_not_deleted"] = True

    def guarded(self, client, name, body, *, preview_error=()):
        before = self.snapshot()
        response = self.post(client, "preview", {"for_apply": True})
        if response.status_code in preview_error:
            assert response.json()["error"]["code"] == f"http_{response.status_code}", response.text[:300]
            outcome = f"preview:{response.status_code}"
        else:
            assert response.status_code == 200, (response.status_code, response.text[:300])
            found = response.json()
            assert [item["path"] for item in found["files"]] == [name], found
            token = found.get("preview_id")
            if token:
                assert len(token) == 43
                status = self.rejected(client, token, [{"path": name, "content": body}],
                                       codes=(403, 409) if preview_error else (409,))
                outcome = f"apply:{status}"
            else:
                assert isinstance(found.get("apply_disabled"), str), found
                outcome = "preview:200"
        assert self.snapshot() == before
        return outcome

    def guards(self, client):
        self.put(self.source, "fresh.ignore", b"from source\n")
        self.git(self.source, "add", "-f", "--", "fresh.ignore")
        self.git(self.source, "-c", "user.name=QA", "-c", "user.email=qa@localhost",
                 "commit", "-m", "synthetic forced fixture")
        # Target's ignored work-in-progress must survive both the preview and refused apply.
        self.put(self.main, "fresh.ignore", b"local ignored\n")
        assert self.guarded(client, "fresh.ignore", "from source\n") == "preview:200"
        assert (self.main / "fresh.ignore").read_bytes() == b"local ignored\n"
        self.marks["ignored_same_name_preserved"] = True
        (self.main / "fresh.ignore").unlink()
        self.marks["ignored_absent_rejected_at"] = self.guarded(client, "fresh.ignore", "from source\n")
        assert not (self.main / "fresh.ignore").exists()
        # Revert only an own fixture with the normal Git API; no reset/rewrites.
        (self.source / "fresh.ignore").unlink()
        self.commit(self.source, ["fresh.ignore"])

        self.put(self.source, "plain.md", b"source\n")
        self.commit(self.source, ["plain.md"])
        self.put(self.main, "plain.md", b"untracked same name\n")
        assert self.guarded(client, "plain.md", "source\n") == "preview:200"
        assert (self.main / "plain.md").read_bytes() == b"untracked same name\n"
        self.marks["untracked_same_name_preserved"] = True
        (self.main / "plain.md").unlink()

        # The incoming blob is regular text, but explicitly marked executable in Git.
        use = "plain.md"
        self.git(self.source, "update-index", "--chmod=+x", "--", use)
        self.git(self.source, "-c", "user.name=QA", "-c", "user.email=qa@localhost",
                 "commit", "-m", "synthetic mode change")
        assert self.git(self.source, "ls-tree", "HEAD", "--", use).startswith(b"100755 ")
        self.marks["source_executable_rejected_at"] = self.guarded(
            client, use, "source\n", preview_error=(400, 409))
        assert not (self.main / use).exists()

        # A separate case: source is ordinary text, only target changed mode.
        (self.source / use).unlink()
        self.commit(self.source, [use])
        self.git(self.main, "update-index", "--chmod=+x", "--", "z.txt")
        self.git(self.main, "-c", "user.name=QA", "-c", "user.email=qa@localhost",
                 "commit", "-m", "synthetic target mode")
        self.put(self.source, "z.txt", b"source updated\n")
        self.commit(self.source, ["z.txt"])
        assert self.git(self.main, "ls-tree", "HEAD", "--", "z.txt").startswith(b"100755 ")
        self.marks["target_only_executable_rejected_at"] = self.guarded(
            client, "z.txt", "source updated\n", preview_error=(400, 409))
        assert (self.main / "z.txt").read_bytes() == b"base\n"

    def limit(self, client):
        names = [f"batch-{n:03}.txt" for n in range(129)]
        for n, name in enumerate(names):
            self.put(self.source, name, f"incoming-{n:03}\n".encode())
        self.commit(self.source, names)
        before = self.snapshot()
        refused = self.post(client, "preview", {"for_apply": True})
        if refused.status_code == 400:
            assert refused.json()["error"]["code"] == "http_400"
        else:
            assert refused.status_code == 200, (refused.status_code, refused.text[:300])
            result = refused.json()
            assert len(result["files"]) == 129 and not result.get("preview_id") and result.get("apply_disabled")
        assert self.snapshot() == before
        self.marks["129_rejected_at"] = f"preview:{refused.status_code}"
        last = names.pop()
        (self.source / last).unlink()
        self.commit(self.source, [last])
        values = [{"path": name, "content": f"incoming-{n:03}\n"} for n, name in enumerate(names)]
        self.published(client, self.token(client, names), values)
        assert len(values) == 128 and not (self.main / last).exists()
        assert all((self.main / row["path"]).read_bytes() == row["content"].encode() for row in values)
        self.marks["128_exact_files_committed_once"] = True


def lane(side, exe, suite):
    # Reuse the paired verification sandbox, seed, Git helpers, and server worktree registration.
    assert os.environ.get("GIT_ALLOW_PROTOCOL") == "" and os.environ.get("GIT_TERMINAL_PROMPT") == "0"
    saved = sys.argv
    sys.path.insert(0, str(TOOLS / "backend-qa"))
    try:
        sys.argv = [saved[0], side, str(exe), "to_main"]
        helpers = runpy.run_path(str(TOOLS / "backend-qa" / "worktree_apply_case.py"))
    finally:
        sys.argv = saved
    qa, db = helpers["qa"], helpers["db"]
    with qa.start("fresh", {}, [str(exe), "--init-empty"], db):
        pass
    helpers["seed"]()
    main = helpers["main"]
    if suite == "guards":
        (main / ".gitignore").write_bytes(b".chatcoder/\n*.ignore\n")
        helpers["commit"](main, [".gitignore"])
    cmd = [sys.executable, "-u", "-B", qa.__file__, "serve"] if side == "python" else [str(exe), "--writable"]

    @contextmanager
    def connect():
        with qa.start(side, {}, cmd, db) as base:
            with qa.httpx.Client(base_url=base+"/api/", trust_env=False, timeout=45) as client:
                yield client

    with connect() as client:
        res = client.post("projects/1/worktrees", json={"name": "boundaries", "branch": "dev/qa"})
        assert res.status_code == 200, res.text[:300]
        body = res.json()
        linked = Path(body["path"])
        assert linked == main / ".chatcoder/worktrees/boundaries"
        case = Case(helpers, linked, body["project_id"])
        if suite == "lifecycle":
            old = case.start_lifecycle(client)
        else:
            getattr(case, suite)(client)
    if suite == "lifecycle":
        with connect() as client:
            case.finish_lifecycle(client, old)
    expected = dict(suite=suite, marks=case.marks, seconds=case.wall)
    (Path.home() / "addon-out.json").write_text(json.dumps(expected), encoding="utf-8")


def main():
    if not __debug__:
        raise SystemExit("assertions are required")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--suite", choices=SUITES, action="append")
    parser.add_argument("--rust-only", action="store_true")
    parser.add_argument("--lane", choices=("python", "rust"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    assert sys.platform == "win32", "worktree publish only verified on Windows"
    assert exe.is_file() and exe.name == "chatcoder-server-rs.exe", "built Rust service executable required"
    if args.lane:
        assert len(args.suite or ()) == 1
        return lane(args.lane, exe, args.suite[0])
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    for suite in args.suite or SUITES:
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as temp:
            root = Path(temp).resolve() / "diff"
            common["source"](root, False)
            reports = {}
            for side in ("rust",) if args.rust_only else ("python", "rust"):
                profile = root / side
                profile.mkdir()
                env = common["isolated_env"](root)
                env.update(HOME=str(profile), USERPROFILE=str(profile),
                           DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db",
                           CHATCODER_WORKTREE_DATABASE=str(root / "server" / (side + ".db")),
                           CHATCODER_WORKTREE_ROOT=str(profile / "repo"),
                           CHATCODER_WORKTREE_MERGE="1", GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="")
                subprocess.run([sys.executable, "-I", "-B", "-u", __file__, "--lane", side,
                                "--exe", str(exe), "--suite", suite],
                               env=env, cwd=root / "server", check=True, timeout=200)
                reports[side] = json.loads((profile / "addon-out.json").read_text(encoding="utf-8"))
            # A refusal stage may differ across engines; never obscure it or treat it as equal.
            edits = {}
            if len(reports) == 2:
                a, b = (reports[s]["marks"] for s in ("python", "rust"))
                assert a.keys() == b.keys(), reports
                for key in a:
                    if a[key] != b[key]:
                        assert key in ("ignored_absent_rejected_at", "source_executable_rejected_at",
                                       "target_only_executable_rejected_at", "129_rejected_at"), reports
                        assert {a[key], b[key]} <= {
                            "apply:403", "apply:409", "preview:200", "preview:400", "preview:409"}, reports
                        edits[key] = {"python": a[key], "rust": b[key]}
            print(json.dumps(dict(suite=suite, results=reports, different_refusal_stage=edits)), flush=True)


if __name__ == "__main__":
    main()
