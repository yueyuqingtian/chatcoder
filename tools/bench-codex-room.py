"""plan-20261217-kernel。自制 CLI 协议、独立资料库，验证切换事务与真实 HTTP 轮次。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import runpy
import secrets
import sqlite3
import time

shared=runpy.run_path(str(Path(__file__).with_name("bench-desktop-accounts.py")))
service=shared["service"]
accounts=shared["base"]
start=shared["start"]
rooms="collaboration/rooms"
models="collaboration/agents/codex"


def done(req,path,row,state="done",expected=None):
    for _ in range(100):
        rounds=req("GET",path)["rounds"]
        last=rounds[-1]
        assert last["id"]==row
        if not last["running"]:
            job=last["jobs"][0]
            assert job["state"]==state,(job["state"],job.get("error"))
            if expected is not None:
                assert job["text"]==expected
            return job
        time.sleep(.05)
    raise AssertionError("轮次未结束")


def exercise(exe,out):
    cli=shared["fixture"](out)
    root=out/"profile"
    root.mkdir()
    project=out/"project"
    project.mkdir()
    checks=[]
    secret="synthetic-"+secrets.token_hex(24)
    env=dict(CHATCODER_CODEX_EXE=str(cli),CHATCODER_CODEX_SHA256=sha256(cli.read_bytes()).hexdigest())
    audit=dict(checks=checks,secrets_to_check=(secret,"synthetic-hidden-value","synthetic-history-only"),extra_env=env)
    def mode(s):
        cli.with_suffix(".scenario").write_text(s,encoding="utf8")
    with service(root,exe,True,**audit) as req:
        key=shared["result"](req,req("POST",start,dict(provider="codex",method="api_key",api_key=secret,activate=True)))
        device=shared["result"](req,req("POST",start,dict(provider="codex",method="device")))
    db=root/"chatcoder.sqlite3"
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'local',?,0,0,0,0)",[str(project)])
    with service(root,exe,False,**audit) as req:
        assert not req("GET",models+"?refresh=false")["models"]
        catalog=req("GET",models+"?refresh=true")
        assert [m["id"] for m in catalog["models"]]==["test-member"] and catalog["account_id"]==key["id"]
        member=dict(agent="codex",model="test-member",account_id=key["id"],effort="medium")
        req("POST",rooms,dict(project=1,members=[dict(member,model="hidden")]),409)
        req("POST",rooms,dict(project=1,members=[dict(member,account_id=device["id"])]),409)
        room=req("POST",rooms,dict(project=1,members=[member],default_mode="relay"))
        path=rooms+"/"+str(room["id"])
        switch=path+"/switch-resume"
        send=dict(targets=["codex"],mode="relay",prompt="第一条任务",account_id=key["id"])
        req("POST",path+"/send",dict(send,account_id=device["id"]),409)
        req("POST",path+"/send",dict(send,attachments=["invalid"]),422)
        mode("unsafe")
        req("POST",path+"/send",send,409)
        assert not req("GET",path)["rounds"]
        mode("ok")
        first=req("POST",path+"/send",send)
        j=done(req,path,first["id"],expected="新建key")
        assert not j["continued"] and j["context_id"].startswith("codex:")
        assert req("GET",path+"/resume-preview?agent=codex")["has_original_context"]
    assert len(list(root.glob("room-*.ccr")))==1
    with service(root,exe,False,**audit) as req:
        change=dict(agent="codex",account_id=device["id"],round_id=first["id"],strategy="resume_original",prompt_override="按原线程继续")
        req("POST",switch,dict(change,round_id=999),409)
        req("POST",switch,dict(change,agent="antigravity"),422)
        mode("mismatch")
        req("POST",switch,change,409)
        assert req("GET",accounts+"?snapshot=1")[0]["id"]==key["id"]
        assert len(req("GET",path)["rounds"])==1
        mode("resume")
        reply=req("POST",switch,change)
        assert reply["account"]["id"]==device["id"] and reply["account"]["is_active"]
        assert reply["room"]["members"][0]["account_id"]==device["id"]
        second=reply["round"]
        assert done(req,path,second["id"],expected="续接device")["continued"]
        req("POST",switch,change,409)
        req("POST",path+"/send",send,409)
        mode("summary")
        reply=req("POST",switch,dict(agent="codex",account_id=key["id"],round_id=second["id"],strategy="new_session_summary"))
        assert reply["strategy"]=="new_session_summary" and "第一条任务" in reply["round"]["prompt"]
        assert not done(req,path,reply["round"]["id"],expected="新建key")["continued"]
        mode("fail")
        failed=req("POST",path+"/send",send)
        done(req,path,failed["id"],"failed")
        mode("stop")
        slow=req("POST",path+"/send",send)
        assert req("GET",rooms)[0]["active_targets"]==["codex"]
        req("POST",switch,dict(change,round_id=slow["id"]),409)
        req("POST",path+"/stop?round_id="+str(slow["id"]),{})
        done(req,path,slow["id"],"stopped")
        mode("slow-prepare")
        with ThreadPoolExecutor(max_workers=1) as pool:
            future=pool.submit(req,"POST",switch,dict(change,round_id=slow["id"]),409)
            time.sleep(.25)
            req("PATCH",path,{"title":"已更新"})
            future.result()
        assert req("GET",accounts+"?snapshot=1")[0]["id"]==key["id"]
        assert len(req("GET",path)["rounds"])==5
        assert req("DELETE",path)
        assert not list(root.glob("room-*.ccr"))
    for f in [*root.glob("chatcoder.sqlite3*"),out/"service.log"]:
        assert all(s.encode() not in f.read_bytes() for s in audit["secrets_to_check"])
    assert not list(root.glob("cc-codex-*"))
    report=dict(server=sha256(exe.read_bytes()).hexdigest(),checks=checks,synthetic_cli=True,
        states=["done","done","done","failed","stopped"],resumed_after_restart=True,plaintext=False)
    (out/"report.json").write_text(json.dumps(report,indent=2),encoding="utf8")
    print("协作续接与隔离检查通过",len(checks))


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("exe",type=Path)
    cli.add_argument("out",type=Path)
    args=cli.parse_args()
    if not __debug__:
        cli.error("必须启用断言")
    exercise(args.exe.resolve(strict=True),args.out.resolve())
