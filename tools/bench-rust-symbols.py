"""快速独立符号索引回归，默认拒绝既有目录。无需 Uvicorn；不能替代两端契约差分。"""
import asyncio
import os
from pathlib import Path
import runpy
import sys
import tempfile

import httpx

TOOLS=Path(__file__).resolve().parent
sys.path.insert(0,str(TOOLS/"backend-qa"))
EXE=Path(os.environ.get("CARGO_TARGET_DIR",TOOLS.parent/"server-rs/target"))/"release"/("chatcoder-server-rs.exe" if os.name=="nt" else "chatcoder-server-rs")
env=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))["isolated_env"]


async def exercise(url,root):
    from symbol_case import verify
    calls=0
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=16) as ac:
        async def req(method,path,body=None):
            nonlocal calls
            calls+=1
            r=await ac.request(method,path,json=body)
            print(calls,method,path.split("?")[0],r.status_code,flush=True)
            if 400<=r.status_code and path not in ("symbol-index/enable","symbol-index/rebuild","symbol-index/disable","symbol-index/search?workspace=&query=q","symbol-index/outline?workspace=&path="):
                print(r.json()["error"]["message"],flush=True)
                r.raise_for_status()
            return r.json()
        await verify(req,url,{},root,"Rust")
        # 实际文件创建后应合并重扫，disable 不得被延迟事件覆盖。
        subject=root/"indexed-edits"
        subject.mkdir()
        project=await req("POST","projects",{"path":str(subject),"name":"Changes"})
        body={"workspace":str(subject)}
        key=project["id"]
        import json,websockets
        async with websockets.connect("ws"+url[4:]+"/ws/global",proxy=None) as ws:
            async def ready():
                async with asyncio.timeout(16):
                    while True:
                        msg=json.loads(await ws.recv())
                        d=msg["payload"]
                        if d.get("workspace")==str(subject) and d.get("status")=="ready":return d
            await req("POST","symbol-index/enable",body)
            assert (await ready())["files"]==0
            for n in range(4):
                await req("POST",f"projects/{key}/files/create",{"path":f"unit{n}.py","type":"file","content":f"def demo_{n}(): pass"})
            assert (await ready())["symbols"]==4
            await req("POST",f"projects/{key}/files/rename",{"src":"unit1.py","dst":"a.py"})
            await req("POST","symbol-index/disable",body)
        # 在真实任务进行时停止，退订后旧进度不能把状态改回 ready。
        folder=root/"stop-index-qa"
        folder.mkdir()
        for n in range(140):
            (folder/f"sample-{n}.ts").write_text("function read() { return 1; }\n"*120,encoding="utf8")
        await req("POST","projects",{"path":str(folder),"name":"Cancel"})
        data={"workspace":str(folder)}
        await req("POST","symbol-index/enable",data)
        await asyncio.sleep(.07)
        await req("POST","symbol-index/disable",data)
        await asyncio.sleep(2.6)
        table=await req("GET","symbol-index/workspaces")
        entry=next(w for w in table["workspaces"] if w["workspace"]==str(folder))
        assert entry["status"]=="off" and not entry["enabled"]
        assert next(w for w in table["workspaces"] if w["workspace"]==str(subject))["status"]=="off"
        other=await ac.post("symbol-index/rebuild",json={"workspace":str(root/"profile")})
        assert other.status_code==403 and not (root/"profile/.chatcoder/symbols.db").exists()
    print("完整流程通过",calls)


def main():
    exe=EXE.resolve(strict=True)
    root=Path(tempfile.mkdtemp(prefix="chatcoder-synthetic-")).resolve()/"diff"
    for name in ("server","profile","local","roaming"):
        (root/name).mkdir(parents=True)
    os.chdir(root/"server")
    values=env(root)
    os.environ.clear()
    os.environ.update(values)
    from differential import start,HERE
    with start("fresh",{},[str(exe),"--init-empty"],HERE/"empty.db") as url:
        asyncio.run(exercise(url,root))


if __name__=="__main__":
    main()
