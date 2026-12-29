"""调试面板配置与数据库策略只对合成库做元数据回读，绝不测试实际连接。"""
async def verify(req):
    d="debug/settings"
    policy="db/policy?project_id=1"
    con="db/connections"
    await req("GET",d)
    for data in ({},{"web_port":9207,"jdwp_port":5002},{"web_port":70001,"jdwp_host":"  localhost  ","jdwp_port":-200}):
        await req("PUT",d,data)
        await req("GET",d)
    for url in ("db/policy",policy,"db/policy?project_id=2",con,con+"?project_id=1"):
        await req("GET",url)
    for data in ({"row_limit":60,"timeout_s":8},{"allow_read":False,"require_approval":True},{"row_limit":0,"timeout_s":0}):
        await req("PUT",policy,data)
        await req("GET",policy)
    data=dict(project_id=1,name=" QA only ",host="demo.invalid",kind="postgresql",database="qa",params={"zone":"test"})
    for key,val in [("host"," "),("kind","unknown"),("name","")]:
        await req("POST",con,{**data,key:val})
    card=await req("POST",con,data)
    assert card["ok"]
    endpoint=con+"/"+str(card["id"])
    for values in ({"kind":"unknown"},{"kind":"mysql","name":"title","port":3307,"params":{"zone":"changed"}},{"port":0,"database":"qa-2"}):
        await req("PATCH",endpoint,values)
        listing=await req("GET",con+"?project_id=1")
        assert listing and all(not row["has_password"] for row in listing)
    await req("DELETE",endpoint)
    await req("DELETE",endpoint)
    await req("PATCH",endpoint,{"name":"qa"})
    await req("GET",con+"?project_id=1")
