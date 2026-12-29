"""原生批量接口压力：只创建临时空库，脚本退出即关闭候选。"""
from pathlib import Path
import json, runpy, sqlite3, statistics, tempfile, time
import httpx

service=runpy.run_path(str(Path(__file__).with_name("bench-rust-generation.py")))["service"]


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-offline-batch-") as tmp:
        root=Path(tmp).resolve()
        results={}
        with service(root,"http://127.0.0.1:1/v1") as (url,db):
            with httpx.Client(base_url=url+"/api/",trust_env=False,timeout=15) as client:
                def one(method,path,data=None,status=200):
                    start=time.perf_counter()
                    response=client.request(method,path,json=data)
                    elapsed=round((time.perf_counter()-start)*1000,3)
                    assert response.status_code==status,(method,path,response.status_code)
                    return response.json(),elapsed
                def series(name,path,count):
                    samples=[]
                    for _ in range(21):
                        reply,ms=one("GET",path)
                        assert len(reply["items"] if isinstance(reply,dict) else reply)==count
                        samples.append(ms)
                    results[name]={"first":samples[0],"hotSamples":20,"p50":round(statistics.median(samples[1:]),3),"p95":sorted(samples[1:])[-2]}
                recipes="desktop/recipes"
                items=[{"app_name":"Office QA","intent":f"case {j:04d}","principle":"格式","steps":["1","2"]} for j in range(2000)]
                for update in [False,True]:
                    reply,ms=one("POST",recipes+"/import",{"items":items})
                    assert reply=={"created":0 if update else 2000,"updated":2000 if update else 0,"skipped":0}
                    results["recipesUpdate2000" if update else "recipesInsert2000"]=ms
                one("POST",recipes+"/import",{"items":items+[items[0]]},400)
                series("recipesTop200",recipes,200)
                series("recipesFind100",recipes+"?keyword=case%2015",100)
                pid=one("POST","providers",{"name":"Local catalog"})[0]["id"]
                catalog=f"providers/{pid}/models"
                models=[{"name":f"offline-{j:04d}","context_window":2048} for j in range(1000)]
                saved,ms=one("POST",catalog,{"models":models})
                assert len(saved)==1000
                results["modelsUpsert1000"]=ms
                reply,ms=one("PATCH",catalog+"/batch",{"model_ids":[m["id"] for m in saved],"is_active":False})
                assert len(reply)==1000 and not any(m["is_active"] for m in reply)
                results["modelsPatch1000"]=ms
                series("modelsList1000",catalog,1000)
        with sqlite3.connect(db) as conn:
            assert conn.execute("PRAGMA quick_check").fetchone()[0]=="ok"
            assert not conn.execute("PRAGMA foreign_key_check").fetchall()
            assert conn.execute("SELECT count(*),sum(usage_count) FROM desktop_recipes").fetchone()==(2000,4000)
            plan=conn.execute("EXPLAIN QUERY PLAN SELECT id,steps FROM desktop_recipes ORDER BY usage_count DESC,coalesce(updated_at,created_at) DESC,id LIMIT 200").fetchall()
            assert any("idx_rs_recipe_rank" in row[-1] for row in plan)
            results["recipeRankIndex"]=True
        conn.close()
        print(json.dumps(results,sort_keys=True))


if __name__=="__main__":main()
