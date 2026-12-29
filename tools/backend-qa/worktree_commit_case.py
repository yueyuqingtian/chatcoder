"""plan-20261216-90：合并前提交仅在新建的、无远端的双树执行。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
import hashlib
import json
import os
import sys
import time

import httpx
import differential as qa
from worktree_create_case import db, exe, git, home, project, root, seed, side, trees, unchanged

assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
assert home.parent == qa.ROOT and root.parent == home
events, samples, extra = [], [], {}
rust = side == "rust"


@contextmanager
def server(label, writable=True):
    cmd = [exe] + (["--writable"] if writable else []) if rust else [sys.executable, "-u", "-B", qa.__file__, "serve"]
    with qa.start(label, {}, cmd, db) as base:
        with httpx.Client(base_url=base + "/api/", trust_env=False, timeout=40) as client:
            yield client


def frozen(path):
    index = Path(git("rev-parse", "--absolute-git-dir", cwd=path))/"index"
    assert index.resolve().is_relative_to((root/".git").resolve())
    return (git("rev-parse","HEAD",cwd=path), hashlib.sha256(index.read_bytes()).hexdigest(),
            git("--no-optional-locks", "status", "--porcelain", cwd=path),
            hashlib.sha256((path/"data.txt").read_bytes()).hexdigest() if (path/"data.txt").exists() else None)


def stable(path):
    private = Path(git("rev-parse", "--absolute-git-dir", cwd=path))
    assert private.resolve().is_relative_to((root/".git").resolve())
    assert not (private/"index.lock").exists() and not list(private.glob("chatcoder-merge-*"))
    assert git("--no-optional-locks","status","--porcelain",cwd=path) == ""
    return [git("rev-parse","HEAD^{tree}",cwd=path),git("log","-1","--format=%s",cwd=path)]


def lifecycle(client):
    made = client.post(project, json={"name":"本机记录"}).raise_for_status().json()
    path = Path(made["path"])
    assert path == trees/"本机记录" and path.is_dir()
    base = f"projects/worktrees/{made['project_id']}/commit"
    before = unchanged()

    def request(fields, committed):
        start = time.perf_counter()
        r = client.post(base,json=fields)
        samples.append(round((time.perf_counter()-start)*1000, 1))
        assert r.status_code == 200, (fields,r.status_code,r.text[:180])
        value = r.json()
        assert value["ok"] and value["committed"] is committed
        events.append(value)

    request({"side":"worktree","repo":"."}, False)
    (path/"data.txt").write_bytes(b"ordinary\n")
    request({"side":"worktree","message":"本机提交"}, True)
    events.append(stable(path))
    assert git("show", "HEAD:data.txt",cwd=path) == "ordinary"
    (path/"new item.txt").write_bytes(b"staged\n")
    git("add", "--", "new item.txt", cwd=path)
    request({"side":"worktree"}, True)
    events.append(stable(path))
    assert git("show", "HEAD:new item.txt",cwd=path) == "staged"
    (path/"new item.txt").unlink()
    git("add", "--", "new item.txt",cwd=path)
    request({"side":"worktree"}, True)
    events.append(stable(path))
    assert "new item" not in git("ls-tree","-r","--name-only","HEAD",cwd=path)
    assert before == unchanged()
    linked = frozen(path)
    git("add","--","preserve.md")
    request({"side":"main","message":"主工作区提交"}, True)
    events.append(stable(root))
    assert git("show", "HEAD:preserve.md") == "untracked"
    assert linked == frozen(path)
    request({"side":"main"}, False)
    assert len(events) == 10
    return path,base


def guards(client,path,url):
    def denied(status, fields=None):
        before = frozen(path),frozen(root)
        r = client.post(url,json={} if fields is None else fields)
        assert r.status_code == status, (r.status_code,r.text[:160])
        assert (frozen(path),frozen(root)) == before

    denied(422, {"side":"other"})
    denied(422, {"message":"first\nsecond"})
    denied(422, {"direction":"to_main"})
    denied(403, {"repo":"other"})
    (path/"unknown.txt").write_bytes(b"do not include")
    denied(409)
    assert (path/"unknown.txt").read_bytes() == b"do not include"
    (path/"unknown.txt").unlink()
    current = (path/"data.txt").read_bytes()
    (path/"data.txt").unlink()
    denied(409)
    (path/"data.txt").write_bytes(b"staged\n")
    git("add","--","data.txt",cwd=path)
    (path/"data.txt").write_bytes(b"editor\n")
    denied(409)
    assert git("show",":data.txt",cwd=path) == "staged"
    (path/"data.txt").write_bytes(current)
    git("add","--","data.txt",cwd=path)
    (path/"data.txt").write_bytes(b"writer\n")
    private = Path(git("rev-parse","--absolute-git-dir",cwd=path))
    assert private.resolve().is_relative_to((root/".git").resolve())
    with (private/"index.lock").open("xb") as lock:
        lock.write(b"busy")
        lock.flush()
        denied(409)
    assert (private/"index.lock").read_bytes() == b"busy"
    (private/"index.lock").unlink()
    # 两侧分支指针压入 packed-refs，必须仍由 Git 确认真实分支与版本。
    git("pack-refs", "--all")
    parent = git("rev-parse","HEAD",cwd=path)
    with ThreadPoolExecutor(6) as pool:
        responses = list(pool.map(lambda _:client.post(url,json={"message":"once"}), range(6)))
    statuses = [r.status_code for r in responses]
    assert statuses.count(200) == 1 and set(statuses) <= {200,409}, statuses
    assert git("rev-parse","HEAD^",cwd=path) == parent
    assert stable(path)[1] == "once"
    assert git("show","HEAD:data.txt",cwd=path) == "writer"
    extra.update(parallel=statuses, guards=8)


def paired(client,rounds):
    assert rust and 1 <= rounds <= 10
    made=client.post(project,json={"name":"本机记录"}).raise_for_status().json()
    path=Path(made["path"])
    assert path == trees/"本机记录" and path.is_dir()
    route=f"projects/worktrees/{made['project_id']}/commit"
    result={"write_ms":[],"write_processes":[],"empty_ms":[],"empty_processes":[],"trees":[]}
    before=unchanged()

    def metric():
        return client.get("diagnostics/performance").raise_for_status().json()["git"]["process_starts"]

    for n in range(rounds+1):
        key="write" if n else "empty"
        parent=git("rev-parse","HEAD",cwd=path)
        if n:
            (path/"data.txt").write_bytes(f"QA:{n}\n".encode())
        count=metric()
        t=time.perf_counter()
        reply=client.post(route,json={"side":"worktree","message":f"case #{n}"})
        result[key+"_ms"].append(round((time.perf_counter()-t)*1000,3))
        result[key+"_processes"].append(metric()-count)
        assert reply.status_code==200 and reply.json()["committed"]==bool(n),reply.text[:120]
        if n:
            assert git("rev-parse","HEAD^",cwd=path)==parent
            assert git("show","HEAD:data.txt",cwd=path)==f"QA:{n}"
        else:
            assert git("rev-parse","HEAD",cwd=path)==parent
        result["trees"].append(stable(path)[0])
    assert unchanged()==before
    return result


if __name__ == "__main__":
    with qa.start("fresh", {}, [exe,"--init-empty"], db):
        pass
    seed()
    os.environ["CHATCODER_WORKTREE_COMMIT"] = "1"
    with server(side) as client:
        if os.environ.get("CHATCODER_BENCH_COMMITS"):
            report = paired(client, int(os.environ["CHATCODER_BENCH_COMMITS"]))
            (home/"out.json").write_text(json.dumps(report),encoding="utf8")
            sys.exit(0)
        path, url = lifecycle(client)
        if rust:
            guards(client,path,url)
    if rust:
        for label in ("readonly","disabled","scope"):
            if label == "disabled":
                os.environ["CHATCODER_WORKTREE_COMMIT"] = "0"
            if label == "scope":
                os.environ["CHATCODER_WORKTREE_COMMIT"] = "1"
                del os.environ["CHATCODER_WORKTREE_DATABASE"]
            before = frozen(path)
            with server(label,label!="readonly") as client:
                assert client.post(url,json={}).status_code == 403
            assert frozen(path) == before
        extra["authorization"] = 3
    (home/"out.json").write_text(json.dumps(dict(cases=events,ms=samples,extra=extra)),encoding="utf-8")
    print(side,len(events),"commits and trees verified")
