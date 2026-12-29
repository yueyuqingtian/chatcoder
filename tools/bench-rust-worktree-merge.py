"""只在临时 Git 仓库运行两方向工作树预览，核对索引、HEAD、对象库、未跟踪文件原样。"""
import argparse
from contextlib import closing
import hashlib
import httpx
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile
import time

tools=Path(__file__).resolve().parent
linked=runpy.run_path(str(tools/"bench-linked-worktrees.py"))
no_window=linked["CREATE"]


def run(exe):
    with tempfile.TemporaryDirectory(prefix="chatcoder-merge-") as tmp:
        root=Path(tmp)
        db=root/"isolated.db"
        repo,wt=root/"repo",root/"branch"
        repo.mkdir()
        env=linked["COMMON"]["isolated_env"](root)
        def git(where,*args):
            return subprocess.run(["git","--no-optional-locks","-C",str(where),*args],env=env,cwd=where,
                stdin=subprocess.DEVNULL,creationflags=no_window,check=True,capture_output=True,timeout=30).stdout
        def commit(d):
            git(d,"add","--",".")
            git(d,"-c","user.email=qa@localhost","-c","user.name=QA","-c","commit.gpgsign=false","commit","-qm","synthetic")
        def raw(name):
            return name.read_bytes()
        def snapshot():
            return {p.relative_to(root).as_posix():hashlib.sha256(raw(p)).hexdigest()
                    for d in [repo,wt] for p in d.rglob("*") if p.is_file()}
        git(repo,"init","-q","-b","main")
        git(repo,"config","core.autocrlf","false")
        content="head\n" + "".join(f"line-{i}\n" for i in range(30))+"tail\n"
        for key,src in [("对照 note.txt",content),("two.txt",content),("deleted.md","old"),("edit.md","old")]:
            (repo/key).write_bytes(src.encode())
        commit(repo)
        base=git(repo,"rev-parse","HEAD").decode().strip()
        git(repo,"worktree","add","-q","-b","feature",str(wt),"HEAD")
        (repo/"对照 note.txt").write_bytes(content.replace("head","ours").encode())
        (wt/"对照 note.txt").write_bytes(content.replace("tail","theirs").encode())
        for where,tag in [(repo,"ours"),(wt,"theirs")]:
            (where/"two.txt").write_bytes(content.replace("head",tag).replace("tail",tag).encode())
            commit(where)
        proc=subprocess.Popen([str(exe),"--init-empty"],env={**env,"CHATCODER_SQLITE":str(db),"SERVER_PORT":"0"},
                cwd=root,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,creationflags=no_window)
        try:
            url=linked["connect"](proc,db)
            with httpx.Client(base_url=url+"/api/",timeout=30,trust_env=False) as ac:
                def project(path):
                    return ac.post("projects",json={"name":path.name,"path":str(path)}).raise_for_status().json()["id"]
                main=project(repo)
                child=project(wt)
                with closing(sqlite3.connect(db)) as c,c:
                    c.execute("UPDATE projects SET is_worktree=1,parent_project_id=?,worktree_branch='feature' WHERE id=?",(main,child))
                def send(which="preview",code=200,**body):
                    r=ac.post(f"projects/worktrees/{child}/merge/"+which,json=body)
                    assert r.status_code==code,(r.status_code,code,r.text[:240])
                    return r.json()
                def starts():return ac.get("diagnostics/performance").json()["git"]["process_starts"]
                before=snapshot()
                count=starts()
                start=time.perf_counter()
                preview=send()
                ms=round((time.perf_counter()-start)*1000,1)
                launches=starts()-count
                rows={r["path"]:r for r in preview["files"]}
                assert preview["has_conflict"] and preview["branch"]=="feature"
                assert not preview["source_dirty"] and not preview["target_dirty"]
                assert rows["two.txt"]["conflict"] and rows["two.txt"]["merged"].count("<<<<<<<")==2,rows["two.txt"]
                assert rows["对照 note.txt"]["merged"]==content.replace("head","ours").replace("tail","theirs")
                blob=send("file",path="对照 note.txt")
                assert blob["base_rev"]==base and blob["base"]==content and blob["ours"].startswith("ours")
                assert blob["theirs"].endswith("theirs\n")
                rev=send("file",path="对照 note.txt",direction="from_main")
                assert rev["ours"]==blob["theirs"] and rev["theirs"]==blob["ours"]
                assert before==snapshot(),"clean pair mutated"
                (wt/"untracked file.md").write_bytes(b"new")
                (wt/"deleted.md").unlink()
                (wt/"edit.md").unlink()
                (repo/"edit.md").write_bytes(b"edited")
                (wt/"blob.bin").write_bytes(b"\x00\xff")
                (wt/".chatcoder").mkdir()
                (wt/".chatcoder/temp").write_bytes(b"not exposed")
                (repo/"target.md").write_bytes(b"note")
                before=snapshot()
                preview=send(repo=".")
                assert preview["source_dirty"] and preview["target_dirty"]
                rows={r["path"]:r for r in preview["files"]}
                assert ".chatcoder/temp" not in rows and "target.md" not in rows
                assert rows["blob.bin"]["binary"] and rows["blob.bin"]["needs_manual"]
                assert rows["untracked file.md"]["merged"]=="new"
                assert rows["deleted.md"]["status"]=="deleted" and not rows["deleted.md"]["conflict"]
                assert rows["edit.md"]["conflict"] and rows["edit.md"]["needs_manual"]
                assert send("file",path="untracked file.md")["theirs"]=="new"
                other=send(direction="from_main")
                assert any(r["path"]=="target.md" for r in other["files"])
                send(code=400,direction="wrong")
                send(code=400,repo="foreign")
                send("file",code=403,path=".git/HEAD")
                assert before==snapshot(),"dirty pair mutated"
                (wt/"large.md").write_bytes(b"a"*(512*1024+1))
                send("file",code=413,path="large.md")
                print(json.dumps(dict(clean=True,dirty=True,binary=True,multiConflict=True,
                        unchanged=True,realGitStarts=launches,firstMs=ms)))
        finally:
            if proc.poll() is None:proc.terminate()
            proc.wait(timeout=10)


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--exe",required=True,type=Path)
    args=cli.parse_args()
    run(args.exe.resolve(strict=True))
