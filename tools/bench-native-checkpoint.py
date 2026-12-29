"""只观察隔离夹具自身 SQLite WAL 的计数，绝不执行来源 SQL、改 pragma 或输出正文。"""
import asyncio
import hashlib
import json
import gc
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time

TOOLS=Path(__file__).resolve().parent
def launch(exe,sha):
    exe=Path(exe).resolve(strict=True)
    assert exe.name=="chatcoder-server-rs.exe"
    assert hashlib.sha256(exe.read_bytes()).hexdigest()==sha
    common=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    root=Path(tempfile.mkdtemp(prefix="chatcoder-synthetic-")).resolve()/"diff"
    common["source"](root,False)
    env=common["isolated_env"](root)
    env.update(GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="file",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1,localhost")
    subprocess.run([sys.executable,"-B","-u",__file__,"observe",str(exe)],
                   cwd=root/"server",env=env,check=True,timeout=150)
    assert hashlib.sha256(exe.read_bytes()).hexdigest()==sha

def observe(exe):
    sys.path.insert(0,str(TOOLS/"backend-qa"))
    import differential as df
    import httpx
    os.environ.update(GIT_AUTHOR_DATE="2026-07-01T00:00:00+00:00",GIT_COMMITTER_DATE="2026-07-01T00:00:00+00:00")
    asyncio.run(df.prepare())
    with df.start("python",{},[sys.executable,"-B","-u",df.__file__,"serve"],df.SEED) as url:
        left=asyncio.run(df.exercise("Python",url,0))
    shm=df.COPY.with_name("candidate.db-shm")
    def headers():
        if not shm.exists():return None
        with shm.open("rb") as f:data=f.read(100)
        if len(data)<100 or data[:48]!=data[48:96]:return None
        return [int.from_bytes(data[i:i+4],sys.byteorder) for i in [16,96]]
    records=[]
    start=[0.]
    total=[0.]
    def gc_pause(phase, info):
        if phase=="start":start[0]=time.perf_counter()
        else:total[0]+=time.perf_counter()-start[0]
    gc.callbacks.append(gc_pause)
    class Done(Exception):pass
    class Observe(httpx.AsyncClient):
        async def request(self,method,url,*a,**k):
            tag=str(url).split("?")[0].lstrip("/")
            before=headers()
            pause=total[0]
            t=time.perf_counter()
            r=await super().request(method,url,*a,**k)
            ms=round((time.perf_counter()-t)*1000,3)
            after=headers()
            if method!="GET":
                records.append([len(records), method,tag if tag.startswith("providers") else "_",r.status_code,ms,round((total[0]-pause)*1000,3),before,after])
            if tag=="providers/reorder" and sum(1 for row in records if row[2]==tag)>=3:raise Done
            return r
    httpx.AsyncClient=Observe
    with df.start("rust",{},[exe,"--writable","--add-indexes"]) as url:
        try:asyncio.run(df.exercise("Rust",url,0))
        except Done:pass
        else:raise AssertionError("fixture not observed")
    print("Observed",len(records))
    print(json.dumps([row for row in records if row[2]!="_" or row[4]>80 or (row[-1] and row[-2] and row[-1][1]!=row[-2][1])]))

if __name__=="__main__":
    if sys.argv[1]=="observe":observe(sys.argv[2])
    else:launch(*sys.argv[1:])
