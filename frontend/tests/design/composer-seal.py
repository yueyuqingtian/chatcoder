"""校验普通版输入栏 5 组宽度、同源构建和旧版图例；仅写独立凭据。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy

HERE=Path(__file__).resolve().parent
meta=runpy.run_path(str(HERE/"evidence-seal.py"))
gate=runpy.run_path(str(HERE/"composer-gate.py"))["make_gate"]()
sha,data,check=meta["sha"],meta["data"],meta["check"]
QA=meta["QA"]
ROOT=meta["ROOT"]


def summarize(folder,topic,index,prior=False):
    path=check(folder/"matrix.json")
    result=data(path)["new-"+topic]
    assert result["qa"] is False and result["index"]==index and result["passed"] is (not prior)
    assert bool(result["observed"])==prior
    records=result["readings"]
    widths={int(w):v for w,v in records.items() if w.isdigit()}
    assert len(widths)==29 and min(widths)==320 and max(widths)==1360
    overlap=[w for w,v in widths.items() if v["min"]<0]
    narrowest=min(v["min"] for v in widths.values())
    model=min(v["model"] for v in widths.values())
    if not prior:
        assert not overlap and narrowest>=2 and model>=30
        assert all(v["kept"] and not v["misses"] and v["overflow"]<=1 for v in widths.values())
        if topic not in ("wide-type","compact"):
            assert model>=48 and abs(records["restored"]["model"]-widths[1360]["model"])<2
    else:
        assert overlap
    pngs={str(w):sha(folder/("new-"+topic)/(str(w)+".png")) for w in (320,590,630,1360)}
    return dict(report=sha(path),overlap=overlap,count=len(widths),gap=narrowest,model=model,
      heights=sorted({v["height"] for v in widths.values()}),images=pngs,
      at={str(w):{"between":next((g[2] for g in widths[w]["gaps"] if g[0]=="cc-chip"
           and g[1] not in ("cc-chip","cc-send")),None),"fit":widths[w]["fit"]}
          for w in (590,630)})


def run(version,source):
    if not __debug__ or not re.fullmatch(r"[1-9][0-9]{1,4}",version):
        raise ValueError("仅支持普通版编号，保留全部校验。")
    dist=check(ROOT/f"tmp_workbench_1216_frontcore/prod{version}core/dist")
    directory=check(QA/f"dec17-keyboard-{version}")
    output=QA/f"dec17-composer-{version}.json"
    assert not output.exists()
    build=meta["fingerprint"](dist)
    assert build["sourceSha256"]==source.lower()
    path=directory/"gate.json"
    report=data(path)
    assert report["mode"]=="full" and report["unchanged"] and report["passed"]
    assert report["build"]=={k:build[k] for k in ("index","files","treeSha256")}
    assert report["inputsUnchanged"] and report["inputs"]==gate.inputs()
    assert report["planned"]==list(gate.ALL) and set(report["results"])==set(gate.ALL)
    summaries={}
    for key,(script,*args) in gate.ALL.items():
        row=report["results"][key]
        assert row["passed"] and row["code"]==0 and row["scriptUnchanged"]
        assert row["args"]==args and row["script"]=="frontend/tests/"+script+".browser.py"
        assert row["digest"]==report["inputs"][script+".browser.py"]
        folder=check(directory/key)
        evidence=gate.evidence(folder,check(directory/(key+".log")))
        assert all(row[k]==v for k,v in evidence.items())
        summaries[key]=dict(**summarize(folder,args[-1],build["index"]),**evidence)
    assert build==meta["fingerprint"](dist) and report["inputs"]==gate.inputs()
    record=dict(version=version,build=build,report=sha(path),inputs=report["inputs"],
      results=summaries,checker=sha(Path(__file__).resolve()),library=sha(HERE/"evidence-seal.py"))
    if version=="144":
        old=meta["fingerprint"](ROOT/"tmp_workbench_1216_frontcore/prod143core/dist")
        assert old["sourceSha256"]=="cb106eeac4be8521760a65af75212f95ead909d95fcebc23c4b918ddc22e1e2b"
        record["previous"]={"build":old,
            "empty":summarize(QA/"dec17-baseline-143","wide-type",old["index"],True),
            "model":summarize(QA/"dec17-modelfit-143","extended-en",old["index"],True)}
    with output.open("xb") as f:
        f.write((json.dumps(record,ensure_ascii=False,indent=2)+"\n").encode())
    print(sha(output),version,[(key,v["gap"],v["model"]) for key,v in summaries.items()])


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("version")
    cli.add_argument("--source",required=True)
    args=cli.parse_args()
    run(args.version,args.source)
