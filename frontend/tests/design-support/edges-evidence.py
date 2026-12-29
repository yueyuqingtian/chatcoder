"""校验并脱敏汇总独立 7 组实屏。仅核普通产物、合成 JSON、日志与 PNG，不开启浏览器。
python -B -X utf8 frontend/tests/design-support/edges-evidence.py DIST COMPLETED_GATE
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy

if not __debug__:raise SystemExit("验证依赖断言，不能在 -O 下运行")
module=runpy.run_path(str(Path(__file__).with_name("edges-gate.py")))
gate=module["make_gate"]()


def read(p):
    return json.loads(p.read_text(encoding="utf8"))


def verify_file(d):
    rows=d["rows"]
    assert d["keyboard"] and d["reads"].count("/api/preview/resource")==1
    assert list(rows)==["dock","full","exit","dock640","dock390","dock320","dock1410",
                       "fullAgain","full390","exit390","restore"]
    first=rows["dock"]["first"][0]
    assert first>100
    for k,v in rows.items():
        assert v["name"]=="position.ts" and v["theme"]=="light"
        assert v["pressed"]==str(k in ("full","fullAgain","full390")).lower()
        assert v["hit"] and v["canTab"] and v["visible"] and not v["busy"] and v["overflow"]<=1
        assert abs(v["first"][0]-first)<=1 and v["editor"]>80
    return dict(samples=len(rows),line=first,range=[min(v["first"][1] for v in rows.values()),
                max(v["first"][1] for v in rows.values())],reads=1)


def verify_pages(k,d):
    samples={**d["samples"],**d["subtabs"]}
    assert len(samples)==module["COUNTS"][k] and d["font"]==18 and not d["errors"]
    assert d["lang"]==("zh" if k in ("boundaries","settingsZh") else "en")
    assert d["dark"]==(k in ("modelLarge","modelDark"))
    if k in ("settingsZh","settingsEn"):
        assert len(d["samples"])==210 and len(d["subtabs"])==45
        assert len({key.split("-")[1] for key in d["samples"]})==21
        assert sum(key.startswith("legacy-") for key in d["samples"])==105
    summary=dict(samples=len(d["samples"]),subtabs=len(d["subtabs"]),language=d["lang"],
                 dark=d["dark"],short=sum(len(r["short"]) for r in samples.values()))
    details=[]
    for key,row in samples.items():
        assert row["ok"] and row["font"].strip()=="18px" and row["heading"],key
        assert not row["clipped"] and not row["blocked"] and max(row["viewport"],row["overflow"],row["cards"])<=1,key
        if d["catalog"] and "-models-" in key:
            detail=row["detail"]
            assert detail["excess"]<=1 and detail["height"]>=90
            if key.startswith("vue-"):assert detail["minTarget"]>=24
            details.append(detail)
    if details:
        summary.update(minVisible=min(v["height"] for v in details),
                       clickHeight=min(v["minTarget"] for v in details if v["minTarget"] is not None),
                       maxOverflow=max(v["excess"] for v in details))
    if k=="modelLarge":
        assert d["catalog"]==1200 and all(v["rendered"]==24 for v in samples.values())
        selection=d["filter"]
        assert selection["reads"]==1 and selection["manualScroll"]<=1
        assert [r["width"] for r in selection["states"]]==[320,640,1390,390]
        assert all(r["distance"]>=-1 and (not r["fits"] or r["result"]>=-1) for r in selection["states"])
        summary.update(rendered=24,items=1200,filter=selection)
    return summary


def confirm(dist,folder):
    report=read(folder/"gate.json")
    assert report["mode"]=="full" and report["passed"] and report["unchanged"] and report["inputsUnchanged"]
    assert report["inputs"]==gate.inputs() and report["build"]==gate.manifest(dist)
    assert report["planned"]==list(gate.ALL) and set(report["results"])==set(gate.ALL)
    checked={}
    for name,(script,*args) in gate.ALL.items():
        path=gate.HERE/(script+".browser.py")
        result=report["results"][name]
        assert result["digest"]==gate.digest(path) and result["scriptUnchanged"]
        assert result["args"]==args and result["script"]==path.relative_to(gate.REPO).as_posix()
        assert result["passed"] and result["code"]==0
        proofs=gate.evidence(folder/name,folder/(name+".log"))
        assert all(result[k]==v for k,v in proofs.items()),name
        data=read(folder/name/("retention.json" if name=="fileKeys" else "settings-edges.json"))
        info=verify_file(data) if name=="fileKeys" else verify_pages(name,data)
        checked[name]=dict(**proofs,**info)
    return dict(build=report["build"],gate=gate.digest(folder/"gate.json"),inputs=report["inputs"],
                verifier=gate.digest(Path(__file__)),seconds=report["seconds"],jobs=report["jobs"],
                screenshots=sum(r["screenshots"] for r in checked.values()),
                samples=sum(r["samples"]+r.get("subtabs",0) for r in checked.values()),cases=checked)


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("gate",type=Path)
    args=cli.parse_args()
    print(json.dumps(confirm(args.dist,args.gate),ensure_ascii=False))
