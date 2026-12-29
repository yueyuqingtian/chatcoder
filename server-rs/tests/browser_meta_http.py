"""Offline R2 gate. Supply a SHA-256-pinned, already-built executable under tmp_kernel_1217.
Uses only the pinned synthetic seed and frozen HTTP answers; never imports old server code.
python -I -B server-rs/tests/browser_meta_http.py <frozen.exe> <sha256> <new-run-name> [--cancel]
"""
import argparse, hashlib, http.client, json, os, queue, re, shutil, socket, sqlite3
import struct, subprocess, threading, time
from contextlib import closing, contextmanager
from pathlib import Path
from urllib.parse import quote

ROOT=Path(__file__).resolve().parents[2]
TMP=ROOT/"tmp_kernel_1217"
OLD_DIR=TMP/"b2-backend-review-12c"/"chatcoder-synthetic"
OLD=TMP/"rust-r1-r2-r4-b2x-01"/"B2x-contract-backup.exe"
OLD_SHA="cb78ed7628b1a8d80fac62f13536fad10d90aff837cc829bcc5d383fd0a739d4"
POLICY=TMP/"rust-profile-b2z-01"/"B2z-profile-cap.exe"
POLICY_SHA="a4e4abc9c74f8c600ec96e580d56ac12f97e3d07a6fb2904e1bf0e48af3fc803"
SEED=OLD_DIR/"seed.db"
SEED_SHA="c8b704873f7b46e652494451b2c6d92cf31dc24fcf09f5d451551ac5c1906fba"
GOLD=OLD_DIR/"old.json"
GOLD_SHA="c1f3a817c11205493f1c794bbd01694542044082ff755de93dc321b86bd62ba8"
B="browser/bookmarks"; H="browser/history"
A="https://offline-bookmark.invalid/a"; C="https://offline-history.invalid/c"
CASES=[
 ('POST',B,{'url':A,'title':'第一条','folder':'离线夹具','sort_order':3}),
 ('POST',B,{'url':A,'title':'保留该编号'}),
 ('PATCH',B+'/1',{'title':'编辑后','sort_order':7,'favicon_url':''}),
 ('PATCH',B+'/1',{'title':' '}),
 ('GET',B+'?folder=离线夹具',None),
 ('POST',B+'/import',{'items':[{'url':'https://offline-bookmark.invalid/bad-batch','title':'必须不落库'},{'url':'about:blank'}]}),
 ('GET',B,None),
 ('POST',B+'/import',{'items':[{'url':A,'title':'不覆盖'},
  {'url':'https://offline-bookmark.invalid/b','title':'第一次'},{'url':'https://offline-bookmark.invalid/b','title':'第二次'}]}),
 ('GET',B+'/export',None),
 ('DELETE',B+'/1',None),('DELETE',B+'/1',None),('GET',B,None),
 ('POST',H,{'url':'about:blank'}),
 ('POST',H,{'url':C,'title':'首次访问'}),
 ('POST',H,{'url':C,'title':'复访'}),
 ('GET',H+'?q=复访',None),
 ('DELETE',H+'/91',None),('DELETE',H+'/91',None),
 ('POST',H,{'url':'https://offline-history.invalid/d','title':'近一天'}),
 ('DELETE',H+'?days=1',None),('GET',H,None),
 ('DELETE',H+'?days=0',None),
]
USAGE=[
 ("GET","usage/stats?start=2024-02-29&end=2024-03-02",None,200),
 ("GET","usage/stats?view=activity",None,200),
 ("GET","usage/records?start=2024-02-29&end=2024-03-02&provider=synthetic",None,200),
 ("GET","usage/records?page=bad",None,422),("GET","usage/stats?start=invalid",None,422),
 ("GET","usage/records",b"{",422),("POST","usage/records",{},405),("HEAD","usage/records",None,200),
]
EDGE=[("HEAD",B,None),("HEAD",B+"/export",None),("HEAD",H,None),
      ("DELETE",B+"/export",None),("PATCH",B+"/import",{}),("GET",H+"?limit=bad",None),
      ("PUT",H,None),("POST",B+"/import",b"{"),("PATCH",B+"/not-an-id",{}),
      ("POST",B,b'{"pad":"'+b'x'*(2*1024*1024)+b'"}')]
OFF=[("GET",B),("POST",B),("PATCH",B+"/3"),("DELETE",B+"/3"),("GET",B+"/export"),
     ("POST",B+"/import"),("GET",H),("POST",H),("DELETE",H),("DELETE",H+"/90"),
     ("HEAD",B),("HEAD",H),("HEAD",B+"/export"),("PATCH",B+"/export"),("DELETE",B+"/import")]
def digest(p):
    with p.open("rb") as f: return hashlib.file_digest(f,"sha256").hexdigest()
def write(p,v):p.write_text(json.dumps(v,indent=2,ensure_ascii=False),encoding="utf8")
def norm(x):
    if isinstance(x,list):return [norm(v) for v in x]
    if isinstance(x,dict):
        return {k:"<time>" if k in ("created_at","updated_at","last_visited_at") and isinstance(v,str) and
                re.fullmatch(r"\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)?",v) else norm(v) for k,v in x.items()}
    return x
def env(d):
    e={k:v for k,v in os.environ.items() if k.upper() in {"PATH","PATHEXT","WINDIR","SYSTEMROOT","SYSTEMDRIVE",
        "COMSPEC","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE","PROGRAMFILES","PROGRAMFILES(X86)"}}
    e.update(HOME=str(d),USERPROFILE=str(d),APPDATA=str(d),LOCALAPPDATA=str(d),TEMP=str(d),TMP=str(d),
             GIT_CONFIG_NOSYSTEM="1",GIT_CONFIG_GLOBAL=os.devnull,GIT_NO_LAZY_FETCH="1",GIT_TERMINAL_PROMPT="0",
             GIT_ALLOW_PROTOCOL="file",NO_PROXY="*",SERVER_PORT="0",CHATCODER_SQLITE=str(d/"sample.db"),
             CHATCODER_USER_CONFIG=str(d/"isolated.json"))
    return e
@contextmanager
def serve(exe,d,name,*args):
    with (d/(name+".stderr.log")).open("xb") as log:
        with subprocess.Popen([str(exe),*args],cwd=d,env=env(d),stdin=subprocess.DEVNULL,
              stdout=subprocess.PIPE,stderr=log,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)) as p:
            try:
                q=queue.Queue()
                threading.Thread(target=lambda:q.put(p.stdout.readline()),daemon=True).start()
                ready=json.loads(q.get(timeout=40))
                assert ready["pid"]==p.pid and ready["engine"]=="rust" and 0<int(ready["port"])<=65535
                assert ready["writable"]==("--writable" in args)
                yield int(ready["port"])
            finally:
                if p.poll() is None:p.terminate()
                try:p.wait(timeout=12)
                except subprocess.TimeoutExpired:p.kill(); p.wait(timeout=5)
def request(port,method,path,body=None):
    assert not path.startswith("/") and "://" not in path
    data=body if isinstance(body,bytes) or body is None else json.dumps(body,ensure_ascii=False).encode()
    with closing(http.client.HTTPConnection("127.0.0.1",port,timeout=15)) as c:
        c.request(method,"/api/"+quote(path,safe="/?=&"),body=data,headers={"Content-Type":"application/json"})
        r=c.getresponse(); raw=r.read()
        if method=="HEAD":assert raw==b""
        try:val=json.loads(raw)
        except ValueError:val=raw.decode("utf-8","replace")
        return [r.status,val],r.getheader("x-chatcoder-request-id")
def state(d):
    with closing(sqlite3.connect((d/"sample.db").as_uri()+"?mode=ro",uri=True)) as c:
        assert c.execute("PRAGMA quick_check").fetchall()==[("ok",)]
        c.row_factory=sqlite3.Row
        return {t:[dict(r) for r in c.execute("SELECT * FROM "+t+" ORDER BY id")]
                for t in ("browser_bookmarks","browser_history")}
def seeded(d):
    d.mkdir(exist_ok=False); shutil.copyfile(SEED,d/"sample.db"); assert digest(d/"sample.db")==SEED_SHA
    with closing(sqlite3.connect(d/"sample.db")) as db,db:
        db.execute("INSERT INTO usage_records(id,session_id,prompt_tokens,completion_tokens,created_at,provider_name,model_name) VALUES(1,1,21,8,'2024-03-01 04:00:00.000000','synthetic','model-sim')")
def contracts(exe,d,*flags):
    v=json.loads(subprocess.check_output([str(exe),*flags,"--contracts"],cwd=d,env=env(d),timeout=18))
    def rows(k):
        arr=v.pop(k); o={(r["method"],r["path"]):r for r in arr}
        assert len(o)==len(arr)
        return o
    return {k:rows(k) for k in ("routes","extensions","contracts","missing")}|{"meta":v}
def gates(before,exe,d):
    a=contracts(before,d); b=contracts(exe,d)
    assert a["meta"]==b["meta"]
    for k in ("routes","missing","extensions"):assert a[k]==b[k],k
    diffs=[]; own={k for k in a["contracts"] if k[1].startswith("/api/browser/")}
    assert len(own)==10 and len({p for _,p in own})==6 and sum(m=="GET" for m,_ in own)==3
    assert a["contracts"].keys()==b["contracts"].keys()
    for k,r in a["contracts"].items():
        expected=dict(r)
        if k in own:
            assert r["plugin"]=="workspace"
            expected["plugin"]="browser_metadata"
            assert (r["group"],r["capacity"],r["body_limit"],r["read_timeout_ms"])==("interactive",128,2097152,None)
            assert r["retry"]==("read" if k[0]=="GET" else "never_automatic")
        if b["contracts"][k]!=expected:diffs.append([k,r,b["contracts"][k]])
    assert not diffs,diffs
    for browser,usage in [(True,False),(False,True),(False,False)]:
        flags=([] if browser else ["--disable-plugin=browser_metadata"])+([] if usage else ["--disable-plugin=usage"])
        off=contracts(exe,d,*flags)
        gone=(set() if browser else own)|(set() if usage else {("GET","/api/usage/stats"),("GET","/api/usage/records")})
        assert off["contracts"]=={k:r for k,r in b["contracts"].items() if k not in gone}
        assert off["missing"].keys()==b["missing"].keys()|gone and off["extensions"]==b["extensions"]
        assert off["routes"].keys()==b["routes"].keys()-gone
    return {"identical_except_plugin":len(b["contracts"]),"changed_owner_methods":len(own),"switch_combinations":4}
def replay(exe,d,new,gold):
    seeded(d); actual=[]; edges=[]; usage=[]
    with serve(exe,d,"writable","--writable") as p:
        for idx,case in enumerate(CASES):
            res,rid=request(p,*case)
            assert rid and (not new or "-browser_metadata-" in rid),idx
            assert norm(res)==norm(gold[idx]),(idx,res,gold[idx])
            actual.append(res)
        for method,path,body in EDGE:
            res,_=request(p,method,path,body);edges.append(res)
        for method,path,body,status in USAGE:
            res,rid=request(p,method,path,body)
            assert res[0]==status and (method=="POST" or "-usage-" in rid)
            usage.append(res)
    initial=state(d)
    with serve(exe,d,"restart-readonly") as p:
        restored=[request(p,"GET",path)[0] for path in (B,B+"/export",H)]
        assert restored==[actual[11],actual[8][:1]+[{"version":1,"items":actual[11][1]["items"]}],actual[20]]
        for method,path,body in (("POST",B,{"url":A}),("DELETE",H,None),("PATCH",B+"/2",{"title":"not written"})):
            assert request(p,method,path,body)[0][0]==403
    assert state(d)==initial
    if new:
        for label,flags,usage_on in [("browser-off",["--disable-plugin=browser_metadata"],True),
                                     ("both-off",["--disable-plugin=browser_metadata","--disable-plugin=usage"],False)]:
            with serve(exe,d,label,"--writable",*flags) as p:
                for method,path in OFF:assert request(p,method,path)[0][0]==404,(method,path)
                assert request(p,"GET","usage/records")[0][0]==(200 if usage_on else 404)
                assert request(p,"GET","health")[0][0]==200
        with serve(exe,d,"usage-off","--writable","--disable-plugin=usage") as p:
            assert request(p,"GET",B)[0]==actual[11]
            assert request(p,"GET","usage/records")[0][0]==404
        assert state(d)==initial
    return {"cases":actual,"edge":edges,"usage":usage,"state":initial,"restart":restored}

def cancellation(exe,d):
    # Explicit opt-in only. One long synthetic scan; not a benchmark.
    seeded(d)
    with closing(sqlite3.connect(d/"sample.db")) as db,db:
        db.execute("""WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<330000)
          INSERT INTO usage_records(id,session_id,prompt_tokens,completion_tokens,created_at,provider_name,model_name)
          SELECT i,1,21,8,'2024-03-01 04:00:00.000000','synthetic','model-sim' FROM n""")
    with serve(exe,d,"read-only") as p:
        def diag():return request(p,"GET","diagnostics/performance")[0][1]
        def lane(v):return next(t for t in v["resources"] if t["group"]=="analytics")
        before=diag()["read_cancellation"]
        with closing(http.client.HTTPConnection("127.0.0.1",p,timeout=12)) as c:
            c.request("GET","/api/usage/stats?start=2024-02-29&end=2024-03-02")
            end=time.monotonic()+6
            while time.monotonic()<end:
                if lane(diag())["active"]==1:break
            else:raise AssertionError("report did not become active")
            time.sleep(.025);c.sock.setsockopt(socket.SOL_SOCKET,socket.SO_LINGER,struct.pack("hh",1,0))
        end=time.monotonic()+4
        while time.monotonic()<end:
            v=diag(); after=v["read_cancellation"]
            if after["abandoned"]>before["abandoned"] and after["interrupted"]>before["interrupted"] and not lane(v)["active"]:break
            time.sleep(.015)
        else:raise AssertionError((before,after))
        assert before["unhook_errors"]==after["unhook_errors"]
        assert request(p,"GET","health")[0][0]==200
        assert request(p,"GET","usage/records?page_size=1&start=2024-02-29&end=2024-03-02")[0][1]["total"]==330000
        return {"before":before,"after":after,"active":lane(v)["active"],"rows":330000}
def main():
    ap=argparse.ArgumentParser();ap.add_argument("candidate",type=Path);ap.add_argument("sha256");ap.add_argument("run")
    ap.add_argument("--cancel",action="store_true");args=ap.parse_args()
    exe=args.candidate.resolve(strict=True)
    assert __debug__ and exe.is_relative_to(TMP.resolve()) and exe.suffix.lower()==".exe"
    assert re.fullmatch(r"[a-zA-Z0-9_-]{1,50}",args.run)
    assert re.fullmatch(r"[a-f0-9]{64}",args.sha256) and digest(exe)==args.sha256
    assert digest(OLD)==OLD_SHA and digest(POLICY)==POLICY_SHA and digest(SEED)==SEED_SHA and digest(GOLD)==GOLD_SHA
    assert len(CASES)==22
    out=TMP/"be-browser-domain-r2-01"/args.run
    assert out.resolve().parent==TMP/"be-browser-domain-r2-01"; out.mkdir(parents=True,exist_ok=False)
    gold=json.loads(GOLD.read_text(encoding="utf8"))[:22]
    report={"candidate":args.sha256,"baseline":OLD_SHA,"policy_baseline":POLICY_SHA,"seed":SEED_SHA,"legacy":GOLD_SHA,
            "script":digest(Path(__file__)),"status":"testing"}
    try:
        report["contracts"]=gates(POLICY,exe,out)
        base=replay(OLD,out/"baseline",False,gold)
        actual=replay(exe,out/"candidate",True,gold)
        write(out/"baseline.json",base);write(out/"candidate.json",actual)
        for key in base:
            assert norm(base[key])==norm(actual[key]),(key,norm(base[key]),norm(actual[key]))
        # Check rollback after a valid prefix then invalid second import; duplicate URLs keep the last row.
        assert len(actual["cases"][6][1]["items"])==1 and actual["cases"][7]==[200,{"imported":1}]
        assert len(actual["state"]["browser_bookmarks"])==1 and actual["state"]["browser_bookmarks"][0]["title"]=="第二次"
        assert actual["edge"][-1][0]==413
        report.update({"browser_old_python_and_old_new_rust":22,"edge_responses":len(EDGE),"edge_statuses":[r[0] for r in actual["edge"]],
            "usage_responses":len(USAGE),"disabled_http_per_configuration":len(OFF),"disabled_configurations":2,
            "readonly_write_denials_per_binary":3,"restart_live_reads_per_binary":3,"final_sql_equal":True,
            "rollback":True,"usage_only_off_browser_live":True})
        if args.cancel:report["cancellation"]=cancellation(exe,out/"cancel")
        report["status"]="passed"
    except BaseException as ex:
        report["status"]="failed";report["error"]=repr(ex);raise
    finally:
        write(out/"report.json",report); print(json.dumps(report,ensure_ascii=False),flush=True)
if __name__=="__main__":main()
