"""Verify a named frozen Rust candidate on loopback and an isolated SQLite fixture only."""
from pathlib import Path
from contextlib import contextmanager,closing
from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
import json,os,hashlib,sys,subprocess,time,sqlite3,secrets
import httpx
from websockets.sync.client import connect

repo=Path(__file__).resolve().parents[2]
exe=Path(sys.argv[1]).resolve(strict=True)
sha=sys.argv[2].lower()
out=Path(sys.argv[3]).resolve()
scratch=repo/"tmp_kernel_1217"
assert exe.is_relative_to(scratch) and exe.suffix.lower()==".exe" and len(sha)==64
assert hashlib.sha256(exe.read_bytes()).hexdigest()==sha
assert out.is_relative_to(scratch) and not out.exists()
out.mkdir()
checks={}
def check(tag,condition):
    assert condition,tag
    checks[tag]=True
def http(cli,method,path,obj=None,status=200):
    resp=cli.request(method,path,json=obj)
    assert resp.status_code==status,(method,path,status,resp.status_code,resp.text[:260])
    assert resp.headers.get("x-chatcoder-request-id")
    body=resp.json()
    if status!=200:
        code="validation_error" if status==422 else f"http_{status}"
        assert body["error"]["code"]==code and not body.get("ok"),body
    return body
def call(sid,pid,pr=None):
    return f"profiles/sessions/{sid}/profile?profile_id={pid}"+("" if pr is None else f"&project_id={pr}")
def selections(cli,sid,pid):
    return [r["id"] for r in http(cli,"GET",f"profiles?session_id={sid}&project_id={pid}") if r["is_active"]]
def state(db):
    with closing(sqlite3.connect(str(db))) as c:
        return [c.execute(sql).fetchall() for sql in ("SELECT session_id,project_id,profile_id FROM session_profile_selections ORDER BY session_id","SELECT id,is_active FROM config_profiles ORDER BY id")]
def events(url,sid):
    with connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None,open_timeout=4,close_timeout=2) as ws:
        ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
        records=[]
        while True:
            item=json.loads(ws.recv(timeout=4))
            if item["event"]=="sync.response":
                assert not item["payload"]["reset_required"]
                return [x["payload"] for x in records if x["event"]=="config.changed"]
            records.append(item)
@contextmanager
def service(root,db,mode,binding=None,*,desktop=False,reuse_app=False,no_verifier=False):
    env={k:v for k,v in os.environ.items() if k.upper() in {"PATH","SYSTEMROOT","WINDIR","PATHEXT","SYSTEMDRIVE"}}
    env.update(SERVER_PORT="0",HOME=str(root),USERPROFILE=str(root),TEMP=str(root),TMP=str(root),CHATCODER_SQLITE=str(db))
    cap=secrets.token_hex(32);app=secrets.token_hex(32)
    headers={}
    if desktop:
        assert db.name=="chatcoder.sqlite3" and db.parent!=root
        env.update(CHATCODER_DESKTOP_ORIGIN="chatcoder-ui://workspace",CHATCODER_DESKTOP_PROFILE=str(db.parent),
          CHATCODER_DESKTOP_TOKEN=app,CHATCODER_USER_CONFIG=str(db.parent/"settings.json"),WORKSPACE_ROOT=str(db.parent/"workspace"))
        headers.update({"Origin":"chatcoder-ui://workspace","x-chatcoder-desktop":app})
    if binding:
        if reuse_app:cap=app
        env.update(CHATCODER_PROFILE_PROJECT_ID=str(binding[0]),CHATCODER_PROFILE_PROJECT_ROOT=str(binding[1]))
        if not no_verifier:env["CHATCODER_PROFILE_CAP_SHA256"]=hashlib.sha256(cap.encode("ascii")).hexdigest()
        headers["x-chatcoder-profile-capability"]=cap
    with (root/"process.log").open("ab") as log:
        proc=subprocess.Popen([str(exe),mode],cwd=root,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=log,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        try:
            hello=json.loads(proc.stdout.readline())
            assert hello["engine"]=="rust" and hello["pid"]==proc.pid
            url="http://127.0.0.1:"+str(int(hello["port"]))
            with httpx.Client(base_url=url+"/api/",headers=headers,trust_env=False,timeout=6) as cli:yield cli,url
        finally:
            if proc.poll() is None:proc.terminate()
            proc.wait(timeout=6);proc.stdout.close()

with TemporaryDirectory(prefix="chatcoder-session-scope-",dir=out) as t:
    root=Path(t).resolve();db=root/"isolated.db"
    a=root/"project-a";a.mkdir();b=root/"project-b";b.mkdir()
    with service(root,db,"--init-empty") as (c,url):
        A,B=[http(c,"POST","projects",{"name":"synthetic-"+x.name,"path":str(x)})["id"] for x in (a,b)]
        S,T,U,V=[http(c,"POST","sessions",{"title":"synthetic","project_id":i})["id"] for i in (A,A,B,A)]
        def profile(name,project=None):
            obj={"name":name,"data":{"flag":True}}
            if project:obj.update(scope="project",project_id=project)
            return http(c,"POST","profiles",obj)["id"]
        X,Y,Z,G=[profile(n,i) for n,i in (("A-1",A),("A-2",A),("B-1",B),("Global",None))]
        http(c,"PATCH",f"profiles/{X}",{"is_active":True})
        http(c,"PATCH",f"profiles/{Z}",{"is_active":True})
        before=state(db)
        check("project_defaults_independent",[(i,on) for i,on in before[1] if on]==[(X,1),(Z,1)])
        for route in (call(S,X,A),call(U,Z),call(S,X)):
            http(c,"POST",route,status=403)
        http(c,"GET",f"profiles?project_id={A}&session_id={S}",status=403)
        check("no_grant_explicit_and_legacy_rejected",state(db)==before and not events(url,S))
    with service(root,db,"--writable",(A,a)) as (c,url):
        cap=c.headers["x-chatcoder-profile-capability"];bad=secrets.token_hex(32);static=hashlib.sha256(cap.encode("ascii")).hexdigest()
        old_cap=cap
        before=state(db)
        with httpx.Client(base_url=url+"/api/",trust_env=False,timeout=4) as untrusted:
            for fake in ([],[("x-chatcoder-desktop",bad)],[("x-chatcoder-profile-capability",bad)],
                         [("x-chatcoder-profile-capability",static)],[("x-chatcoder-profile-capability","ABCDEF"*10)],
                         [("x-chatcoder-profile-capability","F"*64)],[("x-chatcoder-profile-capability",cap),("x-chatcoder-profile-capability",cap)]):
                r=untrusted.post(call(S,X,A),headers=fake)
                assert r.status_code==403 and r.json()["error"]["code"]=="http_403",r.status_code
            for method,path in (("HEAD",f"profiles?session_id={S}"),("GET",f"profiles?%73ession_id={S}"),("POST",call(S,X,A)+"&capability="+bad)):
                assert untrusted.request(method,path,headers={"x-chatcoder-snapshot":"1"}).status_code==403
        check("scoped_http_caller_required",state(db)==before and not events(url,S))
        head=c.head(f"profiles?session_id={S}&project_id={A}")
        check("authorized_head_empty",head.status_code==200 and head.content==b"")
        if "--cache-isolation" in sys.argv[4:]:
            search=f"turns/sessions/{S}/messages/search?q=local-profile-proof"
            first=http(c,"GET",search);assert http(c,"GET",search)==first
            warm=http(c,"GET","diagnostics/performance")["search_cache"];assert warm["size"]>=1
            assert c.get(f"profiles?session_id={S}&project_id={A}",headers={"x-chatcoder-snapshot":"refresh"}).status_code==200
            assert c.get(f"profiles?session_id={S}&project_id={B}",headers={"x-chatcoder-snapshot":"refresh"}).status_code==404
            after=http(c,"GET","diagnostics/performance")["search_cache"]
            assert http(c,"GET",search)==first
            last=http(c,"GET","diagnostics/performance")["search_cache"]
            cache_record={"candidate":sha,"warm":warm,"after":after,"last":last}
            (out/"scoped-cache.json").write_text(json.dumps(cache_record,indent=2),encoding="utf-8")
            check("scoped_operations_do_not_evict_unrelated_search_snapshot",after["size"]==warm["size"] and last["misses"]==warm["misses"] and last["hits"]==warm["hits"]+1)
        check("no_inherited_selection",selections(c,S,A)==selections(c,T,A)==[])
        check("legacy_safe_without_project_param",http(c,"POST",call(S,Y))=={"ok":True,"profile_id":Y})
        check("one_session_only",selections(c,S,A)==[Y] and selections(c,T,A)==[])
        check("event_only_for_selected_session",events(url,S)==[{"profile_id":Y,"changed_keys":["flag"],"session_id":S}] and not events(url,T) and not events(url,U))
        before=state(db);initial=events(url,S)
        for path in [call(999999,X,A),call(S,999999,A),call(S,Z,A),call(U,Z),call(U,Z,B),call(S,X,B),call(S,G)]:
            http(c,"POST",path,status=404)
        for path in [f"profiles/sessions/{S}/profile",call(S,"oops",A),call(S,X,"oops")]:
            http(c,"POST",path,status=422)
        http(c,"GET",f"profiles?session_id={U}&project_id={B}",status=404)
        check("missing_cross_global_invalid_no_writes_or_events",state(db)==before and events(url,S)==initial and not events(url,U) and not events(url,999999))
        cases=[(S,X,A,200),(T,Y,A,200),(U,Z,B,404),(S,Z,A,404)]*4
        with ThreadPoolExecutor(max_workers=4) as pool:
            jobs=[pool.submit(http,c,"POST",call(s,f,pr),None,status) for s,f,pr,status in cases]
            for j in jobs:j.result()
        check("mixed_concurrency_no_cross_write",selections(c,S,A)==[X] and selections(c,T,A)==[Y] and state(db)[0]==[(S,A,X),(T,A,Y)])
        check("accepted_events_only",len(events(url,S))==5 and len(events(url,T))==4 and not events(url,U))
        with closing(sqlite3.connect(db,timeout=3,isolation_level=None)) as writer,ThreadPoolExecutor(max_workers=1) as pool:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute("UPDATE sessions SET project_id=? WHERE id=?",(B,V))
            job=pool.submit(http,c,"POST",call(V,X,A),None,404)
            time.sleep(.12)
            pending=not job.done()
            writer.execute("COMMIT");job.result(timeout=5)
        check("recheck_after_external_write_lock",pending and state(db)[0]==[(S,A,X),(T,A,Y)] and not events(url,V))
        # Notifications are invalidations, not commit versions. Opposing simultaneous writes
        # must never create two active rows; reconciling with GET yields the persisted winner.
        prior=len(events(url,S))
        with ThreadPoolExecutor(max_workers=4) as pool:
            jobs=[pool.submit(http,c,"POST",call(S,k,A)) for k in (X,Y,X,Y)]
            for j in jobs:j.result()
        mine=selections(c,S,A);stored=[f for s0,pr0,f in state(db)[0] if (s0,pr0)==(S,A)]
        check("opposing_same_session_reads_one_persisted_winner",len(mine)==1 and mine==stored and mine[0] in (X,Y)
              and selections(c,T,A)==[Y] and len(events(url,S))==prior+4)
        http(c,"POST",call(S,X,A)) # explicit final known selection for the later restart assertions
        settled_events=len(events(url,S))
        check("project_defaults_not_mutated",state(db)[1]==before[1])
        # Current project is archived while service is still running: new requests must be rejected.
        http(c,"PATCH",f"projects/{A}",{"archived":True})
        http(c,"POST",call(S,X,A),status=404)
        http(c,"PATCH",f"projects/{A}",{"archived":False})
        check("archived_project_rejected",len(events(url,S))==settled_events)
    with service(root,db,"--writable",(B,b)) as (c,url):
        assert c.headers["x-chatcoder-profile-capability"]!=old_cap
        assert c.post(call(U,Z,B),headers={"x-chatcoder-profile-capability":old_cap}).status_code==403
        check("old_cap_not_valid_after_restart",not events(url,U))
        check("other_project_starts_unselected",selections(c,U,B)==[])
        http(c,"POST",call(U,Z,B))
        http(c,"POST",call(S,X,A),status=404)
        check("rebound_host_no_cross_project",selections(c,U,B)==[Z] and state(db)[0]==[(S,A,X),(T,A,Y),(U,B,Z)])
    with service(root,db,"--writable",(A,a)) as (c,url):
        check("restart_readback",selections(c,S,A)==[X] and selections(c,T,A)==[Y])
    with service(root,db,"--writable",(A,b)) as (c,url):
        before=state(db);http(c,"POST",call(S,Y,A),status=404)
        check("startup_id_and_root_both_checked",state(db)==before and not events(url,S))
    # Model the previous supported synthetic catalog without touching any user database or the new fixture.
    old=root/"previous.db"
    with closing(sqlite3.connect(db)) as origin, closing(sqlite3.connect(old)) as previous:
        origin.backup(previous);previous.execute("DROP TABLE session_profile_selections")
    with service(root,old,"--writable",(A,a)) as (c,url):
        http(c,"POST",call(S,Y,A),status=409)
        http(c,"GET",f"profiles?session_id={S}&project_id={A}",status=409)
        check("old_catalog_fails_closed_without_migration",not events(url,S))
    with service(root,db,"--writable",(A,a),no_verifier=True) as (c,url):
        http(c,"POST",call(S,X,A),status=403)
        check("no_independent_verifier_fails_closed",not events(url,S))
    # Exercise the actual desktop guard and scope together, without launching or modifying Electron.
    profile_root=root/"synthetic-desktop";profile_root.mkdir()
    desktop_db=profile_root/"chatcoder.sqlite3"
    with service(root,desktop_db,"--init-empty",(1,a),desktop=True) as (c,url):
        dp=http(c,"POST","projects",{"name":"synthetic-desktop","path":str(a)})["id"]
        ds=http(c,"POST","sessions",{"title":"synthetic","project_id":dp})["id"]
        df=http(c,"POST","profiles",{"name":"desk","scope":"project","project_id":dp,"data":{"flag":True}})["id"]
        assert dp==1
        before=state(desktop_db)
        with httpx.Client(base_url=url+"/api/",trust_env=False,timeout=4) as untrusted:
            app=c.headers["x-chatcoder-desktop"];cap=c.headers["x-chatcoder-profile-capability"]
            for headers in ({"x-chatcoder-desktop":app},{"x-chatcoder-profile-capability":cap},
                    {"x-chatcoder-desktop":app,"x-chatcoder-profile-capability":app}):
                r=untrusted.post(call(ds,df,dp),headers=headers);assert r.status_code==403
            pre=untrusted.options(call(ds,df,dp),headers={"Origin":"chatcoder-ui://workspace","Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"x-chatcoder-profile-capability"})
            assert pre.status_code in (200,204)
            allowed=[v.strip().lower() for v in pre.headers.get("access-control-allow-headers","").split(",")]
            check("renderer_cors_cannot_request_scope_header","x-chatcoder-profile-capability" not in allowed and "*" not in allowed)
            check("desktop_and_scoped_cap_both_required",state(desktop_db)==before)
        http(c,"POST",call(ds,df,dp))
        check("desktop_authorized_selection",selections(c,ds,dp)==[df])
        log=(root/"process.log").read_text(encoding="utf-8",errors="replace")
        probe=json.dumps(http(c,"GET","diagnostics/performance"))
        check("no_raw_scope_or_desktop_secrets_in_diagnostics",all(x not in probe and x not in log for x in (cap,app)))
    with service(root,desktop_db,"--writable",(1,a),desktop=True,reuse_app=True) as (c,url):
        before=state(desktop_db);http(c,"POST",call(ds,df,dp),status=403)
        check("desktop_bearer_cannot_be_reused_as_scope",state(desktop_db)==before)
report={"exe_sha256":sha,"checks":checks,"process":"actual Rust localhost HTTP+WS, temporary projects and fresh SQLite DB; no Electron or real account","env_binding":"host-provided id plus exact persisted root and independent secret; normal and desktop-mode Rust tested, no Electron bridge"}
(out/"report.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
print(json.dumps(report,ensure_ascii=False))
