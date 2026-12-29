"""仅解析本地清单，无代码加载、外部请求或安装操作。"""
import json
import os


def seed(root):
    assert root.parent.name.startswith("chatcoder-synthetic-") and root.name=="diff"
    plain=root/"profile/.chatcoder/microapps"
    external=root/"microapps"
    assert os.environ["CHATCODER_MICROAPP_EXT_ROOT"]==str(external)
    assert not plain.exists()
    for version in ("1.2.0","1.10.0"):
        directory=plain/"local-qa"/version
        directory.mkdir(parents=True)
        item=dict(appId="local-qa",name="合成微应用",version=version,description="Safe fixture",entry="empty.txt",
                   methods=[{"name":"preview","description":"sample"}],permissions=[],runtime={"vendors":[{"name":"qa","version":"1"}]})
        (directory/"manifest.json").write_text(json.dumps(item,ensure_ascii=False),encoding="utf8")
        (directory/"empty.txt").write_text("synthetic",encoding="utf8")
    for name in ["broken","malformed","empty"]:
        p=plain/name/"1.0.0"
        p.mkdir(parents=True)
        if name!="empty":
            (p/"manifest.json").write_text("{}" if name=="broken" else "[",encoding="utf8")
    for name in ["external-qa","invalid-qa"]:
        p=external/name
        p.mkdir(parents=True)
        data=dict(id=name,name="外置",version="1.2.3",frontend={"url":"https://example.invalid/qa"},
                  capabilities={"methods":["read",{"name":"preview"}],"path":"/api"})
        if name=="invalid-qa":
            data["version"]="dev"
            data["capabilities"]["methods"]=["",3]
        (p/"microapp.json").write_text(json.dumps(data,ensure_ascii=False),encoding="utf8")


async def verify(req,root):
    await req("GET","microapps/import")
    await req("DELETE","skills/import-local")
    await req("DELETE","skills/repos")
    await req("DELETE","exec-policy/tools")
    for bad in ("memories/consolidate","memories/counts","sessions/mention-candidates",
                "sessions/subsession-index","browser/bookmarks/export","browser/bookmarks/import",
                "providers/reorder"):
        await req("DELETE",bad)
    await req("DELETE","skills/repos/import")
    await req("DELETE","skills/scan")
    await req("DELETE","mcp-servers/scan")
    listing=await req("GET","microapps")
    item=next(v for v in listing["apps"] if v["appId"]=="local-qa")
    assert item["version"]=="1.10.0" and len(item["installedVersions"])==2
    await req("GET","microapps?q=SAFE")
    await req("GET","microapps?q=missing")
    ext=await req("GET","microapps-ext")
    assert ext["count"]==1 and ext["apps"][0]["methods"]==["read","preview"]
    for prefix,keys in [("microapps",["local-qa","broken","missing","empty","malformed","Invalid"]),("microapps-ext",["external-qa","invalid-qa","missing","Invalid"])]:
        for key in keys:
            uri=prefix+"/"+key
            await req("GET",uri)
            checked=await req("POST",uri+"/validate")
            if key in ("external-qa","local-qa"):assert checked["ok"]
            if key in ("broken","invalid-qa"):assert checked["ok"] is False
