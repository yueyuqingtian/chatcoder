"""会话与工作树真实回环 API 对照；只使用新建的 SQLite、用户目录和本地 Git 仓。"""
import argparse
from contextlib import closing, ExitStack
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
CORE = runpy.run_path(str(TOOLS / "bench-python-history.py"))
BASE = {
    "gateway/routers/sessions.py":"10644a588ed926e82cec3dbb463ba9b927308100d599a6d23b7e9d75a2e77ba1",
    "services/session_service.py":"9f2e6a0c7dfb7e9cd8e12011428101796bac0adbdbdf1ac713e29f12eda6ad8d",
    "services/worktree_service.py":"bbbdea3261de3f8ad51e1367e8ff97bdda83e27ca629000b134c9d354cd78883",
}
EXTRA = (
    "services/session_assets.py", "services/session_removal.py", "services/worktree_git.py",
    "services/worktree_listing.py", "services/worktree_registry.py", "services/worktree_preview.py",
)
CARD_BASE = {
    "gateway/routers/sessions.py":"fb81cbe7f6b9f699946711706899bef4aaff462dcdafe943d8aa8f9a3cb6f070",
    "services/session_service.py":"8bab6395d87e1c81ba1a1450ead02ec1843bdef3e748861ea36eef77ce71ff04",
}
SESSIONS = {
    "small": "/api/sessions?project_id=1", "dense": "/api/sessions?project_id=100",
    "detail": "/api/sessions/100", "history": "/api/sessions/1", "empty": "/api/sessions/990",
    "archived": "/api/sessions?archived_only=true", "side": "/api/sessions/1/side-sessions",
    "not_found": "/api/sessions/999999", "blank": "/api/sessions/991",
    "active": "/api/sessions?project_id=101", "all": "/api/sessions?include_archived=true",
}
TREES = {
    "pair": "/api/projects/100/worktrees", "single": "/api/projects/101/worktrees",
    "stale": "/api/projects/102/worktrees", "none": "/api/projects/404/worktrees",
    "members": "/api/projects/worktrees/302/repos", "not_tree": "/api/projects/worktrees/101/repos",
    "missing": "/api/projects/worktrees/404/repos",
}
STATUS = {"not_found":404, "not_tree":400, "missing":400}


def project(c, pid, path, parent=None, branch=None):
    c.execute("""INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree,
              parent_project_id,worktree_branch) VALUES(?,?,?,0,0,0,?,?,?)""",
              [pid, f"目录 {pid}", str(path), int(parent is not None), parent, branch])


def sessions(c, root):
    project(c, 100, root/"dense")
    project(c, 101, root/"small")
    c.executemany("""INSERT INTO sessions
        (id, project_id, title, status, pinned, permission_mode, last_prompt_tokens, goal_status, goal_turns_used)
        VALUES(?,?,?,'active',0,'default',0,'none',0)""",
        ((i,100 if i<700 else 101,"合成会话 "+str(i)) for i in [*range(100,652),990,991]))
    c.executemany("""INSERT INTO turns(id,session_id,status,token_usage,started_at) VALUES(?,?,?,0,?)""",
            ((i*100+j,i,status,f"2026-11-{j+1:02d}") for i in range(100,652) for j,status in
             enumerate(("done","running","interrupted","awaiting_confirmation","running","awaiting_confirmation"))
             if i%2==0 or j==0))
    c.executemany("""INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,
        token_usage,deleted,created_at) VALUES(?,?,?,'user','text','{}',0,?,?)""",
        ((100000+i*20+j,i,i*100,"1" if j==11 else "0",f"2026-12-{j+1:02d}")
          for i in range(100,652) for j in range(12)))
    c.execute("""INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted,created_at)
        VALUES(999999,991,'user','text','{}',0,0,'')""")
    c.execute("""INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,resume_count,
        rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq)
        VALUES(100,100,'program','fixture','mock','fixture','running',0,0,0,100,'mock','none',1,0)""")


def extended_cards(c):
    # Warm existing sidebar state plus unused snapshots. No actual user session or provider.
    history=json.dumps({"rows":"x"*16384})
    snapshot=json.dumps({"data":"y"*8192})
    c.execute("""UPDATE sessions SET shared_context=?,fork_snapshot=?,fork_info=?,
             goal_text='demo',goal_status='active',goal_turns_used=2 WHERE project_id=100""",
             [history,snapshot,json.dumps({"meta":True,"q":"测试"})])
    c.execute("UPDATE sessions SET pinned=1,pinned_at='2026-12-01' WHERE id=100")
    c.execute("""INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,
               last_prompt_tokens,goal_status,goal_turns_used,side_parent_id,side_kind)
               VALUES(1700,101,'归档','archived',0,'default',0,'none',0,NULL,NULL),
                     (1701,101,'子会话','active',0,'default',0,'none',0,1,'side')""")
    c.executemany("""INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,
             parent_run_id,resume_count,rework_total,token_used,token_budget,workspace,
             isolation,plan_rev,last_seq) VALUES(?,100,'program','test','test','test',?,?,0,0,0,10,
                'mock','none',1,0)""",
             [(101,"paused",None),(102,"waiting_human",None),(103,"draft",None),
              (104,"running",100)])


def trees(c, root):
    env = CORE["COMMON"]["isolated_env"](root)
    env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
    for name in ("profile", "local", "roaming", "workspace"):
        (root/name).mkdir(exist_ok=True)

    def git(repo, *args):
        assert repo.resolve().is_relative_to(root)
        result = subprocess.run(["git", *args], cwd=repo, env=env, timeout=20,
                                stdin=subprocess.DEVNULL, capture_output=True,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        assert result.returncode == 0, args[0]

    for pid, count in ((100,2),(101,1),(102,0)):
        folder = root / f"源 仓 {pid}"
        folder.mkdir()
        project(c,pid,folder)
        if not count:
            project(c,306,root/"缺失",pid,"gone")
            continue
        git(folder,"init","-b","main")
        git(folder,"config","user.name","local")
        git(folder,"config","user.email","fixture@local")
        (folder/"hello.txt").write_text("base",encoding="utf8")
        git(folder,"add","--","hello.txt")
        git(folder,"commit","-m","local base")
        for n in range(count):
            wid = 300 + 2*(pid-100) + n
            target = root / f"工作树 {wid}"
            branch = f"branch-{wid}"
            git(folder,"worktree","add","-b",branch,str(target),"HEAD")
            project(c,wid,target,pid,branch)
            if wid==301:
                (target/"dirty.txt").write_text("dirty",encoding="utf8")
            if wid==300:
                (target/"hello.txt").write_text("new",encoding="utf8")
                git(target,"commit","-am","tree update")


def get(client, urls, key, expected=None):
    start=perf_counter_ns()
    res=client.get(urls[key])
    ms=(perf_counter_ns()-start)/1e6
    assert res.status_code==STATUS.get(key,200), (key,res.status_code,res.text[:80])
    assert float(res.headers["x-process-time-ms"])>=0
    if expected is not None:
        assert res.content==expected[key],(key,"响应字段、顺序或字节不同")
    return res.content,ms


def run(root,args):
    urls = dict(TREES if args.trees else SESSIONS)
    cards=getattr(args,"cards",False)
    if cards:
        assert not args.trees
        urls.update(filtered="/api/sessions?project_id=101&archived_only=true&include_archived=true",
                    none="/api/sessions?project_id=44500")
    hot = ("single","pair") if args.trees else ("small","detail","history","dense")
    if cards:
        hot = ("small","active","dense","all","filtered")
    with CORE["HISTORY"]["make_db"](root,args.rows,0) as (db,_), ExitStack() as stack:
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("PRAGMA foreign_keys=ON")
            (trees if args.trees else sessions)(c,root)
            if cards:
                extended_cards(c)
            if args.index:
                c.execute("CREATE INDEX IF NOT EXISTS idx_rs_sessions_activity ON messages(session_id,deleted,created_at DESC)")
        def lane(name,source):
            keys=CARD_BASE if cards else BASE
            extras=("services/session_cards.py",) if cards else EXTRA
            return stack.enter_context(CORE["service"](db,name,source,stamp=keys,extras=extras))
        a,af=lane("A",args.before)
        b,bf=lane("B",args.after)
        expected={}
        for key in urls:
            expected[key]=get(a,urls,key)[0]
            get(b,urls,key,expected)
        if args.trees:
            pair=json.loads(expected["pair"])
            assert [r["id"] for r in pair]==[300,301]
            assert [r["dirty"] for r in pair]==[False,True] and pair[0]["ahead"]==1
            assert len(json.loads(expected["members"]))==1
            assert not json.loads(expected["stale"])[0]["repos"]
        else:
            item=json.loads(expected["detail"])
            assert item["running_started_at"]=="2026-11-05" and item["has_running"]
            assert item["last_activity_at"]=="2026-12-11" and item["workflow_running"]
            assert item["plan_awaiting_turn_id"]==10003 and item["has_interrupted_turn"]
            assert len(json.loads(expected["dense"]))==552
        if cards:
            row=json.loads(expected["dense"])[0]
            assert row["id"]==100 and row["workflow_state"]=="attention"
            assert row["workflow_running"] and row["fork_info"]=={"meta":True,"q":"测试"}
            assert row["goal_text"]=="demo" and row["goal_turns_used"]==2
            assert not json.loads(expected["none"])
            assert [item["id"] for item in json.loads(expected["filtered"])]==[1700]
            assert 1701 not in [item["id"] for item in json.loads(expected["all"])]
        samples=[]
        for name,client in (("A",a),("B",b),("B",b),("A",a)):
            row={"lane":name}
            for key in hot:
                times=[get(client,urls,key,expected)[1] for _ in range(args.rounds)]
                row[key]=CORE["HISTORY"]["summary"](times)
            samples.append(row)
        if args.trees:
            key="single"
            (root/"工作树 302"/"change.txt").write_text("changed",encoding="utf8")
        else:
            key="dense" if cards else "detail"
            with closing(sqlite3.connect(db)) as c,c:
                c.execute("UPDATE turns SET status='done' WHERE session_id=100")
                c.execute("UPDATE workflow_runs SET status='done' WHERE session_id=100")
                c.execute("UPDATE messages SET deleted=1 WHERE session_id=100")
        current=get(a,urls,key)[0]
        assert expected[key]!=current==get(b,urls,key)[0]
        with closing(sqlite3.connect(db)) as c:
            assert c.execute("PRAGMA integrity_check").fetchall()==[("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        return {"files":{"A":af,"B":bf},"rows":args.rows,"index":args.index,"trees":args.trees,
                "cases":len(urls),"identical":True,"fresh":True,"samples":samples,
                "bytes":{k:len(expected[k]) for k in hot}}


if __name__=="__main__":
    if not __debug__:
        raise SystemExit("请启用断言")
    parser=argparse.ArgumentParser()
    parser.add_argument("--before",type=Path,required=True)
    parser.add_argument("--after",type=Path)
    parser.add_argument("--rows",type=int,default=8192,choices=(2048,8192,32768))
    parser.add_argument("--rounds",type=int,default=20,choices=range(1,101))
    parser.add_argument("--index",action="store_true")
    parser.add_argument("--trees",action="store_true")
    parser.add_argument("--cards",action="store_true",help="会话卡片投影，以 114 版为基线")
    args=parser.parse_args()
    if args.cards and args.trees:
        parser.error("--cards and --trees cannot be combined")
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as name:
        print(json.dumps(run(Path(name).resolve(),args),separators=(",",":")))
