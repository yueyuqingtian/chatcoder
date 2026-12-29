"""同合成内容的旧壳、改前和改后实图。普通包；历史版本只采样，不借预置状态冒充通过。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

here=Path(__file__).resolve().parent
base=runpy.run_path(str(here/"collection-reading.browser.py"))
walk=base["walk"]
digest,shot=walk["digest"],walk["shot"]
tabs={"general":"常规","appearance":"外观","usage":"使用统计","desktop":"电脑操控","memory":"记忆",
      "archive":"归档恢复","diagnostics":"诊断","pets":"宠物","about":"关于","playground":"嗒嗒乐园"}
# 只读业务内容与常驻视觉节点，避免把瞬态的过渡替身当作新页面。
probe={"general":".pref-guide .print-glyph","appearance":".ap-preview","usage":".ua-ratio i",
       "desktop":".wb-desktop-basic","memory":".mr-scroll[data-full=true] .mr-text > span",
       "archive":".ar-row","diagnostics":".dg-group","pets":"[data-installed]",
       "about":".wb-version-index .wb-update-notes","playground":".pg-title > svg"}
mocks={k:runpy.run_path(str(here.parent/(k+".browser.py"))) for k in ("about","pets","diagnostics")}
widths=[(1390,870),(640,680),(320,650)]
test_files=[Path(__file__),here/"collection-reading.browser.py",here/"preferences-walk.browser.py",
            here.parent/"design-support"/"settings-edges.browser.py",
            *[here.parent/(k+".browser.py") for k in ("workbench","usage","settings-parity",*mocks)]]
MOTION="""el=>{
 const style=getComputedStyle(el);
 const ms=value=>value.split(',').map(x=>parseFloat(x)*(x.includes('ms')?1:1000));
 return Math.max(...ms(style.transitionDuration), ...ms(style.animationDuration));
}"""


def data_script(tab):
    script=mocks[tab]["MOCK"]
    if tab=="pets":
        script=script.replace("const installed=[", "const installed=["+
            ",".join(json.dumps({"slug":"local-demo-"+str(i),"displayName":"图册 "+name,"rows":11},ensure_ascii=False)
                     for i,name in enumerate(["星河","三月","明灯","雪球","远山"]))+",")
    elif tab=="about":
        script=script.replace('getAppVersion:async()=>"1.3.0"','getAppVersion:async()=>"1.3.9"')
    return "("+script+")()"


def route(r,dist,host,calls,errors):
    u=urlsplit(r.request.url)
    if u.hostname=="assets.petdex.dev" and host=="pets":
        return r.fulfill(status=404,body="")
    if r.request.method!="GET":
        errors.append(["unexpected",u.path,r.request.method])
        return r.abort()
    if host and u.hostname=="127.0.0.1" and u.port==19991 and u.path.startswith("/api/"):
        return r.fulfill(json=mocks[host]["api"](u.path,False),headers={"access-control-allow-origin":"http://local.ui"})
    if u.hostname=="local.ui" and u.path=="/api/diagnostics":
        calls.append([u.path,{}])
        return r.fulfill(json={"checks":{"git":{"ok":True,"detail":"2.43"},
                         "runtime":{"ok":False,"detail":"离线"}}, "checkpoints":mocks["diagnostics"]["workspaces"][:1]+[
                         {"workspace":"D:/sample/docs","file_count":5,"size_mb":0.3,"orphan_count":2}]})
    return base["route"](r,dist,calls,errors)


def read_motion(page,root,key):
    sample=root.locator(probe[key]).first
    sample.wait_for(state="attached")
    normal=sample.evaluate(MOTION)
    page.emulate_media(reduced_motion="reduce")
    page.wait_for_timeout(110)
    reduced=sample.evaluate(MOTION)
    assert reduced<=1.1 and normal>reduced, (key,normal,reduced)
    assert page.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches")
    return [normal,reduced]


def keys(page,root,key):
    if key in ("general","appearance","pets"):
        group=root.locator(".pref-guide [data-jump]")
        button=group.last
        target=button.get_attribute("data-jump")
        button.press("Enter")
        title=root.locator('[data-chapter="'+target+'"]')
        expect(title).to_be_focused()
        title.locator("..").locator(".pref-top").press("Space")
        expect(group.first).to_be_focused()
        if key=="pets":
            total=page.evaluate("searchCalls.length")
            field=root.get_by_label("搜索本机宠物",exact=True)
            field.fill("demo-1")
            expect(root.locator("[data-installed]")).to_have_count(1)
            expect(root.locator("[data-installed]")).to_have_attribute("data-installed","local-demo-1")
            field.fill("蓝莓")
            expect(root.locator("[data-installed]")).to_have_count(0)
            field.fill("")
            expect(root.locator("[data-installed]")).to_have_count(8)
            assert page.evaluate("searchCalls.length")==total and page.evaluate("qaCalls")==[]
    elif key=="memory":
        root.locator(".mr-expand").press("Space")
        expect(root.locator(".mr-expand")).to_have_attribute("aria-pressed","false")
    elif key=="archive":
        root.locator('[data-filter="projects"]').press("Enter")
        expect(root.locator(".ar-row")).to_have_count(2)
    elif key=="desktop":
        focusable=root.locator('button:visible:enabled, input:visible:enabled, [role="switch"]:visible:not([aria-disabled="true"])')
        focusable.first.focus()
        expect(focusable.first).to_be_focused()
        page.keyboard.press("Tab")
        assert page.evaluate("document.activeElement!==document.body")
    elif key=="usage":
        root.locator(".ua-actions [aria-pressed=false]").first.press("Enter")
        expect(root.locator(".ua-record-summary")).to_be_visible()
    elif key=="diagnostics":
        btn=root.locator(".dg-filter")
        btn.press("Space")
        expect(btn).to_have_attribute("aria-pressed","true")
        expect(root.locator("[data-check]")).to_have_count(1)
        expect(root.locator("[data-check=attention]")).to_have_text(re.compile("runtime"))
        btn.press("Enter")
        expect(root.locator("[data-check]")).to_have_count(2)
        assert root.locator(".dg-share small").all_text_contents()==["占快照总量 25%","占快照总量 75%"]
    elif key=="about":
        expect(root.locator("article")).to_have_count(5)
        root.locator(".wb-jump-current").press("Enter")
        target=root.locator('article[data-record="9"] > button')
        expect(target).to_be_focused()
        expect(target).to_have_attribute("aria-expanded","true")
        expect(target).to_be_in_viewport()
        assert page.evaluate("qaCalls")==[]
    elif key=="playground":
        light=root.get_by_role("button",name="轻量开始")
        light.focus()
        page.keyboard.press("Tab")
        expect(root.get_by_role("button",name="高清开始")).to_be_focused()
        assert not root.locator("canvas").count()


def session(browser,args,which,host,report):
    page=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",reduced_motion="reduce",
                          color_scheme="light")
    page.set_default_timeout(13000)
    calls,errors=[],report["errors"]
    page.route(re.compile(r"^https?://"),lambda r:route(r,args.dist,host,calls,errors))
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:170]))
    page.add_init_script("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'zh',globalFontSize:14}));
    localStorage.setItem('chatcoder.playground.best.graphite','12');""")
    legacy=args.mode=="legacy"
    if host:page.add_init_script(data_script(host))
    try:
        page.goto(("http:" if host else "https:")+"//local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=page.locator(".settings-sidebar .sb-list button.sb-nav-item" if legacy else ".wb-settings button[data-page]")
        expect(nav).to_have_count(21)
        for key in which:
            page.set_viewport_size(dict(width=1390,height=870))
            page.wait_for_timeout(160)
            link=nav.filter(has_text=re.compile("^"+tabs[key]+"$")) if legacy else page.locator('.wb-settings button[data-page="'+key+'"]')
            link.click()
            expect(link).to_have_attribute("aria-current","page")
            page.locator(".settings-loading").wait_for(state="hidden")
            page.wait_for_function("document.fonts.status==='loaded' && document.querySelector('.app-main .ui-page-cards')?.children.length>0")
            root=page.locator(".app-main .ui-page").last
            if key=="diagnostics":
                assert not any(k=="/api/diagnostics" for k,_ in calls)
                root.get_by_role("button",name="开始检查",exact=True).press("Enter")
                root.get_by_text("runtime",exact=True).first.wait_for()
            if key=="pets":root.get_by_text("当前桌宠",exact=False).first.wait_for()
            if key=="about":root.get_by_text("新版本说明 0",exact=True).first.wait_for()
            if key=="memory":root.get_by_text("项目文档统一",exact=False).first.wait_for()
            if key=="archive":root.get_by_text("资料整理",exact=False).first.wait_for()
            for width,height in widths:
                page.set_viewport_size(dict(width=width,height=height))
                page.mouse.move(1,1)
                page.wait_for_timeout(350)
                tag=key+"-"+str(width)
                m=root.evaluate(walk["EDGES"]["SCAN"])
                report["views"][tag]=m
                shot(page,args.out,tag)
                if args.mode=="after":assert m["ok"],(tag,m)
            if args.mode=="after":
                page.set_viewport_size(dict(width=1390,height=870))
                page.emulate_media(reduced_motion="no-preference")
                page.wait_for_timeout(180)
                if key=="memory":root.locator(".mr-expand").press("Enter")
                report["motion"][key]=read_motion(page,root,key)
                keys(page,root,key)
                report["keyboard"].append(key)
                if key in ("about","pets"):shot(page,args.out,key+"-detail")
            assert not errors,errors
            print(args.mode,key,"ok",report["motion"].get(key),flush=True)
    except Exception:
        page.screenshot(path=str(args.out/"failure.png"))
        raise
    finally:
        page.close()


def run(args):
    args.dist=args.dist.resolve(strict=True)
    assert __debug__ and (args.dist/"index.html").is_file() and not (args.dist/"performance.html").is_file()
    args.out.mkdir(parents=True,exist_ok=False)
    report=dict(mode=args.mode,index=digest(args.dist/"index.html"),sources={p.name:digest(p) for p in test_files},
                errors=[],views={},motion={},keyboard=[],passed=False)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            rest=[k for k in args.pages if k not in ("pets","about")]
            if rest:session(b,args,rest,None,report)
            for k in ("pets","about"):
                if k in args.pages:session(b,args,[k],k,report)
            assert not report["errors"] and all(digest(p)==report["sources"][p.name] for p in test_files)
            assert report["index"]==digest(args.dist/"index.html")
            assert len(report["views"])==len(args.pages)*len(widths)
            report["passed"]=True
        finally:
            b.close()
            report["shots"]={f.name:digest(f) for f in sorted(args.out.glob("*.png"))}
            (args.out/"pair.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")


if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--mode",choices=["legacy","before","after"],required=True)
    ap.add_argument("--pages",choices=list(tabs),nargs="+",default=list(tabs))
    run(ap.parse_args())
