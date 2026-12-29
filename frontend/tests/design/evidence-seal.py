"""核对源码输入、普通构建、测试源与输出分层指纹，只读其他席位产物。
从仓库根运行：python -B -X utf8 frontend/tests/design/evidence-seal.py 142 --source <sha256>
必须先完成 workbench-focus.py --full，不以 142 字样或一张入口图代替同源。
"""
from argparse import ArgumentParser
from pathlib import Path
import hashlib
import json
import re
import runpy
import subprocess


HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[2]
QA=ROOT/"tmp_workbench_1216_designsys"
SHELL=runpy.run_path(str(ROOT/"frontend/scripts/check-workbench.py"))
FOCUS=runpy.run_path(str(HERE/"workbench-focus.py"))["make_gate"]()


def digest(b):
    return hashlib.sha256(b).hexdigest()


def check(p):
    if not p.is_relative_to(ROOT) or not p.exists() or p.resolve()!=p:
        raise ValueError("缺失、越界或链接："+p.name)
    return p


def sha(p):
    return digest(check(p).read_bytes())


def data(p):
    return json.loads(check(p).read_bytes())


def fingerprint(dist):
    audit=subprocess.check_output(["node",str(SHELL["SCRIPT"]),str(dist)],
           stdin=subprocess.DEVNULL,cwd=ROOT,creationflags=SHELL["WINDOWS"])
    assets=json.loads(audit)
    assert assets["fixture"] is False
    result=SHELL["fingerprint"](dist,False,assets)
    assert result["sourceCount"]>0 and len(result["sourceSha256"])==64
    return result


def verify_focus(out,build):
    gate=check(out/"gate.json")
    report=data(gate)
    source=FOCUS.inputs()
    assert report["mode"]=="full" and report["passed"] and report["unchanged"]
    assert report["inputsUnchanged"] and report["inputs"]==source
    assert report["planned"]==list(FOCUS.ALL)
    assert set(report["results"])==set(FOCUS.ALL)
    assert report["build"]=={key:build[key] for key in ("index","files","treeSha256")}
    cases={}
    for key,(script,*flags) in FOCUS.ALL.items():
        row=report["results"][key]
        assert row["args"]==flags and row["script"]=="frontend/tests/"+script+".browser.py"
        assert row["digest"]==source[script+".browser.py"]
        assert row["passed"] and row["code"]==0 and row["scriptUnchanged"]
        log=check(out/(key+".log"))
        folder=check(out/key)
        evidence=FOCUS.evidence(folder,log)
        assert all(row[k]==v for k,v in evidence.items())
        assert row["log"]==log.name
        items={p.relative_to(folder).as_posix():sha(p) for p in sorted(folder.rglob("*.json"))}
        cases[key]=dict(**evidence,logSha256=sha(log),json=items,seconds=row["seconds"])
        if key in ("text-chat","text-update"):
            sample=data(folder/"summary.json")
            shell=sum(v for k,v in sample["counts"].items()
              if k.startswith("ScheduleStyleInvalidationTracking") and "app-shell" in k
              and sample["examples"][k].get("changedPseudo")=="has")
            local=sum(v for k,v in sample["counts"].items()
              if k.startswith("StyleRecalcInvalidationTracking Affected by :has()") and "ui-page-inner" in k)
            assert shell==0 and "root invalidations 0" in log.read_text(encoding="utf8")
            cases[key]["rootHas"]=shell
            cases[key]["pageInnerHas"]=local
    assert source==FOCUS.inputs()
    return dict(reportSha256=sha(gate),seconds=report["seconds"],sources=source,
          screens=sum(row["screenshots"] for row in cases.values()),cases=cases)


def run(args):
    if not __debug__ or not re.fullmatch(r"[1-9]\d{1,4}[a-z]?",args.version):
        raise ValueError("仅支持数字普通包，保留断言")
    name=args.label or args.version
    if not re.fullmatch(re.escape(args.version)+r"(?:-[a-z0-9]{1,16})?",name):
        raise ValueError("须使用同版号与可选短后缀")
    dist=check(ROOT/f"tmp_workbench_1216_frontcore/prod{args.version}core/dist")
    proof=check(QA/("dec17-focus-"+name))
    result=QA/("dec17-seal-"+name+".json")
    assert not result.exists()
    build=fingerprint(dist)
    assert build["sourceSha256"]==args.source.lower()
    live=verify_focus(proof,build)
    assert build==fingerprint(dist)
    output={"version":args.version,"build":build,"focus":live,
         "scripts":{str(p.relative_to(ROOT).as_posix()):sha(p)
             for p in (Path(__file__).resolve(),ROOT/"frontend/scripts/check-workbench.py",SHELL["SCRIPT"])},
         "scope":"普通构建单次离线回归；不等于全部界面、桌面候选、真实后端或原生系统验收。"}
    with result.open("xb") as f:
        f.write((json.dumps(output,ensure_ascii=False,indent=2)+"\n").encode())
    print("seal",name,len(live["cases"]),live["screens"],live["reportSha256"],sha(result))


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("version")
    cli.add_argument("--source",required=True)
    cli.add_argument("--label")
    run(cli.parse_args())
