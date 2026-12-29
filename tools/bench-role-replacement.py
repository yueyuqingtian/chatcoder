"""仅在新建空库比对双后端的角色替换、旧式合并、在线回执与重开。不调用任何协作代理。"""
import argparse
import asyncio
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import shutil
import sqlite3
import subprocess
import sys
import sysconfig
import tempfile

import httpx
import websockets

TOOLS = Path(__file__).resolve().parent
ROOMS = "/api/collaboration/rooms"
ROOM = ROOMS + "/8"
INITIAL = {"planner": "chatcoder", "reviewer": "codex"}


def seed(db, project):
    members = [
        {"agent":"chatcoder","model":"1","name":"QA1","effort":"","roles":["planner"]},
        {"agent":"codex","model":"2","name":"QA2","effort":"","roles":["reviewer"]},
    ]
    initial = {"role_owners": INITIAL, "planner_agent": "chatcoder",
               "max_rework_rounds": 1, "auto_review": True}
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("""INSERT INTO projects (id,name,path,auto_scan_rules,pinned,archived,is_worktree)
                     VALUES (1,'合成项目',?,0,0,0,0)""",(str(project),))
        for rid in (8,9):
            c.execute("""INSERT INTO collaboration_rooms
                         (id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config)
                         VALUES (?,1,'旧标题',?,'{}',1700000000000,0,0,'relay',?)""",
                      (rid,json.dumps(members),json.dumps(initial)))
        c.execute("""INSERT INTO collaboration_rounds (id,room_id,prompt,jobs,started,running,mode)
                     VALUES (2,9,'合成','[]',1700000000000,1,'relay')""")


def verify_db(db, expected):
    with closing(sqlite3.connect(db)) as c:
        row=c.execute("SELECT title,members,roles_config FROM collaboration_rooms WHERE id=8").fetchone()
        assert row[0]==expected["title"]
        assert json.loads(row[1])==expected["members"]
        assert json.loads(row[2])==expected["roles_config"]
        assert json.loads(c.execute("SELECT roles_config FROM collaboration_rooms WHERE id=9").fetchone()[0])["role_owners"]==INITIAL
        assert c.execute("PRAGMA integrity_check").fetchall()==[("ok",)]
        assert c.execute("PRAGMA foreign_key_check").fetchall()==[]


def replacement(owners, **fields):
    return {"replace_role_owners": True, "roles_config": {"role_owners": owners, **fields}}


async def exercise(url, baseline, equivalent, receipts):
    log=[]
    async with httpx.AsyncClient(base_url=url, trust_env=False, timeout=8) as c:
        async def current():
            rooms=(await c.get(ROOMS)).raise_for_status().json()
            return next(r for r in rooms if r["id"]==8)

        before=await current()
        assert before["roles_config"]["role_owners"]==INITIAL
        async with websockets.connect("ws"+url[4:]+"/ws/collaboration/8",proxy=None) as ws:
            async def submit(payload, expected, *, owner="chatcoder", rounds=1, review=True, title="新标题"):
                response=await c.patch(ROOM,json=payload)
                assert response.status_code==200, (response.status_code,response.text[:150])
                receipt=response.json()
                message=json.loads(await asyncio.wait_for(ws.recv(),6))
                assert message["event"]=="room.updated" and message["payload"]==receipt
                assert receipt==await current()
                assert receipt["title"]==title
                assert receipt["roles_config"]==dict(role_owners=expected,planner_agent=owner,
                                                        max_rework_rounds=rounds,auto_review=review)
                for m in receipt["members"]:
                    assert set(m["roles"])=={r for r,v in expected.items() if v==m["agent"]}
                receipts.append({"request":payload, "response":receipt, "event":message})
                log.append(equivalent(receipt))
                return receipt

            old=await submit({"title":" 新标题 ", "roles_config":{"role_owners":{}}},INITIAL)
            if baseline:
                return log,old
            default={"planner":"chatcoder"}
            await submit(replacement({}),default)
            await submit({"title":" 新标题 "},default)
            await submit(replacement({"reviewer":"chatcoder"},auto_review="false",max_rework_rounds="3"),
                         {**default,"reviewer":"chatcoder"},rounds=3,review=False)
            await submit({"replace_role_owners":False,"roles_config":{"role_owners":{}}},
                         {**default,"reviewer":"chatcoder"})
            await submit(replacement({"backend":"chatcoder","planner":"codex"},planner_agent="codex",
                                     max_rework_rounds=0),{"backend":"chatcoder","planner":"codex"},
                         owner="codex",rounds=0)

            invalid = [
                {"replace_role_owners": True},
                {"replace_role_owners": True, "roles_config":{"planner_agent":"chatcoder"}},
                {"replace_role_owners": "true", "roles_config":{"role_owners":{}}},
                {"replace_role_owners": None, "roles_config":{"role_owners":{}}},
                replacement(None), replacement([]), replacement({"unknown":"chatcoder"}),
                replacement({"backend":"antigravity"}), replacement({"backend":"not-a-member"}),
                replacement({"planner":"codex"}, planner_agent="chatcoder"),
                replacement({},planner_agent="antigravity"), replacement({},max_rework_rounds=4),
                replacement({},max_rework_rounds=-1), replacement({},auto_review=None),
                replacement({},foo=True), {"title":" "},{"title":"题"*121},
            ]
            last=await current()
            for payload in invalid:
                result=await c.patch(ROOM,json={"title":"拒绝后应不变", **payload})
                assert result.status_code==422,(result.status_code,payload)
                assert await current()==last
                log.append(422)
            active=await c.patch(ROOMS+"/9",json=replacement({}))
            assert active.status_code==409,active.status_code
            log.append(409)
            # 前面的拒绝不能推送伪成功事件。
            final=await submit(dict(replacement({},planner_agent="codex"),title="🐬"*120),
                               {"planner":"codex"},owner="codex",title="🐬"*120)
            return log,final


def check(exe,baseline,output):
    sys.path.insert(0,str(TOOLS/"backend-qa"))
    import differential as qa
    assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-") and Path.home().parent==qa.ROOT
    results={}
    receipts={"python":[],"rust":[]}
    for lane, db in (("python",qa.SEED),("rust",qa.COPY)):
        assert not db.exists()
        with qa.start("fresh",{},[str(exe),"--init-empty"],db):
            pass
        seed(db,qa.ROOT/"workspace")
        # Windows 的 venv 启动器会派生真正的解释器。直接持有解释器进程，
        # 让上下文退出时等待的确是本次服务；SQLite 保留本进程 WAL 锚，收尾后再重开。
        launch = ("import runpy,site,sys;site.addsitedir(sys.argv.pop(1));"
                  "sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name='__main__')")
        cmd=([sys._base_executable,"-B","-u","-c",launch,sysconfig.get_path("purelib"),qa.__file__,"serve"]
             if lane=="python" else [str(exe),"--writable"])
        with closing(sqlite3.connect(db)) as anchor:
            assert anchor.execute("PRAGMA journal_mode=WAL").fetchone()[0]=="wal"
            assert anchor.execute("SELECT count(*) FROM collaboration_rooms").fetchone()==(2,)
            with qa.start(lane,{},cmd,db) as url:
                results[lane],final=asyncio.run(exercise(url,baseline,qa.equivalent,receipts[lane]))
            verify_db(db,final)
        verify_db(db,final)
        with qa.start("restart",{},[str(exe)],db) as url:
            response=httpx.get(url+ROOMS,trust_env=False,timeout=8).raise_for_status().json()
            assert next(r for r in response if r["id"]==8)==final
        print(lane,len(results[lane]),"HTTP/WS and database verified",flush=True)
    assert results["python"]==results["rust"]
    info={"checks":len(results["python"]),"baseline_owners_retained":baseline,
          "exe":sha256(exe.read_bytes()).hexdigest(),
          "router":sha256((qa.HERE/"app/gateway/routers/collaboration.py").read_bytes()).hexdigest()}
    if output:
        # 全部来自本脚本新建的本机合成房间。禁止覆盖已有文件。
        with output.open("x",encoding="utf8") as f:
            json.dump({"source":info,**receipts},f,ensure_ascii=False,indent=2)
    print(json.dumps(info))


def main():
    if not __debug__:
        raise SystemExit("需要启用断言")
    cli=argparse.ArgumentParser()
    cli.add_argument("--exe",type=Path,required=True)
    cli.add_argument("--baseline",action="store_true")
    cli.add_argument("--candidate",type=Path)
    cli.add_argument("--output", type=Path)
    cli.add_argument("--case",action="store_true")
    args=cli.parse_args()
    exe=args.exe.resolve(strict=True)
    if args.case:
        check(exe,args.baseline,args.output)
        return
    common=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
        root=Path(folder).resolve()/"diff"
        common["source"](root,False)
        if args.candidate:
            src=args.candidate.resolve(strict=True)
            assert src.name=="collaboration.py"
            shutil.copyfile(src,root/"server/app/gateway/routers/collaboration.py")
        env=common["isolated_env"](root)
        env.update(HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
                   NO_PROXY="127.0.0.1,localhost")
        cmd=[sys.executable,"-X","utf8","-B","-u",str(Path(__file__).resolve()),"--case","--exe",str(exe)]
        if args.baseline:
            cmd.append("--baseline")
        if args.output:
            cmd.extend(["--output",str(args.output.resolve())])
        subprocess.run(cmd,cwd=root/"server",env=env,timeout=145,check=True)


if __name__=="__main__":
    main()
