"""命令栏同包回归。实际默认与兼容入口、合成接口；拒绝 QA 和混用旧结果。"""
from pathlib import Path
import json
import runpy
import sys

if not __debug__:raise SystemExit("不得关闭断言")
HERE=Path(__file__).resolve().parent
# 与其余普通回归使用同一个资源树摘要算法。测试清单只在本次进程内替换。
BASE=runpy.run_path(str(HERE/"ordinary-gate.py"))["main"].__globals__
SUITE={
    "commands":("command-panel",),
    "search":("settings-search",),
    "handoff":("command-handoff",),
    "session":("command-session",),
    "state":("design/state","--enlarged"),
}
BASE.update(ALL=SUITE,SMOKE=SUITE,FIXTURES=(
    "workbench.browser.py","sessions.browser.py","market/market.browser.py","design/entry_matrix.py",
    "design-support/command-gate.py","design-support/ordinary-gate.py",
))


def read(f):
    return json.loads(f.read_text(encoding="utf8"))


def collect(dist,out):
    report=read(out/"gate.json")
    build=BASE["manifest"](dist)
    assert report["passed"] and report["build"]==build
    assert report["inputs"]==BASE["inputs"]() and report["inputsUnchanged"] and report["unchanged"]
    assert report["planned"]==list(SUITE) and set(report["results"])==set(SUITE)
    images=0
    for key,(script,*args) in SUITE.items():
        row=report["results"][key]
        rel=(script if "/" in script else "design-support/"+script)+".browser.py"
        assert row["script"]=="frontend/tests/"+rel and row["digest"]==report["inputs"][rel]
        assert row["args"]==args and row["scriptUnchanged"] and row["passed"] and row["code"]==0
        seal=BASE["evidence"](out/key,out/(key+".log"))
        assert seal["screenshots"]>0 and all(row[k]==v for k,v in seal.items())
        images+=seal["screenshots"]
    for folder,name in (("commands","commands"),("search","search"),("handoff","handoff")):
        data=read(out/folder/(name+".json"))
        assert data["build"]==build and not data.get("observe") and not data.get("prior")
        for file,sha in data["inputs"].items():
            assert any(Path(k).name==file and digest==sha for k,digest in report["inputs"].items())
        assert data["shots"]=={f.name:BASE["digest"](f) for f in (out/folder).glob("*.png")}
    recent=read(out/"commands/commands.json")["results"]
    assert [r["mode"] for r in recent]==["vue-zh","vue-en","legacy-zh","legacy-en"]
    for i,r in enumerate(recent):
        assert r["vue"]==(i<2) and r["returned"] and r["draft"] and r["in_view"]
        assert r["reads"]==1 and r["calls"]==["old","hold","missing","jade"] and len(r["observed"])==4
        assert r["sizes"]==[[1390,620],[390,620],[320,620],[320,480],[1390,820]]
    search=read(out/"search/search.json")["results"]
    assert len(search)==4 and all(r["tested"]==65 and not r["missing"] and
           r["visited"]==["models","worktrees","usage","extensions","about"] for r in search)
    handoff=read(out/"handoff/handoff.json")["results"]
    assert [r["shell"] for r in handoff]==["vue","legacy"]
    assert all(r["applied"]==2 and r["retained"] for r in handoff)
    dialog=read(out/"session/matrix.json")
    assert set(dialog)=={"new-commands","legacy-commands"}
    for k,r in dialog.items():
        assert r["passed"] and not r["qa"] and not r["observed"] and r["index"]==build["index"]
        assert r["readings"]==read(out/"session"/k/"readings.json")
        assert set(r["readings"])=={"dock","drawer","full"}
        for point in r["readings"].values():
            assert point["same"] and point["active"] and not point["hit"]["blocked"] and not point["hit"]["cut"]
            assert point["position"]==[point["size"]]*2
    state=read(out/"state/states.json")
    assert not state["errors"] and any(k.startswith("commands") for k in state["rows"])
    for r in state["rows"].values():
        assert r.get("static") or r["focused"]["focus"]
        assert r["root"]<=1 and not r.get("movement") and not r.get("obstructed")
    receipts={f.relative_to(out).as_posix():BASE["digest"](f) for f in sorted(out.rglob("*.json"))
              if f!=out/"checked.json"}
    assert BASE["manifest"](dist)==build and report["inputs"]==BASE["inputs"]()
    return dict(build=build,inputs=len(report["inputs"]),seconds=report["seconds"],images=images,
                locales=len(recent),queries=260,visits=20,returns=2,workspace=6,states=len(state["rows"]),
                receipts=receipts)


if __name__=="__main__":
    verify="--verify" in sys.argv
    if len(sys.argv)<3:raise SystemExit("用法：command-gate.py DIST OUTPUT [--jobs 1|2 | --verify]")
    dist,out=Path(sys.argv[1]).resolve(strict=True),Path(sys.argv[2]).resolve()
    if verify:
        if sys.argv[3:]!=["--verify"]:raise SystemExit("复核不接受其他参数")
    else:
        if sys.argv[3:] not in ([],["--jobs","1"],["--jobs","2"]):raise SystemExit("必须运行完整命令回归")
        if BASE["main"]():raise SystemExit(1)
    checked=collect(dist,out)
    proof=out/"checked.json"
    if verify:assert read(proof)==checked
    else:
        with proof.open("x",encoding="utf8") as stream:
            json.dump(checked,stream,ensure_ascii=False,indent=2)
    print(json.dumps({k:v for k,v in checked.items() if k!="receipts"},ensure_ascii=False))
