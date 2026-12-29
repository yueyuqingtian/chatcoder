"""普通压缩构建的交互验收。脚本白名单、独立页面、合成接口、每组独立目录和返回码。
用法：python -B -X utf8 frontend/tests/design-support/ordinary-gate.py DIST OUT [--full | --case guide badge]
不构建、不使用个人配置、不启动 Electron、安装器或后端。不接受测试专用 performance.html。
"""
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor, as_completed
from hashlib import sha256
from pathlib import Path
from time import perf_counter
import json
import os
import subprocess
import sys

HERE = Path(__file__).resolve().parent
TESTS = HERE.parent
REPO = TESTS.parents[1]
SMOKE = {
    "guide": ("guide-return",),
    "badge": ("badge",),
    "quick": ("quick-drafts",),
    "activity": ("home-activity",),
}
ALL = {
    **SMOKE,
    "compact": ("home-compact",),
    "guideCompact": ("guide-compact",),
    "edges": ("home-edges",),
    "projects": ("design/projects",),
    "picker": ("project-picker",),
    "sideWindow": ("sidebar-window",),
    "texture": ("home-texture",),
    "onboarding": ("onboarding",),
    "feedback": ("feedback",),
    "drawer": ("drawer-entry","--strict","--ring","--recompact"),
    "title": ("session-title","--dark"),
    "rooms": ("room-continuity","--strict","--dark","--drop"),
    "queue": ("queue-switch","--dark"),
    "sheet": ("panel-edges","--strict","--ordinary"),
    "dock": ("panel-edges","--strict","--ordinary","--dock","--dark","--clear-flow"),
    "flow": ("flow-clearance","--strict","--ordinary"),
    "theme": ("theme-restart","--early","--names","fresh","implicit","opaque","forest"),
    "months": ("design/months",),
    "first": ("design/first-task",),
    "legacy": ("design/first-task","--legacy"),
    "creating": ("design/first-task","--creating"),
    "ime": ("design/first-task","--ime"),
    "book": ("design/book",),
    "team": ("team-header","--document-lang"),
    "teamWidths": ("team-header","--layout"),
    "longpath": ("long-path",),
    "longpathLegacy": ("long-path","--legacy"),
    "streamIme": ("stream-composition",),
}


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


# 跨用例共用的假接口、工作台定义和桌面验收工具也随门禁快照。
# 仅绑定实际依赖；同一工作区其他无关的试验或基准不参与。
FIXTURES = (
    "workbench.browser.py", "sessions.browser.py", "sidebar.browser.py",
    "message-cards/card_fixture.py", "composer-menus/menu_fixture.py", "panels/panel_fixture.py",
    "design/room.browser.py", "design/worlds.browser.py", "design/state.browser.py", "design/night.browser.py",
    "design-support/room-progress.browser.py", "design-support/ordinary-gate.py",
    "design-support/ordinary-package.cjs", "design-support/ordinary-electron.cjs", "design-support/ordinary-evidence.py",
    "design-support/ordinary-vendor.cjs", "design-support/ordinary-payload.py",
)


def inputs():
    files = {TESTS / s for s in FIXTURES}
    for name, *_ in ALL.values():
        files.add((TESTS if "/" in name else HERE) / (name + ".browser.py"))
    return {p.relative_to(TESTS).as_posix(): digest(p) for p in sorted(files)}


def evidence(target, log):
    # 只保留摘要，不把图像、命令行或机器目录写进交接。
    images = sorted(target.rglob("*.png"))
    files = {p.relative_to(target).as_posix(): digest(p) for p in images}
    files["case.log"] = digest(log)
    return {"screenshots":len(images), "evidence":sha256(json.dumps(files,sort_keys=True).encode()).hexdigest()}


def manifest(dist):
    required = ("index.html", "pet.html", "microapp.html")
    if not all((dist/name).is_file() for name in required):
        raise ValueError("缺少普通构建的主入口、宠物页或微应用页")
    files={}
    for file in sorted(dist.rglob("*")):
        if file.is_symlink() or getattr(file, "is_junction", lambda: False)():
            raise ValueError("普通构建验收不接受目录链接")
        if file.name=="performance.html" or file.suffix==".map":
            raise ValueError("发现 QA 或调试资源，请传入普通构建的 dist")
        if file.is_file():
            files[file.relative_to(dist).as_posix()] = digest(file)
    content=json.dumps(files,sort_keys=True,ensure_ascii=False,separators=(",",":"))
    return {"index":files["index.html"],"files":len(files),"treeSha256":sha256(content.encode()).hexdigest()}


def run_case(key,dist,out):
    script,*flags = ALL[key]
    test=(TESTS if "/" in script else HERE)/(script+".browser.py")
    stamp=perf_counter()
    start=digest(test)
    target=out/key
    logfile=out/(key+".log")
    # 不从命令行接受任意测试路径或任意可执行字符串，保证全量/子集使用同一批严格参数。
    command=[sys.executable,"-B","-X","utf8","-u",str(test),str(dist),str(target),*flags]
    with logfile.open("xb") as stream:
        child=subprocess.run(command,cwd=REPO,stdin=subprocess.DEVNULL,stdout=stream,
                             stderr=subprocess.STDOUT,check=False,
                             creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    same=start==digest(test)
    return {
        "script":test.relative_to(REPO).as_posix(), "args":flags, "digest":start,
        "code":child.returncode, "passed":child.returncode==0 and same, "scriptUnchanged":same,
        "seconds":round(perf_counter()-stamp,2),**evidence(target,logfile),
        "log":logfile.name,
    }


def main():
    parser=ArgumentParser(description=f"普通前端包离线实屏验收（默认 {len(SMOKE)} 组；--full 执行 {len(ALL)} 组）。")
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path,help="新的空路径，不复用旧目录")
    group=parser.add_mutually_exclusive_group()
    group.add_argument("--full",action="store_true")
    group.add_argument("--case",choices=list(ALL),nargs="+")
    parser.add_argument("--jobs",type=int,choices=(1,2),default=1,help="资源紧张时保持默认串行")
    args=parser.parse_args()
    dist=args.dist.resolve(strict=True)
    out=args.out.resolve()
    if out.is_relative_to(dist) or out.exists():
        parser.error("请在构建目录外使用新目录，原证据不会被覆盖")
    if not __debug__ or os.getenv("PYTHONOPTIMIZE"):
        parser.error("测试依赖断言，请勿使用 -O 或 PYTHONOPTIMIZE")
    mode="subset" if args.case else "full" if args.full else "smoke"
    selected=list(dict.fromkeys(args.case or (ALL if args.full else SMOKE)))
    before=manifest(dist)
    out.mkdir(parents=True,exist_ok=False)
    report={"mode":mode,"jobs":args.jobs,"planned":selected,"build":before,"inputs":inputs(),"results":{},"passed":False}
    def save():
        (out/"gate.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf8")
    save()
    stamp=perf_counter()
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        jobs={pool.submit(run_case,key,dist,out):key for key in selected}
        for future in as_completed(jobs):
            key=jobs[future]
            try:
                result=future.result()
            except (OSError,ValueError,subprocess.SubprocessError) as error:
                result={"passed":False,"reason":type(error).__name__}
            report["results"][key]=result
            print(key,"PASS" if result["passed"] else "FAIL",result.get("seconds"),"s",flush=True)
            save()
    report["seconds"]=round(perf_counter()-stamp,2)
    report["inputsUnchanged"]=report["inputs"]==inputs()
    report["unchanged"]=before==manifest(dist) and report["inputsUnchanged"]
    report["passed"]=report["unchanged"] and all(v["passed"] for v in report["results"].values())
    save()
    print("总计",len(selected),"组，构建未变",report["unchanged"],"结果",report["passed"])
    return 0 if report["passed"] else 1


if __name__=="__main__":
    raise SystemExit(main())
