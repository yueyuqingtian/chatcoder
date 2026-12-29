"""将同一普通包的 11 页、5 核心区、首次返回、插件目录和侧栏导航测试合并为只读校验。
从项目根运行 python -B -X utf8 frontend/tests/design-support/support-receipt.py DIST RUN
仅解析固定文件名；不启动应用、访问外部服务或在磁盘创建额外结果。可将 stdout 独立保存。
"""
from argparse import ArgumentParser
from pathlib import Path
import json, runpy

HERE=Path(__file__).resolve().parent
SET=runpy.run_path(str(HERE/"settings-evidence.py"))
WORK=runpy.run_path(str(HERE/"workspace-evidence.py"))
G=SET["G"]
digest=G["digest"]


def read(file):
    return json.loads(file.read_text(encoding="utf8"))


def suite(root,name,build,required,completion,expected_scripts):
    folder=root/name
    report=read(folder/"result.json")
    assert report.get(completion) and report["passed"] and report["unchanged"],name+" 未完整通过"
    assert report["build"]==build,name+" 构建不一致"
    assert set(report["results"])==required and set(report["planned"])==required,name+" 组名不符"
    assert report["scripts"]==expected_scripts,name+" 验收脚本有变化"
    shots=0
    for key,row in report["results"].items():
        assert row["passed"] and row["code"]==0,(name,key)
        assert row["log"]==key+".log" and (folder/row["log"]).is_file(),(name,key,"缺少日志")
        shots+=row["images"]
    return report,dict(groups=len(required),images=shots,started=report["started"],ended=report["ended"],
        receipt=digest(folder/"result.json"))


def settings(root,build):
    plan=list(SET["plan"]())
    scripts={SET["path_of"](r[1]) for r in plan}|{HERE/"ordinary-gate.py",HERE/"settings-evidence.py"}
    expected={s.name:digest(s) for s in scripts}
    receipt,summary=suite(root,"matrix",build,{r[0] for r in plan},"allPagesAndActions",expected)
    for key,name,flags,pages,count,proof in plan:
        folder=root/"matrix"/key
        row=receipt["results"][key]
        assert row["script"]==SET["path_of"](name).name and row["flags"]==flags,key
        assert row["images"]==count and row["pages"]==pages,key
        assert digest(folder/(proof+".json"))==row["receipt"],key
        issue=SET["verify"](folder,proof,build,pages,count)
        assert not issue,(key,issue)
    return summary


def workspace(root,build):
    scripts=WORK["record"]()
    receipt,summary=suite(root,"routes",build,set(WORK["ALL"]),"fullPass",scripts)
    for key,(name,flags,_,_) in WORK["ALL"].items():
        row=receipt["results"][key]
        filename=WORK["script"](name).name
        assert row["script"]==filename and row["flags"]==flags,key
        verified=WORK["verify"](root/"routes"/key,build,scripts[filename])
        assert all(row[k]==v for k,v in verified.items()),key
    return summary


def individual(root,key,build):
    guide=key=="guide"
    path=root/key
    proof=path/("guide-return.json" if guide else "result.json")
    rec=read(proof)
    assert rec["build"]==build,key+" 构建不一致"
    assert rec["script"]==digest(HERE/("guide-return.browser.py" if guide else "local-shelf.browser.py")),key
    shots={f.name:digest(f) for f in path.glob("*.png")}
    assert shots and rec["shots"]==shots,key+" 截图不一致"
    rows=rec["rows"]
    summary=dict(images=len(shots),receipt=digest(proof))
    if guide:
        assert not rec["baseline"] and len(rows)==3
        assert {r["view"][0] for r in rows}=={640,960,1440}
        assert all(r["keyHint"] and not r["errors"] and not r["writes"] and r["oldHome"]==0 for r in rows)
    else:
        assert not rec["before"] and rec["pending"] and rec["ink"]=="after",key
        assert rec["dark"]==(key=="shelf")
        assert rows["pending-1390"]["focus"] and rows["loaded-320"]["count"]==16
        assert rows["filter-320"]["count"]==1 and rows["page2-320"]["focus"]
        assert rows["empty-320"]["count"]==0 and rows["error-320"]["count"]==0
        assert rows["ink"]["next"]["contrast"]>=4.5 and rows["ink"]["field"]["contrast"]>=4.5
        summary["color"]=rows["ink"]
    return summary


def navigation(root,build):
    path=root/"navigation"
    proof=path/"navigation.json"
    rec=read(proof)
    inputs=(HERE/"nav-touch.browser.py",HERE/"ordinary-gate.py",HERE.parent/"workspace-dialogs/workspace_fixture.py",
            HERE.parent/"workbench.browser.py")
    assert rec["build"]==build and rec["scripts"]=={p.name:digest(p) for p in inputs}
    assert rec["pins"]==digest(path/"pins.json")
    rows=read(path/"pins.json")
    assert set(rows)=={"320","390","718","1360"}
    shots={f.name:digest(f) for f in path.glob("*.png")}
    assert rec["shots"]==shots and set(shots)=={k+"-"+s+".png" for k in rows for s in ("open","short")}
    for width,group in rows.items():
        assert group["restored"] and group["draft"],width
        for name,n in (("idle",5),("menu",5),("short",3)):
            assert len(group[name])==n,width
            for b in group[name]:
                assert b["hit"] and b["off"]<=1,(width,name,b)
                if name!="short":assert min(b["w"],b["h"])>=24 and b["cut"]<=1,(width,name,b)
    return dict(images=len(shots),receipt=digest(proof))


def verify(dist,root):
    if not __debug__ or (dist/"performance.html").exists() or root.is_relative_to(dist):
        raise ValueError("请使用普通构建和独立验收目录，不得关闭断言")
    build=G["manifest"](dist)
    matrix=settings(root,build)
    roles=workspace(root,build)
    extra={key:individual(root,key,build) for key in ("guide","shelf","shelf-light")}
    extra["navigation"]=navigation(root,build)
    assert build==G["manifest"](dist),"检查中构建内容发生变化"
    return dict(build=build,matrix=matrix,routes=roles,extra=extra,sameBuild=True)


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("run",type=Path)
    a=cli.parse_args()
    print(json.dumps(verify(a.dist.resolve(strict=True),a.run.resolve(strict=True)),ensure_ascii=False,indent=2))
