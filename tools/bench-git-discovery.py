"""两个独立的本地 Rust 可执行文件 ABBA 对比；相同临时仓库，读同一批文件，不使用快照。"""
import argparse
from contextlib import ExitStack,contextmanager
from pathlib import Path
from statistics import median
import json
import math
import os
import runpy
import subprocess
import tempfile
import time

import httpx

TOOLS=Path(__file__).resolve().parent
LINK=runpy.run_path(str(TOOLS/"bench-linked-worktrees.py"))


@contextmanager
def launch(exe,root,env):
    root.mkdir()
    db=root/"fixture.db"
    with (root/"server.log").open("wb") as log:
        proc=subprocess.Popen([str(exe),"--init-empty"],env={**env,"CHATCODER_SQLITE":str(db),"SERVER_PORT":"0"},
             cwd=root,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=log,creationflags=LINK["CREATE"])
        try:
            url=LINK["connect"](proc,db)
            with httpx.Client(base_url=url+"/api/",timeout=10,trust_env=False) as client:
                yield client
        finally:
            if proc.poll() is None:proc.terminate()
            proc.wait(timeout=5)


def seed(root,env):
    parent=root/"synthetic"
    parent.mkdir()
    for name in ("",".dummy","apps/b","apps/a","nested"):
        directory=parent/name
        directory.mkdir(parents=True,exist_ok=True)
        subprocess.run(["git","init","-q"],cwd=directory,env=env,stdin=subprocess.DEVNULL,
                      creationflags=LINK["CREATE"],check=True,capture_output=True,timeout=20)
        (directory/"content.md").write_text("fixture\n",encoding="utf8")
    for i in range(32):
        for j in range(18):
            directory=parent/f"tree-{i}"/f"d{j}"
            directory.mkdir(parents=True)
            (directory/"qa.md").write_text("synthetic\n",encoding="utf8")
    return parent


def read(client,pid):
    start=time.perf_counter()
    body=client.get("git/repos",params={"project_id":pid}).raise_for_status().json()
    elapsed=round((time.perf_counter()-start)*1000,3)
    assert [r["rel"] for r in body]==["","apps/a","apps/b","nested"]
    assert all(row["changes"]>0 for row in body)
    return elapsed,body


def launches(client):
    return client.get("diagnostics/performance").raise_for_status().json()["git"]["process_starts"]


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--baseline",type=Path,required=True)
    parser.add_argument("--rounds",type=int,default=20)
    parser.add_argument("--exe",type=Path,default=Path(os.environ.get("CARGO_TARGET_DIR",TOOLS.parent/"server-rs/target"))/"release"/
                        ("chatcoder-server-rs.exe" if os.name=="nt" else "chatcoder-server-rs"))
    args=parser.parse_args()
    examples=[p.resolve(strict=True) for p in (args.baseline,args.exe)]
    assert examples[0]!=examples[1] and all(p.name in ("chatcoder-server-rs","chatcoder-server-rs.exe") for p in examples)
    assert 1<=args.rounds<=100
    root=Path(tempfile.mkdtemp(prefix="chatcoder-qa-compare-git-")).resolve()
    assert root.parent==Path(tempfile.gettempdir()).resolve()
    env=LINK["COMMON"]["isolated_env"](root)
    repo=seed(root,env)
    with ExitStack() as stack:
        calls=[stack.enter_context(launch(exe,root/f"s{i}",env)) for i,exe in enumerate(examples)]
        ids=[c.post("projects",json={"name":"qa","path":str(repo)}).raise_for_status().json()["id"] for c in calls]
        initial=[launches(c) for c in calls]
        first=[read(c,p) for c,p in zip(calls,ids)]
        assert first[0][1]==first[1][1]
        data=[[],[]]
        for round_no in range(args.rounds):
            if round_no==args.rounds//2:
                (repo/"nested/new draft.txt").write_text("new",encoding="utf8")
            pair=[]
            for i in ([0,1] if round_no%2==0 else [1,0]):
                elapsed,body=read(calls[i],ids[i])
                assert body[-1]["changes"]==1+int(round_no>=args.rounds//2)
                pair.append(body)
                data[i].append(elapsed)
            assert pair[0]==pair[1]
        result={}
        for i,k in enumerate(["prior","candidate"]):
            count=launches(calls[i])-initial[i]
            assert count==4*(args.rounds+1)
            result[k]={"firstMs":first[i][0],"medianMs":round(median(data[i]),3),"p95Ms":sorted(data[i])[math.ceil(.95*len(data[i]))-1],
                "http":len(data[i])+1,"gitStarts":count}
        print(json.dumps(result))


if __name__=="__main__":
    main()
