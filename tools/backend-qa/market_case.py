"""拓展中心仅用临时 HOME，纯声明、无代码、无安装或外部请求。"""
import json
import os
from pathlib import Path


def seed(c,root):
    assert root.parent.name.startswith("chatcoder-synthetic-") and root.name=="diff"
    home=Path.home().resolve()
    assert root/"profile"==home and Path(os.environ["USERPROFILE"]).resolve()==home
    shelf=home/".chatcoder/plugins"
    folder=shelf/"qa-preview"
    skills=folder/"skills"
    skills.mkdir(parents=True)
    (skills/"sample.md").write_text("Synthetic fixture, not a tool.",encoding="utf8")
    manifest={"name":"qa-preview","version":"1.0.0","displayName":"Preview QA","description":"fixture",
              "author":{"name":"demo"},"skills":"skills","tags":["qa"]}
    (folder/"plugin.json").write_text(json.dumps(manifest),encoding="utf8")
    entry={"enabled":False,"installPath":str(folder),"displayName":"Preview QA","installedAt":"2026-12-01T00:00:00Z"}
    registry=shelf/"installed_plugins.json"
    registry.write_text(json.dumps({"version":2,"plugins":{"qa-preview@local":[entry]}}),encoding="utf8")
    c.execute("INSERT INTO skills(name,description,source,content,is_active,auto_load) VALUES('qa-preview:sample','metadata','plugin','',0,0)")
    c.execute("INSERT INTO mcp_servers(name,description,transport,source,is_active) VALUES('qa-preview:local','metadata','stdio','plugin',0)")


async def verify(req,root):
    def value():
        data=json.loads((root/"profile/.chatcoder/plugins/installed_plugins.json").read_text(encoding="utf8"))
        return data["plugins"]["qa-preview@local"][0]["enabled"]
    assert value() is False
    for path in ["market/catalog?kind=unknown","plugins/installed","plugins/marketplace","market/installed","market/catalog",
                 "market/catalog?kind=connector","market/catalog?kind=skill"]:
        await req("GET",path)
    await req("PATCH","plugins/missing/enabled",{"enabled":True})
    await req("PATCH","plugins/qa-preview/enabled",{})
    for flag in (True,False):
        updated=await req("PATCH","plugins/qa-preview/enabled",{"enabled":flag})
        assert updated.get("ok") and value()==flag
        result=await req("GET","plugins/marketplace")
        assert len(result["items"])==1 and result["items"][0]["enabled"]==flag
        for path in ("skills","mcp-servers"):
            cards=await req("GET",path+"?summary=true")
            assert next(v for v in cards if v["name"].startswith("qa-preview:"))["is_active"]==flag
        await req("GET","market/installed")
        await req("GET","plugins/installed")
