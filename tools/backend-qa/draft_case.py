"""本地工作流计划编辑：仅保存预设和模板，不执行模型、命令、任务。"""
async def verify(req):
    draft="sessions/1/workflows/draft"
    prefix="workflows/"
    templates=prefix+"templates"
    builtins=[t for t in await req("GET",templates) if t["source"]=="preset"]
    assert len(builtins)>=5
    await req("POST",draft,{"preset":"unknown"})
    await req("POST",draft,{"preset":""})
    await req("POST",draft,{"preset":"x"*81})
    await req("POST","sessions/999/workflows/draft",{"preset":builtins[0]["key"]})
    for i,t in enumerate(builtins):
        body=await req("POST",draft,{"preset":t["key"]})
        assert body.get("run",{}).get("status")=="draft", (t["key"],body.get("error",{}).get("code"))
        n=body["run"]["id"]
        assert len(body["flows"])==len(t["plan"]["flows"])
        await req("GET",prefix+str(n))
        await req("GET",prefix+str(n)+"/events")
        if not i: first=n
    await req("GET","sessions/1/workflows")
    # 测试模板编辑使用确定键，避免跨库随机后缀影响 URL 和事件。
    example={"title":"QA","goal":"修改","flows":[{"key":"main","nodes":[{"key":"checkqa","task":"整理","kind":"explore"}]}]}
    await req("PATCH",templates+"/missing",{"name":"test"})
    card=await req("PATCH",templates+"/edit_qa",{"name":"更新","description":"合成描述","enabled":True,"plan":example})
    assert card.get("plan")==example,card.get("error")
    await req("PATCH",templates+"/edit_qa",{"name":""})
    await req("PATCH",templates+"/edit_qa",{"name":"a"*81})
    await req("PATCH",templates+"/edit_qa",{"enabled":False})
    url=prefix+str(first)+"/flows/main/template"
    swap={"template":"user:edit_qa","flow":"main"}
    await req("POST",url,{"template":"no","flow":"main"})
    await req("POST",prefix+"999/flows/main/template",swap)
    await req("POST",prefix+"20/flows/inspect/template",swap)
    await req("POST",prefix+str(first)+"/flows/missing/template",swap)
    row=await req("POST",url,swap)
    assert row["flows"][0]["nodes"][0]["key"]=="checkqa"
    restored=await req("POST",url,{"template":builtins[0]["key"],"flow":"main"})
    assert row["flows"][0]["nodes"][0]["id"] not in [node["id"] for node in restored["flows"][0]["nodes"]]
    await req("GET",prefix+str(first)+"/events")
    await req("GET",prefix+str(first))
    await req("DELETE",templates+"/edit_qa")
