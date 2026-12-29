"""工作流只使用当前进程创建的隔离夹具；不运行节点。"""
import json

def seed(c):
    plan={"title":"合成流程","goal":"审核","flows":[
        {"key":"inspect","nodes":[{"key":"first"},{"key":"review"}]},
        {"key":"verify","title":"集成验收","nodes":[
            {"key":"verify","kind":"review","acceptance":["验收"],"commands":[]}
        ]}
    ]}
    c.executemany("""INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,resume_count,
             rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq,graph_json)
             VALUES(?,1,'program','合成流程','审核','对照',?,0,0,100,2000,'workspace','shared',1,205,?)""",
             [(20,"paused",json.dumps(plan)),(22,"done",None)])
    c.execute("UPDATE workflow_runs SET parent_run_id=20,package_key='inspect' WHERE id=21")
    c.execute("""INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,
             rework_round,token_used,updated_seq) VALUES(52,21,'first','','explore','QA','skipped',0,0,0,1)""")
    c.executemany("""INSERT INTO workflow_events(run_id,seq,type,payload_json) VALUES(20,?,'qa',?)""",
                  [(j,json.dumps({"idx":j}) if j%3 else None) for j in range(1,206)])
    c.execute("""INSERT INTO workflow_templates(key,name,description,graph_json,enabled)
              VALUES('stable','QA','合成',?,0)""",(json.dumps(plan),))
    c.execute("""INSERT INTO workflow_templates(key,name,description,graph_json,enabled)
              VALUES('edit_qa','EditQA','合成编辑',?,0)""",(json.dumps(plan),))


async def check(req):
    pool=await req("GET","workflows/pool")
    assert pool["global"]["in_use"]==pool["queued"]==0
    assert pool["session"]["in_use"]=={}
    # 统一夹具随后将 20 设为运行，22 设为等决定，21 为 flow 不参与程序计数。
    assert pool["programs"]=={"running":2,"paused":0},pool
    for root in ("workflows/404","workflows/20"):
        await req("POST",root+"/start",{"shared_workspace":True})
        await req("POST",root+"/resume",{"note":"继续"})
        await req("POST",root+"/gates/inspect/review",{"decision":"approve"})
        await req("POST",root+"/nodes/inspect/review/note",{"content":"补充"})
        await req("POST",root+"/nodes/inspect/review/retry",{"mode":"fresh"})
    await req("POST","workflows/20/gates/inspect/unknown",{"decision":"approve"})
    await req("POST","workflows/20/gates/inspect/review",{"decision":"unsafe"})
    await req("POST","workflows/20/nodes/inspect/review/note",{"content":""})
    await req("POST","workflows/20/nodes/inspect/review/note",{"content":"长"*801})
    await req("POST","workflows/20/nodes/inspect/review/retry",{"mode":"invalid"})
    for path in ["sessions/1/workflows","sessions/999/workflows","workflows/limits","workflows/20",
                 "workflows/21","workflows/404","workflows/20/events","workflows/20/events?after_seq=199",
                 "workflows/20/events?after_seq=205","workflows/20/events?after_seq=invalid",
                 "workflows/404/events","workflows/20/nodes/inspect/review/attempts",
                 "workflows/20/nodes/inspect/first/attempts","workflows/20/nodes/inspect/no/attempts",
                 "workflows/20/nodes/none/review/attempts","workflows/404/nodes/none/review/attempts"]:
        reply=await req("GET",path)
        if path=="workflows/20":
            assert [x["key"] for x in reply["flows"][0]["nodes"]]==["first","review","code"]
        if path=="workflows/20/events":
            assert len(reply)==200 and reply[-1]["seq"]==200
    base="workflows/templates"
    templates=await req("GET",base)
    key=templates[0]["key"]
    await req("POST",base+"/"+key+"/copy")
    await req("POST",base+"/unknown/copy")
    await req("POST",base,{"name":"QA 001!", "description":"模板"})
    await req("POST",base,{"name":"测试"})
    await req("POST",base,{"name":"t"*41})
    await req("POST",base,{"name":""})
    await req("POST",base,{})
    await req("POST","workflows/20/template",{"name":"save plan"})
    await req("POST","workflows/22/template",{"name":"no plan"})
    await req("POST","workflows/88/template",{"name":"missing"})
    await req("POST","workflows/20/template",{"name":"too long","description":"v"*301})
    all_rows=await req("GET",base)
    assert len(all_rows)==len(templates)+4
    assert len({r["key"] for r in all_rows})==len(all_rows)
    await req("DELETE",base+"/stable")
    await req("DELETE",base+"/stable")
    await req("DELETE",base+"/"+key)
    await req("GET",base)


async def controls(req,ws,receive,rows,workspace):
    async def emitted(seq,name):
        item=await receive(ws)
        assert item["event"]==name and item["payload"]["run_seq"]==seq and item["seq"]!=seq,item
        rows["WS workflow "+str(seq)]=item

    root="workflows/20"
    await req("GET","workflows/404/drift")
    await req("GET",root+"/drift")
    await req("GET",root+"/drift/diff")
    await req("GET",root+"/drift/diff?path=unknown")
    await req("POST","workflows/404/pause")
    await req("POST","workflows/404/cancel")
    await req("POST",root+"/cancel",{"reason":"unknown"})
    await req("POST",root+"/cancel",{"reason":None})
    await req("POST","sessions/404/stop")
    stopped=await req("POST","sessions/1/stop")
    assert stopped["workflows_paused"]==1,stopped
    await emitted(206,"workflow.run.updated")
    await emitted(207,"workflow.log.appended")
    assert (await req("GET","workflows/pool"))["programs"]=={"running":1,"paused":1}
    snap=await req("GET",root)
    assert snap["run"]["pause_kind"]=="turn_stop" and snap["flows"][0]["nodes"][-1]["status"]=="pending"
    assert (await req("POST","sessions/1/stop"))["workflows_paused"]==0
    paused=await req("POST",root+"/pause")
    assert paused["run"]["pause_kind"]=="user"
    await emitted(208,"workflow.run.updated")
    await emitted(209,"workflow.log.appended")
    await edit_and_compare(req,root,workspace)
    cancelled=await req("POST",root+"/cancel",{"reason":"adjusted"})
    assert cancelled["run"]["closed_reason"]=="adjusted"
    assert [n["status"] for n in cancelled["flows"][0]["nodes"]]==["skipped","done","cancelled"]
    await emitted(210,"workflow.log.appended")
    await emitted(211,"workflow.run.updated")
    events=await req("GET",root+"/events?after_seq=205")
    assert [e["seq"] for e in events]==list(range(206,212))
    assert (await req("POST","workflows/22/cancel"))["run"]["closed_reason"]=="user"
    await req("GET","sessions/1/workflows")


async def edit_and_compare(req,root,workspace):
    import os
    assert workspace.parent.name=="diff" and workspace.parent.parent.name.startswith("chatcoder-synthetic-")
    drift=root+"/drift"
    assert (await req("GET",drift))=={"files":[],"head":None}
    await req("GET",drift+"/diff?path=AGENTS.md")
    original=workspace/"AGENTS.md"
    removed=workspace/"w0/CLAUDE.md"
    created=workspace/"missing.md"
    binary=workspace/"w0/notes.md"
    assert not created.exists() and not binary.exists()
    backups=[(f,f.read_bytes(),f.stat()) for f in (original,removed)]
    try:
        created.write_text("新文件\n第二行\n",encoding="utf8")
        binary.write_bytes(b"\xff\x00")
        original.write_text("修改\n",encoding="utf8")
        removed.unlink()
        expected=["AGENTS.md","missing.md","w0/CLAUDE.md","w0/notes.md"]
        result=await req("GET",drift)
        assert result=={"files":expected,"head":None},result
        for name,state in zip(expected,["modified","added","deleted","added"]):
            reply=await req("GET",drift+"/diff?path="+name)
            assert reply["path"]==name and reply["status"]==state
            assert (reply["diff"] is None)==(name=="w0/notes.md")
        await req("GET",drift+"/diff?path=w0/c1.ts")
    finally:
        for f,data,s in backups:
            f.write_bytes(data)
            os.utime(f,ns=(s.st_atime_ns,s.st_mtime_ns))
        for f in (created,binary):f.unlink(missing_ok=True)
    assert (await req("GET",drift))["files"]==[]
