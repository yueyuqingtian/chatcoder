"""plan-20261217-kernel。在同一份种子库的独立副本交替运行，保留每轮请求及数据库分段。"""
from argparse import ArgumentParser
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from statistics import median
import json
import runpy
import shutil

bench=runpy.run_path(str(Path(__file__).with_name("bench-kernel.py")))


def compare(before,after,out,cycles):
    out.mkdir(parents=True,exist_ok=False)
    seed=bench["seed"](out)
    builds={"A":before,"B":after}
    runs=[]
    result=dict(seed=bench["digest"](seed),builds={key:bench["digest"](exe) for key,exe in builds.items()},runs=runs)
    for turn,key in enumerate("ABBA"):
        root=out/(str(turn)+key)
        root.mkdir()
        db=root/"sample.db"
        shutil.copyfile(seed,db)
        assert bench["digest"](db)==result["seed"]
        with bench["service"](builds[key],root,db) as port:
            run=bench["series"](port,db,8,cycles*4)
            raw=run.pop("samples")
            (root/"samples.json").write_text(json.dumps(raw),encoding="utf8")
            with closing(HTTPConnection("127.0.0.1",port,timeout=8)) as conn:
                conn.request("GET","/api/diagnostics/performance")
                response=conn.getresponse()
                assert response.status==200
                timings=json.loads(response.read())
                if key=="B":
                    phases=timings["database_phases"]["windows"]
                    assert all(isinstance(row["encode"]["p95"],int) for row in phases)
                    assert {row["route"] for row in phases} >= {"/api/sessions/{session_id}",
                        "/api/turns/sessions/{session_id}/messages/page","/api/turns/sessions/{session_id}/messages/search"}
                (root/"metrics.json").write_text(json.dumps(timings,ensure_ascii=False,indent=2),encoding="utf8")
            print(key,run,flush=True)
            runs.append(dict(build=key,**run))
    def summary(key):
        selected=[r for r in runs if r["build"]==key]
        return {"rps":median(r["rps"] for r in selected),**{case:{pct:median(r["hot"][case][pct] for r in selected)
            for pct in ("p50","p95","p99")} for case in selected[0]["hot"]}}
    result["medians"]={k:summary(k) for k in builds}
    (out/"comparison.json").write_text(json.dumps(result,indent=2),encoding="utf8")


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("before",type=Path)
    p.add_argument("after",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--cycles",type=int,default=50)
    args=p.parse_args()
    if not __debug__ or args.cycles<20:
        p.error("必须启用断言且每轮至少执行 20 次")
    compare(args.before.resolve(strict=True),args.after.resolve(strict=True),args.out.resolve(),args.cycles)
