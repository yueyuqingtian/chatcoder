"""基准：同一个 SQLite 种子、同一机器、同一客户端。仅在随机新建的临时目录运行。"""
import asyncio
from collections import Counter
from contextlib import contextmanager
import csv
import json
import math
import os
from pathlib import Path
import re
import socket
import sqlite3
import statistics
import subprocess
import sys
import threading
import time

import httpx
import websockets

HERE=Path.cwd().resolve()
ROOT=HERE.parent
assert ROOT.parent.name.startswith("chatcoder-synthetic-") and ROOT.name=="diff"
SEED=HERE/"qa_bench.db"
COPY=HERE/"candidate.db"


def now(start):
    return round(1000*(time.perf_counter()-start),3)


def baseline_server():
    import uvicorn
    from app.main import app
    # 目录解析仅在合成项目及其相邻目录中测试，不扫描设备其他卷。
    from app.gateway.routers import workspace
    workspace._roots=lambda:[]
    # 跳过可能关联真实账号的后台任务；只使用合成的工作区及空白用户目录。
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
        print(json.dumps({"event":"ready","port":port,"pid":os.getpid()}),flush=True)
        server=uvicorn.Server(uvicorn.Config(app,host="127.0.0.1",port=port,lifespan="off",log_level="error",access_log=False))
        server.run(sockets=[sock])


async def prepare():
    import python_case as qa
    await qa.setup()
    await qa.engine.dispose()
    for name in ["AGENTS.md","GEMINI.md","w0/CLAUDE.md",".cursor/rules/02.mdc",".cursor/rules/01.md"]:
        file=ROOT/"workspace"/name
        file.parent.mkdir(parents=True,exist_ok=True)
        file.write_text("Synthetic QA",encoding="utf8")
    # 旧服务列工作区时会生成此状态库。两侧开始前统一准备，Git 应原样显示这份未跟踪文件。
    box=ROOT/"workspace"/".chatcoder"
    box.mkdir(exist_ok=True)
    with sqlite3.connect(box/"index_state.db") as state:
        state.execute("CREATE TABLE IF NOT EXISTS index_state(key TEXT PRIMARY KEY,value TEXT)")
    with sqlite3.connect(SEED) as c:
        from preview_case import seed as seed_preview
        seed_preview(ROOT)
        from micro_case import seed as seed_micro
        seed_micro(ROOT)
        from merge_case import seed as seed_merge
        seed_merge(ROOT)
        from market_case import seed as seed_market
        seed_market(c,ROOT)
        def attach(mid,kind,payload):
            c.execute("UPDATE messages SET msg_type=?,content=? WHERE id=?",(kind,json.dumps(payload,ensure_ascii=False),mid))
        attach(101,"text",{"text":"引用文件：sample.txt\n请检查 🧭","refs":[{"kind":"file","value":"sample.txt"}],
                             "attachments":[{"url":"qa.txt","file_id":"1234567890abcdef","path":"1234567890abcdef/qa.txt","filename":"qa.txt"}]})
        attach(1911,"text",{"text":"仍在继续","goal_continuation":True})
        attach(1972,"tool_call",{"tool":"synthetic","args":{"q":"qa"},"call_key":"only_qa"})
        attach(1973,"tool_result",{"tool":"synthetic","output":"成功","call_key":"only_qa"})
        c.execute("UPDATE sessions SET status='archived' WHERE id=30")
        c.execute("UPDATE sessions SET side_parent_id=1,side_kind='sub' WHERE id=29")
        c.execute("UPDATE sessions SET side_parent_id=1,side_kind='side' WHERE id=28")
        c.execute("UPDATE sessions SET permission_mode='custom-qa',approval_mode='workspace-write' WHERE id=2")
        c.execute("UPDATE turns SET status='awaiting_confirmation' WHERE id=6")
        c.execute("UPDATE turns SET status='running' WHERE id=7")
        c.execute("UPDATE turns SET status='interrupted' WHERE id=8")
        ctx={"compacted_ids":[100,101,102,103],"compacted_floor":103,"compacted_exceptions":[2,101],
             "injected_compactions":["cp-a","cp-b"],
             "compactions":[{"index":1,"compaction_id":"cp-a","summary_message_id":104,
                             "shadowed_ids":[100],"merged":True,"merged_into":"cp-b"},
                            {"index":2,"compaction_id":"cp-b","summary_message_id":105,"shadowed_ids":[101,102,103],
                             "shadowed_tokens":98,"saved_tokens":65}]}
        attach(105,"text",{"text":"【引言】<compacted-summary>摘要 🛠</compacted-summary>【结尾】"})
        c.execute("UPDATE sessions SET shared_context=?, fork_snapshot=? WHERE id=1",(json.dumps(ctx),json.dumps({"source":2})))
        c.executemany("INSERT INTO memory_entries(id,session_id,text,kind,scope,usage_count,candidate) VALUES(?,?,?,'fact',?,?,?)",[
            (901,1,"测试草稿","session",10,1),(902,1,"全局偏好","global",3,0),(903,None,"孤立记忆","global",1,1)])
        c.execute("INSERT INTO task_suggestions(id,session_id,turn_id,payload_json,status) VALUES(81,1,1,?,'pending')",(json.dumps({"title":"合成建议"}),))
        c.execute("INSERT INTO task_suggestions(id,session_id,status,decided_at) VALUES(82,1,'accepting','2020-01-01T00:00:00+00:00')")
        from datetime import datetime,timedelta
        # 8,192 条跨日记录；混合无计时历史、同名模型、缺失供应商、不同首字延迟及阈值。
        c.executemany("""INSERT INTO usage_records(id,session_id,turn_id,agent_id,model_id,model_name,
          provider_name,prompt_tokens,completion_tokens,reasoning_tokens,cached_tokens,created_at,first_token_ms,gen_ms)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",[
            (i,1,i%20+1,i%3,None if i%7 else 32,None if i%11==0 else "M"+str(i%4),
             ["QA-a","QA-b","QA-c",None][i%4],i%1000,i%501,i%50,i%20,
             (datetime(2026,4,16,0,1,3)+timedelta(seconds=i*91)).strftime("%Y-%m-%d %H:%M:%S.%f"),
             None if i%11==0 else i%1200, None if i%7==0 else i%19000)
             for i in range(1,8193)])
        c.executemany("""INSERT INTO skills(id,name,source,content,is_active,auto_load,meta)
             VALUES(?,?,?, ?,1,1,?)""",[(i,"Skill-"+str(i),"fixture","offline "*512,
             json.dumps({"market_icon_url":"https://qa.invalid/icon.svg","unneeded":"omitted"})) for i in range(101,151)])
        c.executemany("""INSERT INTO mcp_servers(id,name,source,transport,tools,is_active,meta)
             VALUES(?,?,?,'stdio',?,0,?)""",[(i,"Adapter-"+str(i),"fixture",json.dumps([{"name":"local","description":"offline "*512}]),
             json.dumps({"market_icon_url":"https://qa.invalid/adapter.svg","unneeded":123})) for i in range(101,151)])
        c.executemany("INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary) VALUES(?,?,?,'w0/c0.ts',0)",
                      [(1,200,'edit'),(1,200,'write'),(1,195,'edit'),(2,194,'edit')])
        c.executemany("INSERT INTO turn_snapshots(session_id,turn_id,rolled_back) VALUES(1,?,0)",[(199,),(195,)])
        c.execute("UPDATE turns SET inherited=1 WHERE id=198")
        c.execute("UPDATE turns SET status='running' WHERE id=196")
        c.executemany("""INSERT INTO subagent_profiles(id,name,display_name,description,execution_mode,revision,is_active)
                         VALUES(?,?,?,?,?,0,1)""",[
            (1,"explore","探索智能体","阅读、搜索并分析工作区代码","readonly"),
            (2,"general","执行智能体","实现改动、执行命令并验证结果","agent")])
        c.execute("""INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,resume_count,
               rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq)
               VALUES(21,1,'flow','合成流程','检查','要求','done',0,0,100,2000,'workspace','none',1,1)""")
        c.execute("""INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,
                     rework_round,token_used,updated_seq,output_json,verdict_json)
                     VALUES(51,21,'review','审读','review','QA','done',2,1,100,2,?,?)""",
                  (json.dumps({"summary":"C"*423}),json.dumps({"decision":"pass","issues":[{"line":3,"problem":"举例"}]})))
        c.executemany("INSERT INTO workflow_attempts(node_id,attempt_no,mode,status) VALUES(51,?,?,'done')",[(1,"fresh"),(2,"checkpoint")])
        c.executemany("""INSERT INTO agents(id,session_id,turn_id,kind,name,status,workflow_node_id,checkpoint_json)
             VALUES(?,1,?,'sub',?,?,?,?)""",[(99,1,"检查","paused",51,None),(100,2,"","idle",None,None),
             (101,2,"提要","done",None,json.dumps({"spec":{"subagent_mode":"readonly","subagent_profile_name":"档案"}}))])
        c.execute("""INSERT INTO tasks(session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage)
              VALUES(1,1,'sub',0,'合成检查',99,'failed',1,23)""")
        c.execute("UPDATE sessions SET fork_snapshot=? WHERE id=2",(json.dumps({"agents":[
              {"turn_id":88,"status":"done","name":"分叉历史","agent_id":144}
        ]}),))
        work=ROOT/"projects-fixture"
        subprocess.run(["git","-C",str(ROOT/"workspace"),"worktree","add","-q","-b","synthetic-secondary",str(work),"HEAD"],
                       capture_output=True,check=True,timeout=25)
        (work/"w0"/"c0.ts").write_text("only linked",encoding="utf8")
        (work/"independent.md").write_text("notes",encoding="utf8")
        c.execute("""INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree,parent_project_id,worktree_branch)
                    VALUES(2,'related',?,0,0,0,1,1,'synthetic-secondary')""",(str(work),))
        from workflows_case import seed as seed_workflows
        seed_workflows(c)
        c.execute("UPDATE workflow_runs SET workspace=?,status='running' WHERE id IN(20,21)",(str(ROOT/"workspace"),))
        c.execute("UPDATE workflow_runs SET status='waiting_human' WHERE id=22")
        c.execute("INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq,write_scope_json) VALUES(53,21,'code','','execute','QA','queued',0,0,0,1,?)",(json.dumps(["AGENTS.md","w0/*.md","missing.md"]),))
        # 固定种子制造重复行、空行、全替换与 CRLF 组合，为两份不同实现提供等价性反例。
        import random
        rand=random.Random(31088)
        for j in range(16):
            def repeated():
                return ("\n" if j%2 else "\r\n").join(rand.choices(["A", "B", "中", "", "C"],k=rand.randrange(30,96)))
            c.execute("""INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,old_content,new_content,binary)
                         VALUES(1,189,'edit',?,'modify',?,?,0)""",("repeat-%s.txt"%j,repeated(),repeated()))
        # 变更审核：同一文件两次写入、续段、新建再删除、构建目录、二进制、窗口、继承。
        c.execute("UPDATE turns SET user_message_id=1911 WHERE id=192")
        c.execute("UPDATE turns SET user_message_id=1921 WHERE id=193")
        c.execute("UPDATE sessions SET fork_snapshot=? WHERE id=1",(json.dumps({"writes":[{
            "turn_id":198,"path":"readonly/历史.txt","op":"create","new_content":"合成内容","call_key":"prev"
        }]}),))
        c.execute("INSERT INTO file_reviews(turn_id,path,reviewed) VALUES(191,'src\\main.ts',1)")
        c.execute("INSERT INTO file_reviews(turn_id,path,reviewed) VALUES(192,'notes.txt',1)")
        from fork_case import seed as seed_fork
        seed_fork(c)
        from rooms_case import seed as seed_rooms
        seed_rooms(c)
        original="alpha\r\na\r\nb\r\na\r\nomega\r\n"
        halfway="alpha\nb\na\nb\nomega"
        final="alpha\nnew\nb\na\nb\nomega\n"
        lines="\n".join(str(j) for j in range(500))
        c.executemany("""INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,old_content,new_content,
                             diff_before,diff_after,binary,call_key) VALUES(1,?,'edit',?,?,?,?,?,?,?,?)""",[
           (191,"src\\main.ts","modify",original,halfway,None,None,0,"first"),
           (191,"src/main.ts","modify",halfway,final,None,None,0,"second"),
           (191,"tmp.txt","create",None,"temp",None,None,0,"temp-write"),
           (191,"tmp.txt","delete","temp",None,None,None,0,"temp-delete"),
           (191,"asset.png","delete",None,None,None,None,1,"b1"),
           (191,"dist/ignore.ts","create",None,"ignored",None,None,0,"ig"),
           (191,"notes.txt","create",None,"line 1",None,None,0,"note"),
           (191,"long.md","modify",lines,lines.replace("\n249\n","\nrevised\n"),None,None,0,"long"),
           (191,"window.txt","modify",None,None,"a\nb","b\nc",1,"window"),
           (192,"notes.txt","modify","line 1","line 1\nline 2",None,None,0,"again"),
           (193,"ignored.md","create",None,"no marker",None,None,0,"ignored"),
        ])
        c.commit()
        with sqlite3.connect(COPY) as out: c.backup(out)


def parse_ready(p,out,label):
    while line:=p.stdout.readline():
        out.write(line);out.flush()
        try:
            d=json.loads(line)
            if isinstance(d,dict) and d.get("event")=="ready" and (label=="python" or d.get("pid")==p.pid):
                p.ready=d
        except ValueError:
            pass


@contextmanager
def start(label,timing,cmd,db=COPY):
    with (ROOT/(label+".log")).open("wb") as log:
        t=time.perf_counter()
        config=ROOT/("python.config.json" if label=="python" else "candidate.config.json" if label!="fresh" else "fresh.config.json")
        if not config.exists():config.write_text(json.dumps({"other":{"kind":"do-not-change"}}),encoding="utf8")
        p=subprocess.Popen(cmd,env={**os.environ,"SERVER_PORT":"0","CHATCODER_SQLITE":str(db),"CHATCODER_USER_CONFIG":str(config),
            "CHATCODER_UNDO_ROOT":str(ROOT/"rollback-Rust")},stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                           creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        p.ready=None
        reader=threading.Thread(target=parse_ready,args=(p,log,label),daemon=True);reader.start()
        try:
            while time.perf_counter()-t<30:
                if p.poll() is not None:raise RuntimeError(f"{label} 启动失败，请检查日志")
                if p.ready:
                    url=f"http://127.0.0.1:{int(p.ready['port'])}"
                    try:
                        h=httpx.get(url+"/api/health",trust_env=False,timeout=3).json()
                        assert h["service"]=="chatcoder" and h["pid"]==p.ready["pid"]
                        assert Path(h["database"]["path"]).resolve()==db.resolve()
                        timing[label+"_ready_ms"]=now(t)
                        break
                    except httpx.ConnectError:pass
                time.sleep(.015)
            else:raise RuntimeError(f"{label} 未就绪")
            yield url
            if os.getenv("CHATCODER_QA_PROOF") and h.get("engine")=="rust":
                from http_observations import observe
                observe(url, cmd[0], ROOT.parent.parent)
        finally:
            if p.poll() is None:p.terminate()
            p.wait(timeout=8);reader.join(3)


def equivalent(v):
    # 只归一化独立产生的时间戳、经格式验证的成员 UUID 和模板键随机后缀，不忽略字段、顺序或类型。
    if isinstance(v,dict):
        if v.get("id")==71001 and v.get("account_uid")=="qa:snapshot" and v.get("label")=="本机备注":
            # 专项夹具还会核对原始写入时间、重读时间和 SQLite 完全一致。
            assert isinstance(v.get("updated_at"),int) and 1700000000000<v["updated_at"]<4102444800000
            v={**v,"updated_at":"<checked-remark-ms>"}
        if "workspace" in v and "symbols" in v and isinstance(v.get("last_updated"),float) and 1700000000<v["last_updated"]<4102444800:
            v={**v,"last_updated":"<symbol-seconds>"}
        if "roles_config" in v and "members" in v and isinstance(v.get("updated"),int) and v["updated"]>1700000000000:
            v={**v,"updated":"<room-millis>"}
        if re.fullmatch("fork_[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}",str(v.get("call_key",""))):
            v={**v,"call_key":"<checked-fork-key>"}
        if str(v.get("url","")).startswith("https://example.invalid/offline/") and re.fullmatch("[a-f0-9]{12}",str(v.get("id",""))):
            v={**v,"id":"<fixture-repo>"}
        if v.get("source")=="user" and "plan" in v and re.fullmatch(r"[a-z0-9-]{1,28}-[a-f0-9]{4}",str(v.get("key",""))):
            v={**v,"key":v["key"][:-4]+"<suffix>"}
        if v.get("builtin") is False and re.fullmatch("member-[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}",str(v.get("name",""))):
            v={**v,"name":"<member-uuid4>"}
        return {k: ("<ISO>" if k in ("created_at","source_created_at","updated_at","exported_at","last_used_at","paused_at","finished_at","last_activity_at","pinned_at","last_visited_at","expires_at") and isinstance(x,str) and re.fullmatch(r"\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:\+00:00)?",x) else equivalent(x)) for k,x in v.items()}
    if isinstance(v,str) and "symbol-qa-" in v and v in {str(ROOT/("symbol-qa-"+lane)) for lane in ("Python","Rust")}:
        return "<symbol-qa-workspace>"
    if isinstance(v,list):return [equivalent(x) for x in v]
    return v


def delta(a,b,p="$"):
    if type(a)!=type(b):return p+" 类型 "+type(a).__name__+"/"+type(b).__name__
    if isinstance(a,dict):
        if a.keys()!=b.keys():return p+" 字段 "+",".join(sorted(a.keys()^b.keys()))
        for key in a:
            d=delta(a[key],b[key],p+"."+key)
            if d:return d
    elif isinstance(a,list):
        if len(a)!=len(b):return p+f" 长度 {len(a)}/{len(b)}"
        for j,(left,right) in enumerate(zip(a,b)):
            d=delta(left,right,p+f"[{j}]")
            if d:return d
    elif a!=b:
        return p+" 不同"
    return ""


def quantile(samples,q):
    return sorted(samples)[math.ceil(len(samples)*q)-1]


def quarter_after(epoch):
    # 两个服务串行运行会跨整刻。独立按当地日历枚举，不借用被测 cron 实现。
    from datetime import datetime,timedelta
    now=datetime.fromtimestamp(epoch)
    for day in range(370):
        d=now+timedelta(days=day)
        if d.month not in (1,12) or d.weekday()>=5:continue
        for hour in range(9,18):
            for minute in range(0,60,15):
                due=d.replace(hour=hour,minute=minute,second=0,microsecond=0)
                if due>now:return due.astimezone().isoformat()
    raise AssertionError("下一有效整刻不存在")


async def exercise(label,url,n):
    from routes_report import template, note
    rows={};metrics={};trace={};warmed=set()
    read_tail = os.environ.get("CHATCODER_QA_READ_TAIL") == "1"
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=15) as ac:
        async def req(method,path,body=None,reps=0):
            results=[]
            route=template(method,path)
            if method=="GET" and route not in warmed:
                if read_tail:
                    # 长轮只加密已有合成 GET；不能重复写操作或把 POST 视作同名 GET 的热样。
                    reps = n
                elif not reps:
                    reps=min(n,4) if path.startswith("git/") else n
            for _ in range(reps+1):
                stamp=time.time() if path.startswith("scheduled-tasks/meta/validate") else 0
                t=time.perf_counter()
                r=await ac.request(method,path,json=body)
                results.append(now(t))
                if r.status_code>=400:break
            # 游标只属于本次检索，测试记录只保留固定占位，绝不落盘。
            recorded=re.sub(r"([?&]cursor=)[^&]+",r"\1<page>",path)
            recorded=re.sub(r"^skills/repos/[a-f0-9]{12}$","skills/repos/<fixture-repo>",recorded)
            if path.startswith(("symbol-index/","diagnostics/symbol-index")):
                recorded=re.sub(r"(?<=workspace=)[^&]+","<symbol-qa-workspace>",recorded)
            if recorded.startswith("git/stash/show?"):
                recorded=re.sub(r"repo=(Python|Rust)$","repo=fixture",recorded)
            key=f"{len(rows)+1} {method} {recorded}"
            try:reply=r.json()
            except ValueError:reply=r.text[:160]
            rows[key]=[r.status_code,equivalent(reply)]
            if stamp and path.endswith("%2A%2F15%209-17%20%2A%20jan%2Cdec%20mon-fri"):
                assert reply["next_run_at"] in {quarter_after(stamp),quarter_after(time.time())}
                rows[key][1]["next_run_at"]="<validated-next-quarter>"
            if route=="/api/sessions/mention-candidates" and isinstance(reply,dict) and reply.get("next_cursor"):
                import base64
                text,signature=reply["next_cursor"].split(".")
                assert re.fullmatch("[a-f0-9]{64}",signature)
                decoded=json.loads(base64.urlsafe_b64decode(text+"="*(-len(text)%4)))
                rows[key][1]["next_cursor"]=decoded
            if r.status_code<400 and (not read_tail or method=="GET"):warmed.add(route)
            note(trace,key,method,path,r,results)
            reps=len(results)-1
            if reps:
                metrics[method+" "+path]=dict(first=results[0],warm=statistics.median(results[1:]),p95=quantile(results[1:],.95),n=reps,size=len(r.content))
            return reply
        t="turns/sessions/1"
        m=t+"/messages";p=m+"/page"
        from config_case import verify as verify_config
        await verify_config(req,ROOT)
        from panel_case import verify as verify_panels
        await verify_panels(req,ac,SEED if label=='Python' else COPY)
        from preview_case import verify as verify_preview
        await verify_preview(req,ac,ROOT,rows,trace)
        from entries_case import verify as verify_entries
        await verify_entries(req,ROOT)
        candidates="sessions/mention-candidates"
        query=candidates+"?current_session_id=1&project_id=1&limit=4"
        page=await req("GET",query)
        next_page=await req("GET",query+"&cursor="+page["next_cursor"])
        assert len(next_page["items"])==4 and not ({x["id"] for x in page["items"]}&{x["id"] for x in next_page["items"]})
        await req("GET",query+"&query=changed&cursor="+page["next_cursor"])
        for q in ["","?project_id=1&query=20","?project_id=1&query=SESSION%20","?all_projects=1&query=%25",
                  "?all_projects=1&include_archived=1","?limit=0","?limit=51","?limit=no","?cursor=expired"]:
            await req("GET",candidates+q)
        warm=["projects","projects/1","sessions","sessions/1",t,t+"/usage",m,p,m+"/search?q=qa1",t+"/outline"]
        for path in warm:await req("GET",path,reps=n)
        for args in ["archived_only=true","archived_only=1&include_archived=1","project_id=1&archived_only=1"]:
            archive=await req("GET","sessions?"+args,reps=0)
            assert [row["id"] for row in archive]==[30] and archive[0]["status"]=="archived"
        assert await req("GET","sessions?project_id=999&archived_only=true",reps=0)==[]
        await req("GET","sessions?archived_only=unknown",reps=0)
        for path in ["projects/998","sessions/998","sessions?project_id=1","sessions?include_archived=1","sessions/2",
                     "sessions/subsession-index","sessions/1/side-sessions","sessions/999/side-sessions","sessions/1/goal",
                     m+"?thread_id=99",m+"/search?q=qa1&before_id=20&limit=3",m+"/search?q=%25",m+"/search?q=",m+"/search",
                     t+"/outline?thread_id=99","turns/sessions/999/outline","turns/sessions/999/messages/page","turns/sessions/999/usage",
                     "turns/sessions/2/usage",t+"/tasks",t+"/audit",t+"/artifacts",t+"/snapshots","turns/1/snapshot","turns/195/snapshot"]:
            await req("GET",path)
        for params in ["limit=1","limit=0","limit=201","limit=no","before_id=1802","after_id=1790",
                       "around_id=1001&limit=7","turn_id=20&limit=11","turn_id=10000","turn_id=30&before_id=70",
                       "before_id=77&after_id=31","thread_id=99&limit=11","before_id=1","after_id=2000","around_id=1973&limit=1"]:
            await req("GET",p+"?"+params)
        revision=subprocess.check_output(["git","-C",str(ROOT/"workspace"),"rev-parse","HEAD"]).decode().strip()
        for path in ["tree","tree?depth=0","tree?depth=1","stat?path=w0/c0.ts","stat?path=missing","read-file?path=w0/c0.ts",
                     "read-file?path=missing","files/search?q=c199.ts","files/search?q=555&mode=content","repo-candidates"]:
            await req("GET","projects/1/"+path,reps=min(n,4) if path in ("files/search?q=c199.ts","repo-candidates") else 0)
        for path in ["repos","status","status-all","diff-stat","log","stashes","branches","diff?path=w0/c0.ts",
                     "commit?sha="+revision,"commit/diff?sha="+revision+"&path=w0/c0.ts"]:
            join="&" if "?" in path else "?"
            await req("GET","git/"+path+join+"project_id=1",reps=n if path=="repos" else min(n,4) if path in ("log","status","branches","diff-stat") else 0)
        for path in ["projects/1/files/search?q=c199.ts","projects/1/repo-candidates","git/repos?project_id=1",
                     "git/log?project_id=1","git/branches?project_id=1","git/status?project_id=1","git/status-all?project_id=1",
                     "git/diff-stat?project_id=1","git/stashes?project_id=1"]:
            samples=[]
            for j in range(max(1,n)+1):
                before=time.perf_counter()
                response=await ac.get(path,headers={"X-ChatCoder-Snapshot":"1"})
                samples.append(now(before))
                assert response.status_code==200
                if j==0:initial=response.content
                else:assert response.content==initial
            key="快照 GET "+path
            rows[key]=[response.status_code,response.json()]
            note(trace,key,"GET",path,response,samples,snapshot=True)
            metrics[key]=dict(first=samples[0],warm=statistics.median(samples[1:]),p95=quantile(samples[1:],.95),n=len(samples)-1,size=len(initial))
        # 并发 8，连续 4 轮，HTTP 持久连接，不运行供应商、真实工具、桌面或 shell。
        async def one(j):
            before=time.perf_counter()
            r=await ac.get([p,"sessions",t+"/usage","projects"][j%4])
            assert r.status_code==200,r.status_code
            return now(before)
        times=[]
        for _ in range(4):times.extend(await asyncio.gather(*(one(j) for j in range(8))))
        metrics["并发 8 混读"]=dict(first=times[0],warm=statistics.median(times),p95=quantile(times,.95),n=len(times),size=None)
        await req("POST","projects",{"path":str(ROOT/"workspace"),"name":"合成项目"})
        await req("PATCH","projects/1",{"name":"隔离项目","pinned":True,"color":"green"})
        await req("GET","projects/1")
        await req("POST","sessions",{"project_id":1,"title":"临时会话","permission_mode":"accept_edits"})
        await req("PATCH","sessions/31",{"title":"已改名","reasoning_effort":"high","pinned":True})
        await req("GET","sessions/31")
        await req("POST","sessions/31/goal",{"text":"模拟测试"})
        await req("DELETE","sessions/31/goal?complete=true")
        await req("GET","sessions/31/goal")
        b="browser/bookmarks";h="browser/history"
        doc={"title":"本地 QA","url":"https://qa.invalid/sample"}
        for meth,path,body in [("POST",b,doc),("POST",b,{**doc,"folder":"临时"}),
            ("PATCH",b+"/1",{"title":"新版"}),("GET",b,None),("GET",b+"/export",None),
            ("POST",b+"/import",{"items":[doc,{"url":"https://qa.invalid/test"}]}),
            ("GET",b+"?folder=临时",None),("DELETE",b+"/1",None),("DELETE",b+"/1",None),
            ("POST",h,doc),("POST",h,doc),("POST",h,{"url":"about:blank"}),("GET",h,None),
            ("DELETE",h+"/1",None),("DELETE",h,None)]:
            await req(meth,path,body)
        # 仅保存配置，绝不触发外部模型请求或命令执行。
        for path in ["profiles","profiles?project_id=1","hooks","models"]:
            await req("GET",path,reps=n)
        for name in ["alpha","beta"]:
            one=await req("POST","profiles",{"name":name,"scope":"project","project_id":1,"data":{"tasks":{"enabled":True}}})
            await req("PATCH","profiles/"+str(one["id"]),{"data":{"quality":"high"},"is_active":True})
        await req("GET","profiles?project_id=1")
        await req("GET","profiles")
        await req("DELETE","profiles/2")
        await req("DELETE","profiles/2")
        await req("PATCH","profiles/999",{"is_active":True})
        for error in [{"event":"unknown"},{"event":"session_start"},{"event":"turn_end","hook_type":"prompt"}]:
            await req("POST","hooks",error)
        h=await req("POST","hooks",{"event":"session_start","hook_type":"prompt","prompt":"测试提示","enabled":False})
        await req("PATCH","hooks/"+str(h["id"]),{"prompt":"新提示","matcher":"测试"})
        await req("GET","hooks")
        await req("DELETE","hooks/"+str(h["id"]))
        await req("PATCH","hooks/9999",{"enabled":False})
        model=await req("POST","models",{"name":"test-only","reasoning_efforts":["low","medium"],"api_format":"ta3"})
        from workflows_case import check as test_workflows
        await test_workflows(req)
        for urlpath in ["projects/1/worktrees","projects/999/worktrees","projects/worktrees/2/repos",
                        "projects/worktrees/1/repos","projects/worktrees/999/repos"]:
            await req("GET",urlpath,reps=min(3,n))
        for path in ["projects/1/scan-rules","projects/999/scan-rules",t+"/products",t+"/revert_lock",
              "turns/sessions/999/revert_lock","turns/sessions/999/products"]:
            await req("GET",path)
        await req("POST","sessions/1/side-sessions")
        await req("GET","sessions/1/side-sessions")
        await req("POST","sessions/29/side-sessions")
        await req("POST","sessions/999/side-sessions")
        await req("GET",t+"/subagents",reps=n)
        for sid,suffix in [(1,"?turn_id=1"),(1,"?turn_id=2"),(2,""),(2,"?turn_id=88"),(2,"?turn_id=9"),(999,""),(1,"?turn_id=bad")]:
            await req("GET",f"turns/sessions/{sid}/subagents"+suffix)
        base="subagents"
        await req("GET","runtime/limits",reps=n)
        await req("GET",base,reps=n)
        await req("GET",base+"/1",reps=n)
        await req("GET",base+"/2")
        await req("GET",base+"/404")
        await req("DELETE",base+"/1")
        await req("PATCH",base+"/1",{"execution_mode":"agent"})
        await req("PATCH",base+"/1",{"is_active":None})
        await req("PATCH",base+"/1",{"name":"新的只读档案","is_active":False,"system_prompt":"合成示例","revision":0})
        await req("PATCH",base+"/1",{"revision":0,"name":"过期修改"})
        await req("GET",base+"/1")
        await req("PATCH",base+"/1",{"revision":1,"reset":"all"})
        await req("GET",base+"/1")
        for body in [{},{"name":""},{"name":"  "},{"name":"x"*61},{"name":"x","execution_mode":"none"},
                     {"name":"x","model_id":0},{"name":"x","model_id":999},
                     {"name":"x","model_id":model["id"],"reasoning_effort":"bad"}]:
            await req("POST",base,body)
        user=await req("POST",base,{"name":"合成档案","description":"可修改","system_prompt":"示例文本。",
            "execution_mode":"readonly","model_id":model["id"],"reasoning_effort":"low"})
        assert re.fullmatch("member-[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}",user["name"])
        endpoint=base+"/"+str(user["id"])
        await req("GET",base)
        saved=await req("GET",endpoint)
        assert saved["name"]==user["name"] and saved["revision"]==0
        await req("PATCH",endpoint,{"name":"显示名","execution_mode":"agent","revision":0})
        await req("PATCH",endpoint,{"reset":"all"})
        await req("PATCH",endpoint,{"reset":"prompt"})
        await req("GET",endpoint)
        await req("DELETE",endpoint)
        await req("DELETE",endpoint)
        await req("GET",base)
        path="models/"+str(model["id"])
        await req("PATCH",path,{"context_window":65536,"is_multimodal":True})
        await req("GET","models")
        await req("DELETE",path)
        await req("DELETE",path)
        await req("PATCH",path,{"is_active":False})
        await req("POST","models",{"name":"test-offline","is_active":False})
        await req("GET","models")
        from provider_case import verify as verify_providers
        await verify_providers(req)
        from recipe_case import verify as verify_recipes
        await verify_recipes(req)
        for path in ["sessions/1/compactions","memories","memories/counts","sessions/1/suggestions/latest"]:
            await req("GET",path,reps=n)
        for path in ["memories?scope=global","memories?include_candidate=false","memories?q=测试",
             "memories?session_id=1","memories/counts?include_candidate=false","sessions/999/suggestions/latest",
             "sessions/1/fork-history","sessions/2/fork-history","sessions/999/fork-history","sessions/999/compactions",
             "sessions/1/compactions/cp-b/messages","sessions/1/compactions/missing/messages"]:
            await req("GET",path)
        await req("POST","sessions/31/rename?title=手工命名")
        await req("POST","sessions/999/rename?title=不应存在")
        await req("POST","sessions/1/compactions/cp-b/restore")
        await req("POST","sessions/1/compactions/missing/restore")
        await req("GET","sessions/1/compactions")
        await req("GET",p+"?around_id=105&limit=5")
        for ident in [82,82,81,999]:
            await req("POST",f"suggestions/{ident}/dismiss")
            await req("GET","sessions/1/suggestions/latest")
        for key in (999,81,82):
            await req("POST",f"suggestions/{key}/accept")
        for turn in (1,198,999991):
            await req("POST",f"turns/{turn}/inputs",{"content":"合成文字","request_id":"after"})
            await req("POST",f"turns/{turn}/resume")
        await req("PATCH","memories/901",{"text":" "})
        await req("PATCH","memories/901",{"text":"  改写合成记忆🛠  ","kind":"decision"})
        await req("PATCH","memories/902",{"kind":"unknown"})
        for ident,scope in [(901,"project"),(903,"project"),(902,"unknown"),(999,"global"),(902,"session")]:
            await req("POST",f"memories/{ident}/promote",{"target_scope":scope})
        await req("GET","memories?project_id=1")
        await req("GET","memories")
        await req("DELETE","memories/903")
        await req("DELETE","memories/903")
        await req("GET","memories/counts")
        for path in ["usage/stats?start=2026-04-17&end=2026-04-23","usage/records?start=2026-04-17&end=2026-04-23"]:
            await req("GET",path,reps=n)
        for path in ["usage/stats?start=2026-04-21&end=2026-04-21&provider=QA-a",
                     "usage/stats?start=2026-04-21&end=2026-04-18","usage/stats?days=1","usage/stats?provider=unknown",
                     "usage/records?days=1","usage/records?start=2026-04-21&end=2026-04-21&page_size=101&page=2",
                     "usage/records?start=2026-04-17&end=2026-04-23&provider=QA-b&page_size=42",
                     "usage/records?start=2026-04-17&end=2026-04-23&provider=unknown&page=-1&page_size=-1",
                     "usage/records?start=2026-04-17&end=2026-04-23&page=401","usage/records?days=x"]:
            await req("GET",path)
        from urllib.parse import quote
        base_tasks="scheduled-tasks"
        for rule in ["*/15 9-17 * jan,dec mon-fri","0 6 15 * sun","0 12 30 feb *","* * * *","62 0 * * *",
                     "*/0 8 1 1 *","0 8 1 1 sat-mon","55-5/5 23-1 * dec-feb fri-sun"]:
            await req("GET",base_tasks+"/meta/validate?cron="+quote(rule,safe=""))
        task={"session_id":1,"name":"隔离日程","prompt":"本地合成","cron":"  5   3  *   *  MON-FRI  ","missed_policy":"run_once"}
        await req("POST",base_tasks,{**task,"cron":"0 25 * * *"})
        await req("POST",base_tasks,task)
        await req("GET",base_tasks,reps=n)
        await req("GET",base_tasks+"/1/preview?count=3")
        await req("PATCH",base_tasks+"/1",{"enabled":False,"name":"已暂停"})
        await req("PATCH",base_tasks+"/1",{"enabled":True,"cron":"0 6 1 * *"})
        await req("GET",base_tasks+"/1/preview?count=1")
        await req("GET",base_tasks+"/99/preview")
        await req("DELETE",base_tasks+"/1")
        await req("DELETE",base_tasks+"/1")
        for path in ["skills","mcp-servers"]:
            full=await req("GET",path,reps=n)
            light=await req("GET",path+"?summary=true",reps=n)
            selected=await req("GET",path+"?id=123",reps=n)
            assert selected==[x for x in full if x["id"]==123] and len(selected)==1
            summary_one=await req("GET",path+"?id=123&summary=true&source=fixture",reps=n)
            assert summary_one==[x for x in light if x["id"]==123]
            for suffix in ("?id=123&source=manual","?id=123&source=manual&summary=true","?id=99999","?id=0&summary=true"):
                assert await req("GET",path+suffix)==[]
            await req("GET",path+"?id=invalid")
            assert len(light)>=50
            for item in light:
                assert not ({"env","command","args","tools","content","path"}&set(item))
                if item.get("meta"):assert list(item["meta"])==["market_icon_url"]
            await req("GET",path+"?summary=true&source=manual")
        skill=await req("POST","skills",{"name":"LocalQA","tags":["one"],"content":"合成技能"})
        path="skills/"+str(skill["id"])
        await req("PATCH",path,{"display_name":"合成","is_active":False,"tools":["local"]})
        await req("GET","skills?source=manual")
        await req("DELETE",path)
        await req("DELETE",path)
        mcp=await req("POST","mcp-servers",{"name":"AdapterQA","is_active":False})
        path="mcp-servers/"+str(mcp["id"])
        await req("POST",path+"/refresh-tools")
        await req("PATCH",path,{"display_name":"合成配置","args":["example"]})
        await req("GET","mcp-servers?source=manual")
        await req("DELETE",path)
        await req("DELETE",path)
        await req("POST",path+"/refresh-tools")
        default_turns=await req("GET",t)
        assert len(default_turns)==50 and all("has_write_records" not in row for row in default_turns)
        hinted=await req("GET",t+"?with_change_hint=true",reps=n)
        assert [{k:v for k,v in row.items() if k!="has_write_records"} for row in hinted]==default_turns
        marks={row["id"]:row["has_write_records"] for row in hinted}
        assert marks[200] is True and marks[199] is False and marks[198] is None
        assert marks[197] is False and marks[196] is None and marks[195] is True
        assert marks[194] is False
        await req("GET",t+"?with_change_hint=off")
        await req("GET","turns/sessions/999?with_change_hint=1")
        await req("GET",t+"?with_change_hint=invalid")
        changes="turns/191/changes"
        await req("GET","turns/189/changes")
        for j in range(16):
            await req("GET",f"turns/189/changes/diff?path=repeat-{j}.txt")
        await req("GET",changes,reps=n)
        await req("GET",changes+"?turn_ids=192,193,192,191,0,na",reps=n)
        for query in [
            "path=src/main.ts","path=src/main.ts&call_key=first","path=src/main.ts&call_key=wrong",
            "path=long.md","path=long.md&full_file=true","path=window.txt","path=asset.png",
            "path=notes.txt&turn_ids=192,193","path=tmp.txt","path=none","path=ignored.md",
            "path=tmp.txt&call_key=temp-delete","path=src/main.ts&full_file=invalid",
        ]:
            await req("GET",changes+"/diff?"+query)
        await req("GET",changes+"/diff?path=long.md",reps=n)
        await req("GET",changes+"/diff")
        await req("GET","turns/189/changes/diff?path=old.txt")
        await req("GET","turns/198/changes/diff?path=readonly/历史.txt")
        await req("GET","turns/198/changes/diff?path=other")
        for body in [
            {"paths":[]}, {"paths":["./src//main.ts","src\\main.ts","  "],"reviewed":False},
            {"paths":["src/main.ts"],"reviewed":False},
            {"paths":["long.md","notes.txt","notes.txt"]},{"paths":["long.md","notes.txt"]},
            {"paths":["asset.png"],"reviewed":"off"},{"paths":[33]},{"paths":"wrong"},{}
        ]:
            await req("PUT","turns/191/reviews",body)
        await req("GET",changes)
        uri="ws"+url[4:]+"/ws/"
        async def receive(ws):
            return json.loads(await asyncio.wait_for(ws.recv(),4))
        async with websockets.connect(uri+"sessions/2",proxy=None) as ws:
            await req("POST","profiles/sessions/2/profile?profile_id=1")
            event=await receive(ws)
            assert event["event"]=="config.changed"
            assert event["payload"]["changed_keys"]==["tasks","quality"]
            rows["WS profile"]=event
        for name in ("global","collaboration","collaboration/1","sessions/1"):
            async with websockets.connect(uri+name,proxy=None,open_timeout=4) as ws:
                rows["WS "+name]=101
                if name!="sessions/1":continue
                await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
                rows["WS sync"]=await receive(ws)
                await ws.send(json.dumps({"event":"terminal.input","payload":{"data":"only-qa"}}))
                rows["WS dispatch"]=await receive(ws)
                await ws.send(json.dumps({"event":"cancel","payload":{"turn_id":999991}}))
                rows["WS cancel idle"]=await receive(ws)
        async with websockets.connect(uri+"sessions/1",proxy=None) as ws:
            await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
            rows["WS replay"]=await receive(ws)
            rows["WS replay ack"]=await receive(ws)
            await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":3000}}))
            rows["WS reset"]=await receive(ws)
            from workflows_case import controls
            await controls(req,ws,receive,rows,ROOT/"workspace")
        from fork_case import verify as verify_fork
        await verify_fork(req)
        from archive_case import verify as verify_archive
        await verify_archive(req,ROOT)
        from git_edits_case import verify as verify_git_edits
        await verify_git_edits(req,ROOT,label)
        from rooms_case import verify as verify_rooms
        await verify_rooms(req,url,rows,equivalent)
        from db_case import verify as verify_db
        await verify_db(req)
        from symbol_case import verify as verify_symbols
        await verify_symbols(req,url,rows,ROOT,label)
        from draft_case import verify as verify_drafts
        await verify_drafts(req)
        from micro_case import verify as verify_micro
        await verify_micro(req,ROOT)
        from market_case import verify as verify_market
        await verify_market(req,ROOT)
        from dirs_case import verify as verify_dirs
        await verify_dirs(req,ROOT)
        from undo_case import verify as verify_undo
        await verify_undo(req,ROOT,SEED if label=="Python" else COPY,label,url)
        from merge_case import verify as verify_merge
        await verify_merge(req,SEED if label=="Python" else COPY,ROOT)
        from steps_case import verify as verify_steps
        await verify_steps(req,SEED if label=="Python" else COPY,ROOT)
        from plans_case import verify as verify_plans
        await verify_plans(req,SEED if label=="Python" else COPY,ROOT)
        from panel_case import verify_recovered
        await verify_recovered(req,SEED if label=="Python" else COPY)
        assert (await req("GET","approvals/pending"))=={"total":0,"items":[]}
    print(label,"用例数",len(rows),"HTTP 状态",Counter(x[0] for x in rows.values() if isinstance(x,list)),flush=True)
    return rows,metrics,trace


def effects(db):
    with sqlite3.connect(db) as con:
        from fork_case import effects as fork_effects
        fork_effects(con)
        assert con.execute("PRAGMA quick_check").fetchone()[0]=="ok"
        return {name:con.execute(sql).fetchall() for name,sql in {
           "workflow_states":"select id,status,pause_kind,pause_reason,closed_reason,last_seq,json_extract(fingerprint_json,'$.v'),json_extract(fingerprint_json,'$.head'),json_extract(fingerprint_json,'$.files.\"AGENTS.md\"'),json_extract(fingerprint_json,'$.files.\"missing.md\"'),json_extract(fingerprint_json,'$.contents.\"w0/CLAUDE.md\"') from workflow_runs order by id",
           "templates":"select id,name,description,enabled from workflow_templates order by id",
           "db_checks":"select project_id,allow_read,allow_write,allow_ddl,require_approval,row_limit,timeout_s from db_policies order by id",
           "db_profiles":"select count(*) from db_connections",
           "side_sessions":"select id,title,side_parent_id,side_kind,permission_mode,approval_mode from sessions where side_kind='side'",
           "members":"select id,name,display_name,description,execution_mode,revision,is_active from subagent_profiles order by id",
           "policies":"select id,session_id,command_pattern,decision,justification,tool_name from exec_policy_rules order by id",
           "recipes":"select count(*) from desktop_recipes",
           "providers":"select id,name,api_format,is_active,sort_order,proxy_mode from providers order by id",
           "models":"select id,name,intelligence_level,context_window,source_type,is_active,is_multimodal,api_format from models",
           "agent_bindings":"select id,model_id from agents order by id",
           "profiles":"select id,name,scope,project_id,is_active,json_extract(data,'$.quality') from config_profiles order by id",
           "hooks":"select count(*) from hook_configs",
           "memory":"select id,session_id,scope,project_id,text,kind,candidate,expires_at is null from memory_entries order by id",
           "agenda":"select id,status,decided_at is null from task_suggestions order by id",
           "context":"select json_extract(shared_context,'$.compacted_floor'),json_extract(shared_context,'$.compacted_ids'),json_extract(shared_context,'$.compactions[0].merged'),json_extract(shared_context,'$.compactions[1].restored'),json_extract(shared_context,'$.compacted_exceptions'),json_extract(shared_context,'$.injected_compactions') from sessions where id=1",
           "title":"select title_source,title from sessions where id=31",
           "messages":"select count(*),sum(deleted),sum(token_usage) from messages",
           "projects":"select name,pinned,color from projects",
           "sessions":"select id,title,goal_status,goal_text,pinned,reasoning_effort from sessions where id=31",
           "bookmarks":"select title,url,folder from browser_bookmarks",
           "reviews":"select turn_id,path,reviewed from file_reviews order by turn_id,path",
           "history":"select count(*) from browser_history"}.items()}


def main():
    exe=sys.argv[1];n=int(sys.argv[2]);timing={}
    # 只在合成本地仓库固定时间：相同输入的提交和贮藏 SHA 应逐字一致，不忽略结果字段。
    os.environ.update(GIT_AUTHOR_DATE="2026-07-01T00:00:00+00:00",GIT_COMMITTER_DATE="2026-07-01T00:00:00+00:00")
    asyncio.run(prepare())
    with start("python",timing,[sys.executable,"-B","-u",__file__,"serve"],SEED) as url:
        left,lperf,ltrace=asyncio.run(exercise("Python",url,n))
    with start("rust",timing,[exe,"--writable","--add-indexes"]) as url:
        right,rperf,rtrace=asyncio.run(exercise("Rust",url,n))
    from config_case import verify_files
    verify_files(ROOT)
    with start("restart",timing,[exe,"--writable","--add-indexes"]) as url:
        assert httpx.get(url+"/api/settings/ai-rules",trust_env=False).json()["workdir_rules"]=="TEST BASE"
        assert httpx.get(url+"/api/workflows/limits",trust_env=False).json()["global"]==9
        assert httpx.get(url+"/api/settings/global",trust_env=False).json()["language"]=="en"
        assert httpx.get(url+"/api/sessions/31",trust_env=False).json()["title"]=="手工命名"
    with start("readonly",timing,[exe]) as url:
        assert httpx.put(url+"/api/settings/ai-rules",json={"global_rules":"blocked"},trust_env=False).status_code==403
        assert httpx.patch(url+"/api/projects/1",json={"name":"blocked"},trust_env=False).status_code==403
    with start("fresh",timing,[exe,"--init-empty"],HERE/"empty.db") as url:
        assert httpx.get(url+"/api/sessions",trust_env=False).json()==[]
        seeded=httpx.get(url+"/api/subagents",trust_env=False).json()
        assert [v["name"] for v in seeded]==["explore","general"]
    left["SQL"]=effects(SEED);right["SQL"]=effects(COPY)
    issues={key:diff for key in left if (diff:=delta(left[key],right.get(key)))}
    from routes_report import report
    report(exe,ROOT,ltrace,rtrace,issues)
    result=dict(total=len(left),rounds=n,issues=issues,boot=timing,python=lperf,rust=rperf)
    (ROOT/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    print("差异",len(issues),issues)
    for k in lperf.keys() & rperf.keys():print(k,lperf[k]["warm"],rperf[k]["warm"],"p95",lperf[k]["p95"],rperf[k]["p95"])
    print("启动",timing)
    if issues:sys.exit(1)


if __name__=="__main__":
    if sys.argv[1]=="serve":baseline_server()
    else:main()
