"""本地配置严谨对照：临时 HOME、独立空库、ABBA、普通外部编辑与并发写。"""
import argparse
import asyncio
from collections import defaultdict
from contextlib import contextmanager
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
from time import perf_counter
import httpx

ROOT=Path(__file__).resolve().parents[1]
BINARY="chatcoder-server-rs"+(".exe" if os.name=="nt" else "")
DEFAULT=Path(os.environ.get("CARGO_TARGET_DIR", ROOT/"server-rs"/"target"))/"release"/BINARY
APIS=("permission-profiles","skills/repos","settings/rules/custom/key",
      "settings/ai-rules","settings/workspace","settings/ai-rules/scan")


@contextmanager
def local(exe):
    with tempfile.TemporaryDirectory(prefix="chatcoder-cfg-") as tmp:
        root=Path(tmp)
        config=root/"config.json"
        folder=root/"workspace"
        folder.mkdir()
        (folder/"AGENTS.md").write_text("fixture", encoding="utf-8")
        config.write_text(json.dumps({"rules_custom_key":{"rules":"A"},"other":"X"*8192}),encoding="utf-8")
        env={k:v for k,v in os.environ.items() if k.upper() in {"PATH","SYSTEMROOT","WINDIR","PATHEXT","SYSTEMDRIVE"}}
        env.update(SERVER_PORT="0",CHATCODER_USER_CONFIG=str(config),CHATCODER_SQLITE=str(root/"new.db"),
                   WORKSPACE_ROOT=str(folder),HOME=tmp,USERPROFILE=tmp,TEMP=tmp,TMP=tmp)
        with (root/"backend.log").open("wb") as log:
            p=subprocess.Popen([str(exe.resolve(strict=True)),"--init-empty"],cwd=tmp,env=env,stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,stderr=log,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
            try:
                ready=json.loads(p.stdout.readline())
                assert ready["pid"]==p.pid and ready["engine"]=="rust"
                yield f'http://127.0.0.1:{ready["port"]}/api/',config
            finally:
                if p.poll() is None:p.terminate()
                p.wait(timeout=5)
                p.stdout.close()


async def verify(url,config,data,n):
    async with httpx.AsyncClient(base_url=url,trust_env=False,timeout=8) as client:
        async def get(path,code=200):
            res=await client.get(path)
            assert res.status_code==code,(path,res.status_code)
            return res.json()
        for endpoint in APIS:
            await get(endpoint)
            for _ in range(n):
                start=perf_counter()
                result=await get(endpoint)
                data[endpoint].append((perf_counter()-start)*1000)
                if endpoint==APIS[2]:assert result["rules"]=="A"
        # 同字节数、同 mtime 原位更新，拒绝用路径或时间戳做不可靠快照。
        stats=config.stat()
        config.write_bytes(config.read_bytes().replace(b'"A"',b'"B"'))
        os.utime(config,ns=(stats.st_atime_ns,stats.st_mtime_ns))
        assert (await get(APIS[2]))["rules"]=="B"
        # 并发混读和小事务，检测丢写、半截 JSON、响应错配。
        for _ in range(5):
            start=perf_counter()
            await asyncio.gather(*(get(APIS[k%len(APIS)]) for k in range(8)))
            data["mixed8"].append((perf_counter()-start)*1000)
        async def put(idx):
            res=await client.put(f"settings/rules/custom/qa{idx}",json={"rules":str(idx)})
            assert res.status_code==200 and res.json()["rules"]==str(idx),(idx,res.status_code)
        await asyncio.gather(*(put(i) for i in range(12)),*(get(APIS[2]) for _ in range(6)))
        saved=json.loads(config.read_bytes())
        assert saved["other"]=="X"*8192 and saved["rules_custom_key"]["rules"]=="B"
        assert all(saved[f"rules_custom_qa{i}"]["rules"]==str(i) for i in range(12))
        config.write_bytes(b"{")
        await get("settings/workspace",409)
        assert (await client.put(APIS[2],json={"rules":"must-not-save"})).status_code==409
        assert config.read_bytes()==b"{"
        config.unlink()
        assert (await get(APIS[2]))["rules"]==""


def main():
    p=argparse.ArgumentParser()
    p.add_argument("--prior",type=Path,help="旧版同架构本地 Rust 可执行文件，缺省时仅验当前版")
    p.add_argument("--n",type=int,default=20)
    args=p.parse_args()
    order=[("new",DEFAULT)]
    if args.prior:
        assert args.prior.resolve()!=DEFAULT.resolve()
        old=("old",args.prior)
        order=[old,*order,*order,old]
    samples=defaultdict(lambda:defaultdict(list))
    for label,exe in order:
        with local(exe) as (url,config):
            asyncio.run(verify(url,config,samples[label],args.n))
    def stats(values):
        size=len(values)
        return {"n":size,"p50ms":round(statistics.median(values),3),
                "p95ms":round(sorted(values)[(95*size-1)//100],3)}
    print(json.dumps({label:{path:stats(row) for path,row in routes.items()} for label,routes in samples.items()}))


if __name__=="__main__":
    main()
