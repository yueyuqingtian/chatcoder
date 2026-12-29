"""仅本地空凭据登记与模型批处理，不探测供应商接口，不使用用户账号。"""
async def verify(req):
    await req("GET","providers")
    await req("POST","providers",{})
    a=await req("POST","providers",{"name":" QA 01 ","base_url":"http://127.0.0.1:1/v1"})
    b=await req("POST","providers",{"name":"QA 02","is_active":False,"api_format":"anthropic"})
    assert a["name"]=="QA 01" and not a["has_api_key"] and a["credential_count"]==0,a
    card="providers/"+str(a["id"])
    other="providers/"+str(b["id"])
    await req("GET","providers")
    await req("PATCH",card,{"name":"  QA local renamed  ","is_active":False,"proxy_mode":"direct"})
    await req("PATCH","providers/959",{"name":"unknown"})
    await req("POST","providers/reorder",{})
    await req("POST","providers/reorder",{"ids":[b["id"],959,a["id"]]})
    await req("POST","providers/reorder",{"ids":[b["id"]]})
    assert (await req("GET","providers"))[0]["id"]==b["id"]
    model=card+"/models"
    alternate=other+"/models"
    await req("GET","providers/959/models")
    await req("GET",model)
    await req("POST",model,{})
    await req("POST","providers/959/models",{"models":[]})
    records=await req("POST",model,{"models":[
       {"name":"QA model","is_active":False,"context_window":12345,"reasoning_efforts":["x"]},
       {"name":"    "},{"name":" QWEN_2.5-coder-32b-2026 "},{"name":"doubao-seed-2-1-pro-260628"},
       {"name":"model X","is_multimodal":True},{"name":"model X","is_active":False}]})
    assert len(records)==4 and records[1]["context_window"]==32768,records
    first=next(r["id"] for r in records if r["name"]=="QA model")
    second=next(r["id"] for r in records if r["name"]=="model X")
    external=(await req("POST",alternate,{"models":[{"name":"not-selected"}]}))[0]["id"]
    await req("POST",model,{"models":[{"name":"QA model","is_multimodal":True}]})
    await req("GET",model)
    await req("GET","models")
    await req("GET","providers")
    patch=model+"/batch"
    for data in [{},{"model_ids":[]},{"model_ids":[first]},
                 {"model_ids":[first],"context_window":0},{"model_ids":[first],"context_window":None},
                 {"model_ids":[first,external,first,969],"context_window":4000,"is_active":False},
                 {"model_ids":[second],"is_multimodal":True,"reasoning_efforts":["all"]},
                 {"model_ids":[second],"is_active":True,"reasoning_efforts":None}]:
        await req("PATCH",patch,data)
    await req("PATCH","providers/959/models/batch",{"model_ids":[first],"is_active":True})
    await req("GET",alternate)
    await req("POST",model+"/batch-delete",{"model_ids":[]})
    await req("POST","providers/959/models/batch-delete",{"model_ids":[first]})
    await req("POST",model+"/batch-delete",{"model_ids":[997]})
    out=await req("POST",model+"/batch-delete",{"model_ids":[second,second,external]})
    assert out["deleted"]==1
    assert len(await req("GET",alternate))==1
    assert len(await req("GET",model))==3
    await req("DELETE",other)
    await req("DELETE",other)
    await req("GET","providers")
    await req("GET","models")
