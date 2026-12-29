"""仅在新建的合成工作区与只读智能 HTTP 回环仓验证 fetch；不向任何远端写入。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from threading import Event, Thread
from time import perf_counter

import httpx
import differential as qa
from git_http_fixture import Registry

side, exe = sys.argv[1:]
rust = side=="rust"
home = Path.home()
assert home.parent==qa.ROOT and home.name==side and side in ("python","rust")
assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
db = qa.HERE/(side+".db")
origin = home/"upstream"
root = home/"repo"
tmp = home/"temporary"
assert not any(d.exists() for d in (db,origin,root,tmp))
assert os.environ["DATABASE_URL"]==f"sqlite+aiosqlite:///./{side}.db"
ref = "refs/remotes/origin/main"
url = "git/sync"
body = {"project_id":1,"action":"fetch","op_id":"合成-1"}
empty = {"phase":None,"percent":None}
results = []
times = []


def git(*args, cwd=origin, data=None, extra=None):
    return subprocess.run(["git",*args],cwd=cwd,
        env={**os.environ, **(extra or {})},timeout=18,input=data,
        capture_output=True,check=True,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)).stdout


def revise(n):
    (origin/"文档.md").write_bytes(f"fixture:{n}\n".encode())
    git("add","--","文档.md")
    git("-c","user.name=QA","-c","user.email=qa@localhost","-c","commit.gpgsign=false",
        "commit","-qm",f"fixture {n}")
    return git("rev-parse","HEAD")


def current():
    return git("rev-parse",ref,cwd=root)


def state():
    return [git("rev-parse","HEAD",cwd=root),git("ls-files","--stage",cwd=root),
            (root/"文档.md").read_bytes(),(root/"notes.txt").read_bytes()]


def prepare(address):
    origin.mkdir()
    tmp.mkdir()
    git("init","--initial-branch=main","-q")
    head = revise(0)
    git("clone","--single-branch","--branch","main","--no-tags","--",address,str(root),cwd=home)
    assert current()==head
    (root/"文档.md").write_bytes(b"staged\n")
    git("add","--","文档.md",cwd=root)
    (root/"文档.md").write_bytes(b"editor\n")
    (root/"notes.txt").write_bytes(b"keep")
    with qa.start("fresh",{},[exe,"--init-empty"],db):
        pass
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'qa',?,0,0,0,0)",[str(root)])
        c.execute("""INSERT INTO sessions(id,title,status,project_id,pinned,permission_mode,
            last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,'qa','idle',1,0,'readonly',0,'none',0)""")


@contextmanager
def service(label, writable=True):
    cmd = ([exe]+(["--writable"] if writable else [])) if rust else [sys.executable,"-u","-B",qa.__file__,"serve"]
    with qa.start(label,{},cmd,db) as base:
        with httpx.Client(base_url=base+"/api/",timeout=60,trust_env=False) as client:
            yield client


def ok(reply):
    assert reply.status_code==200,(reply.status_code,reply.text[:180])
    return reply.json()


def progress(client):
    return ok(client.get(url+"/progress",params={"op_id":body["op_id"]}))


def cancel(client,op_id=body["op_id"]):
    return ok(client.post(url+"/cancel",json={"op_id":op_id}))


def success(client,target,payload=body):
    started=perf_counter()
    reply=ok(client.post(url,json=payload))
    times.append(round(1000*(perf_counter()-started),2))
    assert reply=={"ok":True,"output":"完成","state":"normal","conflict":False,"conflicts":[]}, reply
    assert current()==target
    assert progress(client)==empty
    assert not list(tmp.iterdir())
    results.append(reply)


def blocked(client,server,do_cancel):
    before=current()
    ready,proceed=Event(),Event()
    server.delay=(ready,proceed)
    with ThreadPoolExecutor(1) as pool:
        future=pool.submit(client.post,url,json=body)
        try:
            assert ready.wait(12), "未进入本机智能 HTTP"
            seen=progress(client)
            assert seen["phase"]=="connecting" and seen["percent"] is None,seen
            results.append(seen)
            assert client.post(url,json=body).status_code==409
            assert cancel(client,"unrelated")=={"ok":True,"cancelled":False}
            if do_cancel:
                assert cancel(client)=={"ok":True,"cancelled":True}
        finally:
            server.delay=None
            proceed.set()
        response=future.result(timeout=20)
    assert progress(client)==empty
    if do_cancel:
        assert ok(response)=={"ok":True,"cancelled":True}
        assert current()==before
        assert not list(tmp.iterdir())
    else:
        results.append(ok(response))


def stale(client,server,reason):
    """上游读取在途时本地项目归档或配置改变，不能发布到旧作用域。"""
    before=current()
    config=root/".git/config"
    old=config.read_bytes()
    ready,proceed=Event(),Event()
    server.delay=(ready,proceed)
    with ThreadPoolExecutor(1) as pool:
        future=pool.submit(client.post,url,json=body)
        try:
            assert ready.wait(12)
            if reason=="config":
                config.write_bytes(old+b"\n# synthetic change\n")
            else:
                with closing(sqlite3.connect(db)) as c,c:
                    c.execute("UPDATE projects SET archived=1 WHERE id=1")
            server.delay=None
            proceed.set()
            response=future.result(timeout=20)
            assert response.status_code==(409 if reason=="config" else 403),response.status_code
            assert progress(client)==empty and current()==before
            assert not list(tmp.iterdir())
        finally:
            server.delay=None
            proceed.set()
            if reason=="config":
                config.write_bytes(old)
            else:
                with closing(sqlite3.connect(db)) as c,c:
                    c.execute("UPDATE projects SET archived=0 WHERE id=1")


def exercise(server,address):
    saved=state()
    with service(side) as client:
        results.append(progress(client))
        assert results[-1]==empty
        results.append(cancel(client))
        assert results[-1]=={"ok":True,"cancelled":False}
        assert client.get(url+"/progress").status_code==422
        assert client.post(url+"/cancel",json={"op_id":""}).status_code==422
        assert client.post(url,json=dict(body,op_id="文"*81)).status_code==422
        assert client.post(url,json=dict(body,project_id=127)).status_code==404
        target=revise(1)
        success(client,target)
        success(client,target,{"project_id":1,"action":"fetch"})
        git("pack-refs","--all",cwd=root)
        target=revise(2)
        blocked(client,server,False)
        assert current()==target and state()==saved
        success(client,target,dict(body,session_id=1,repo=""))
        assert state()==saved
        if rust:
            count=len(server.requests)
            assert client.post(url,json=dict(body,repo="elsewhere")).status_code==403
            assert client.post(url,json=dict(body,session_id=99)).status_code==403
            for action in ("push","pull"):
                # 对未授权动作只核对早期拒绝，替身无写入路由。
                assert client.post(url,json=dict(body,action=action)).status_code==409
            assert len(server.requests)==count
            next_rev=revise(3)
            blocked(client,server,True)
            assert current()==target
            success(client,next_rev)
            assert state()==saved
            revise(4)
            stale(client,server,"config")
            stale(client,server,"archive")
            assert state()==saved
            prev=current()
            # 临时仓的本地远端跟踪指针出现独立提交时，不能强制覆盖。
            tree=git("rev-parse","HEAD^{tree}",cwd=root).decode().strip()
            other=git("-c","user.name=QA","-c","user.email=qa@localhost",
                      "commit-tree",tree,"-m","local fixture",cwd=root).decode().strip()
            git("update-ref",ref,other,prev.decode().strip(),cwd=root)
            assert client.post(url,json=body).status_code==409
            assert current().decode().strip()==other and state()==saved
            assert not list(tmp.iterdir())
            git("fsck","--no-progress","--no-dangling",cwd=root)
    if rust:
        count=len(server.requests)
        for label in ("readonly","disabled","wrong-url","wrong-root"):
            if label=="disabled":
                os.environ["CHATCODER_GIT_FETCH"]="0"
            if label=="wrong-url":
                os.environ.update(CHATCODER_GIT_FETCH="1",CHATCODER_GIT_FETCH_URL=address+"/other")
            if label=="wrong-root":
                os.environ.update(CHATCODER_GIT_FETCH_URL=address,CHATCODER_WORKTREE_ROOT=str(origin))
            with service(label, label!="readonly") as client:
                assert client.post(url,json=body).status_code==403
            assert len(server.requests)==count and state()==saved
    print(side,"verified active progress, duplicate operation, fast-forward, repeat, packed refs;",
          "requests",len(server.requests),"ms",times)


if __name__=="__main__":
    with ThreadingHTTPServer(("127.0.0.1",0),Registry) as server:
        address=f"http://127.0.0.1:{server.server_port}/catalog.git"
        server.git,server.repo,server.requests=git,origin,[]
        thread=Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            os.environ.update(GIT_ALLOW_PROTOCOL="http",GIT_TERMINAL_PROMPT="0",
                CHATCODER_WORKTREE_ROOT=str(root), CHATCODER_WORKTREE_DATABASE=str(db),
                CHATCODER_GIT_FETCH="1",CHATCODER_GIT_FETCH_URL=address,
                CHATCODER_GIT_FETCH_ROOT=str(tmp),CHATCODER_GIT_FETCH_LOOPBACK="1")
            prepare(address)
            exercise(server,address)
            assert server.requests and all(status==200 for _,status in server.requests)
        finally:
            server.shutdown()
            thread.join(4)
    (home/"out.json").write_text(json.dumps(results[:7]),encoding="utf8")
