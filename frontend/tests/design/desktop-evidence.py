"""独立复查设计系统普通包：核对构建、当前脚本、夹具、截图与日志，只输出摘要。
用法：python -B -X utf8 frontend/tests/design/desktop-evidence.py DIST OUT
默认核对同一次 --full；--p0 只能核对下列固定九组，不等于全量。不启动应用，不读取个人会话。
"""
from argparse import ArgumentParser
import ast
import json
from pathlib import Path
import re
import runpy


HERE=Path(__file__).resolve().parent
TESTS=HERE.parent
REPO=TESTS.parents[1]
RUN=runpy.run_path(str(HERE/"desktop-gate.py"))["make_gate"]()
CASES=RUN.ALL
P0="usage-heat files-dock files-full tight-header editing-tools resize-focus usage-density usage-graph usage-motion".split()


def verify(dist,folder,p0=False):
    plan=P0 if p0 else list(CASES)
    mode="subset" if p0 else "full"
    result_path=folder/"gate.json"
    report=json.loads(result_path.read_text(encoding="utf-8-sig"))
    assert report["mode"]==mode and report["passed"] and report["unchanged"],"需完成指定回归且产物和脚本未漂移"
    assert report["planned"]==plan and set(report["results"])==set(plan),"验收清单已变更"
    build=RUN.manifest(dist)
    assert build==report["build"],"实屏与当前普通构建不一致"
    assert report["inputsUnchanged"] and set(RUN.inputs())==set(report["inputs"]),"测试输入不完整"
    for name,digest in report["inputs"].items():
        path=(TESTS/name).resolve(strict=True)
        assert path.is_relative_to(TESTS) and path.suffix==".py"
        assert RUN.digest(path)==digest,"夹具或脚本已变更："+name
    checks={}
    for key in plan:
        script,*flags=CASES[key]
        item=report["results"][key]
        path=TESTS/(script+".browser.py")
        log=folder/(key+".log")
        assert item["script"]==path.relative_to(REPO).as_posix() and item["args"]==flags,key
        assert item["passed"] and item["code"]==0 and item["scriptUnchanged"],key
        assert item["digest"]==report["inputs"][path.relative_to(TESTS).as_posix()],key
        assert item["log"]==log.name and log.is_file(),key
        material=RUN.evidence(folder/key,log)
        assert item["screenshots"]==material["screenshots"] and item["evidence"]==material["evidence"],key
        checks[key]={**material,"seconds":item["seconds"]}
    measures={}
    if not p0:
        for key in ("text-update","text-chat"):
            log=(folder/(key+".log")).read_text(encoding="utf8")
            result=ast.literal_eval(next(s for s in log.splitlines() if s.startswith("{'node':")))
            assert re.search(r"^root invalidations 0$",log,re.M),key
            measures[key]={"shellInvalidations":0,"medianMs":round(result["content"]["median"],2)}
        line=(folder/"usage-cursor.log").read_text(encoding="utf8")
        cursor=ast.literal_eval(next(s for s in line.splitlines() if s.startswith("{'count':")))
        assert cursor==json.loads((folder/"usage-cursor"/"cursor.json").read_text(encoding="utf8"))
        assert cursor["count"]==3653 and cursor["groups"]==6 and cursor["steps"]==90
        assert cursor["queries"]==1 and cursor["reused"]==7
        assert cursor["childChanges"]==cursor["pointMaps"]==cursor["axisFilters"]==0
        measures["usage-cursor"]={k:round(cursor[k],2) for k in (
            "count","groups","steps","dispatch","patch","layout","childChanges","reused",
            "pointMaps","axisFilters","p50","p95","max","queries")}
        measures["usage-cursor"]["observedLongTasksMs"]=cursor["long"]
    chart=json.loads((folder/"usage-density"/"density.json").read_text(encoding="utf8"))
    trace=(folder/"usage-density.log").read_text(encoding="utf8")
    for key,period in (("zh-90","1"),("zh-91","7"),("zh-3653","30"),("en-3653","30")):
        summary=chart[key]
        assert summary["initial"]["points"]==int(key.split("-")[1])*6 and summary["initial"]["period"]==period
        assert key+" initial "+repr(summary["initial"]) in trace
        if period!="1":
            assert summary["resumed"] and summary["raw"]["points"]==summary["initial"]["points"]
            assert summary["returnToDaily"]=="2026-12-15" and summary["returnToAverage"]=="2026-12-16"
            assert key+" daily "+repr(summary["raw"]) in trace
            assert key+" resume 2026-12-15 2026-12-16 True" in trace
    sample=chart["zh-3653"]
    measures["usage-density"]={"points":sample["initial"]["points"],"days":30,
      "meanBytes":sample["initial"]["bytes"],"rawBytes":sample["raw"]["bytes"],"resumeCases":3}
    heat=json.loads((folder/"usage-heat"/"heat.json").read_text(encoding="utf8"))
    log=(folder/"usage-heat.log").read_text(encoding="utf8")
    assert set(heat)=={f"{lang}-{width}" for lang in ("zh","en") for width in (1390,960,640,390,320)}
    buttons=[]
    for name,info in heat.items():
        assert name+" "+repr(info) in log and info["role"]=="group" and info["name"] and not info["overflow"]
        assert len(info["rows"])==3
        buttons.extend(info["rows"])
    assert all(t["hit"] and not t["cut"] and t["inside"] and min(t["width"],t["height"])>=24 for t in buttons)
    measures["usage-heat"]={"layouts":len(heat),"targets":len(buttons),
      "minWidth":min(t["width"] for t in buttons),"minHeight":min(t["height"] for t in buttons)}
    for key in ("files-dock","files-full"):
        geometry=json.loads((folder/key/"geometry.json").read_text(encoding="utf8"))
        log=(folder/(key+".log")).read_text(encoding="utf8")
        for name,values in geometry.items():
            assert name+" "+repr(values) in log,(key,name)
        opened=geometry["opened"]
        assert opened["wide"] and opened["tree"]>100 and opened["preview"]>360
        if key=="files-dock":
            assert geometry["fastDock"]["narrow"] and geometry["lastFull"]["wide"]
        measures[key]={"openedWidth":opened["w"],"treeWidth":opened["tree"],
                       "previewWidth":opened["preview"],"layouts":len(geometry)}
    return {
        "scope":"普通构建 · 离线 Chromium · 合成 API、WebSocket 与键盘事件；不等同于原生桌面、安装或联网服务。",
        "passed":True,"build":build,"gateSha256":RUN.digest(result_path),
        "plan":"p0-subset" if p0 else "full","groups":len(plan),"inputs":len(report["inputs"]),
        "screenshots":sum(item["screenshots"] for item in checks.values()),
        "jobs":report["jobs"],"seconds":report["seconds"],"measurements":measures,"cases":checks,
    }


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--p0",action="store_true",help="仅复查固定九项重点回归，不称为全量")
    if not __debug__:parser.error("需要启用断言")
    args=parser.parse_args()
    summary=verify(args.dist.resolve(strict=True),args.out.resolve(strict=True),args.p0)
    print(json.dumps(summary,ensure_ascii=False,indent=2))
