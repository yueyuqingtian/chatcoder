"""Offline overlay rehearsal of 64-reduced-motion.patch. Never mutates the release, source, or a profile."""
from argparse import ArgumentParser
from pathlib import Path
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[2]
C=runpy.run_path(str(HERE/"native-clear-order.browser.py"))
N,T,P,M=(C[k] for k in ("N","T","P","M"))
digest=N["digest"]
selector=".wb-shell[data-native-shell=vue] .settings-tex-host :is(.n-base-clear__clear,.n-base-clear__placeholder)"
css="@media (prefers-reduced-motion:reduce){"+selector+"{transition:none!important}}"
end=".wb-shell .ap-world .print-world-check{color:ButtonText}}"
def overlay(dist):
    patch=ROOT/"docs/refactor-handoffs/design/64-reduced-motion.patch"
    assert digest(patch)=="d976c6878ee55d9dd8ce2c030d1af6468fc4d948535509015322ae6fcf356caf"
    text=patch.read_text(encoding="utf-8").splitlines()
    lines=lambda sign:[s[1:] for s in text if s.startswith(sign) and not s.startswith(sign*3)]
    assert lines("+")==lines("-")== (ROOT/"frontend/src/native-inspector/inspector.css").read_text(encoding="utf-8").splitlines()[19:]
    assert selector in lines("+")[2] and len(lines("+"))==6
    a="main-D2Jkwbpu.css"
    b="inspector-py8BUeHq.css"
    main=(dist/"assets"/a).read_text(encoding="utf8")
    side=(dist/"assets"/b).read_text(encoding="utf8")
    assert main.count(end)==side.count(css)==1 and not css in main
    return {a:main.replace(end,end+css),b:side.replace(css,"")}

def exercise(b,args,result,theme,size,level,with_panel,patch):
    p=b.new_page(viewport=dict(width=1390,height=870),color_scheme=theme,service_workers="block")
    p.set_default_timeout(7000)
    try:
        original=T["MOCK"]
        T["install"].__globals__["MOCK"]=original+";\n"+P["data_script"]("pets")
        T["install"](p,args,result)
        T["install"].__globals__["MOCK"]=original
        seen=[]
        def serve(r):
            key=r.request.url.split("/")[-1]
            if key not in args.styles:return r.fallback()
            seen.append(key)
            if not patch:return r.fallback()
            return r.fulfill(body=args.styles[key],content_type="text/css; charset=utf-8")
        p.route(re.compile(r"^http://local\.ui/assets/[^/]+\.css$"),serve)
        p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'zh',globalFontSize:"+str(size)+"}))")
        M["install"](p,level)
        p.goto("http://local.ui/index.html",timeout=35000)
        p.locator('[data-session-id="1"] .desk-open').press("Enter")
        if with_panel:
            toggle=p.locator(".wc-slot-panel button")
            toggle.press("Enter");expect(p.locator(".rp-launch")).to_be_visible()
            toggle.press("Enter");expect(toggle).to_have_attribute("aria-expanded","false")
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings button[data-page="pets"]').press("Enter")
        field=p.get_by_label("搜索本机宠物",exact=True)
        expect(field).to_be_visible()
        field.scroll_into_view_if_needed()
        p.wait_for_timeout(400)
        for width in (1390,320):
            p.set_viewport_size(dict(width=width,height=870 if width==1390 else 720))
            field.scroll_into_view_if_needed()
            field.focus()
            p.wait_for_timeout(280)
            M["reset"](p)
            for value,count in (("demo-1",1),("",8)):
                field.fill(value)
                expect(p.locator(".ui-page [data-installed]")).to_have_count(count)
                expect(field).to_be_focused()
                p.wait_for_timeout(480)
                expect(field).to_be_focused()
            motion=M["hit"](p,"pets",None,level)
            events=[e["elapsed"] for e in motion["events"] if e["event"]=="transitionend" and "n-base-clear" in e["el"]]
            obs=field.evaluate("""el=>{
              let r=el.getBoundingClientRect(),d=document.documentElement;
              return {theme:d.dataset.theme,font:getComputedStyle(d).getPropertyValue('--ui-font-size').trim(),
                visible:!!(r.width&&r.height)&&r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,
                focus:document.activeElement===el,clip:d.scrollWidth-innerWidth}
            }""")
            row=dict(theme=theme,px=size,level=level,inspectorFirst=with_panel,overlay=patch,width=width,ms=max(events,default=0),obs=obs,seen=seen.copy())
            result["rows"].append(row)
            print(theme,level,with_panel,patch,width,row["ms"],flush=True)
            assert set(seen)==(set(args.styles) if with_panel else {"main-D2Jkwbpu.css"})
            assert obs==dict(theme=theme,font=f"{size}px",visible=True,focus=True,clip=0),obs
            assert row["ms"]==(0 if level=="reduce" and (patch or with_panel) else 300),row
    finally:p.close()

def legacy(b,args,result,theme,size):
    p=b.new_page(viewport=dict(width=1390,height=870),color_scheme=theme,service_workers="block")
    p.set_default_timeout(8000)
    try:
        calls=[]
        p.route(re.compile("^https?://"),lambda r:P["route"](r,args.old,"pets",calls,result["errors"]))
        p.route_web_socket(re.compile("^wss?://"),lambda _:None)
        p.add_init_script(P["data_script"]("pets"))
        p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'zh',globalFontSize:"+str(size)+"}))")
        M["install"](p,"reduce")
        p.goto("http://local.ui/index.html?legacy=1",timeout=35000)
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=p.locator(".settings-sidebar .sb-list button.sb-nav-item")
        expect(nav).to_have_count(21)
        nav.filter(has_text=re.compile("^宠物$")).first.click()
        expect(p.locator(".app-main .ui-page").first).to_be_visible()
        expect(p.locator("[data-native-shell=vue]")).to_have_count(0)
        before=p.locator(".app-main .ui-page").first.bounding_box()
        style=p.add_style_tag(content=css)
        try:
            p.wait_for_timeout(150)
            assert p.locator(selector).count()==0
            assert p.locator(".app-main .ui-page").first.bounding_box()==before
            result["legacy"].append(dict(theme=theme,matched=0,geometrySame=True))
        finally:style.evaluate("el=>el.remove()")
    finally:p.close()

def run(args):
    assert __debug__
    args.dist=args.dist.resolve(strict=True)
    args.old=(ROOT/"tmp_workbench_1216_frontcore/prod145core/dist").resolve(strict=True)
    assert digest(args.old/"index.html")=="83cc61c01b6cfa2175c0459060fcc4f4cbb03b335142ad0e179e0dedd56cb7b1"
    args.styles=overlay(args.dist)
    source=N["bind"](args.dist)
    assert source["tree"]=="7a577c78154a22a28e462b1f9110734b63798ef70bf1a5b44ebdfbb4a884e1cf"
    assert not any(args.out.resolve().is_relative_to(d) for d in (args.dist,args.old))
    args.out.mkdir(parents=True,exist_ok=False)
    result=dict(source=source,driver=digest(Path(__file__)),legacy=[],rows=[],errors=[],blocked=[],reads=[],passed=False,
        scope="Comparison-only in-memory relocation of compiled CSS. Not a rebuilt app. Baseline reduced direct is expected to fail.")
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for theme,size in (("light",14),("dark",18)):
                for level in ("reduce","full"):
                    for panel in (False,True):
                        for patch in (False,True):
                            exercise(b,args,result,theme,size,level,panel,patch)
            for theme,size in (("light",14),("dark",18)):
                legacy(b,args,result,theme,size)
            b.close()
        assert source==N["bind"](args.dist) and result["driver"]==digest(Path(__file__))
        assert len(result["rows"])==32 and len(result["legacy"])==2 and not result["errors"] and not result["blocked"]
        result["passed"]=True
    finally:
        (args.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    run(cli.parse_args())
