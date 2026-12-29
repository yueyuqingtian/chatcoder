"""11 页英文及中文大字副标题与多列操作，真实入口和菜单，合成只读数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
from datetime import datetime,timezone
import re,json,runpy
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
SET=runpy.run_path(str(HERE/"setting-scenes.browser.py"))
OPS=runpy.run_path(str(HERE/"operations-scenes.browser.py"))
REG=runpy.run_path(str(HERE/"registry-scenes.browser.py"))
G=SET["COMMON"]
GROUP={
    "collaboration":".wb-collaboration > .wb-setting-actions > [role=group]",
    "extensions":".wb-installed > [role=group]",
    "rules":".wb-rules .scope-rail","index":".wb-index .scope-rail","hooks":".wb-hooks .scope-rail"
}
ROOT={**OPS["ROOTS"],**REG["ROOT"],"models":".wb-models [data-model]","subagents":".wb-team, .wb-subagents","policy":".wb-policy"}
LABELS="""()=>{const page=document.querySelector(".ui-page"),sub=page.querySelector(".ui-page-subtitle");
    const style=getComputedStyle(sub),r=sub.getBoundingClientRect();
    return {title:page.querySelector("h1")?.innerText,subtitle:sub.textContent,lines:Math.round(r.height/parseFloat(style.lineHeight)),
        edge:r.right-innerWidth,overflow:Math.max(sub.scrollWidth-sub.clientWidth,page.scrollWidth-page.clientWidth,
        document.documentElement.scrollWidth-innerWidth),locale:document.documentElement.dataset.lang};}"""


def walk(p,page,key,a):
    group=p.locator(GROUP[key]).first
    options=group.locator(":scope > button[aria-pressed]")
    group.wait_for()
    assert options.count()>=2
    now=group.locator("button[aria-pressed=true]").first
    current=now.inner_text()
    layout=options.evaluate_all("""els=>els.map(e=>{
        const r=e.getBoundingClientRect();
        return {x:r.x,y:r.y,w:r.width,h:r.height,cut:e.scrollWidth-e.clientWidth};
    })""")
    assert all(n["h"]>=24 and n["cut"]<=1 for n in layout),layout
    options.first.focus()
    options.first.dispatch_event("keydown",dict(key="ArrowRight",keyCode=229,isComposing=True,bubbles=True))
    expect(options.first).to_be_focused()
    p.keyboard.press("ArrowRight")
    expect(options.nth(1)).to_be_focused()
    p.keyboard.press("End")
    expect(options.last).to_be_focused()
    p.keyboard.press("Home")
    expect(options.first).to_be_focused()
    assert now.inner_text()==current
    if key=="collaboration":
        assert len(layout)==6
        assert len({round(r["y"]) for r in layout})==2,layout
        p.keyboard.press("ArrowDown")
        expect(options.nth(3)).to_be_focused()
        assert now.inner_text()==current
        p.keyboard.press("Enter")
        expect(options.nth(3)).to_have_attribute("aria-pressed","true")
        expect(p.locator(".wb-collaboration")).to_have_attribute("data-panel","handoff")
        p.keyboard.press("ArrowUp")
        p.keyboard.press("Space")
        expect(p.locator(".wb-collaboration")).to_have_attribute("data-panel","sources")
    elif key in ("rules","index","hooks"):
        options.nth(1).press("Space")
        expect(options.nth(1)).to_have_attribute("aria-pressed","true")
        options.nth(1).press("Home")
        expect(options.first).to_be_focused()
        p.keyboard.press("Enter")
        expect(options.first).to_have_attribute("aria-pressed","true")
    p.wait_for_timeout(200)
    p.screenshot(path=str(a.out/(key+"-keys.png")))
    return layout


def run(b,a,group,database,report):
    p=b.new_page(viewport={"width":1390,"height":820},service_workers="block",timezone_id="Asia/Shanghai",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    p.clock.install(time=datetime(2026,12,17,1,tzinfo=timezone.utc))
    logs=[]
    fixture=SET["prepare"](p,a.dist,logs)
    def read(r):
        u=urlsplit(r.request.url)
        if u.hostname=="local.ui" and r.request.method=="GET" and u.path in database:
            return r.fulfill(json=database[u.path])
        return r.fallback()
    p.route(re.compile("^https?://"),read)
    prefs=dict(language="en" if a.en else "zh",globalFontSize=18 if a.dark else 14)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(prefs))+")")
    p.goto("https://local.ui/index.html",timeout=60000)
    try:
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        expect(p.locator(".wb-settings button[data-page]")).to_have_count(21)
        for key in group:
            p.set_viewport_size(dict(width=1390,height=820))
            nav=p.locator(f'.wb-settings button[data-page="{key}"]')
            nav.click()
            expect(nav).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            if key=="subagents":
                p.locator(".app-main").get_by_text(SET["TEAM"][0]["display_name"],exact=True).first.wait_for()
            else:p.locator(ROOT[key]).first.wait_for()
            p.mouse.move(1,1)
            for w in (850,320):
                p.set_viewport_size(dict(width=w,height=740 if w==320 else 820))
                p.wait_for_timeout(420)
                sample=key+"-"+str(w)
                data=report[sample]=p.evaluate(LABELS)
                print(sample,data["lines"],data["overflow"],data["subtitle"],flush=True)
                p.screenshot(path=str(a.out/(sample+".png")))
                if not a.before:
                    assert data["overflow"]<=1 and data["edge"]<=1 and data["subtitle"] and data["title"],data
                    assert bool(re.search("[一-龥]",data["subtitle"]))!=a.en,data
            if key in GROUP and not a.before:report[key+"-keys"]=walk(p,p.locator(".ui-page"),key,a)
        assert not fixture.errors and not fixture.blocked and not fixture.writes,(fixture.errors,fixture.blocked,fixture.writes)
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--en",action="store_true")
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--pages",nargs="+",choices=SET["KEYS"],default=SET["KEYS"])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist):cli.error("请用新目录和完整断言")
    a.out.mkdir(exist_ok=False,parents=True)
    entries={}
    initial=G["manifest"](a.dist)
    passed=False
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for names,d in ((SET["KEYS"][:3],{}),(OPS["ROOTS"],OPS["BASE"]),(REG["ROOT"],REG["CATALOG"])):
                group=[key for key in names if key in a.pages]
                if group:run(b,a,group,d,entries)
            b.close()
        assert G["manifest"](a.dist)==initial
        assert len([x for x in entries if x.endswith("-320")])==len(set(a.pages))
        passed=True
    finally:
        (a.out/"navigation.json").write_text(json.dumps(dict(build=initial,rows=entries,script=G["digest"](Path(__file__)),
            passed=passed,before=a.before,en=a.en,dark=a.dark,images={p.name:G["digest"](p) for p in a.out.glob("*.png")}),
            ensure_ascii=False,indent=2),encoding="utf8")
