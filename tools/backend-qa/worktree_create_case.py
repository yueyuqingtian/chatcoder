"""Only launched by tools/bench-rust-worktree-create.py with newly generated repositories."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time

import httpx
import differential as qa

side, exe = sys.argv[1:]
home = Path.home()
assert home.parent == qa.ROOT and side in ("python", "rust") and side == home.name
root = home / "repo"
db = qa.HERE / (side + ".db")
assert str(root) == os.environ["CHATCODER_WORKTREE_ROOT"]
assert str(db) == os.environ["CHATCODER_WORKTREE_DATABASE"]
assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
assert not root.exists() and not db.exists()
trees = root / ".chatcoder/worktrees"
events, samples, extra = [], [], {}
project = "projects/1/worktrees"
session = "sessions/1/worktree"
create = {"name": "测试-a", "branch": "local/qa-a", "repos":[str(root)]}


def git(*args, cwd=root):
    return subprocess.run(["git", *args], cwd=cwd, timeout=12, creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),
                          capture_output=True, stdin=subprocess.DEVNULL, check=True).stdout.decode().strip()


def seed():
    root.mkdir()
    git("init", "-q")
    (root/".gitignore").write_text(".chatcoder/\n",encoding="utf-8")
    (root/"data.txt").write_text("committed\n",encoding="utf-8")
    git("add", "--", ".gitignore", "data.txt")
    git("-c","user.name=QA","-c","user.email=qa@localhost","-c","commit.gpgsign=false","commit","-m","seed")
    (root/"data.txt").write_bytes(b"not yet committed\n")
    (root/"preserve.md").write_bytes(b"untracked\n")
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'qa',?,0,0,0,0)",[str(root)])
        for sid in [1, 2, 3, 4]:
            c.execute("""INSERT INTO sessions(id,title,status,project_id,pinned,permission_mode,
                 last_prompt_tokens,goal_status,goal_turns_used) VALUES(?, 'qa','idle',1,0,'readonly',0,'none',0)""",[sid])


def unchanged():
    return [git("rev-parse","HEAD"),git("--no-optional-locks","status","--porcelain"),
            *[hashlib.sha256((root/n).read_bytes()).hexdigest() for n in [".git/index",".gitignore","data.txt","preserve.md"]]]


def normalize(v):
    if isinstance(v, dict):
        return {k:normalize(i) for k,i in v.items()}
    if isinstance(v, list):
        return [normalize(i) for i in v]
    if isinstance(v, str):
        return v.replace(str(root), "$ROOT").replace(root.as_posix(),"$ROOT")
    return v


def exercise(client):
    def req(url, body=None, status=200):
        start=time.perf_counter()
        r=client.post(url,json=body) if body is not None else client.post(url)
        samples.append(round((time.perf_counter()-start)*1000,3))
        value = r.json()
        assert r.status_code==status, (url, r.status_code, normalize(value))
        events.append([url,status,normalize(value)])
        return value
    req("projects/999/worktrees",{},400)
    req("sessions/999/worktree",status=400)
    req(project,{"name":"bad:folder"},400)
    metric=lambda: client.get("diagnostics/performance").raise_for_status().json()["git"]["process_starts"]
    start=metric() if side=="rust" else 0
    a=req(project,create)
    if side=="rust":
        extra["project_processes"]=metric()-start
    assert a["count"]==1 and a["project_id"]==2
    assert Path(a["path"])==trees/create["name"]
    req("projects/2/worktrees",{"name":"nested"},400)
    start=metric() if side=="rust" else 0
    req(session)
    if side=="rust":
        extra["session_processes"]=metric()-start
    req(session,status=400)
    req("sessions/2/worktree?branch=qa-b")
    req(project,{"name":"third"})
    with closing(sqlite3.connect(db)) as c:
        persisted=[list(row) for row in c.execute("""SELECT id,name,path,parent_project_id,worktree_branch,is_worktree,
                  auto_scan_rules FROM projects WHERE is_worktree ORDER BY id""")]
        sessions=[list(row) for row in c.execute("SELECT id,worktree_path,permission_mode FROM sessions ORDER BY id")]
    assert len(persisted)==2 and len(sessions)==4
    events.extend([normalize(persisted),normalize(sessions)])
    for path,branch in [(create["name"],create["branch"]), ("session_1","chatcoder/session-1"),
                       ("session_2","qa-b"),("third","chatcoder/third")]:
        d=trees/path
        assert (d/".git").is_file()
        assert git("rev-parse","HEAD",cwd=d)==git("rev-parse","HEAD")
        assert git("branch","--show-current",cwd=d)==branch
        assert (d/"data.txt").read_text(encoding="utf8")=="committed\n"
        assert not (d/"preserve.md").exists()


def guards(client):
    for data,status in [({"name":".."},400),({"name":"dots","branch":"bad..name"},400),
                        ({"name":"unlisted","repos":[str(home)]},403),
                        ({"name":"group","repos":[str(root),str(home)]},409),
                        (create,400)]:
        r=client.post(project,json=data)
        assert r.status_code==status, (data,r.text)
    extra["refused"]=5
    with ThreadPoolExecutor(6) as pool:
        statuses=list(pool.map(lambda _:client.post(project,json={"name":"race"}).status_code,range(6)))
    assert statuses.count(200)==1 and set(statuses)<={200,400,409},statuses
    extra["parallel"]=statuses
    with closing(sqlite3.connect(db)) as c,c:
        assert c.execute("SELECT count(*) FROM projects WHERE name='race'").fetchone()[0]==1
        assert c.execute("SELECT count(*) FROM audit_logs WHERE action='worktree.created'").fetchone()[0]==5
        # 构造 Git 已成功、注册项目事务尚未提交的状态，后续不凭目录名猜测可接管。
        c.execute("UPDATE audit_logs SET action='worktree.prepared' WHERE json_extract(detail,'$.name')='race'")
        c.execute("DELETE FROM projects WHERE name='race' AND is_worktree=1")
    (trees/"race"/"new.txt").write_text("keep",encoding="utf8")


def restart(client):
    # 外部已编辑的树必须保留并拒绝接管。
    race={"name":"race"}
    r=client.post(project,json=race)
    assert r.status_code==409,r.text
    assert (trees/"race"/"new.txt").read_text()=="keep"
    assert not any(row.get("name")=="race" for row in client.get("projects").raise_for_status().json())
    # 仅清理本测试上一步新建的一行合成文件。
    (trees/"race"/"new.txt").unlink()
    mark=(trees/"race"/".git").stat().st_mtime_ns
    r=client.post(project,json=race)
    assert r.status_code==200,r.text
    assert (trees/"race"/".git").stat().st_mtime_ns==mark
    extra["pending"]="dirty refused, clean verified without checkout"
    assert client.post(project,json=race).status_code==400


def main():
    with qa.start("fresh",{},[exe,"--init-empty"],db):
        pass
    seed()
    before=unchanged()
    cmd=[sys.executable,"-u","-B",qa.__file__,"serve"] if side=="python" else [exe,"--writable"]
    with qa.start(side,{},cmd,db) as base:
        with httpx.Client(base_url=base+"/api/",trust_env=False,timeout=40) as client:
            exercise(client)
            if side=="rust":
                guards(client)
    if side=="rust":
        with qa.start("restart",{},cmd,db) as base:
            with httpx.Client(base_url=base+"/api/",trust_env=False,timeout=40) as client:
                restart(client)
        for label,flags in [("readonly",[]),("no-scope",["--writable"])]:
            if label=="no-scope":
                del os.environ["CHATCODER_WORKTREE_DATABASE"]
            with qa.start(label,{},[exe,*flags],db) as base:
                with httpx.Client(base_url=base+"/api/",trust_env=False,timeout=10) as client:
                    assert client.post(project,json={"name":"denied"}).status_code==403
                    assert client.post("sessions/4/worktree").status_code==403
            assert not (trees/"denied").exists() and not (trees/"session_4").exists()
        extra.update(readonly=2, scope=2)
    after=unchanged()
    assert before==after,[i for i in range(len(before)) if before[i]!=after[i]]
    (home/"out.json").write_text(json.dumps(dict(cases=events,ms=samples,extra=extra)),encoding="utf-8")
    print(side,len(events),"verified")


if __name__=="__main__":
    main()
