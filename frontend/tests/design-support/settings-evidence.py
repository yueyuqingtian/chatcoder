"""设计二 11 页同包验收。只运行已登记的离线夹具，每次新目录，串行，不访问本地项目数据。
默认比较普通构建两个入口、深色大字减弱和真实操作。失败后继续其余组，逐组保存，不以画面数量代替断言。
"""
from argparse import ArgumentParser
from datetime import datetime
from pathlib import Path
from time import perf_counter
import json, runpy, subprocess, sys

HERE=Path(__file__).resolve().parent
G=runpy.run_path(str(HERE/"ordinary-gate.py"))
MODULES={
    "setting":["models","subagents","policy"],
    "operations":["workflows","collaboration","scheduled"],
    "registry":["rules","hooks","index","worktrees","extensions"],
}
SIZES=(1390,850,390,320)
NIGHT=["--dark","--font","18","--reduce"]


def plan():
    for theme,switches in (("light",[]),("dark",NIGHT)):
        for group,pages in MODULES.items():
            yield (theme+"-"+group,group+"-scenes",switches,pages,4*len(pages),"scenes")
    yield ("legacy-six","old-scenes",[],MODULES["setting"]+MODULES["operations"],24,"scenes")
    yield ("legacy-registry","registry-scenes",["--legacy"],MODULES["registry"],20,"scenes")
    yield ("keys-setting","setting-interactions",[],[],18,"interactions")
    yield ("keys-operations","operations-actions",[],[],14,"actions")
    yield ("keys-registry","registry-actions",[],[],12,"scenes")
    yield ("keys-registry-dark","registry-actions",NIGHT,[],12,"scenes")


def path_of(script):
    return HERE/(script+".browser.py")


def verify(target,manifest,build,pages,count):
    report=target/(manifest+".json")
    if not report.is_file():return "未生成验收记录"
    receipt=json.loads(report.read_text(encoding="utf8"))
    if receipt.get("build")!=build:return "页面与记录不属于同一构建"
    if receipt.get("prior") or receipt.get("before") or receipt.get("old"):return "不接受观测模式"
    actual={f.name:G["digest"](f) for f in sorted(target.glob("*.png"))}
    if len(actual)!=count or actual!=receipt.get("shots"):return "截图份数或内容与脚本记录不一致"
    if pages and set(actual)!={f"{key}-{width}.png" for key in pages for width in SIZES}:
        return "缺少约定页面或断点"
    if bool(receipt.get("legacy"))!=target.name.startswith("legacy-"):
        return "入口与约定不一致"
    return ""


def run(a):
    initial=G["manifest"](a.dist)
    todo=[item for item in plan() if not a.case or item[0] in a.case]
    tests={path_of(item[1]) for item in plan()}|{HERE/"ordinary-gate.py",Path(__file__)}
    def snapshot():
        return {str(p.name):G["digest"](p) for p in sorted(tests)}
    results={}
    report=dict(build=initial,started=datetime.now().astimezone().isoformat(timespec="seconds"),
                scripts=snapshot(),planned=[case[0] for case in todo],results=results,complete=False,passed=False)
    a.out.mkdir(exist_ok=False,parents=True)
    def save():
        (a.out/"result.json").write_text(json.dumps(report,indent=2,ensure_ascii=False),encoding="utf8")
    save()
    for name,script,flags,pages,count,receipt in todo:
        folder=a.out/name
        script_path=path_of(script)
        cmd=[sys.executable,"-B","-X","utf8",str(script_path),str(a.dist),str(folder),*flags]
        log=a.out/(name+".log")
        report["current"]=name
        save()
        start=perf_counter()
        with log.open("xb") as stream:
            result=subprocess.run(cmd,stdout=stream,stderr=subprocess.STDOUT,check=False)
        issue="" if result.returncode==0 else "脚本或交互断言失败"
        if not issue:issue=verify(folder,receipt,initial,pages,count)
        entries=folder/(receipt+".json")
        results[name]=dict(script=script_path.name,flags=flags,log=log.name,code=result.returncode,
                           issue=issue,passed=not issue,seconds=round(perf_counter()-start,2),
                           pages=pages,images=len(list(folder.glob("*.png"))),
                           receipt=G["digest"](entries) if entries.is_file() else None)
        print(name,issue or "PASS",results[name]["images"],results[name]["seconds"],flush=True)
        save()
    report["current"]=None
    report["complete"]=len(results)==len(todo)
    report["unchanged"]=initial==G["manifest"](a.dist) and snapshot()==report["scripts"]
    report["passed"]=report["complete"] and report["unchanged"] and all(r["passed"] for r in results.values())
    report["allPagesAndActions"]=report["passed"] and len(todo)==len(list(plan()))
    report["ended"]=datetime.now().astimezone().isoformat(timespec="seconds")
    save()
    print("同源",report["unchanged"],"实过",sum(int(r["passed"]) for r in results.values()),"/",len(todo),flush=True)
    return 0 if report["passed"] else 1


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--case",nargs="+",choices=[row[0] for row in plan()])
    opts=cli.parse_args()
    opts.dist=opts.dist.resolve(strict=True)
    opts.out=opts.out.resolve()
    if not __debug__ or opts.out.is_relative_to(opts.dist) or (opts.dist/"performance.html").exists():
        cli.error("需要普通构建、独立输出和启用断言")
    raise SystemExit(run(opts))
