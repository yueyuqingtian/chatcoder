"""工作区索引：在独立临时目录用真实进程解析本地文本；不执行这些源文件。"""
import asyncio
import json
import os
from urllib.parse import urlencode
import websockets


async def verify(req,url,rows,root,lane):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    assert lane in ("Python","Rust")
    workspace=root/("symbol-qa-"+lane)
    assert not workspace.exists() and not workspace.is_symlink()
    workspace.mkdir()
    assert workspace.resolve().parent==root
    source=workspace/"sample.py"
    source.write_text("class Demo:\n    async def apply(self, a: int, *args, valid=True, **kw):\n        \"\"\"doc summary\"\"\"\n        return a\n",encoding="utf8")
    (workspace/"node_modules").mkdir()
    (workspace/"node_modules/ignored.ts").write_text("function skip(){}",encoding="utf8")
    data={"workspace":str(workspace)}
    await req("POST","projects",{"name":"Symbol QA","path":str(workspace)})
    path="symbol-index/"
    diagnostic="diagnostics/symbol-index"
    await req("GET",path+"workspaces")
    await req("GET",path+"search?workspace=&query=q")
    await req("GET",path+"outline?workspace=&path=")
    for op in ("enable","rebuild","disable"):
        await req("POST",path+op,{"workspace":" "})
    uri="ws"+url[4:]+"/ws/global"
    async with websockets.connect(uri,proxy=None) as ws:
        seen=set()
        async def ready(label):
            async with asyncio.timeout(26):
                while True:
                    entry=json.loads(await ws.recv())
                    if entry.get("event")!="symbol_index.progress":continue
                    p=entry["payload"]
                    if p.get("workspace")!=data["workspace"]:continue
                    assert p.get("status")!="error",(label,p.get("error"))
                    if p.get("status")!="ready" or not p.get("enabled") or p.get("job_id") in seen:continue
                    seen.add(p["job_id"])
                    assert p["progress"]==100 and isinstance(p["job_id"],str)
                    rows[f"WS symbol-index {label}"]={k:p[k] for k in ("status","files","symbols","progress")}
                    await asyncio.sleep(.12)
                    return
        async def find(q,**filters):
            response=await req("GET",path+"search?"+urlencode({**data,"query":q,**filters}))
            return response["hits"]
        async def stats():
            return await req("GET",diagnostic+"?"+urlencode(data))
        await req("POST",path+"enable",data)
        await ready("first")
        first=await stats()
        assert first["files"]==1 and first["symbols"]==2
        await req("GET",path+"workspaces")
        outline=(await req("GET",path+"outline?"+urlencode({**data,"path":source.name})))["symbols"]
        assert [v["name"] for v in outline]==["Demo","apply"]
        assert (await find("apply",kind="method",file_glob="*.py",limit=1))[0]["signature"]=="async def apply(self, a, *args, **kw)"
        assert not await find("skip")
        assert not await find("Demo",kind="class",file_glob="*.rs")
        await req("POST",path+"disable",data)
        assert len(await find("Demo"))==2
        (workspace/"sample.ts").write_text("export const applyNew = (x:number) => x+2\n",encoding="utf8")
        await req("POST",path+"enable",data)
        await ready("inc")
        assert len(await find("apply",limit=1000))==2
        # 整体重建必须覆盖时间戳和字节数恰好相同的外部编辑。
        stamp=source.stat().st_mtime_ns
        source.write_bytes(source.read_bytes().replace(b"apply",b"order"))
        os.utime(source,ns=(stamp,stamp))
        await req("POST",path+"rebuild",data)
        await ready("force")
        assert len(await find("order"))==1
        # 测试已删除文件，保留旧源码副本在同一临时夹具中。
        archived=source.with_suffix(".disabled")
        assert source.resolve().parent==workspace and not archived.exists()
        source.rename(archived)
        await req("POST",diagnostic+"/rebuild?"+urlencode(data))
        await ready("diagnostics")
        assert not await find("order")
        final=await stats()
        assert final["files"]==1 and final["symbols"]==1
        await req("POST",path+"disable",data)
        await req("GET",path+"workspaces")
