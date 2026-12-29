"""仅隔离配置/空库，记录面板值；不运行命令、工具、同步或脚本。"""
import re

async def verify_recovered(req, db):
    """补齐已迁入主线的五条正向路径；不连接账号、不运行 Java。"""
    import sqlite3
    from contextlib import closing
    assert db.name in {"candidate.db","qa_bench.db"} and db.parent.name=="server"
    root = db.parent.parent
    assert root.name == "diff" and root.parent.name.startswith("chatcoder-synthetic-")
    version = await req("GET", "update-check")
    assert version == {"ok": True, "current": "0.4.0", "latest": None, "has_update": False}
    folder = root / "panel-debug"
    jdk, cache = folder / "jdk", folder / "cache"
    (jdk / "bin").mkdir(parents=True, exist_ok=True)
    (jdk / "bin" / "java.exe").touch()
    cache.mkdir(parents=True, exist_ok=True)
    panel = "debug/arthas/config"
    settings = {"java_home": str(jdk), "arthas_dir": str(cache), "http_port": 8124,
                "idle_timeout_sec": 240, "repo_mirror": " central "}
    assert await req("PUT", panel, settings) == {"ok": True}
    saved = await req("POST", panel, {})
    assert saved["java_home_resolved"] == str(jdk) and saved["java_home_source"] == "配置 arthas_java_home"
    assert saved["repo_mirror"] == "central" and saved["idle_timeout_sec"] == 240
    accounts = "collaboration/accounts"
    aid = 71001
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("""INSERT INTO collaboration_accounts(id,provider,account_uid,label,email,plan_type,
                      profile_dir,is_active,quota,quota_updated_at,created_at,updated_at)
                      VALUES(?,'codex','qa:snapshot','卡片','','basic','unused',0,NULL,NULL,7,9)""",[aid])
    saved = await req("GET", accounts + "?snapshot=1")
    assert len(saved) == 1 and saved[0]["id"] == aid and saved[0]["quota_stale"]
    assert "profile_dir" not in saved[0] and saved[0]["updated_at"] == 9
    assert await req("GET", accounts + "?snapshot=1&provider=antigravity") == []
    label = "本机备注"
    renamed = await req("PATCH", f"{accounts}/{aid}", {"label": "  " + label + "  "})
    assert renamed["label"] == label and renamed["id"] == aid
    reread = await req("GET", accounts + "?snapshot=1")
    with closing(sqlite3.connect(db)) as c:
        row = c.execute("SELECT label,updated_at,quota,is_active FROM collaboration_accounts WHERE id=?",[aid]).fetchone()
        assert row == (label, renamed["updated_at"], None, 0)
        assert reread[0]["label"] == label and reread[0]["updated_at"] == row[1]


async def verify(req,ac,db):
    url="permission-profiles"
    defaults=await req("GET",url)
    assert [v["name"] for v in defaults] and all(v["builtin"] for v in defaults)
    await req("POST",url,{})
    await req("POST",url,{"name":"Invalid mode"})
    await req("POST",url,{"name":"example","kind":"bad"})
    await req("DELETE",url+"/readonly")
    await req("POST",url,{"name":"qa_reader","kind":"readonly","tools":[],"description":"合成"})
    await req("POST",url,{"name":"qa_reader","kind":"readonly","display_name":"复核","hint":"QA"})
    merged=await req("GET",url)
    assert len(merged)==len(defaults)+1 and merged[-1]["display_name"]=="复核"
    assert (await req("POST",url,{"name":"readonly","tools":[],"kind":"readonly","hint":"QA"}))["builtin"]
    await req("GET",url)
    await req("DELETE",url+"/readonly")
    await req("DELETE",url+"/qa_reader")
    assert await req("GET",url)==defaults
    sources="skills/repos"
    assert not await req("GET",sources)
    await req("POST",sources,{})
    for suffix in ("alpha","beta"):
        address="https://example.invalid/offline/"+suffix
        item=await req("POST",sources,{"url":address})
        assert re.fullmatch("[a-f0-9]{12}",item["id"]) and item["name"]==suffix
        await req("POST",sources,{"url":address})
        listing=await req("GET",sources)
        assert listing==[{**item,"synced":False,"skill_count":0}]
        await req("DELETE",sources+"/"+item["id"])
    assert not await req("GET",sources)
    policy="exec-policy"
    route=policy+"/tools"
    base=await req("GET",route)
    assert len(base)==70 and {x["group"] for x in base}=={"core","subagent"}
    assert not {"ask_user_question","todo_write"}&{x["name"] for x in base}
    assert db.name in {"candidate.db","qa_bench.db"} and db.parent.name=="server" and db.parent.parent.name=="diff" and db.parent.parent.parent.name.startswith("chatcoder-synthetic-")
    from contextlib import closing
    import sqlite3
    import json
    with closing(sqlite3.connect(db)) as c,c:
        c.executemany("""INSERT INTO mcp_servers(id,name,display_name,source,transport,tools,is_active)
                         VALUES (?,?,?,'fixture',?,?,1)""",[
            (8101,"QA.alpha",None,"stdio",json.dumps([
                {"name":"list.rows","description":"  首行  \n第二行","annotations":{"riskLevel":"high"}},
                {"name":"list-rows","description":"重名"},
                {"name":"preview","description":"查看"+"a"*100},
                {"name":"label","description":"标记"},
                {"name":"inspect","description":"检查","annotations":{"riskLevel":" Medium "}},
                {"name":"other"},None,{},])),
            (8102,"QA-b","空清单","stdio","[]"),
            (8103,"QA-c","无连接","http","[]")])
    try:
        items=await req("GET",route)
        assert items[:70]==base
        assert len(items)==76
        extra=items[70:]
        assert all(set(x)=={"name","description","risk_level","group"} and x["group"]=="mcp" for x in extra)
        assert [x["name"] for x in extra]==["mcp_QA_c_call","mcp_QA_alpha_list_rows","mcp_QA_alpha_preview",
            "mcp_QA_alpha_label","mcp_QA_alpha_inspect","mcp_QA_alpha_other"]
        assert [x["risk_level"] for x in extra]==["medium","high","low","medium","medium","medium"]
        assert extra[1]["description"]=="首行  " and len(extra[2]["description"])==80
    finally:
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("DELETE FROM mcp_servers WHERE id BETWEEN 8101 AND 8103 AND source='fixture'")
    assert await req("GET",route)==base
    await req("GET",policy)
    await req("POST",policy,{"command_pattern":"qa-note","decision":"invalid"})
    row=await req("POST",policy,{"command_pattern":"qa-note","decision":"deny","justification":"仅合成"})
    original=await req("POST",policy,{"session_id":1,"command_pattern":"qa-note-b","decision":"ask"})
    snapshot=await req("GET",policy)
    assert snapshot[-2:]==[row,original],snapshot
    # 非基线的新增 PATCH 不混入 402 行旧接口覆盖；两端独立走 HTTP、检查旧列表。
    import asyncio
    path=f"{policy}/{original['id']}"
    patch={"expected":original,"command_pattern":"qa-note-b","decision":"deny","justification":"合成审批","tool_name":None}
    for bad,code in [
        ({"session_id":None},422),({"id":row["id"]},422),({"expected":None},422),
        ({"expected":{**original,"session_id":None}},409),({"expected":row},409),
        ({"decision":"invalid"},400),({"command_pattern":"  "},400),
        ({"tool_name":"qa"},400),({"command_pattern":"(tool)qa"},400),
        ({"justification":"x"*301},400),
    ]:
        reply=await ac.patch(path,json={**patch,**bad})
        assert reply.status_code==code,(bad,reply.status_code)
    assert (await ac.get(policy)).json()==snapshot
    choices=["合成-1","合成-2","合成-3","合成-4"]
    concurrent=await asyncio.gather(*(ac.patch(path,json={**patch,"justification":x}) for x in choices))
    assert sorted(r.status_code for r in concurrent)==[200,409,409,409]
    winner=next(r.json() for r in concurrent if r.status_code==200)
    assert winner["justification"] in choices
    assert winner=={**original,"decision":"deny","justification":winner["justification"]}
    assert (await ac.get(policy)).json()==snapshot[:-1]+[winner]
    assert (await ac.patch(path,json=patch)).status_code==409
    data={**patch,"expected":winner,"command_pattern":"(tool)qa","tool_name":"qa"}
    response=await ac.patch(path,json=data)
    assert response.status_code==200 and response.json()=={**winner,"command_pattern":"(tool)qa","tool_name":"qa","justification":"合成审批"}
    assert (await ac.patch(policy+"/999999",json=patch)).status_code==404
    assert (await req("GET",policy))==snapshot[:-1]+[response.json()]
    await req("DELETE",policy+"/"+str(row["id"]))
    await req("DELETE",policy+"/"+str(row["id"]))
    await req("GET",policy)
