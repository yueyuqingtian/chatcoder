"""两份隔离网关的全部 OpenAPI、Pydantic、事件和偏好设置写回对照。"""
import argparse
import asyncio
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
BASELINE={
    "routers/settings.py":"4c96b54833f53f27f009c1df617ffbbba76c9c5b2396e4bd06ecc11bc4c55703",
    "schemas.py":"e391b8e44d4c492b8e6bb16cfce28437f80f4a4815232f2e18353bb70e423076",
}
MODULES=("schema_providers.py","schema_events.py","routers/settings_restore.py",
         "routers/settings_models.py","routers/settings_values.py","routers/settings_projection.py")


def digest(obj):
    return sha256(json.dumps(obj,sort_keys=True,separators=(",",":")).encode("utf8")).hexdigest()


async def exercise():
    root=Path.cwd().resolve().parent
    assert root.parent.name.startswith("chatcoder-synthetic-gateway-")
    assert Path.home().parent==root
    config=Path(os.environ["CHATCODER_USER_CONFIG"])
    assert config.parent==root and not config.exists()
    project=root/"workspace"
    assert Path(os.environ["WORKSPACE_ROOT"])==project
    (project/"AGENTS.md").write_text("isolated test",encoding="utf8")
    data={"workspace_root":str(project),"unrelated":{"retained":"✓"},
          "agent_retry_count":5,"agent_retry_intervals":"10,20,30",
          "global_rules":"原文","queue_message_mode":"invalid","operator_effort":"low"}
    config.write_text(json.dumps(data,ensure_ascii=False),encoding="utf8")

    import httpx
    from pydantic import BaseModel
    from app.main import app
    from app.gateway import schemas
    from app.gateway.routers import settings as api
    from app.orchestration.tools import shell_env
    assert api._USER_CONFIG_PATH==config
    shell_env.shell_available=lambda name: name=="pwsh"
    definitions={k:v.model_json_schema() for k,v in vars(schemas).items() if isinstance(v,type)
                 and v is not BaseModel and issubclass(v,BaseModel)}
    events={key:obj.__name__ for key,obj in schemas.WS_EVENT_PAYLOAD_MODELS.items()}
    assert len(definitions)>=103 and len(events)>=50
    assert all(getattr(schemas,cls) is schemas.WS_EVENT_PAYLOAD_MODELS[key] for key,cls in events.items())
    vue=app.openapi()
    methods=sum(verb in ["get","post","put","patch","delete"] for path,meta in vue["paths"].items()
                if path.startswith("/api/") for verb in meta)
    assert methods>=403
    api.load_persisted_workspace()
    assert "agent_retry_count" not in api._load_config()
    assert api._load_config()["unrelated"]==data["unrelated"]
    history=[]
    def mask(item):
        if isinstance(item,str):
            return item.replace(str(root),"<fixture>").replace(root.as_posix(),"<fixture>")
        if isinstance(item,list):
            return [mask(v) for v in item]
        if isinstance(item,dict):
            return {mask(k):mask(v) for k,v in item.items()}
        return item
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app),base_url="http://fixture") as client:
        async def request(path, payload=None, status=200):
            method="GET" if payload is None else "PUT"
            res=await client.request(method,"/api/settings/"+path,json=payload)
            assert res.status_code==status,(method,path,res.status_code)
            doc=res.json()
            history.append((method,path,status,digest(mask(doc))))
            return doc
        value=await request("global")
        assert value["global_rules"]=="原文" and value["queue_message_mode"]=="queue"
        assert set(value)==set(api.GlobalSettingsOut.model_fields)
        await request("workspace")
        await request("workspace",{"workspace_root":str(project)})
        await request("terminal/options")
        for patch in (
            {"global_rules":"示例说明","queue_message_mode":"immediate","tool_card_form":"expanded"},
            {"workflow_max_concurrent_global":70,"workflow_max_parallel_nodes_per_flow":99},
            {"workflow_isolation_default":"worktree","workflow_conflict_policy":"ask"},
            {"agent_retry_intervals":"1,2,3", "task_notify_mode":"off"},
            {"tool_card_sections":{"plan":True, "workflow":False, "unknown":True}},
            {"context_sanitize_keywords":[" alpha ","alpha","beta"]},
        ):
            saved=await request("global",patch)
            assert saved==await request("global")
        await request("global",{"workflow_max_concurrent_global":"invalid"},422)
        await request("rules/project/demo",{"rules":"项目"})
        await request("rules/project/demo")
        await request("rules/workdir",{"rules":"目录"})
        await request("rules/workdir")
        await request("ai-rules/scan")
        await request("ai-rules")
        disabled=await request("ai-rules",{"enabled_sources":[],"global_rules":"修改后","workdir_rules":"覆盖"})
        assert disabled["sources"] and not any(v["enabled"] for v in disabled["sources"])
        assert disabled==await request("ai-rules")
        api.load_persisted_workspace()
        persisted=await request("global")
        assert persisted["global_rules"]=="修改后"
        assert persisted["queue_message_mode"]=="immediate"
        assert api._load_config()["unrelated"]==data["unrelated"]
    out={"openapi":digest(vue),"http":methods,"models":len(definitions),"model_schema":digest(definitions),
         "events":len(events),"event_schema":digest(events),"settings_fields":len(value),
         "settings":history,"stored":digest(mask(api._load_config()))}
    print("GATEWAY "+json.dumps(out),flush=True)


def run(lane,root,source,common):
    common["source"](root,False)
    server=root/"server"
    for folder in ("workspace","profile","uploads","roaming","local"):
        (root/folder).mkdir()
    gateway=server/"app/gateway"
    paths=list(BASELINE) if lane=="A" else [*BASELINE,*MODULES]
    files={}
    for rel in paths:
        target=gateway/rel
        if source:
            original=source/"app/gateway"/rel
            assert original.is_file() and not original.is_symlink()
            if lane=="A":
                assert sha256(original.read_bytes()).hexdigest()==BASELINE[rel]
            shutil.copyfile(original,target)
        files[rel]=sha256(target.read_bytes()).hexdigest()
    env=common["isolated_env"](root)
    env.update(CHATCODER_USER_CONFIG=str(root/"config.json"),
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="127.0.0.1,localhost")
    child=subprocess.run([sys.executable,"-B","-X","utf8","-u",str(Path(__file__).resolve()),"--case"],
                        cwd=server,env=env,stdin=subprocess.DEVNULL,capture_output=True,
                        creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),timeout=105)
    if child.returncode:
        print(child.stderr.decode("utf8",errors="replace")[-2100:].replace(str(root),"<fixture>"))
        raise AssertionError(lane)
    result=next(json.loads(line[8:]) for line in child.stdout.splitlines() if line.startswith(b"GATEWAY "))
    return result,files


def main():
    if not __debug__:
        raise SystemExit("请启用断言")
    cli=argparse.ArgumentParser()
    cli.add_argument("--case",action="store_true")
    cli.add_argument("--before",type=Path)
    cli.add_argument("--after",type=Path)
    args=cli.parse_args()
    if args.case:
        asyncio.run(exercise())
        return
    if not args.before:
        cli.error("--before 需指定改动前 server 的项目快照")
    common=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-gateway-") as folder:
        parent=Path(folder).resolve()
        left,original=run("A",parent/"original",args.before,common)
        right,actual=run("B",parent/"candidate",args.after,common)
        for name in left:
            if name=="settings":
                assert len(left[name])==len(right[name])
                for x,y in zip(left[name],right[name]):
                    assert x==y,(x,y)
            else:
                assert left[name]==right[name],(name,left[name],right[name])
        right["settings"]=len(right["settings"])
        print(json.dumps({"before":original,"after":actual,**right,"equal":True},separators=(",",":")))


if __name__=="__main__":
    main()
