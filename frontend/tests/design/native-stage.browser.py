"""只读解包入口：先核解包树、清单和本次 Vite 输入，再以本地假服务装载解包页。"""
from argparse import ArgumentParser
from pathlib import Path
from playwright.sync_api import sync_playwright
import runpy,json,re

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
N=T["B"]
digest=T["digest"]
def assert_plain(root):
    assert root.is_dir() and root.resolve()==root.absolute()
    for file in root.rglob("*"):
        assert not file.is_symlink() and not getattr(file,"is_junction",lambda:False)()
        assert file.resolve().is_relative_to(root) and file.resolve()==file.absolute()

def receipt(stage,reference,expected):
    meta=stage/"candidate.json"
    raw=stage/"frontend-manifest.json"
    dst=stage/"staging/win-unpacked/resources/frontend"
    for file in (meta,raw,dst):
        assert file.resolve(strict=True)==file.absolute() and file.is_relative_to(stage)
    assert digest(meta).lower()==expected.lower(),"候选身份不匹配"
    data=json.loads(meta.read_text(encoding="utf-8-sig"))
    assert data["type"]=="native-unsigned-win-unpacked"
    manifest=data["frontend"]
    assert digest(raw).lower()==manifest["manifestSha256"]
    rows=json.loads(raw.read_text(encoding="utf-8-sig"))["files"]
    original=N["bind"](reference)
    assert original["source"]==manifest["sourceSha256"] and not original["react"]
    assert_plain(dst)
    entries={e["file"]:e for e in rows}
    expected_set=set(entries)
    assert len(entries)==len(rows)==manifest["count"]==original["count"]
    assert sum(e["bytes"] for e in rows)==manifest["bytes"]
    assert {"index.html","pet.html","microapp.html"}<=expected_set
    assert {p.relative_to(dst).as_posix() for p in dst.rglob("*") if p.is_file()}==expected_set
    prefix="resources/frontend/"
    critical={k[len(prefix):] for k in data["files"] if k.startswith(prefix)}
    assert {"index.html","pet.html","microapp.html"}<=critical<=expected_set
    for path,e in entries.items():
        signature=data["files"][prefix+path] if path in critical else e
        assert (dst/path).stat().st_size==signature["bytes"]==e["bytes"]
        assert digest(dst/path).lower()==e["sha256"]==signature["sha256"]==digest(reference/path).lower(),path
    return dict(stage=stage.name,candidate=digest(meta),manifest=digest(raw),
        entry=entries["index.html"]["sha256"],packageType=data["type"],**original)
def scripts():
    tests=[Path(__file__),Path(T["__file__"]),Path(N["__file__"]),*N["P"]["test_files"]]
    tests.extend(HERE/s for s in ("guide-motion.browser.py","motion-probe.py","paper-probe.py"))
    tests.extend(HERE.parent/"design-support"/(s+".browser.py") for s in
        ("setting-motion","section-guide","setting-scenes","operations-scenes","registry-scenes"))
    return {p.name:digest(p) for p in tests}

def run(a):
    assert __debug__ and re.fullmatch("[a-fA-F0-9]{64}",a.expected)
    a.stage=a.stage.resolve(strict=True)
    a.reference=a.reference.resolve(strict=True)
    a.dist=a.stage/"staging/win-unpacked/resources/frontend"
    assert not a.out.resolve().is_relative_to(a.stage) and not a.out.resolve().is_relative_to(a.reference)
    def identity():return dict(build=receipt(a.stage,a.reference,a.expected),scripts=scripts())
    result=dict(passed=False,pages={},errors=[],steps=[],reads=[],blocked=[],level=a.level,dark=a.dark,**identity())
    print("verified",result["build"]["count"],result["build"]["entry"],flush=True)
    a.out.mkdir(parents=True,exist_ok=False)
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            p=b.new_page(viewport=dict(width=1500,height=850),service_workers="block")
            try:T["exercise"](p,a,result)
            except Exception:
                p.screenshot(path=str(a.out/"tools-error.png"))
                raise
            finally:p.close()
            P=N["P"];SET,OPS,REG=N["SET"],N["OPS"],N["REG"]
            groups=[([n for n in P["probe"] if n not in ("pets","about")],None,None),
                (["pets"],"pets",None),(["about"],"about",None),
                (SET["KEYS"][:3],None,{}),(OPS["ROOTS"],None,OPS["BASE"]),(REG["ROOT"],None,REG["CATALOG"])]
            for keys,host,db in groups:
                active=[n for n in keys if n in a.pages]
                if active:N["group"](b,a,result,active,host,db)
            b.close()
        assert not result["errors"] and not result["blocked"],result["errors"][:3]
        assert result["build"]==receipt(a.stage,a.reference,a.expected) and result["scripts"]==scripts()
        failed=[k for k in a.pages if not result["pages"].get(k,{}).get("passed")]
        assert not failed,failed
        result["passed"]=True
    finally:
        result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf8")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("stage",type=Path)
    cli.add_argument("reference",type=Path)
    cli.add_argument("expected")
    cli.add_argument("out",type=Path)
    cli.add_argument("--pages",nargs="+",choices=list(N["SCENES"]),default=["general","memory","models","extensions"])
    cli.add_argument("--widths",nargs="+",type=int,default=[1390,640,390,320])
    cli.add_argument("--timeout",type=int,default=7500)
    cli.add_argument("--dark",action="store_true")
    a=cli.parse_args()
    a.level="reduce" if a.dark else "full"
    a.readonly=False
    a.controls=True
    run(a)
