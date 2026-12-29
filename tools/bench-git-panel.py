"""本地合成仓的 Git 面板 API 回环 ABBA，既不读取用户仓，也不连接任何远端。"""
import argparse
from contextlib import closing, ExitStack
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile

TOOLS = Path(__file__).resolve().parent
SERVICES = runpy.run_path(str(TOOLS / "bench-session-worktrees.py"))
CORE = SERVICES["CORE"]
BASE = {"services/git_service.py": "09a7ecf495a0074a52e9fd1f132161ba7ded6a7b885867bbf9da4d13a6b70330"}
EXTRA = ("services/git_transport.py", "services/git_repository.py")
CASES = {
    "single": (100, "status-all"), "multi": (101, "status-all"),
    "diff": (100, "diff-stat"), "multiple_diff": (101, "diff-stat"),
    "single_root": (100, "status"), "repos": (101, "repos"), "multi_child": (101, "status"),
    "inner": (102, "status-all"), "inner_diff": (102, "diff-stat"),
    "initial": (103, "status-all"), "initial_diff": (103, "diff-stat"),
    "detached": (104, "status-all"), "detached_diff": (104, "diff-stat"),
    "worktree": (105, "status-all"), "worktree_diff": (105, "diff-stat"),
}
HOT = ("single", "multi", "diff", "multiple_diff")


def fixture(root, db):
    env = CORE["COMMON"]["isolated_env"](root)
    env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
    for name in ("profile", "local", "roaming", "workspace"):
        (root/name).mkdir(exist_ok=True)

    def git(repo, *args):
        assert repo.resolve().is_relative_to(root)
        result = subprocess.run(["git", *args], cwd=repo, env=env, timeout=25, capture_output=True,
                                stdin=subprocess.DEVNULL, creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        assert result.returncode==0, args[0]

    def write(folder, name, text):
        (folder/name).write_text(text, encoding="utf8", newline="\n")

    def seed(folder, *, initial=False):
        folder.mkdir(parents=True)
        git(folder, "init", "-b", "main")
        git(folder, "config", "user.name", "local")
        git(folder, "config", "user.email", "fixture@local")
        git(folder, "config", "core.autocrlf", "false")
        write(folder, "first.txt", "base\n")
        write(folder, "rename.txt", "before\n")
        git(folder, "add", "--", "first.txt", "rename.txt")
        if not initial:
            git(folder, "commit", "-m", "fixture")
            git(folder, "mv", "rename.txt", "新 名字.txt")
            write(folder, "first.txt", "index\n")
            git(folder, "add", "--", "first.txt")
        write(folder, "first.txt", "work tree\n+ second line\n")
        write(folder, "另一份.txt", "untracked\n")

    single, multi = root / "单仓", root / "多仓"
    seed(single)
    inner = single / "another"
    inner.mkdir()
    write(inner, "x.txt", "inside\n")
    for name in ("ui","server","apps/web"):
        seed(multi/name)
    initial, detached, linked = root/"无提交", root/"游离", root/"独立工作树"
    seed(initial, initial=True)
    seed(detached)
    git(detached, "checkout", "--detach", "HEAD")
    git(single, "worktree", "add", "-b", "test-linked", str(linked), "HEAD")
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("PRAGMA foreign_keys=ON")
        for pid, directory in enumerate((single,multi,inner,initial,detached,linked),100):
            SERVICES["project"](c,pid,directory)
    return multi / "server"


def run(root, args):
    urls = {key:f"/api/git/{method}?project_id={pid}" for key,(pid,method) in CASES.items()}
    urls["multi_child"]+="&repo=apps%2Fweb"
    get=SERVICES["get"]
    with CORE["HISTORY"]["make_db"](root,2048,0) as (db,_), ExitStack() as stack:
        target=fixture(root,db)

        def lane(label,override):
            return stack.enter_context(CORE["service"](db,label,override,stamp=BASE,extras=EXTRA))
        a,af=lane("A",args.before)
        b,bf=lane("B",args.after)
        expected={}
        for key in urls:
            expected[key]=get(a,urls,key)[0]
            get(b,urls,key,expected)
        parsed={k:json.loads(v) for k,v in expected.items()}
        assert len(parsed["multi"]["repos"])==3 and len(parsed["repos"])==3
        assert len(parsed["multiple_diff"]["repos"])==3
        assert parsed["detached"]["detached"] and parsed["initial"]["staged"]
        assert parsed["single"]["staged"] and parsed["single"]["unstaged"]
        assert parsed["single"]["untracked"] and not parsed["single"]["clean"]
        assert parsed["worktree"]["clean"] and parsed["worktree"]["branch"]=="test-linked"
        assert parsed["multi_child"]["root"].replace(chr(92),"/").endswith("apps/web")
        samples=[]
        for name,client in (("A",a),("B",b),("B",b),("A",a)):
            row={"lane":name}
            for key in HOT:
                times=[get(client,urls,key,expected)[1] for _ in range(args.rounds)]
                row[key]=CORE["HISTORY"]["summary"](times)
            samples.append(row)
        (target/"new.txt").write_text("fresh\n",encoding="utf8")
        for key in ("multi","multiple_diff"):
            current=get(a,urls,key)[0]
            assert current!=expected[key] and current==get(b,urls,key)[0]
        return {"files":{"A":af,"B":bf},"cases":len(CASES),"identical":True,"fresh":True,
                "samples":samples,"bytes":{k:len(expected[k]) for k in HOT}}


if __name__=="__main__":
    if not __debug__:
        raise SystemExit("测试需要启用断言")
    cli=argparse.ArgumentParser()
    cli.add_argument("--before",type=Path,required=True)
    cli.add_argument("--after",type=Path)
    cli.add_argument("--rounds",type=int,default=20,choices=range(1,101))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as name:
        print(json.dumps(run(Path(name).resolve(),cli.parse_args()),separators=(",",":")))
