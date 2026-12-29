"""10 个设置路由：副标题、字号、读序与 OS 动效分开计量。只用普通构建和合成入口。
--before 是原样取证，不计通过。不得用页内伪造的 data-motion 替换用户偏好。
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

HERE=Path(__file__).resolve().parent
P=runpy.run_path(str(HERE/"preferences-pair.browser.py"))
M=runpy.run_path(str(HERE/"motion-probe.py"))
A=runpy.run_path(str(HERE/"paper-probe.py"))
G=runpy.run_path(str(HERE.parent/"design-support"/"ordinary-gate.py"))
digest=P["digest"]
sources=[*P["test_files"],HERE/"paper-probe.py",HERE/"motion-probe.py",Path(__file__).resolve(),HERE.parent/"design-support"/"ordinary-gate.py"]
profiles={
    "plain":("zh",14,"light","full"),"quiet":("zh",14,"light","reduce"),
    "large":("zh",18,"dark","reduce"),"english":("en",18,"dark","reduce"),
}
LABEL="""page=>{
 const sub=page.querySelector('.ui-page-subtitle'),title=page.querySelector('.ui-page-title');
 const cards=page.querySelector('.ui-page-cards');
 const box=sub.getBoundingClientRect(),r=title.getBoundingClientRect();
 const range=document.createRange();range.selectNodeContents(sub);
 const rects=[...range.getClientRects()].filter(r=>r.height>0&&r.width>0);
 const lines=new Set(rects.map(v=>Math.round(v.top))).size;
 const first=cards.querySelector('button:enabled, input:not(:disabled), [role=switch]');
 const top=first?.getBoundingClientRect().top;
 return {title:title.innerText,subtitle:sub.innerText,lines,top,
   lang:document.documentElement.dataset.lang,theme:document.documentElement.dataset.theme,
   font:getComputedStyle(document.documentElement).getPropertyValue('--ui-font-size'),
   heading:Math.round(box.bottom-r.top),
   overlap:Math.round(r.bottom-box.top),width:Math.round(box.width),
   overflow:Math.max(0,box.right-innerWidth,-box.left,r.right-innerWidth,-r.left,
       sub.scrollWidth-sub.clientWidth,title.scrollWidth-title.clientWidth,
       document.documentElement.scrollWidth-innerWidth,page.scrollWidth-page.clientWidth)};
}"""


def display(p,root,key):
    if key=="diagnostics":
        root.get_by_role("button",name="开始检查",exact=True).press("Enter")
        root.get_by_text("runtime",exact=True).first.wait_for()
    if key=="memory":
        root.locator(".mr-expand").press("Enter")
    root.locator(P["probe"][key]).first.wait_for(state="attached")
    p.wait_for_timeout(380)


def switching(p,root,key,level,lang):
    if lang!="zh":
        return None
    M["reset"](p)
    # 复用真实入口的定位、跨组、章内返回和失焦保护，而非触发人工 animationend。
    P["keys"](p,root,key)
    p.wait_for_timeout(420)
    return M["hit"](p,key,None,level)


def stage(browser,args,group,host,records):
    language,font,theme,level=profiles[args.profile]
    p=browser.new_page(viewport={"width":1390,"height":870},color_scheme=theme,service_workers="block")
    p.set_default_timeout(12000)
    calls,errors=[],records["errors"]
    p.route(re.compile(r"^https?://"),lambda r:P["route"](r,args.dist,host,calls,errors))
    p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:170]))
    M["install"](p,level)
    prefs=json.dumps({"language":language,"globalFontSize":font},separators=(",",":"))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    if host:p.add_init_script(P["data_script"](host))
    try:
        p.goto(("http:" if host else "https:")+"//local.ui/index.html",timeout=90000)
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        fields=p.locator('.wb-settings button[data-page]')
        expect(fields).to_have_count(21)
        if group[0]=="general":
            p.locator('.wb-settings button[data-page="appearance"]').click()
            p.locator(".app-main .ap-preview").first.wait_for(state="attached")
        for key in group:
            p.set_viewport_size({"width":1390,"height":870})
            p.mouse.move(1,1)
            p.wait_for_timeout(240)
            action=p.locator('.wb-settings button[data-page="'+key+'"]')
            M["reset"](p)
            action.click()
            expect(action).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            p.wait_for_function("document.fonts.status==='loaded' && document.querySelector('.app-main .ui-page-cards')?.children.length>0")
            root=p.locator(".app-main .ui-page").last
            display(p,root,key)
            start=M["hit"](p,key,root.locator(P["probe"][key]).first,level)
            assert start["mode"]=="full",(key,start["mode"])
            row=records["pages"][key]=dict(entry=start,widths={})
            for width in (1390,850,640,390,320):
                p.set_viewport_size({"width":width,"height":870 if width==1390 else 680})
                p.wait_for_timeout(320)
                root.locator(".ui-page-title").first.scroll_into_view_if_needed()
                label=row["widths"][str(width)]=root.evaluate(LABEL)
                label["layout"]=A["audit"](p,root,key)
                file=args.out/f"{key}-{width}.png"
                p.screenshot(path=str(file))
                label["image"]=digest(file)
                assert label["title"] and label["subtitle"] and label["lines"]>=1
                assert label["font"].strip()==str(font)+"px" and label["theme"]==theme and label["lang"]==language,label
                assert (language=="zh")==bool(re.search("[一-龥]",label["subtitle"])),label
                if label["overflow"]>1 or label["overlap"]>1 or label["lines"]>(2 if width<640 else 1):
                    records["concerns"].append([key,width,"heading"])
            p.set_viewport_size({"width":1390,"height":870})
            p.wait_for_timeout(250)
            if args.profile in ("plain","large"):
                control=root.locator('.ui-page-cards button:enabled:visible:not([tabindex="-1"]):not([aria-disabled="true"])').first
                row["control"]=A["inspect"](p,control)
                active=row["control"]["keyboard"]
                if not (active["focus"] and active["visible"] and active["hit"]):
                    records["concerns"].append([key,"control","focus"])
            result=row["action"]=switching(p,root,key,level,language)
            if level=="reduce":
                for stage_,data in (("entry",start),("action",result)):
                    if data and (data["longestMs"]>1 or data["running"]):
                        records["concerns"].append([key,stage_,"motion"])
                if max(*start["sample"]["animation"],*start["sample"]["transition"])>1.1:
                    records["concerns"].append([key,"sample","motion"])
            neighbor=group[group.index(key)+1:group.index(key)+2]
            back=next(dest for dest in ("general","appearance","archive") if dest!=key and dest not in neighbor)
            dest=p.locator('.wb-settings button[data-page="'+back+'"]')
            A["leave"](p,root)
            M["reset"](p)
            dest.click()
            expect(dest).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            p.wait_for_timeout(390)
            exit_=row["left"]=A["finish"](p,key)
            row["nextEntry"]=M["hit"](p,key+"→"+back,None,level)
            if not exit_["gone"] or exit_["active"]!=back or exit_["remaining"]!=1:
                records["concerns"].append([key,"exit","ownership"])
            if level=="reduce" and row["nextEntry"]["longestMs"]>1:
                records["concerns"].append([key,"exit","motion"])
            print(key,label["lines"],start["longestMs"],result and result["longestMs"],flush=True)
            assert not errors,errors
    except Exception:
        p.screenshot(path=str(args.out/"failure.png"))
        raise
    finally:
        p.close()


def run(args):
    args.dist=args.dist.resolve(strict=True)
    assert __debug__ and not (args.dist/"performance.html").exists()
    assert not args.out.resolve().is_relative_to(args.dist)
    first=G["manifest"](args.dist)
    def checksums():
        return {p.relative_to(HERE.parent).as_posix():digest(p) for p in sources}
    args.out.mkdir(exist_ok=False,parents=True)
    report=dict(build=first,profile=args.profile,pages={},errors=[],concerns=[],scripts=checksums(),
                passed=False,observed=False)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            rest=[k for k in args.pages if k not in ("pets","about")]
            if rest:stage(b,args,rest,None,report)
            for k in ("pets","about"):
                if k in args.pages:stage(b,args,[k],k,report)
            assert len(report["pages"])==len(args.pages) and not report["errors"]
            assert report["scripts"]==checksums() and first==G["manifest"](args.dist)
            report["observed"]=args.before
            if not args.before:
                assert not report["concerns"],report["concerns"]
                report["passed"]=True
        finally:
            b.close()
            (args.out/"readings.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",
              encoding="utf8")


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--profile",choices=list(profiles),required=True)
    cli.add_argument("--pages",nargs="+",choices=list(P["tabs"]),default=list(P["tabs"]))
    cli.add_argument("--before",action="store_true")
    run(cli.parse_args())
