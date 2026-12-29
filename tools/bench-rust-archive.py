"""归档侧栏成本：独立库，明确排除侧会话；比较旧全量和仅归档，核对 SQLite 查询计划和无参数兼容。"""
import json
import math
from pathlib import Path
import runpy
import sqlite3
from statistics import median
import tempfile
import time

import httpx

service=runpy.run_path(str(Path(__file__).with_name("bench-rust-generation.py")))["service"]
ORDER="ORDER BY pinned DESC,pinned_at DESC,updated_at DESC"


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-archived-") as tmp,service(Path(tmp),"http://127.0.0.1:1/v1") as (url,db):
        with sqlite3.connect(db) as c:
            assert not c.execute("SELECT 1 FROM sessions").fetchone()
            c.executemany("""INSERT INTO sessions(id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,
                       goal_turns_used,side_parent_id,side_kind,updated_at) VALUES(?,?,?,?,'agent',0,'',0,?,?,?)""",
                 ((j,"Synthetic "+str(j),"archived" if j%250==0 or j==2999 else "active",int(j==1000),
                   1 if j==2999 else None,"side" if j==2999 else None,f"2026-01-01 00:{j//60:02}:{j%60:02}") for j in range(1,3001)))
            plan=[x[-1] for x in c.execute("EXPLAIN QUERY PLAN SELECT * FROM sessions WHERE status=? AND side_parent_id IS NULL "+ORDER,("archived",))]
            assert any("ix_sessions_archived_main" in x for x in plan) and not any("TEMP B-TREE" in x for x in plan),plan
        c.close()
        metrics={"plan":plan}
        with httpx.Client(base_url=url+"/api/",trust_env=False,timeout=30) as client:
            def fetch(query,count,key):
                times=[]
                for _ in range(count):
                    t=time.perf_counter()
                    r=client.get("sessions"+query).raise_for_status()
                    times.append(round((time.perf_counter()-t)*1000,3))
                rows=r.json()
                metrics[key]={"http":count,"rows":len(rows),"bytes":len(r.content),"medianMs":round(median(times),3),
                              "p95Ms":sorted(times)[math.ceil(.95*len(times))-1]}
                return rows
            all_rows=fetch("?include_archived=true",5,"all")
            filtered=fetch("?include_archived=true&archived_only=true",20,"archived")
            active=fetch("",1,"active")
            assert len(all_rows)==2999 and len(active)==2987 and len(filtered)==12 and filtered[0]["id"]==1000
            assert filtered==[s for s in all_rows if s["status"]=="archived"]
            assert [r["id"] for r in active]==[r["id"] for r in all_rows if r["status"]!="archived"]
            assert filtered==client.get("sessions?archived_only=1").raise_for_status().json()
        print(json.dumps(metrics))


if __name__=="__main__":
    main()
