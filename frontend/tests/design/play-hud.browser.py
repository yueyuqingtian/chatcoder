"""plan-20261216-letterpress：乐园在第一次点击前检查提示和计分牌，不接入游戏服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright

stock=runpy.run_path(str(Path(__file__).resolve().parents[1]/"playground.browser.py"))
probe="""e=>{
 const card=e.getBoundingClientRect(), rect=q=>e.querySelector(q).getBoundingClientRect();
 const left=rect(".pg-hud-tl"), right=rect(".pg-hud-tr"), hint=rect(".pg-hint");
 const content=e.querySelector(".pg-hint"), over=document.elementFromPoint(hint.x+hint.width/2,hint.y+hint.height/2);
 return {hint:content.innerText,panelWidth:card.width,distance:right.x-left.right,
    within:[left,right,hint].every(r=>r.x>=card.x&&r.right<=card.right&&r.y>=card.y&&r.bottom<=card.bottom),
    inViewport:hint.bottom<=innerHeight&&hint.x>=0&&hint.right<=innerWidth,
    cropped:content.scrollWidth>content.clientWidth+1||content.scrollHeight>content.clientHeight+1,
    canPlay:over?.matches(".pg-canvas"),opacity:getComputedStyle(content).opacity};
}"""

def play(browser,dist,out,world,dark):
    errors,rows=[],{}
    page=browser.new_page(viewport={"width":1380,"height":886},service_workers="block",
        color_scheme="dark" if dark else "light",reduced_motion="reduce" if dark else "no-preference")
    def route(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append(u.path)
            return req.abort()
        if u.path.startswith("/api/"):return req.fulfill(json=stock["api"](u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:150]))
    page.set_default_timeout(26000)
    page.add_init_script("("+stock["instrument"]+")();localStorage.setItem('chatcoder.world','"+world+"');"+
        "localStorage.setItem('chatcoder.playground.best."+world+"','12345');"+
        ("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}));" if dark else ""))
    page.goto("http://local.ui/index.html",timeout=90000)
    page.get_by_role("button",name="连接模型",exact=True).click()
    page.locator('.wb-settings [data-page="playground"]').click()
    shell=page.locator('.pg-card[data-renderer="vue"][data-scene="'+world+'"]')
    shell.wait_for()
    if shell.get_attribute("data-status")=="idle":
        gate=shell.locator(".pg-start")
        assert shell.locator("canvas").count()==0
        for w,h in ((1380,886),(860,730),(718,710),(640,660)):
            page.set_viewport_size({"width":w,"height":h})
            gate.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
            page.wait_for_timeout(240)
            for name in ("高清开始","轻量开始"):
                button=gate.get_by_role("button",name=name)
                page.keyboard.press("Tab")
                button.focus()
                assert button.evaluate("""e=>{
                   const r=e.getBoundingClientRect();
                   return e.matches(':focus-visible') && e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
                     && e.clientWidth+1>=e.scrollWidth;
                }"""),(world,w,name)
            assert not gate.evaluate("e=>e.scrollWidth>e.clientWidth+1")
            page.screenshot(path=str(out/(world+"-"+str(w)+"-gate.png")))
        assert shell.locator("canvas").count()==0
        page.set_viewport_size({"width":1380,"height":886})
        gate.get_by_role("button",name="轻量开始").press("Enter")
    card=page.locator('.pg-card[data-renderer="vue"][data-scene="'+world+'"][data-status="ready"]')
    card.wait_for()
    assert card.locator(".pg-best b").inner_text()=="12345"
    page.wait_for_function("draws>0")
    for w,h in [(1380,886),(860,730),(718,710),(640,660)]:
        page.set_viewport_size({"width":w,"height":h})
        card.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
        page.wait_for_timeout(560)
        rows[str(w)]=card.evaluate(probe)
        page.screenshot(path=str(out/(world+"-"+str(w)+".png")))
    card.locator("canvas").click(position={"x":80,"y":90})
    assert card.locator(".pg-hint").get_attribute("data-show") is None
    page.close()
    assert not errors,errors
    return rows

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--dark",action="store_true")
    a=p.parse_args()
    a.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        records={k:play(b,a.dist.resolve(),a.out,k,a.dark) for k in ("campfire","tide")}
        b.close()
    (a.out/"hud.json").write_text(json.dumps(records,ensure_ascii=False,indent=2),encoding="utf8")
    issues=[(w,s,r) for w,views in records.items() for s,r in views.items() if
            r["distance"]<3 or r["cropped"] or not r["within"] or not r["inViewport"] or
            not r.get("canPlay") or float(r["opacity"])<.9 or not r["hint"]]
    assert not issues,issues[:3]
    print(sum(map(len,records.values())),"HUD checks")
