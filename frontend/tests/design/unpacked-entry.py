"""解包版前端普通入口独立核验。只使用 Chromium + 隔离接口，不启动 Electron/安装器或服务端。"""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import runpy
from playwright.sync_api import expect,sync_playwright
from entry_matrix import visit,rect,resize,settle,shot


HERE=Path(__file__).resolve().parent
GATE=runpy.run_path(str(HERE.parent/"design-support"/"ordinary-gate.py"))
digest=GATE["digest"]


def check(path,args):
    candidate=path/"candidate.json"
    assets=path/"frontend-manifest.json"
    descriptor=json.loads(candidate.read_text(encoding="utf-8-sig"))
    meta=descriptor["frontend"]
    assert digest(candidate)==args.candidate_sha.lower(),"候选包标识不一致"
    assert meta["sourceSha256"]==args.source_sha.lower(),"不是指定的构建输入"
    assert digest(assets)==meta["manifestSha256"],"清单不属于本包"
    manifest=json.loads(assets.read_text(encoding="utf-8-sig"))
    assert manifest["audit"]["fixture"] is False
    rows=manifest["files"]
    indexed={f["file"]:f["sha256"] for f in rows}
    assert len(rows)==len(indexed)==meta["count"]
    assert sum(f["bytes"] for f in rows)==meta["bytes"]
    tree=sha256(json.dumps(indexed,sort_keys=True,ensure_ascii=False,separators=(",",":")).encode()).hexdigest()
    dist=(path/"staging/win-unpacked/resources/frontend").resolve(strict=True)
    assert dist.is_relative_to(path)
    built=GATE["manifest"](dist)
    assert built=={"index":indexed["index.html"],"files":meta["count"],"treeSha256":tree},built
    return dist,dict(candidate=digest(candidate),source=meta["sourceSha256"],manifest=digest(assets),build=built)


def exercise(c,strict):
    p=c.page
    trigger=p.locator(".nav-cluster button[aria-haspopup=menu]").first
    menu=p.locator(".mode-switch-menu")
    choices=menu.get_by_role("menuitemradio")
    toggle=p.locator(".nav-cluster .sb-nav-arrow[aria-expanded]").first
    expect(trigger).to_be_visible()
    if strict:
        expect(p.locator("[data-window-navigation=vue]")).to_have_count(1)
    for w,h in ((1360,850),(640,640),(320,600)):
        resize(p,w,h)
        p.mouse.move(1,1)
        initial=rect(trigger)
        button=rect(toggle)
        assert all(not r["blocked"] and not r["cut"] for r in (initial,button)),(initial,button)
        trigger.press("Enter")
        expect(choices).to_have_count(2)
        expect(choices.first).to_have_attribute("aria-checked","true")
        choices.first.press("End")
        expect(choices.last).to_be_focused()
        expect(choices.first).to_have_attribute("aria-checked","true")
        settle(p,220)
        spill=menu.evaluate("e=>e.scrollWidth-e.clientWidth")
        page_spill=p.evaluate("document.documentElement.scrollWidth-innerWidth")
        hit=rect(choices.last)
        assert not hit["blocked"] and not hit["cut"] and max(spill,page_spill)<=1,hit
        shot(c,"menu-"+str(w))
        p.keyboard.press("Escape")
        expect(menu).not_to_be_visible()
        expect(trigger).to_be_focused()
        settle(p,220)
        assert initial==rect(trigger)
        shot(c,"home-"+str(w))
        c.result[str(w)]=dict(trigger=initial,toggle=button,menu=hit,spill=spill,pageSpill=page_spill,restored=True)
    p.emulate_media(forced_colors="active",reduced_motion="reduce")
    trigger.press("Enter")
    expect(choices.first).to_be_visible()
    choices.first.press("End")
    expect(choices.last).to_be_focused()
    c.result["focus"]=choices.last.evaluate("e=>getComputedStyle(e).outlineStyle")
    if strict:
        assert c.result["focus"]=="solid",c.result["focus"]
    shot(c,"focus-320")
    p.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    assert all(m=="GET" for m,_,_ in c.requests)
    c.result["reads"]=len(c.requests)


def main(args):
    path=args.folder.resolve(strict=True)
    out=args.out.resolve()
    if not __debug__ or out.is_relative_to(path) or out.exists():
        raise ValueError("须启用断言，输出至候选之外的新目录")
    dist,meta=check(path,args)
    sources=[Path(__file__).resolve(),HERE/"entry_matrix.py",HERE.parent/"design-support"/"ordinary-gate.py",
             HERE.parent/"sessions.browser.py",HERE.parent/"market"/"market.browser.py"]
    old={p.name:digest(p) for p in sources}
    out.mkdir(parents=True,exist_ok=False)
    report=dict(meta=meta,inputs=old,passed=False,rehearsal=args.rehearsal,nativeDesktop=False,
                scope="Chromium offline frontend from unpacked artifacts")
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(headless=True)
            report["chromium"]=browser.version
            with visit(browser,dist,out/"views") as c:
                exercise(c,not args.rehearsal)
                report["views"]=c.result
            browser.close()
        assert not c.errors and not c.blocked
        assert (dist,meta)==check(path,args),"候选资源发生变化"
        assert old=={p.name:digest(p) for p in sources},"脚本或夹具发生变化"
        report["passed"]=True
        print("ordinary unpacked frontend",meta["build"],report["views"]["focus"],"rehearsal",args.rehearsal,flush=True)
    finally:
        report["shots"]={f.name:digest(f) for f in sorted((out/"views").glob("*.png"))}
        (out/"unpacked.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("folder",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--candidate-sha",required=True)
    cli.add_argument("--source-sha",required=True)
    cli.add_argument("--rehearsal",action="store_true",help="较早候选的流程演练，非最终同源验收")
    main(cli.parse_args())
