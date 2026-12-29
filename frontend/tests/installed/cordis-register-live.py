"""使用两个临时空库和内存桌面登记器：只登记禁用样例，绝不启用、联网或调用工具。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
import json
import runpy
import subprocess
import sys

HERE=Path(__file__).resolve().parent
PAIR=runpy.run_path(str(HERE.parent/"settings_live_pair.py"))
emit=PAIR["emit"]
LIST="/api/mcp-servers"
LOOKUP=LIST+"?source=plugin"
SUMMARY=LOOKUP+"&summary=true"
BRIDGE="dsh-plugins"
DISABLED="disabled-count-only.invalid"
PRIOR="previous-disabled-count.invalid"
ARGS=[str(Path("X:/offline-counting/electron")/"plugin-mcp.cjs"),str(Path("X:/ephemeral")/"count.fixture")]
ROW={"name":BRIDGE,"display_name":"第三方插件","source":"plugin","transport":"stdio",
     "command":DISABLED,"args":ARGS,"env":{"ELECTRON_RUN_AS_NODE":"1"},"is_active":False}


def checked(data, sid, command):
    assert data["id"]==sid and data["source"]=="plugin" and data["name"]==BRIDGE
    assert data["is_active"] is False and data["transport"]=="stdio"
    assert data["command"]==command and data["args"]==ARGS and data["env"]==ROW["env"]
    assert not data.get("tools")
    return {k:data[k] for k in (*ROW,"id")}


def worker(side, exe):
    with PAIR["database"](side,exe) as (start,_):
        with start() as api:
            def fetch(client,command):
                got=client.get(LOOKUP+"&id="+str(sid)).raise_for_status().json()
                assert len(got)==1
                return checked(got[0],sid,command)
            assert api.get(SUMMARY).raise_for_status().json()==[]
            ops=["summary","create","summary","one","summary","one","stage-previous",
                 "summary","one","repair","summary","one"]
            command=DISABLED
            sid=None
            emit({"ready":side})
            for line in sys.stdin:
                op=json.loads(line)
                assert op==ops.pop(0)
                if op=="summary":
                    data=api.get(SUMMARY).raise_for_status().json()
                    assert len(data)==int(sid is not None)
                    assert not any(set(row)&{"env","args","command","tools","path"} for row in data)
                elif op=="create":
                    assert sid is None
                    row=api.post(LIST,json=ROW).raise_for_status().json()
                    sid=row["id"]
                    assert type(sid) is int and sid>0
                    data=checked(row,sid,command)
                elif op=="one":
                    data=[fetch(api,command)]
                elif op in ("stage-previous","repair"):
                    assert fetch(api,command)["is_active"] is False
                    command=PRIOR if op=="stage-previous" else DISABLED
                    row=api.patch(LIST+"/"+str(sid),json={"command":command}).raise_for_status().json()
                    data=checked(row,sid,command)
                    if op=="stage-previous":data=True
                else:raise AssertionError("超出测试范围")
                emit([op,data])
            assert not ops
        with start() as reopened:
            assert fetch(reopened,DISABLED)["is_active"] is False


def trial(side, call, node):
    source=HERE/"cordis-register-pipe.cjs"
    with subprocess.Popen([str(node),str(source)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          cwd=HERE,encoding="utf8",text=True,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)) as p:
        actions=[]
        result=None
        try:
            for line in p.stdout:
                entry=json.loads(line)
                if entry.get("done"):
                    result=entry
                    break
                op=entry["action"]
                assert op in ("summary","one","create","stage-previous","repair")
                actions.append(op)
                p.stdin.write(json.dumps(call(op),ensure_ascii=True)+"\n")
                p.stdin.flush()
        finally:
            p.stdin.close()
            assert p.wait(timeout=10)==0
    assert result=={"done":True,"requests":11,"bridges":1}
    assert actions.count("create")==actions.count("repair")==1
    return dict(side=side,actions=actions,burst=16,bridge=1,active=False,refreshes=0)


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("--worker",choices=("python","rust"))
    p.add_argument("--exe",type=Path,required=True)
    p.add_argument("--sha256",required=True)
    p.add_argument("--node",type=Path)
    p.add_argument("--out",type=Path)
    args=p.parse_args()
    exe=args.exe.resolve(strict=True)
    assert exe.name=="chatcoder-server-rs.exe" and sha256(exe.read_bytes()).hexdigest()==args.sha256.lower()
    if args.worker:
        worker(args.worker,exe)
    else:
        node=args.node.resolve(strict=True)
        assert node.name.lower()=="node.exe"
        args.out.mkdir(parents=True)
        source=HERE.parents[2]/"electron/desktop-plugins.cjs"
        evidence=dict(rust=args.sha256,host=sha256(source.read_bytes()).hexdigest(),runs=[])
        for side in ("python","rust"):
            with PAIR["isolated"]("registration",side,exe,args.sha256) as call:
                result=trial(side,call,node)
            print(result,flush=True)
            evidence["runs"].append({**result,"reopened":True})
        assert evidence["host"]==sha256(source.read_bytes()).hexdigest()
        (args.out/"result.json").write_text(json.dumps(evidence,indent=2),encoding="utf8")
