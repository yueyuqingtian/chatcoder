"""工作区 5 区交互门禁。仅测试普通本地构建，固定合成数据，按次序一次开一个浏览器。
--full 包含暗色和复合态。包含 11 页路径标签的两组检查，但不替代 settings-evidence.py。
没有回写账户、设置、文件或用户项目的步骤。任何失败均写入当前报告，记录其余组结果。
"""
from argparse import ArgumentParser
from datetime import datetime
from pathlib import Path
from time import perf_counter
import json, runpy, subprocess, sys

HERE=Path(__file__).resolve().parent
G=runpy.run_path(str(HERE/"ordinary-gate.py"))
BASE={
    "home":("home-pair","--navigation --headline --return-link","receipt","shots"),
    "sidebar":("project-label","--bounds","project-label","shots"),
    "commands":("command-panel","--clear --paging after","commands","shots"),
    "failure":("live-readability","","evidence","artifacts"),
    "queue":("queue-pause","--travel --terse","evidence","shots"),
    "roles":("role-desk","--jump","roles","images"),
}
EXTRA={
    "home-dark":("home-pair","--navigation --headline --return-link --reduce","receipt","shots"),
    "home-legacy":("home-pair","--old","receipt","shots"),
    "failure-en":("live-readability","--en --dark","evidence","artifacts"),
    "queue-en":("queue-pause","--dark --travel --terse","evidence","shots"),
    "roles-dark":("role-desk","--jump --dark","roles","images"),
    "guide":("section-guide","","navigation","images"),
    "guide-en":("section-guide","--en --dark","navigation","images"),
}
ALL=BASE|EXTRA


def script(name):
    return HERE/(name+".browser.py")


def timestamp():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def record():
    files={script(x[0]) for x in ALL.values()}|{HERE/"ordinary-gate.py",Path(__file__)}
    return {f.name:G["digest"](f) for f in sorted(files)}


def verify(folder, expected, source):
    key=folder.name
    _,_,manifest,hash_field=ALL[key]
    file=folder/(manifest+".json")
    saved=json.loads(file.read_text(encoding="utf8"))
    assert saved["build"]==expected, "不是本轮构建"
    assert not saved.get("prior") and not saved.get("before"), "仅采样模式"
    if key.startswith("home"):
        assert bool(saved["old"])==(key=="home-legacy")
        if key!="home-legacy":
            visit=saved["views"]["return-320"]
            assert visit["draft"] and visit["focused"] and visit["heading"]<=1
    if key=="sidebar":assert len(saved["views"])==10
    if key=="commands":
        rows=saved["results"]
        assert len(rows)==4 and sum(any(x.startswith("jump-after:") for x in row["observed"]) for row in rows)==2
    if key.startswith("roles"):
        assert not saved.get("legacy")
        assert all("jump-"+str(width) in saved["rows"] for width in (320,390,640,860))
    if key.startswith("guide"):
        assert saved["passed"] and sum(k.endswith("-keys") for k in saved["rows"])==5
    if key.startswith("queue"):
        report=json.loads((folder/"queue.json").read_text(encoding="utf8"))
        assert not report["errors"] and report["checks"]["concise"]["summary"] is False
    if key.startswith("failure"):
        report=json.loads((folder/"status.json").read_text(encoding="utf8"))
        assert not report["errors"] and len(report["rows"])==8
    identity=saved.get("source") or saved.get("script") or saved.get("inputs",{}).get("command-panel.browser.py")
    assert identity==source,"脚本摘要不符"
    actual={f.name:G["digest"](f) for f in sorted(folder.glob("*.png"))}
    target=saved[hash_field]
    if hash_field=="artifacts":target={k:v for k,v in target.items() if k.endswith(".png")}
    assert actual and actual==target,"图像数或摘要不符"
    return dict(receipt=file.name,digest=G["digest"](file),images=len(actual))


def run(a):
    selected=a.case or (list(ALL) if a.full else list(BASE))
    plan=list(dict.fromkeys(selected))
    inputs=record()
    build=G["manifest"](a.dist)
    rows={}
    output=dict(planned=plan,results=rows,scripts=inputs,build=build,started=timestamp(),passed=False)
    a.out.mkdir(exist_ok=False,parents=True)
    def save():
        (a.out/"result.json").write_text(json.dumps(output,indent=2,ensure_ascii=False),encoding="utf8")
    for key in plan:
        output["current"]=key
        save()
        folder=a.out/key
        name,flags,_,_=ALL[key]
        path=script(name)
        log=a.out/(key+".log")
        command=[sys.executable,"-B","-X","utf8",str(path),str(a.dist),str(folder),*flags.split()]
        start=perf_counter()
        entry=rows[key]=dict(script=path.name,flags=flags,log=log.name,passed=False)
        try:
            with log.open("xb") as stream:
                rc=subprocess.run(command,stdout=stream,stderr=subprocess.STDOUT,check=False).returncode
            entry["code"]=rc
            assert rc==0,"请查阅日志"
            entry.update(verify(folder,build,inputs[path.name]))
            entry["passed"]=True
        except (AssertionError,OSError,ValueError,TypeError,KeyError) as e:
            entry["issue"]=str(e)[:240] or "验收断言失败"
        entry["seconds"]=round(perf_counter()-start,2)
        print(key,entry["passed"],entry.get("issue",""),flush=True)
        save()
    unchanged=inputs==record() and build==G["manifest"](a.dist)
    output.update(unchanged=unchanged,ended=timestamp(),current=None,
        passed=unchanged and all(item["passed"] for item in rows.values()))
    output["fullPass"]=output["passed"] and set(plan)==set(ALL)
    save()
    return 0 if output["passed"] else 1


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    group=p.add_mutually_exclusive_group()
    group.add_argument("--full",action="store_true")
    group.add_argument("--case",nargs="+",choices=list(ALL))
    a=p.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        p.error("请用普通包、未占用的独立目录和完整断言")
    raise SystemExit(run(a))
