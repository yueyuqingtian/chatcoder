"""双端真实 Git 已提交版本合并预览。检查干净工作树相同响应，不启动写入型合并。"""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import subprocess


def seed(root):
    assert root.parent.name.startswith("chatcoder-synthetic-") and root.name=="diff"
    left,right=root/"merge-origin",root/"merge-linked"
    left.mkdir()
    def git(path,*args):
        subprocess.run(["git","-C",str(path),*args],capture_output=True,timeout=25,
                       creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),check=True)
    def commit(where):
        git(where,"add","--",".")
        git(where,"-c","user.name=QA","-c","user.email=qa@localhost","-c","commit.gpgsign=false","commit","-qm","synthetic")
    git(left,"init","-q","-b","main")
    git(left,"config","core.autocrlf","false")
    old="base\n"+"line\n"*25+"end\n"
    (left/"shared.md").write_bytes(old.encode())
    (left/"remove.md").write_bytes(b"deleted\n")
    commit(left)
    git(left,"worktree","add","-q","-b","qa",str(right),"HEAD")
    (left/"shared.md").write_bytes(old.replace("base","left").encode())
    (left/"origin.md").write_bytes(b"main\n")
    (right/"shared.md").write_bytes(old.replace("end","right").encode())
    (right/"new note.md").write_bytes(b"linked\n")
    (right/"remove.md").unlink()
    commit(left)
    commit(right)


async def verify(req,db,root):
    assert root.parent.name.startswith("chatcoder-synthetic-") and root.name=="diff"
    assert Path(db).resolve().is_relative_to(root.resolve())
    with closing(sqlite3.connect(db)) as c,c:
        c.executemany("""INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree,parent_project_id,worktree_branch)
                        VALUES(?,'merge',?,0,0,0,?,?,?)""",[
            (9301,str(root/"merge-origin"),0,None,None),(9302,str(root/"merge-linked"),1,9301,"qa")])
    join="projects/worktrees/9302/merge/"
    try:
        for direction in ("to_main","from_main"):
            p=await req("POST",join+"preview",{"direction":direction})
            assert p["ok"] and not p["has_conflict"] and not p["target_dirty"] and not p["source_dirty"]
            v=await req("POST",join+"file",{"direction":direction,"path":"shared.md"})
            assert v["base"].startswith("base") and v["theirs"]!=v["ours"]
        for path in ["remove.md","new note.md","missing.md"]:
            await req("POST",join+"file",{"path":path})
        await req("POST",join+"preview",{"direction":"invalid"})
        await req("POST",join+"file",{"repo":"missing","path":"test"})
        await req("POST","projects/worktrees/9301/merge/preview",{})
        await req("POST","projects/worktrees/9999/merge/file",{"path":"test"})
    finally:
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("DELETE FROM projects WHERE id IN(9301,9302)")
