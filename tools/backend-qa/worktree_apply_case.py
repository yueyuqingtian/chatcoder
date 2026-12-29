"""A fresh app DB and two disposable linked worktrees. Never pointed at the user's files."""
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


side, exe, mode = sys.argv[1:]
home = Path.home()
assert home.parent == qa.ROOT and side in ("python", "rust") and side == home.name
assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-") and mode in ("to_main", "from_main", "delete")
main = home / "repo"
db = qa.HERE / (side + ".db")
assert str(main) == os.environ["CHATCODER_WORKTREE_ROOT"] and os.environ["CHATCODER_WORKTREE_MERGE"]=="1"
assert str(db) == os.environ["CHATCODER_WORKTREE_DATABASE"]
assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
assert not main.exists() and not db.exists()
direction = "from_main" if mode=="from_main" else "to_main"
events = []


def git(cwd, *args):
    return subprocess.run(["git","--no-optional-locks","-c","core.quotepath=off",*args], cwd=cwd, timeout=15,
                          creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),
                          capture_output=True, stdin=subprocess.DEVNULL, check=True).stdout


def commit(cwd, names):
    git(cwd, "add", "--", *names)
    git(cwd, "-c","user.name=QA","-c","user.email=qa@localhost","commit","-m","synthetic")


def seed():
    main.mkdir()
    git(main,"init","-q","-b","main")
    git(main,"config","core.autocrlf","false")
    files = {".gitignore":b".chatcoder/\n","data.txt":b"base\r\n","remove.md":b"old\n","z.txt":b"base\n"}
    for name, data in files.items():
        (main/name).write_bytes(data)
    commit(main,files)
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'qa',?,0,0,0,0)",[str(main)])


def state(path):
    files = {f.relative_to(path).as_posix():hashlib.sha256(f.read_bytes()).hexdigest()
             for f in path.rglob("*") if not set(f.relative_to(path).parts)&{".git",".chatcoder"} and f.is_file()}
    return git(path,"rev-parse","HEAD"),git(path,"ls-files","--stage","-z"),git(path,"status","--porcelain=v1","-z"),files


def exercise(client):
    result=client.post("projects/1/worktrees",json={"name":"local","branch":"dev/qa"})
    assert result.status_code==200,result.text
    body=result.json()
    linked=Path(body["path"])
    assert linked==main/".chatcoder/worktrees/local"
    url=f"projects/worktrees/{body['project_id']}/merge/"
    target, source = (linked,main) if direction=="from_main" else (main,linked)
    (source/"remove.md").unlink()
    paths=["remove.md"]
    requested=[{"path":"remove.md","deleted":True}]
    if mode!="delete":
        (source/"data.txt").write_bytes(b"updated\r\n")
        (source/"z.txt").write_bytes(b"update\n")
        (source/"nested").mkdir()
        (source/"nested/new note.md").write_bytes("新增\n".encode())
        paths += ["data.txt","nested/new note.md","z.txt"]
        requested += [{"path":"data.txt","content":"updated\n"},{"path":"nested/new note.md","content":"新增\n"},
                      {"path":"z.txt","content":"update\n"}]
    commit(source, paths)
    (target/"other.md").write_bytes(b"staged\n")
    git(target,"add","--","other.md")
    (target/"other.md").write_bytes(b"staged\nunstaged\n")
    (target/"untracked.txt").write_bytes(b"untracked\n")
    fields={"direction":direction,"repo":""}
    initial=state(target),state(source)
    times=[]

    def post(action, payload):
        start=time.perf_counter()
        response=client.post(url+action,json=dict(fields,**payload))
        times.append((action,response.status_code,round((time.perf_counter()-start)*1000,1)))
        return response
    def preview():
        r=post("preview",{"for_apply":True})
        assert r.status_code==200,r.text
        p=r.json()
        assert p.get("preview_id") and len(p["preview_id"])==43,p
        assert sorted(f["path"] for f in p["files"])==sorted(paths),p["files"]
        events.append(["preview",sorted([f["path"],f["status"],f["binary"]] for f in p["files"])])
        return p["preview_id"]
    def rejected(payload):
        r=post("apply",payload)
        assert r.status_code==409,r.text
        events.append(["rejected",r.status_code])
    assert "preview_id" not in post("preview",{}).json()
    rejected({"files":requested})
    if mode=="to_main":
        if side=="rust":
            # > default Axum threshold reaches the receipt check; larger than our
            # transport budget is rejected before parsing. Neither can write.
            for size,status in ((3,409),(18,413)):
                r=post("apply",{"files":[{"path":"data.txt","content":"a"*(size*1024**2)}]})
                assert r.status_code==status,r.text
            assert initial==(state(target),state(source))
        tail=requested[-1]
        for bad in [requested[:-1],requested[:-1]+[dict(tail,content="<<<<<<< unfinished")],
                    requested[:-1]+[dict(tail,content="")],requested[:-1]+[dict(tail,path="DATA.TXT")],
                    requested[:-1]+[dict(tail,content=None)]]:
            token=preview()
            rejected({"preview_id":token,"files":bad})
            assert initial==(state(target),state(source))
        for path in (target/"data.txt",source/"z.txt"):
            token=preview()
            raw=path.read_bytes()
            path.write_bytes(b"E"*len(raw))
            edited=state(target),state(source)
            rejected({"preview_id":token,"files":requested})
            assert edited==(state(target),state(source))
            path.write_bytes(raw)
        token=preview()
        rejected({"direction":"from_main","preview_id":token,"files":requested})
    payload={"files":requested,"preview_id":preview()}
    assert initial==(state(target),state(source))
    with ThreadPoolExecutor(2) as executor:
        results=list(executor.map(lambda _:post("apply",payload),range(2)))
    assert sum(r.status_code==200 for r in results)==1,[(r.status_code,r.text) for r in results]
    assert all(r.status_code in (200,409) for r in results)
    ok=next(r.json() for r in results if r.status_code==200)
    assert ok["ok"] and ok["committed"] and sorted(ok["written"])==sorted(paths)
    rejected(payload)
    assert git(target,"rev-parse","HEAD^")==initial[0][0]
    assert git(target,"diff","--cached","--name-only")==b"other.md\n" and git(target,"show",":other.md")==b"staged\n"
    assert (target/"other.md").read_bytes()==b"staged\nunstaged\n"
    assert (target/"untracked.txt").read_bytes()==b"untracked\n"
    assert not (target/"remove.md").exists()
    if mode!="delete":
        assert (target/"data.txt").read_bytes()==b"updated\r\n"
        assert (target/"nested/new note.md").read_bytes()=="新增\n".encode()
        assert (target/"z.txt").read_bytes()==b"update\n"
    assert state(source)==initial[1]
    events.append(["publish",ok["committed"],sorted(ok["written"]),state(target)[-1]])
    print(side,mode,times,flush=True)
    return url


def run():
    with qa.start("fresh",{},[exe,"--init-empty"],db):
        pass
    seed()
    cmd=[sys.executable,"-u","-B",qa.__file__,"serve"] if side=="python" else [exe,"--writable"]
    with qa.start(side,{},cmd,db) as base:
        with httpx.Client(base_url=base+"/api/",trust_env=False,timeout=50) as client:
            url=exercise(client)
    if side=="rust" and mode=="to_main":
        for label,flags in [("readonly",[]),("missing-approval",["--writable"])]:
            if label=="missing-approval":
                del os.environ["CHATCODER_WORKTREE_MERGE"]
            with qa.start(label,{},[exe,*flags],db) as base:
                with httpx.Client(base_url=base+"/api/",trust_env=False,timeout=15) as client:
                    r=client.post(url+"apply",json={"files":[]})
                    assert r.status_code==403,r.text
        print("native-only readonly + no host approval: both 403")
    (home/"out.json").write_text(json.dumps(events),encoding="utf-8")


if __name__=="__main__":
    run()
