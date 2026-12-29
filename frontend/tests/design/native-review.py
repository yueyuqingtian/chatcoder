"""Offline, fixed-viewport review: verified 145 compatibility images and one verified pure Vue run.
Never reads the user's project, storage, profile, or any network surface.
"""
from argparse import ArgumentParser
from pathlib import Path
import base64,hashlib,json,re,runpy,struct

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[2]
BOOK=runpy.run_path(str(HERE/"evidence-book.py"))
NATIVE=runpy.run_path(str(HERE/"native-pages.browser.py"))
fixture=BOOK["fixture"]
digest=BOOK["digest"]
OLD_INDEX="83cc61c01b6cfa2175c0459060fcc4f4cbb03b335142ad0e179e0dedd56cb7b1"
OLD_SOURCE="dfd631d93593716b116dd7c68a38e9dbbed02f4a3026a97adf3d43b5839cb5f2"

def compile_review(a):
    if not __debug__:raise ValueError("需要启用 Python 断言")
    assert re.fullmatch("[a-z0-9-]{1,24}",a.label)
    assert re.fullmatch("[0-9a-f]{64}",a.sha)
    base=ROOT/"tmp_workbench_1216_designsys"
    fixture(base)
    folder=a.report.absolute()
    dist=a.dist.absolute()
    fixture(folder)
    fixture(dist)
    assert folder.is_relative_to(base)
    data=folder/"result.json"
    assert data.resolve()==data
    sha=digest(data.read_bytes())
    report=BOOK["read"](data)
    build=NATIVE["bind"](dist)
    assert report["match145"] and report["controls"] and report["level"]=="full" and not report["dark"]
    assert build["kind"]=="desktop-vue" and not build["react"] and build==report["build"] and build["source"]==a.sha
    assert report["passed"] and not report["errors"] and not report["readonly"]
    assert len(report["pages"])==21 and len(report["shots"])==74
    assert all(len(k)==64 for k in report["scripts"].values())
    original,px=BOOK["collect"]("145",OLD_INDEX,"145")
    assert original["source"]==OLD_SOURCE
    for page in original["cases"]:
        key=page["key"]
        current=report["pages"][key]
        assert current["passed"] and not current["issues"]
        for view in page["views"]:
            w,h=view["width"],view["height"]
            state=current["widths"][str(w)]
            assert state["host"]==key and state["width"]==w and state["height"]==h
            name=f"{key}-{w}.png"
            p=folder/name
            assert p.is_file() and p.resolve()==p
            raw=p.read_bytes()
            assert raw.startswith(b"\x89PNG\r\n\x1a\n") and struct.unpack(">II",raw[16:24])==(w,h)
            checksum=digest(raw)
            assert report["shots"][name]==checksum
            img=view["pair"][1]
            assert img["url"]=="proof/vue-"+name
            img["sha"]=checksum
            px["vue-"+name]=raw
    assert digest(data.read_bytes())==sha and NATIVE["bind"](dist)==build
    model=dict(version=a.label,source=a.sha,build=build,old=original["build"],oldSource=OLD_SOURCE,
        report=sha,cases=original["cases"],count=len(px),
        boundary="旧兼容入口与纯 Vue 桌面入口的不同构建。仅核对视觉，不代表真实联机、动画性能或全部功能。")
    assert len(px)==148
    return model,px

def render(model,files):
    out=ROOT/"tmp_workbench_1216_designsys"/("dec17-native-book-"+model["version"])
    out.mkdir(exist_ok=False)
    assets=out/"proof"
    assets.mkdir()
    for name,data in files.items():
        assert re.fullmatch(r"(legacy|vue)-[a-z]+-\d{3,4}\.png",name)
        file=assets/name
        file.write_bytes(data)
        assert digest(file.read_bytes())==digest(data)
    css=(HERE/"evidence-book.css").read_text(encoding="utf8")
    js=(HERE/"evidence-book.js").read_text(encoding="utf8")
    start=js.index("  const lines=[")
    end=js.index("  for(const [key,value]",start)
    js=js[:start]+'''  const lines=[
    ["旧端 145 · 源码输入",proof.oldSource],["旧端 · 入口",proof.old.index],["旧端 · 资源树",proof.old.treeSha256],
    ["新端 "+proof.version+" · 源码输入",proof.source],["新端 · 入口",proof.build.index],
    ["新端 · 资源树",proof.build.tree],["新端 · 交互报告",proof.report],
    ...active.pair.map((e,i)=>[labels[i]+" SHA-256",e.sha])
  ];
'''+js[end:]
    html=(HERE/"evidence-book.html").read_text(encoding="utf8")
    html=html.replace("同一普通构建、同页合成数据、浅色 14px。",
        "旧构建 145 对比 "+model["version"]+"；两份本地合成数据均为浅色，注入内容和选中状态可能不同。")
    html=html.replace("?legacy=1","145").replace("Vue 3",model["version"])
    for orig,repl in (("兼容入口","旧兼容入口"),("默认入口","纯 Vue")):
        html=html.replace(orig,repl)
        js=js.replace(orig,repl)
    payload=json.dumps(model,ensure_ascii=False,separators=(",",":")).replace("<","\\u003c")
    js="const proof="+payload+";\n"+js
    key=base64.b64encode(hashlib.sha256(js.encode()).digest()).decode("ascii")
    result=html.replace("__STYLE__",css).replace("__JS__",js).replace("__SCRIPT_HASH__",key)
    target=out/"index.html"
    target.write_bytes(result.encode())
    print(target,len(model["cases"]),len(files),digest(target.read_bytes()))

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("report",type=Path)
    cli.add_argument("sha")
    cli.add_argument("label")
    render(*compile_review(cli.parse_args()))
