"""真实 index.html、独立 Chromium 重启及合成偏好。不向宿主注入 IPC，不构造任何自定义色协议。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright

base = runpy.run_path(str(Path(__file__).resolve().parents[1] / "design" / "worlds.browser.py"))
WORLD, OLD, MODE, UI = "chatcoder.world", "chatcoder.tone", "chatcoder.theme", "chatcoder.ui-prefs"
origin = "http://local.ui"
palettes = {
    "graphite": {"light": ("#364359", "#496483"), "dark": ("#c4cddc", "#a5bfe0")},
    "forest": {"light": ("#1a6243", "#226b4c"), "dark": ("#76dbac", "#89d9ae")},
    "tide": {"light": ("#2b54a7", "#315db5"), "dark": ("#91bbe8", "#9abfed")},
}
# 不识别的旧 tone 只是待保留的原始值，不代表存在某个自选 HEX 功能。
cases = {
    "fresh": ({}, "graphite", 65),
    "implicit": ({MODE:"light", UI:json.dumps({"sidebarDepth":31})}, "graphite", 65),
    "old-graphite": ({OLD:"graphite", MODE:"dark"}, "graphite", 65),
    "explicit-depth": ({WORLD:"graphite", MODE:"light", UI:json.dumps({"themeDepth":31.5})}, "graphite", 31.5),
    "forest": ({WORLD:"forest", MODE:"dark", UI:json.dumps({"themeDepth":0})}, "forest", 0),
    "mint": ({OLD:"mint", MODE:"light"}, "forest", 65),
    "mixed": ({WORLD:"tide", OLD:"mint", MODE:"dark"}, "tide", 65),
    "opaque": ({OLD:"#77D8BC", MODE:"dark"}, "graphite", 65),
}
frames = """(()=>{
 const log=[], root=document.documentElement;
 let last="", n=0;
 function record(){
   const node=document.documentElement;
   if(!node)return;
   const style=getComputedStyle(node);
   const house=document.querySelector('.wb-home .wb-steps button[aria-current]');
   const v={world:node.dataset.world||"",theme:node.dataset.theme||"",
     shell:!!document.querySelector('.wb-shell'),home:!!house?.getClientRects()?.length,
     body:document.body?getComputedStyle(document.body).backgroundColor:"",
     solid:style.getPropertyValue('--world-solid').trim(),mark:style.getPropertyValue('--world-mark').trim()};
   const id=JSON.stringify(v);
   if(last!==id){log.push({...v,time:Math.round(performance.now())});last=id}
 }
 window.__surfaceLog=log;
 function tick(){record();if(++n<300&&!window.__stopFrames)requestAnimationFrame(tick)}
 requestAnimationFrame(tick);
})()"""


def launch(pw,dist,prefs,scheme,out,tag):
    b = pw.chromium.launch(headless=True)
    profile = {"cookies":[],"origins":[{"origin":origin,"localStorage":[
        {"name":k,"value":v} for k,v in prefs.items()]}]}
    ctx=b.new_context(storage_state=profile,viewport={"width":1440,"height":900},color_scheme=scheme,
                      service_workers="block",reduced_motion="reduce")
    page=ctx.new_page()
    errors=[]

    def intercept(req):
        path=urlsplit(req.request.url)
        if path.hostname!="local.ui" or req.request.method!="GET":
            errors.append((req.request.method,path.path))
            return req.abort()
        if path.path.startswith("/api/"):
            return req.fulfill(json=base["api"](path.path,False))
        item=(dist/unquote(path.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    page.route(re.compile("^https?://"),intercept)
    page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:160]))
    page.set_default_timeout(12000)
    page.add_init_script(frames)
    page.goto(origin+"/index.html",timeout=90000)
    settings=page.locator(".wb-home .wb-steps button[aria-current]").first
    settings.wait_for(timeout=30000)
    page.wait_for_timeout(215)
    timeline=page.evaluate("""()=>{
     window.__stopFrames=true;
     return {frames:window.__surfaceLog,paint:performance.getEntriesByType('paint').map(e=>[e.name,e.startTime])};
    }""")
    page.screenshot(path=str(out/(tag+"-home.png")))
    settings.click()
    page.locator('.wb-settings [data-page="appearance"]').click()
    page.locator(".wb-appearance").wait_for()
    return b,page,errors,timeline


def measure(page,out,tag):
    root=page.locator(".wb-appearance")
    button=root.locator(".ap-top .n-button[aria-pressed=true]").first
    pick=root.locator('.ap-world[aria-checked=true]')
    button.scroll_into_view_if_needed()
    page.mouse.move(12,11)
    page.evaluate("document.activeElement?.blur()")
    page.wait_for_timeout(240)
    data=page.evaluate(base["values"])
    data["picked"]=pick.get_attribute("data-world-id")
    page.keyboard.press("Tab")
    button.focus()
    data["focus"]=button.evaluate(base["PROBE"])
    slider=root.get_by_role("slider",name="主题色深度")
    slider.focus()
    data["depth"]=float(slider.get_attribute("aria-valuenow"))
    data["ring"]=root.locator(".n-slider").first.evaluate("e=>getComputedStyle(e).outline")
    page.screenshot(path=str(out/(tag+"-slider.png")))
    root.locator(".n-select").first.click()
    page.locator(".n-base-select-menu").first.wait_for()
    page.wait_for_timeout(180)
    select=page.evaluate(base["values"])
    data["selected"]=select["select"]
    data["popover"]=select["selectBg"]
    page.screenshot(path=str(out/(tag+"-popover.png")))
    page.keyboard.press("Escape")
    return data


def verify_surface(timeline,expected,preferred):
    """有首帧数据才算确认首屏，缺录时不可用最后一帧倒推；未创建 body 的空白记录不参与。"""
    frames=[x for x in timeline["frames"] if x["body"]]
    first=next((x for x in frames if x["home"]),None)
    paint=timeline["firstPaint"]
    if not first or paint is None or not frames or frames[0]["time"]>paint+1:
        return "first-paint not sampled"
    for x in frames:
        if x["theme"]!=preferred or x["world"]!=expected or x["body"]!=first["body"]:
            return "early frame mismatch"
        if x["home"]:
            break
    return None


def run(args):
    out=args.out.resolve()
    out.mkdir(parents=True,exist_ok=True)
    dist=args.dist.resolve()
    report, issues = {}, []
    with sync_playwright() as pw:
        for name in args.names or cases:
            prefs,expected,depth=cases[name]
            scheme=prefs.get(MODE,"dark")
            alternate="light" if scheme=="dark" else "dark"
            result=report[name]={}
            next_prefs=dict(prefs)
            boots=[("cold",scheme),("restart",alternate)]
            if name=="opaque":
                boots.append(("chosen",alternate))
            for phase,preferred in boots:
                if phase=="chosen":
                    expected="forest"
                # 系统偏好与已保存模式相反；首次无显式模式时使用深色。
                system=scheme if not prefs and phase=="cold" else ("light" if preferred=="dark" else "dark")
                tag=name+"-"+phase
                b,page,errors,timeline=launch(pw,dist,next_prefs,system,out,tag)
                shot=result[phase]=dict(timeline=timeline)
                try:
                    timeline["firstPaint"]=dict(timeline["paint"]).get("first-paint")
                    timeline["early"]=[x for x in timeline["frames"] if not x["shell"] and (
                        x["world"]!=expected or x["theme"]!=preferred)]
                    if args.early:
                        error=verify_surface(timeline,expected,preferred)
                        if error:
                            issues.append((name,phase,error))
                    seen=[x for x in timeline["frames"] if x["home"]]
                    first=seen[0] if seen else {}
                    sample=shot["initial"]=measure(page,out,tag)
                    samples=[(preferred,sample)]
                    if phase=="cold":
                        group=page.get_by_role("group",name="主题模式")
                        group.get_by_role("button",name="浅色" if alternate=="light" else "深色",exact=True).click()
                        page.locator(f"html[data-theme='{alternate}']").wait_for()
                        switched=shot["switched"]=measure(page,out,tag+"-changed")
                        samples.append((alternate,switched))
                    for mode,data in samples:
                        solid,mark=palettes[expected][mode]
                        checks={"world":data["current"]==data["picked"]==expected,
                                "theme":data["theme"]==mode,"button":data["button"]==data["primary"]==solid,
                                "slider":data["mark"]==mark and (depth==0 or data["slider"]==mark),
                                "depth":data["depth"]==depth,"ring":"solid" in data["ring"],
                                "selected":data["selected"]==solid and bool(data["popover"]),
                                "focus":data["focus"]["focus"] and data["focus"]["hit"]}
                        issues.extend((name,phase,mode,k) for k,v in checks.items() if not v)
                    if not first or first["world"]!=expected or first["theme"]!=preferred or (
                        first["solid"].lower(),first["mark"].lower())!=palettes[expected][preferred]:
                        issues.append((name,phase,"first-workbench"))
                    allowed=[WORLD,OLD,MODE,UI,"chatcoder.ui-prefs.saved-at","chatcoder.ui-prefs.typo-v2"]
                    next_prefs=page.evaluate("""keys=>Object.fromEntries(keys.filter(k=>localStorage.getItem(k)!==null)
                        .map(k=>[k,localStorage.getItem(k)]))""",allowed)
                    shot["storage"]={k:v for k,v in next_prefs.items() if k in (WORLD,OLD,MODE)}
                    shot["errors"]=errors
                    if errors or next_prefs.get(MODE)!=alternate:
                        issues.append((name,phase,"persistence"))
                    if name=="opaque":
                        if next_prefs.get(OLD)!=prefs[OLD]:
                            issues.append((name,phase,"unknown tone lost"))
                        if phase!="chosen" and WORLD in next_prefs:
                            issues.append((name,phase,"unknown tone replaced"))
                        if phase=="restart":
                            page.locator('.ap-world[data-world-id="forest"]').click()
                            page.locator('html[data-world="forest"]').wait_for()
                            next_prefs=page.evaluate("""keys=>Object.fromEntries(keys.filter(k=>localStorage.getItem(k)!==null)
                                .map(k=>[k,localStorage.getItem(k)]))""",allowed)
                            shot["chosenStorage"]={k:v for k,v in next_prefs.items() if k in (WORLD,OLD,MODE)}
                            if next_prefs.get(WORLD)!="forest" or next_prefs.get(OLD)!=prefs[OLD]:
                                issues.append((name,phase,"explicit choice"))
                        if phase=="chosen" and next_prefs.get(WORLD)!="forest":
                            issues.append((name,phase,"choice not saved"))
                    if name in ("old-graphite","mint") and (OLD in next_prefs or next_prefs.get(WORLD)!=expected):
                        issues.append((name,phase,"known legacy mapping"))
                    print(name,phase,first.get("world"),first.get("theme"),sample["button"],sample["slider"],
                          sample["depth"],shot["storage"],[x for x in issues if x[:2]==(name,phase)],flush=True)
                    (out/"restart.json").write_text(json.dumps(dict(report=report,issues=issues),ensure_ascii=False,
                                                               indent=2),encoding="utf8")
                finally:
                    b.close()
    assert not issues,issues


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--early",action="store_true")
    p.add_argument("--names",nargs="+",choices=list(cases))
    run(p.parse_args())
