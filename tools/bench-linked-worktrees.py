"""在新建临时目录下创建 A/B 两个 linked worktree，用真实 Git 与独立 Rust 服务验收。
--serve 输出一行 JSON；调用方须保持 stdin 打开，结束时发送换行或关闭管道。
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from queue import Queue
from statistics import median
import json
import math
import os
import runpy
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

import httpx

TOOLS=Path(__file__).resolve().parent
COMMON=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
CREATE=getattr(subprocess,"CREATE_NO_WINDOW",0)
FAST={"X-ChatCoder-Snapshot":"1"}
REFRESH={"X-ChatCoder-Snapshot":"refresh"}

def seed(root,env):
    src=root/"origin"
    src.mkdir()
    def git(*args):
        return subprocess.run(["git","-C",str(src),*args],env=env,cwd=src,
            stdin=subprocess.DEVNULL,creationflags=CREATE,check=True,capture_output=True,timeout=30)
    git("init","-q")
    for name in ("a.txt","b.txt","refresh.txt"):
        (src/name).write_text("v1\n",encoding="utf8")
    git("add","--",".")
    git("-c","user.email=qa@localhost","-c","user.name=QA","-c","commit.gpgsign=false","commit","-m","synthetic")
    for letter in ("a","b"):
        directory=root/letter
        git("worktree","add","-q","-b","qa-"+letter,str(directory),"HEAD")
        assert (directory/".git").is_file()
        (directory/(letter+".txt")).write_text("v2-"+letter+"\n",encoding="utf8")
        (directory/"notes").mkdir()
        (directory/"notes"/(letter+"-only.md")).write_text("only "+letter,encoding="utf8")


def connect(proc,db):
    ready=Queue()
    def listen():
        for line in proc.stdout:
            try:
                message=json.loads(line)
                if message.get("event")=="ready" and message.get("pid")==proc.pid:
                    ready.put(int(message["port"]))
            except (ValueError,AttributeError):
                continue
    threading.Thread(target=listen,daemon=True).start()
    port=ready.get(timeout=25)
    url="http://127.0.0.1:"+str(port)
    health=httpx.get(url+"/api/health",trust_env=False,timeout=4).raise_for_status().json()
    assert health["pid"]==proc.pid and Path(health["database"]["path"]).resolve()==db.resolve()
    return url


def create_projects(client,root,db):
    data={}
    for name in ("origin","a","b"):
        path=str(root/name)
        pid=client.post("projects",json={"name":"qa-"+name,"path":path}).raise_for_status().json()["id"]
        data[name]={"project_id":pid,"path":path}
    for name in ("a","b"):
        body={"title":"qa-"+name,"project_id":data["origin"]["project_id"]}
        sid=client.post("sessions",json=body).raise_for_status().json()["id"]
        data[name]["session_id"]=sid
        with sqlite3.connect(db) as c:
            c.execute("UPDATE sessions SET worktree_path=? WHERE id=?",(data[name]["path"],sid))
            c.execute("UPDATE projects SET parent_project_id=?,is_worktree=1,worktree_branch=? WHERE id=?",
                      (body["project_id"],"qa-"+name,data[name]["project_id"]))
    return data


def exercise(client,root,data,env):
    def launched():
        return client.get("diagnostics/performance").raise_for_status().json()["git"]["process_starts"]
    def paths(result,group):
        return {row["path"] for row in result[group]}
    def status(which,headers=None,via_session=False):
        params=({"project_id":data["origin"]["project_id"],"session_id":data[which]["session_id"]}
                if via_session else {"project_id":data[which]["project_id"]})
        t=time.perf_counter()
        body=client.get("git/status",params=params,headers=headers).raise_for_status().json()
        elapsed=1000*(time.perf_counter()-t)
        assert body["branch"]=="qa-"+which and Path(body["root"]).resolve()==root/which
        other="a" if which=="b" else "b"
        assert which+".txt" in paths(body,"unstaged") and other+".txt" not in paths(body,"unstaged")
        assert "notes/"+which+"-only.md" in paths(body,"untracked")
        assert "notes/"+other+"-only.md" not in paths(body,"untracked")
        return body,elapsed

    samples={}
    def sample(name,queries):
        before=launched()
        output=[fn() for fn in queries]
        elapsed=sorted(ms for _,ms in output)
        samples[name]={"http":len(output),"gitStarts":launched()-before,"firstMs":round(output[0][1],3),
                       "medianMs":round(median(elapsed),3),"p95Ms":round(elapsed[math.ceil(.95*len(elapsed))-1],3)}
        return [v for v,_ in output]

    sample("coldAB",[partial(status,key,FAST) for key in ("a","b")])
    sample("warmB",[partial(status,"b",FAST)]*20)
    assert samples["coldAB"]["gitStarts"]==2
    assert samples["warmB"]["gitStarts"]==0
    sample("plainB",[partial(status,"b")]*8)
    assert samples["plainB"]["gitStarts"]==8
    sample("sessionAB",[partial(status,key,FAST,True) for key in ("a","b")])
    private_b=Path((root/"b"/".git").read_text().split("gitdir: ",1)[1].strip())
    if not private_b.is_absolute():
        private_b=(root/"b"/private_b).resolve()
    assert private_b.resolve().is_relative_to(root)
    stamp=lambda:tuple((private_b/part).stat().st_mtime_ns for part in ("HEAD","index"))
    initial=stamp()
    (root/"b"/"refresh.txt").write_text("outside editor changed B\n",encoding="utf8")
    (root/"b"/"notes"/"new-note.md").write_text("meaningful draft\n",encoding="utf8")
    fresh=sample("refreshB",[partial(status,"b",REFRESH,True)])[0]
    assert "refresh.txt" in paths(fresh,"unstaged") and "notes/new-note.md" in paths(fresh,"untracked")
    assert initial==stamp()
    direct=sample("afterRefresh",[partial(status,"b",FAST),partial(status,"a",FAST)])
    assert "refresh.txt" in paths(direct[0],"unstaged")
    assert "refresh.txt" not in paths(direct[1],"unstaged")
    assert samples["refreshB"]["gitStarts"]==1
    status("b",REFRESH)
    # 预热 HTTP 连接，避免客户端首次连接开销跨越 TTL。
    with ThreadPoolExecutor(max_workers=8) as workers:
        list(workers.map(lambda _:launched(),range(8)))
        gate=threading.Barrier(8,timeout=10)
        def batch(_):
            gate.wait()
            return status("b",FAST)
        before=launched()
        replies=list(workers.map(batch,range(8)))
        count=launched()-before
    assert count==1 and all(r==replies[0][0] for r,_ in replies)
    samples["concurrentB"]={"http":len(replies),"gitStarts":count,
        "medianMs":round(median(t for _,t in replies),3),"maxMs":round(max(t for _,t in replies),3)}
    start=launched()
    parent=data["origin"]["project_id"]
    items=client.get(f"projects/{parent}/worktrees").raise_for_status().json()
    assert [x["branch"] for x in items]==["qa-a","qa-b"]
    for letter,row in zip(("a","b"),items):
        assert row["dirty"] and row["ahead"]==0 and row["behind"]==0
        project_id=data[letter]["project_id"]
        members=client.get(f"projects/worktrees/{project_id}/repos").raise_for_status().json()
        assert members[0]["branch"]=="qa-"+letter and members[0]["dirty"]
        assert Path(members[0]["source"]).resolve()==root/"origin"
    samples["membersAB"]={"http":3,"gitStarts":launched()-start}
    # 创建真实本地合并冲突，不去触碰任何已有仓库；A/B 都仅在本次临时目录中。
    hooks=root/"empty-hooks"
    hooks.mkdir()
    def git(letter,*args,ok=True):
        directory=root/letter
        assert directory.resolve().parent==root and directory.name in {"a","b"}
        result=subprocess.run(["git","-c",f"core.hooksPath={hooks}","-c","user.name=QA","-c","user.email=qa@localhost",
            "-c","commit.gpgsign=false","-C",str(directory),*args],env=env,cwd=directory,stdin=subprocess.DEVNULL,
            creationflags=CREATE,capture_output=True,timeout=30)
        assert (result.returncode==0)==ok
    for letter in ("a","b"):
        (root/letter/"merge-case.txt").write_text("synthetic-"+letter+"\n",encoding="utf8")
        git(letter,"add","--","merge-case.txt")
        git(letter,"commit","-m","synthetic conflict "+letter)
    git("b","merge","--no-commit","qa-a",ok=False)
    assert (private_b/"MERGE_HEAD").is_file()
    states=sample("conflictAB",[partial(status,key,REFRESH) for key in ("a","b")])
    assert states[0]["state"]=="normal" and states[1]["state"]=="merging"
    assert paths(states[1],"conflicts")=={"merge-case.txt"}
    assert samples["conflictAB"]["gitStarts"]==2
    git("b","merge","--abort")
    assert status("b",REFRESH)[0]["state"]=="normal"
    return {"pass":True,"linkedWorktrees":2,"unstagedDistinct":True,"untrackedDistinct":True,
            "privateGitMetadataUnchanged":True,"externalEditVisible":True,"samples":samples}


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--serve",action="store_true")
    parser.add_argument("--exe",type=Path,default=Path(os.environ.get("CARGO_TARGET_DIR",TOOLS.parent/"server-rs/target"))/"release"/
                        ("chatcoder-server-rs.exe" if os.name=="nt" else "chatcoder-server-rs"))
    args=parser.parse_args()
    exe=args.exe.resolve(strict=True)
    root=Path(tempfile.mkdtemp(prefix="chatcoder-qa-linked-")).resolve()
    assert root.parent==Path(tempfile.gettempdir()).resolve()
    env=COMMON["isolated_env"](root)
    db=root/"isolated.db"
    seed(root,env)
    with (root/"sidecar.log").open("wb") as log:
        proc=subprocess.Popen([str(exe),"--init-empty"],env={**env,"CHATCODER_SQLITE":str(db),"SERVER_PORT":"0"},
             cwd=root,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=log,creationflags=CREATE)
        try:
            url=connect(proc,db)
            with httpx.Client(base_url=url+"/api/",timeout=15,trust_env=False) as client:
                data=create_projects(client,root,db)
                if args.serve:
                    print(json.dumps({"url":url,**data}),flush=True)
                    done=threading.Event()
                    def stop():
                        sys.stdin.readline()
                        done.set()
                    threading.Thread(target=stop,daemon=True).start()
                    done.wait(900)
                else:
                    result=exercise(client,root,data,env)
                    print(json.dumps(result),flush=True)
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__=="__main__":
    main()
