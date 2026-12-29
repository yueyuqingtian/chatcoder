"""只测本地目录、合成模型元信息和持久化历史，不扫描外部 CLI，不发送消息。"""
import asyncio
import json
import websockets


def seed(c):
    members=[{"agent":"chatcoder","model":"1","name":"QA","effort":"","window":2048,"variant":"1","roles":["planner"]}]
    c.execute("""INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config)
        VALUES(77,1,'合成协作',?,?,1700000000000,0,0,'relay','{}')""",(json.dumps(members),json.dumps({"chatcoder":"qa"})))
    c.executemany("""INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode) VALUES(?,77,?,'[]',?,0,'relay')""",
        [(k,"合成问题"+str(k),1700000000000+k) for k in range(1,6)])
    # 仅使用本地合成记录，测试最近六轮窗口、指定轮、计划分工和异常摘要。
    c.execute("""INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config)
        VALUES(78,1,'合成续接',?,?,1700000000001,0,0,'relay','{}')""",(json.dumps(members),json.dumps({"codex":"qa-ref-78"})))
    c.executemany("""INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode) VALUES(?,78,?,'[]',?,0,'parallel')""",
        [(k,"问题 "+str(k)+(" 🌲"*610 if k==17 else ""),1700000000000+k) for k in range(10,18)])
    c.execute("UPDATE collaboration_rounds SET jobs=? WHERE id=15",(json.dumps([dict(agent="chatcoder",state="done",text="早期结果"*70)]),))
    tasks=[dict(agent="chatcoder",role_name="规划",state="done",text="已完成",files=["笔记.md"]),
           dict(agent="codex",role_name="审阅",state="running",error="中断",text="部分输出",
                tools=[{},{}],file_changes=[dict(path="笔记.md"),dict(path="alpha.md")],files=[f"f{k}" for k in range(30)]),
           dict(agent="antigravity",state="queued"),
           dict(agent="third",state="failed",error="缺少合成资料")]
    plan=dict(steps=[dict(agent="codex",role_name="审阅",title="摘要"),dict(agent="chatcoder",role_key="planning",status="done",title="规划")])
    c.execute("UPDATE collaboration_rounds SET jobs=?,plan=? WHERE id=17",(json.dumps(tasks),json.dumps(plan)))


async def verify(req,url,rows,equivalent):
    prefix="collaboration/"
    async def call(method,path,body=None):
        return await req(method,prefix+path,body)
    roles=await call("GET","roles")
    assert isinstance(roles,list) and any(r["key"]=="planner" for r in roles),[r["key"] for r in roles] if isinstance(roles,list) else roles.get("error",{}).get("code")
    await call("POST","roles",{"name":"合成","key":"?wrong"})
    role=await call("POST","roles",{"name":"合成","key":"qa_only","color":"unlisted","can_plan":True})
    assert role["color"]=="neutral"
    await call("POST","roles",{"name":"重复","key":"qa_only"})
    await call("PATCH","roles/qa_only",{"name":" 合成审阅 ","description":"非执行角色","color":"purple","can_plan":False})
    await call("GET","roles")
    await call("DELETE","roles/planner")
    await call("PATCH","roles/missing",{"name":"missing"})
    await call("GET","resources")
    for args in ["?project_id=1&query=session-2&limit=4","?room_id=77&query=合成协作","?query=合成协作","?project_id=999","?limit=0"]:
        await call("GET","session-candidates"+args)
    for path in ["rooms","rooms/77","rooms/77?limit=2","rooms/77?before=5&limit=2",
                 "rooms/77?after=2&before=4","rooms/77?limit=51","rooms/77/outline","rooms/77/handoff",
                 "rooms/999","rooms/999/outline","rooms/999/handoff","agents/chatcoder"]:
        await call("GET",path)
    latest=await call("GET","rooms/78/resume-preview?agent=codex")
    assert latest["round_id"]==17 and latest["has_original_context"] and latest["context_id"]=="qa-ref-78"
    assert all(text in latest["summary"] for text in ("历史轮 #15","历史轮 #16","已执行 2 次工具","无文本产出","[pending]","已截断","f21","中断原因：中断"))
    assert latest["summary"].count("笔记.md")==1 and not any(t in latest["summary"] for t in ("f22","历史轮 #14"))
    other=await call("GET","rooms/78/resume-preview?agent=antigravity&round_id=17")
    assert not other["has_original_context"] and "已执行 2 次工具" not in other["summary"]
    earlier=await call("GET","rooms/78/resume-preview?agent=codex&round_id=13")
    assert "历史轮 #12" in earlier["summary"] and "历史轮 #11" not in earlier["summary"]
    for args in ("11","5","18"):
        missing=await call("GET","rooms/78/resume-preview?agent=codex&round_id="+args)
        assert missing["round_id"] is None and missing["context_id"]=="qa-ref-78"
    for path in ("78/resume-preview?agent=codex&round_id=abc","78/resume-preview?agent=other","78/resume-preview","999/resume-preview?agent=codex"):
        await call("GET","rooms/"+path)
    for operation in ("send","queue"):
        await call("POST","rooms/999/"+operation,{"prompt":"missing"})
        await call("POST","rooms/77/"+operation,{"prompt":"missing","targets":["codex"]})
    await call("DELETE","rooms/77/queue/no-such-item")
    await call("POST","rooms/77/queue/no-such-item/flush")
    await call("POST","rooms/77/answer",{"id":"stale","approved":False})
    await call("POST","rooms/77/stop?round_id=8")
    provider=await req("POST","providers",{"name":"Collab local","base_url":"http://127.0.0.1:1/v1"})
    models=await req("POST",f"providers/{provider['id']}/models",{"models":[{"name":"SyntheticModel","reasoning_efforts":["low","medium"],"context_window":8096}]})
    model=str(models[0]["id"])
    info=await call("GET","agents/chatcoder?refresh=true")
    assert any(m["id"]==model for m in info["models"])
    member=dict(agent="chatcoder",model=model,roles=["qa_only"])
    await call("POST","rooms",{"project":1,"members":[member,member]})
    await call("POST","rooms",{"project":1,"members":[dict(member,effort="unsupported")]})
    await call("POST","rooms",{"project":999,"members":[member]})
    uri="ws"+url[4:]+"/ws/collaboration"
    async def receive(ws,kind,key):
        event=json.loads(await asyncio.wait_for(ws.recv(),5))
        assert event["event"]==kind,event.keys()
        rows[key]=equivalent(event)
        return event
    async with websockets.connect(uri,proxy=None) as all_rooms:
        created=await call("POST","rooms",{"project":1,"title":"测试房间","members":[member],"default_mode":"parallel"})
        n=created["id"]
        assert created["members"][0]["roles"]==["planner","qa_only"]
        await receive(all_rooms,"rooms.changed","WS create room")
        path="rooms/"+str(n)
        async with websockets.connect(uri+"/"+str(n),proxy=None) as room:
            updated=await call("PATCH",path,{"title":"二次编辑","pinned":True,"order":["chatcoder"],"reset_contexts":["*"]})
            await receive(all_rooms,"rooms.changed","WS change room")
            event=await receive(room,"room.updated","WS room details")
            assert event["payload"]==updated
            await call("GET","rooms")
            await call("GET",path)
            await call("PATCH",path,{"remove":["chatcoder"]})
            await call("PATCH",path,{"order":["antigravity"]})
            await call("PATCH",path,{"add":[member]})
            assert await call("DELETE",path) is True
            await receive(all_rooms,"rooms.changed","WS delete room")
            await call("DELETE",path)
    await call("DELETE","roles/qa_only")
    await call("DELETE","roles/qa_only")
    await req("DELETE",f"providers/{provider['id']}")
