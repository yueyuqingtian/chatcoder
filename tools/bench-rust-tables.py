"""只测本机合成表格；额外覆盖 200 行×50 列，能独立于全量差分重跑。"""
import asyncio
import json
import math
import os
from pathlib import Path
import runpy
from statistics import median
import tempfile
import time

import httpx

TOOLS=Path(__file__).resolve().parent
service=runpy.run_path(str(TOOLS/"bench-rust-generation.py"))["service"]
cases=runpy.run_path(str(TOOLS/"backend-qa/tables_case.py"))


async def test(root):
    folder=root/"uploads"/"1234567890abcdef"
    folder.mkdir(parents=True)
    (folder/"qa.txt").write_bytes(b"not a sheet")
    cases["seed"](root)
    import openpyxl
    wb=openpyxl.Workbook(write_only=True)
    ws=wb.create_sheet("qa")
    for row in range(300):
        ws.append([row*50+col for col in range(50)])
    wb.save(folder/"bulk.xlsx")
    with service(root,"http://127.0.0.1:1/v1") as (url,_):
        async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=8) as client:
            samples=[]
            async def req(verb,path,**opts):
                r=await client.request(verb,path)
                assert r.status_code in (200,404,415,422),(path,r.status_code,r.text[:100])
                samples.append(r.status_code)
                return r.json()
            await cases["verify"](req)
            assert len(samples)==20
            changed=folder/"refresh.csv"
            changed.write_bytes(b"before!")
            info=changed.stat()
            endpoint="preview/region?source=upload&file_id=1234567890abcdef&filename=refresh.csv&sheet=refresh"
            assert (await req("GET",endpoint))["cells"][0]["text"]=="before!"
            changed.write_bytes(b"updated")
            os.utime(changed,ns=(info.st_atime_ns,info.st_mtime_ns))
            assert changed.stat().st_mtime_ns==info.st_mtime_ns and changed.stat().st_size==info.st_size
            assert (await req("GET",endpoint))["cells"][0]["text"]=="updated"
            times=[]
            for i in range(9):
                start=time.perf_counter()
                response=await client.get("preview/region",params={"source":"upload","file_id":"1234567890abcdef",
                    "filename":"bulk.xlsx","sheet":"qa","row":100,"rows":200,"cols":50})
                times.append(round((time.perf_counter()-start)*1000,2))
                response.raise_for_status()
                values=response.json()["cells"]
                assert len(values)==10_000 and values[0]["text"]=="5000" and values[-1]["text"]=="14999"
            print(json.dumps({"samples":len(samples),"rows":200,"cols":50,"firstMs":times[0],"warmP50":median(times[1:]),
                    "warmP95":sorted(times[1:])[math.ceil(.95*(len(times)-1))-1],"sizeBytes":len(response.content)}))


if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as tmp:
        asyncio.run(test(Path(tmp).resolve()/"diff"))
