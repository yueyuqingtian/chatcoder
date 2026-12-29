"""plan-20261216-89：无远端的合成工作树，验证可恢复退役、无级联及重复请求。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import sqlite3
import time

import httpx
import differential as qa
from worktree_create_case import db, exe, git, home, project, root, seed, session, side, trees, unchanged

assert side == "rust" and qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
assert home.parent == qa.ROOT and root.parent == home


@contextmanager
def sql():
    with closing(sqlite3.connect(db, timeout=4)) as c, c:
        c.execute("PRAGMA foreign_keys=ON")
        yield c


@contextmanager
def server(label, writable=True):
    with qa.start(label, {}, [exe] + (["--writable"] if writable else []), db) as base:
        with httpx.Client(base_url=base + "/api/", trust_env=False, timeout=35) as client:
            yield client


def create(client, name):
    result = client.post(project, json={"name": name}).raise_for_status().json()
    path = Path(result["path"])
    assert path == trees/name and path.is_dir()
    return result["project_id"], f"projects/worktrees/{result['project_id']}", path


def verify(reply, path, branch):
    result = reply.raise_for_status().json()
    assert result["ok"] and result["branch"] == branch and result["branch_deleted"] is False
    backup = Path(result["retired_path"])
    assert backup.parent == trees and backup.name.startswith(".retired-")
    assert not path.exists() and (backup/".git").is_file()
    assert git("branch", "--show-current", cwd=backup) == branch
    assert git("rev-parse", "HEAD", cwd=backup) == git("rev-parse", "HEAD")
    assert (backup/"data.txt").read_text(encoding="utf8") == "committed\n"
    assert result["retained"]
    return result


def lifecycle():
    with server("retire") as client:
        pid, url, path = create(client, "中文-单仓")
        assert client.delete(url + "?force=1").status_code == 409
        assert client.delete(url + "?force=unexpected").status_code == 422
        assert client.delete("projects/worktrees/123456").status_code == 400
        assert client.delete("sessions/444/worktree").status_code == 400
        # 有未提交、未跟踪、被忽略和已暂存修改的工作树不可退役。
        original = (path/"data.txt").read_bytes()
        (path/"data.txt").write_bytes(b"editing")
        assert client.delete(url).status_code == 400
        assert (path/"data.txt").read_bytes() == b"editing"
        (path/"data.txt").write_bytes(original)
        (path/"new.txt").write_bytes(b"mine")
        assert client.delete(url).status_code == 400
        assert (path/"new.txt").read_bytes() == b"mine"
        (path/"new.txt").unlink()
        hidden = path/".chatcoder"
        hidden.mkdir()
        (hidden/"test.txt").write_bytes(b"keep")
        assert client.delete(url).status_code == 400
        assert (hidden/"test.txt").read_bytes() == b"keep"
        (hidden/"test.txt").unlink()
        hidden.rmdir()
        (path/"data.txt").write_bytes(b"staged\n")
        git("add", "--", "data.txt", cwd=path)
        assert client.delete(url).status_code == 400
        assert git("show", ":data.txt", cwd=path) == "staged"
        (path/"data.txt").write_bytes(original)
        git("add", "--", "data.txt", cwd=path)
        # 保护仍关联的会话；不自动级联。
        with sql() as c:
            c.execute("UPDATE sessions SET project_id=? WHERE id=4", [pid])
        assert client.delete(url).status_code == 409
        with sql() as c:
            assert c.execute("SELECT project_id FROM sessions WHERE id=4").fetchone() == (pid,)
            c.execute("UPDATE sessions SET project_id=1 WHERE id=4")
        git("worktree", "lock", str(path))
        assert client.delete(url).status_code == 409
        git("worktree", "unlock", str(path))
        start = time.perf_counter()
        with ThreadPoolExecutor(6) as pool:
            responses = list(pool.map(lambda _: client.delete(url), range(6)))
        statuses = [r.status_code for r in responses]
        assert statuses.count(200) == 1 and set(statuses) <= {200, 400, 409}, [(r.status_code, r.text[:160]) for r in responses]
        result = verify(next(r for r in responses if r.status_code == 200), path, "chatcoder/中文-单仓")
        assert result["deleted_sessions"] == 0 and result["detached"]
        assert client.delete(url).status_code == 400
        print("project: retained; 6 concurrent", statuses, "elapsed with verification ms", round((time.perf_counter()-start)*1000, 1))
        tree = client.post(session).raise_for_status().json()
        verify(client.delete(session), Path(tree["path"]), tree["branch"])
        assert client.delete(session).status_code == 400
        with sql() as c:
            assert c.execute("SELECT worktree_path FROM sessions WHERE id=1").fetchone() == (None,)
            assert c.execute("SELECT COUNT(*) FROM sessions").fetchone() == (4,)
            assert c.execute("SELECT COUNT(*) FROM projects WHERE id=?", [pid]).fetchone() == (0,)
            assert c.execute("SELECT COUNT(*) FROM audit_logs WHERE action='worktree.retired'").fetchone() == (2,)
        # 模拟最后一次 SQLite 提交未完成：已移动的树不能被当作失效项，也不得再移动一次。
        row = create(client, "resume")
        with sql() as c:
            c.execute("""CREATE TRIGGER stop_finish BEFORE DELETE ON projects WHEN OLD.name='resume'
                       BEGIN SELECT RAISE(ABORT,'fixture'); END""")
        reply = client.delete(row[1])
        assert reply.status_code == 409 and reply.json()["error"]["recovery_required"] is True, reply.text
        assert not row[2].exists()
        with sql() as c:
            info = json.loads(c.execute("SELECT detail FROM audit_logs WHERE action='worktree.retiring'").fetchone()[0])
            assert info["row"]["child"] == row[0]
            assert info["retained"] == reply.json()["error"]["retired_path"]
            c.execute("DROP TRIGGER stop_finish")
        assert client.post("projects/worktrees/cleanup-stale").raise_for_status().json()["cleaned"] == 0
    with server("resume") as client:
        result = verify(client.delete(row[1]), row[2], "chatcoder/resume")
        assert result["retired_path"] == info["retained"]
        print("session, branch, locked/dirty/ignored guards, incomplete transaction + restart: passed")


def cleanup():
    url = "projects/worktrees/cleanup-stale"
    with server("cleanup") as client:
        assert client.post(url).raise_for_status().json()["cleaned"] == 0
        alive, _, active = create(client, "active")
        with sql() as c:
            # 仅构造空登记和准确的创建凭单，不需要删仓库或移动现有目录。
            for i, name in [(50,"stale"),(51,"protected"),(52,"untagged")]:
                path = str(trees/name)
                c.execute("""INSERT INTO projects(id,name,path,parent_project_id,is_worktree,worktree_branch,auto_scan_rules,pinned,archived)
                             VALUES(?,?,?,1,1,?,0,0,0)""", [i,name,path,f"chatcoder/{name}"])
                if i != 52:
                    receipt = dict(project_id=1,name=name,session_id=None,branch=f"chatcoder/{name}",base=git("rev-parse","HEAD"))
                    c.execute("INSERT INTO audit_logs(action,detail) VALUES('worktree.created',?)",[json.dumps(receipt)])
            c.execute("UPDATE sessions SET project_id=51 WHERE id=3")
        first = client.post(url).raise_for_status().json()
        assert first["cleaned"] == 1 and first["stale"][0]["id"] == 50 and first["skipped"] >= 2, first
        assert client.post(url).raise_for_status().json()["cleaned"] == 0
        with sql() as c:
            assert c.execute("SELECT id FROM projects ORDER BY id").fetchall() == [(1,),(alive,),(51,),(52,)]
            assert c.execute("SELECT count(*) FROM sessions").fetchone() == (4,)
            assert c.execute("PRAGMA foreign_key_check").fetchall() == []
            assert c.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert (active/".git").exists()
    for label in ("readonly","disabled","scope"):
        if label == "disabled":
            os.environ["CHATCODER_WORKTREE_RETIRE"] = "0"
        if label == "scope":
            os.environ["CHATCODER_WORKTREE_RETIRE"] = "1"
            del os.environ["CHATCODER_WORKTREE_DATABASE"]
        with server(label, label != "readonly") as client:
            assert client.delete(f"projects/worktrees/{alive}").status_code == 403
            assert client.post(url).status_code == 403
        assert (active/".git").exists()
    print("cleanup: empty stale only, protected, unauthorized scope, read-only, integrity: passed")


if __name__ == "__main__":
    with qa.start("fresh", {}, [exe, "--init-empty"], db):
        pass
    seed()
    before = unchanged()
    os.environ["CHATCODER_WORKTREE_RETIRE"] = "1"
    lifecycle()
    cleanup()
    assert before == unchanged()
    print("main branch, index, uncommitted and untracked contents unchanged")
