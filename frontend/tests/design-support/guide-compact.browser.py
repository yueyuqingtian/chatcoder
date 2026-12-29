"""首次任务的真正可见性：只测从未滚动的起始状态，不能先 focus/scroll_into_view 再量。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
fixture = runpy.run_path(str(HERE / "onboarding.browser.py"))
api = fixture["api"]

MEASURE = """() => {
  const q=s=>document.querySelector(s);
  const hero=q('.wb-home .es-hero'), frame=hero.getBoundingClientRect();
  const ok=el=>{
    const r=el.getBoundingClientRect();
    const hit=el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    return {top:r.top,bottom:r.bottom,hit,height:r.height,
     visible:hit && r.top>=frame.top-1 && r.bottom<=frame.bottom+1
       && r.left>=frame.left && r.right<=frame.right+1 && r.height>=24,
     clipped:el.scrollWidth-el.clientWidth>1 || el.scrollHeight-el.clientHeight>1};
  };
  const steps=[...document.querySelectorAll('.wb-home .wb-steps button')];
  const current=steps.findIndex(e=>e.ariaCurrent==='step');
  return {
    current:current+1,steps:steps.map(ok),badge:!!q('.es-badge-wrap')?.offsetHeight,
    trigger:ok(q('.wb-caption button')), range:[frame.top,frame.bottom], scroll:hero.scrollTop,
    overflow:document.documentElement.scrollWidth-innerWidth, font:getComputedStyle(q('.print-step-copy strong')).fontSize,
    allLabels:steps.every(e=>e.ariaLabel && document.getElementById(e.getAttribute("aria-describedby"))?.innerText)
  };
}"""

def exercise(browser, args, rows, language, step):
    dist=args.dist.resolve()
    size=18
    tag=f"{language}-{step}"
    page=browser.new_page(viewport=dict(width=320,height=660),service_workers="block",
             color_scheme="dark" if language=="en" else "light",reduced_motion="reduce")
    errors=[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            errors.append([req.method,u.path])
            return r.abort()
        if u.path.startswith("/api/"):
            if u.path=="/api/models":return r.fulfill(json=[fixture["model"]] if step>1 else [])
            if u.path=="/api/providers":return r.fulfill(json=[fixture["provider"]] if step>1 else [])
            return r.fulfill(json=api(u.path,step==3))
        file=(dist/unquote(u.path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():return r.fulfill(path=file)
        return r.abort()
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.set_default_timeout(15000)
    page.on("pageerror",lambda e:errors.append(str(e)[:180]))
    prefs=json.dumps(dict(language=language,globalFontSize=size))
    page.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    page.goto("https://local.ui/index.html",timeout=90000)
    if args.css:page.add_style_tag(path=str(args.css))
    page.locator(".wb-home .es-composer textarea").first.wait_for()
    page.wait_for_function("document.fonts.status==='loaded' && document.querySelectorAll('.wb-home .wb-steps button').length===3")
    for width,height in [(320,660),(320,740),(390,710),(510,660),(640,660),(960,760),(1400,900)]:
        page.set_viewport_size(dict(width=width,height=height))
        page.wait_for_timeout(350)
        name=f"{tag}-{width}x{height}"
        row=rows[name]=page.evaluate(MEASURE)
        row["errors"]=errors[:]
        valid=row["current"]==step and row["trigger"]["visible"] and all(v["visible"] and not v["clipped"] for v in row["steps"])
        row["ok"]=(valid and row["overflow"]<=1 and row["allLabels"] and row["scroll"]==0
                   and (width<640 or row["badge"]) and row["font"]=="18px" and not errors)
        print(name,row["ok"],row["range"],[round(s["bottom"]) for s in row["steps"]],flush=True)
        if not row["ok"] or width==320:
            page.screenshot(path=str(args.out / (name+".png")))
        (args.out/"guide-compact.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
    page.close()

def main(args):
    assert (args.dist/"index.html").exists() and not (args.dist/"performance.html").exists()
    args.out.mkdir(exist_ok=True,parents=True)
    rows={}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for language in ("en","zh"):
            for step in (1,2,3):
                exercise(browser,args,rows,language,step)
        browser.close()
    failed=[name for name,row in rows.items() if not row["ok"]]
    assert not failed,failed

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--css",type=Path,help="仅在诊断时使用")
    main(parser.parse_args())
