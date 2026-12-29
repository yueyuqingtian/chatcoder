"""快速独立本地 Git 套件，默认拒绝既有目录。无需 Uvicorn；不能替代两端契约差分。"""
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
    from git_edits_case import verify
    calls=0
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=16) as ac:
        async def req(method,path,body=None):
            nonlocal calls
            calls+=1
            r=await ac.request(method,path,json=body)
            print(calls,method,path.split("?")[0],r.status_code,flush=True)
            if 400<=r.status_code and calls>8:
                print(r.json()["error"]["message"],flush=True)
                r.raise_for_status()
            return r.json()
        await verify(req,root,"Rust")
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
