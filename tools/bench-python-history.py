"""默认后端全量历史交错基准。只在新建临时目录中对照已知原始文件和候选模块。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, ExitStack
from hashlib import sha256
import json
from pathlib import Path
import runpy
import shutil
import sqlite3
import subprocess
import sys
import sysconfig
import tempfile
from time import perf_counter_ns

import httpx

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
HISTORY = runpy.run_path(str(TOOLS/"bench-message-batch.py"))
STAMP = {
    "gateway/routers/turns.py": "62b2c5cb41cd5080968e4a8841ca99c59a3d77ef2274887bf3561521a11f2f1c",
    "services/message_service.py": "1b5936852e7051a0a3cd407b175a751fe2e91d71226c17f22b6060e8b407d8d0",
    "persistence/database.py": "72174f0a17250281a346f65ebd04c4ef5d67124be3a5f876cd03088bf251c31d",
    "core/http_stats.py": "6bb52ffdd4b487135dccfebe745ebde40844ce8889cac7a4a272e38aa606ca2a",
    "gateway/routers/diagnostics.py": "64d20ba129f3742755eec7983a5a4e3b20742c416085c36455f857711a49ac29",
}
EXTRA = ("gateway/routers/turn_history.py","gateway/routers/turn_activity.py","services/message_history.py")
FULL = "/api/turns/sessions/1/messages"
ROUTES = {k:v for k,v in HISTORY["PATHS"].items() if not k.endswith(("stats","activity"))}
ROUTES.update(missing="/api/turns/sessions/999999/messages",zero=FULL+"?thread_id=0",
              empty=FULL+"?thread_id=8080",bad=FULL+"?thread_id=abc")


def digest(p):
    return sha256(p.read_bytes()).hexdigest()


@contextmanager
def service(db, lane, override, *, stamp=STAMP, extras=EXTRA, flat=False):
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
        folder = Path(name).resolve()/"diff"
        COMMON["source"](folder,False)
        target = folder/"server"
        if override is not None:
            for rel in stamp if lane=="A" else (*stamp,*extras):
                path = override/Path(rel).name if flat else override/"app"/rel
                assert path.is_file() and not path.is_symlink()
                if lane=="A":
                    assert digest(path)==stamp[rel], "需指定本轮改造前的实际源文件快照"
                shutil.copyfile(path, target/"app"/rel)
        files = {k:digest(target/"app"/k) for k in (stamp if lane=="A" else (*stamp,*extras))}
        env = COMMON["isolated_env"](folder)
        env.update(DATABASE_URL="sqlite+aiosqlite:///"+db.as_posix(),UPLOADS_DIR=str(db.parent/"uploads"))
        # 让被等待、退出的进程就是实际服务，不留下 Windows venv 启动器的后台解释器。
        entry=TOOLS/"backend-qa/differential.py"
        launch=("import runpy,site,sys;site.addsitedir(sys.argv.pop(1));"
                "sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name='__main__')")
        cmd=[sys._base_executable,"-X","utf8","-B","-u","-c",launch,sysconfig.get_path("purelib"),str(entry),"serve"]
        with subprocess.Popen(cmd,cwd=target,env=env,stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)) as proc:
            try:
                reader=ThreadPoolExecutor(1)
                try:
                    for _ in range(150):
                        line=reader.submit(proc.stdout.readline).result(timeout=50)
                        if not line:
                            raise RuntimeError("合成服务启动失败")
                        if b'"event"' in line and b'"ready"' in line:
                            event=json.loads(line)
                            break
                    else:
                        raise RuntimeError("合成服务没有就绪回执")
                finally:
                    reader.shutdown(wait=False)
                assert int(event["pid"])==proc.pid and 0<int(event["port"])<=65535
                address="http://127.0.0.1:"+str(event["port"])
                transport=httpx.HTTPTransport(retries=3,trust_env=False)
                with httpx.Client(base_url=address,trust_env=False,timeout=35,transport=transport) as client:
                    status=client.get("/api/health").raise_for_status().json()
                    assert status["pid"]==event["pid"] and Path(status["database"]["path"]).resolve()==db
                    yield client,files
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=15)


def snapshot(client):
    spec=client.get("/openapi.json").raise_for_status().json()
    return {path:verbs for path,verbs in spec["paths"].items() if path.startswith("/api/turns")}


def read(client, key, original=None):
    t=perf_counter_ns()
    result=client.get(ROUTES[key])
    elapsed=(perf_counter_ns()-t)/1e6
    assert result.status_code==(422 if key=="bad" else 200),(key,result.status_code)
    assert result.headers["content-type"].split(";")[0]=="application/json"
    if original is not None:
        assert result.content==original[key],(key,"响应内容或次序变化")
    return result.content,elapsed


def trial(client, original, rounds):
    metrics={}
    for key in ("full","thread","page"):
        ms=[read(client,key,original)[1] for _ in range(rounds)]
        metrics[key]=HISTORY["summary"](ms)
    with ThreadPoolExecutor(4) as pool:
        runs=min(rounds,5)
        samples = []
        for _ in range(runs):
            jobs=[pool.submit(read,client,key,original) for key in ("full","full","thread","full")]
            samples.extend(job.result()[1] for job in jobs)
    metrics["mixed"]=HISTORY["summary"](samples)
    return metrics


def run(root,args):
    with HISTORY["make_db"](root,args.rows,0) as (db,ids), ExitStack() as stack:
        with closing(sqlite3.connect(db)) as c,c:
            payload = {"text":"转义\r\n\t\\\" 🐬","large":2**88+9,"float":-0.0,
                       "attachments":[None,"literal",{"path":"sub/空格 .md"},{"path":"","abs_path":"保持"}]}
            c.execute("UPDATE messages SET content=? WHERE id=101",[json.dumps(payload,ensure_ascii=False)])
        a,files_a=stack.enter_context(service(db,"A",args.before))
        b,files_b=stack.enter_context(service(db,"B",args.after))
        routes = snapshot(a)
        diff = snapshot(b)
        assert routes==diff, [k for k in routes.keys()|diff.keys() if routes.get(k)!=diff.get(k)]
        original={}
        for key in ROUTES:
            data=read(a,key)[0]
            if key in ("full","thread","page","tool"):
                HISTORY["verify"](key,data,original,ids,root,"A")
            original[key]=data
            read(b,key,original)
        assert all(json.loads(original[k])==[] for k in ("missing","empty","zero"))
        assert next(m for m in json.loads(original["full"]) if m["id"]==101)["content"]["large"]==payload["large"]
        report={"files":{"A":files_a,"B":files_b},"turn_paths":len(routes),"routes":len(ROUTES),
                "rows":args.rows,"bytes":len(original["full"]),"identical":True,"order":"ABBA","samples":[]}
        for lane in report["order"]:
            report["samples"].append({"lane":lane,**trial(a if lane=="A" else b,original,args.rounds)})
        # 无消息版本号变更的直接更新也必须立即可见，不能用旧响应缓存换速度。
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("UPDATE messages SET content=? WHERE id=101",[json.dumps({"text":"fresh"})])
            c.execute("UPDATE messages SET deleted=1 WHERE id=102")
            assert c.execute("PRAGMA integrity_check").fetchall()==[("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        updated=read(a,"full")[0]
        assert updated!=original["full"] and read(b,"full")[0]==updated
        current={m["id"]:m["content"] for m in json.loads(updated)}
        assert current[101]=={"text":"fresh"} and 102 not in current
        timing(b, report, args.rounds)
        report["fresh_read"]=True
        return report


def timing(client, report, rounds):
    mark="synthetic-prefetch"
    probe=client.get(ROUTES["thread"]+"&label="+mark,headers={"x-chatcoder-snapshot":"1"})
    assert probe.status_code==200 and float(probe.headers["x-process-time-ms"])>=0
    refresh=client.get(ROUTES["empty"],headers={"x-chatcoder-snapshot":"refresh"})
    assert refresh.status_code==200
    stats=client.get("/api/diagnostics/performance").raise_for_status().json()
    assert mark not in json.dumps(stats["http"])
    assert stats["sample_capacity"]==200 and stats["warm_min"]==20
    route="GET /api/turns/sessions/{session_id}/messages"
    row=next(r for r in stats["http"] if r["route"]==route)
    if rounds>=5:
        assert route in stats["warm_order"]
    assert row["snapshot_requests"]==1 and row["refresh_requests"]==1
    assert row["client_errors"]==1 and row["errors"]==row["incomplete"]==0
    assert row["warm_count"]==min(200,row["direct_ok"]-1)
    report["timing_verified"]=True


def main():
    if not __debug__:
        raise SystemExit("请启用断言")
    cli=argparse.ArgumentParser()
    cli.add_argument("--before",type=Path,required=True)
    cli.add_argument("--after",type=Path)
    cli.add_argument("--rows",type=int,default=2048,choices=(2048,8192,16384))
    cli.add_argument("--rounds",type=int,choices=range(1,101),default=20)
    args=cli.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as name:
        print(json.dumps(run(Path(name).resolve(),args),separators=(",",":")))


if __name__=="__main__":
    main()
