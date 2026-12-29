"""仅操作合成笔记；不会启动桌面应用或执行保存的步骤。"""
async def verify(req):
    url="desktop/recipes"
    await req("GET",url)
    await req("GET",url+"/export")
    entry={"app_name":" QA Notes ","intent":"写摘要","principle":"先保存","pitfalls":"备份","steps":["甲","乙"]}
    for data in [{**entry,"app_name":" "},{**entry,"intent":""},{**entry,"principle":" "},
                 {**entry,"app_name":"n"*121},{**entry,"intent":"y"*256}]:
        await req("POST",url,data)
    first=await req("POST",url,entry)
    assert first["created"] and first["item"]["usage_count"]==1,first
    it=url+"/"+str(first["item"]["id"])
    same=await req("POST",url,{**entry,"app_name":"qa NOTES","principle":"新版","pitfalls":"","steps":[]})
    assert not same["created"] and same["item"]["steps"]==entry["steps"] and same["item"]["pitfalls"]=="备份"
    web=await req("POST",url,{**entry,"scope":"browser","app_name":"https://EXAMPLE.invalid:8080/path"})
    assert web["item"]["app_name"]=="example.invalid:8080"
    await req("PUT",it,{"principle":"新策略","pitfalls":""})
    await req("PUT",it,{"principle":"    "})
    await req("PUT",url+"/999",{"principle":"no"})
    await req("POST",url+"/import",{})
    records=[{"app_name":"合成","intent":"note-%02d"%j,"principle":"规则"} for j in range(24)]
    scripts=[{},None,records[0],*records]
    result=await req("POST",url+"/import",{"items":scripts})
    assert result=={"created":24,"updated":1,"skipped":2},result
    for path in ["","?keyword=web","?keyword=桌面","?keyword=新策略","?keyword=NOTE","?keyword=no-match",
                 "?limit=0","?limit=1","?limit=-1","?limit=bad","?keyword=note&limit=2"]:
        await req("GET",url+path)
    export=await req("GET",url+"/export")
    assert export["count"]==26
    again=await req("POST",url+"/import",export)
    assert again["created"]==0 and again["updated"]==26
    for selection in [[],list(range(501)),[first["item"]["id"],9999,first["item"]["id"]]]:
        await req("POST",url+"/delete",{"ids":selection})
    await req("GET",url+"/export")
    assert (await req("DELETE",url))["deleted"]==25
    assert not (await req("GET",url))["items"]
