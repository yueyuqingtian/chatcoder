"""仅在独立临时 Git 仓库对照比较接口、真实进程启动计数和保护边界。"""
import argparse
from contextlib import closing
import httpx
import json
import math
from pathlib import Path
import runpy
import sqlite3
import statistics
import subprocess
import tempfile
import time

tools=Path(__file__).resolve().parent
linked=runpy.run_path(str(tools/"bench-linked-worktrees.py"))
no_window=linked["CREATE"]


def run(exe,rounds):
    with tempfile.TemporaryDirectory(prefix="chatcoder-comparison-") as tmp:
        root=Path(tmp)
        db=root/"isolated.db"
        repo=root/"repo"
        repo.mkdir()
        env=linked["COMMON"]["isolated_env"](root)
        def git(*args):
            return subprocess.run(["git","-C",str(repo),*args],env=env,cwd=repo,
                stdin=subprocess.DEVNULL,creationflags=no_window,check=True,capture_output=True,timeout=30)
        git("init","-q")
        git("config","core.autocrlf","false")
        for key,src in [("a.txt","前一版\n"),("old path.txt","同一段\n"),("removed.txt","删除前"),("empty","原来有内容")]:
            (repo/key).write_bytes(src.encode())
        git("add","--",".")
        proc=subprocess.Popen([str(exe),"--init-empty"],env={**env,"CHATCODER_SQLITE":str(db),"SERVER_PORT":"0"},
                cwd=root,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,creationflags=no_window)
        try:
            url=linked["connect"](proc,db)
            with httpx.Client(base_url=url+"/api/",timeout=12,trust_env=False) as ac:
                pid=ac.post("projects",json={"name":"合成","path":str(repo)}).raise_for_status().json()["id"]
                with closing(sqlite3.connect(db)) as c,c:
                    c.execute("""INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode)
                        VALUES(1,?,'QA','[]','[]',0,0,0,'qa')""",(pid,))
                def compare(path,before=None,after=None,stage=True,status=200):
                    r=ac.get("preview/comparison",params={"project_id":pid,"room_id":1,"path":path,"staged":stage})
                    assert r.status_code==status,(path,r.status_code,status,r.text[:150])
                    if status==200:
                        assert r.json()==dict(before=before,after=after,path=path,deleted=after is None,truncated=False),path
                def starts():
                    return ac.get("diagnostics/performance").raise_for_status().json()["git"]["process_starts"]
                compare("a.txt",None,"前一版\n")
                git("-c","user.email=qa@localhost","-c","user.name=QA","-c","commit.gpgsign=false","commit","-qm","fixture")
                git("mv","old path.txt","new name.txt")
                git("rm","-q","removed.txt")
                (repo/"a.txt").write_bytes(b"staged\r\n")
                (repo/"empty").write_bytes(b"")
                (repo/"binary.bin").write_bytes(b"abc\x00xyz")
                (repo/"large.txt").write_bytes(b"x"*(512*1024+1))
                (repo/"new.txt").write_bytes(b"new")
                git("add","--",".")
                (repo/"a.txt").write_bytes(b"disk")
                compare("new name.txt","同一段\n","同一段\n")
                compare("new.txt",None,"new")
                compare("removed.txt","删除前",None)
                compare("empty","原来有内容","")
                compare("large.txt",status=413)
                compare("binary.bin",status=415)
                compare("missing",status=409)
                compare("a.txt","staged\r\n","disk",stage=False)
                result=[]
                start_count=starts()
                for _ in range(rounds):
                    began=time.perf_counter()
                    compare("a.txt","前一版\n","staged\r\n")
                    result.append((time.perf_counter()-began)*1000)
                delta=starts()-start_count
                (repo/"a.txt").write_bytes(b"externally restaged")
                git("add","--","a.txt")
                compare("a.txt","前一版\n","externally restaged")
                assert delta%rounds==0
                return dict(samples=rounds,starts=delta,perCall=delta//rounds,first=round(result[0],3),
                    p50=round(statistics.median(result),3),p95=round(sorted(result)[math.ceil(.95*rounds)-1],3))
        finally:
            if proc.poll() is None:proc.terminate()
            proc.wait(timeout=10)


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--exe",required=True,type=Path)
    cli.add_argument("--rounds",type=int,default=20)
    args=cli.parse_args()
    print(json.dumps(run(args.exe.resolve(strict=True),max(2,args.rounds))))
