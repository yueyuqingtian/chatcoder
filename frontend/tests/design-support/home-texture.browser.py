"""plan-20261216-qa-onboarding：只看普通包首页真实鼠标收到的局部绘制、偏好和清理。
仅在隔离的 Chromium 页面内统计绘制命令和像素差；无真实模型、工作区、桌面或用户数据。
"""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]
TRACE = """() => {
    window.qaDraw = [];
    const proto = CanvasRenderingContext2D.prototype;
    for (const op of ["clearRect","stroke","fill"]) {
      const before = proto[op];
      proto[op] = function(...args) {
        if (this.canvas.closest('.workspace-empty')) {
          if (op === "clearRect") qaDraw.push({w:args[2],h:args[3],shapes:0});
          else if (qaDraw.length) qaDraw.at(-1).shapes++;
        }
        return before.apply(this,args);
      };
    }
    window.qaPixels = canvas => {
      const ctx = canvas.getContext("2d");
      const now = ctx.getImageData(0,0,canvas.width,canvas.height).data;
      const first = window.qaInitial || (window.qaInitial=now);
      let changed=0, sum=0, ink=0, max=0;
      for (let i=3;i<now.length;i+=4) {
        const delta=Math.abs(now[i]-first[i]);
        if (delta>0) { changed++; sum+=delta; max=Math.max(max,delta); }
        if (now[i]) ink++;
      }
      return {changed,sum,ink,max};
    };
}"""
INFO = """c => {
    const r=c.getBoundingClientRect();
    return {x:r.left,y:r.top,w:r.width,h:r.height,dpr:devicePixelRatio,px:c.width,py:c.height,
      inert:c.getAttribute("aria-hidden"), plugin:c.dataset.plugin || null,
      pointer:getComputedStyle(c).pointerEvents, world:document.documentElement.dataset.world,
      mode:document.documentElement.dataset.motion, n:qaDraw.length};
}"""


def exercise(browser, dist, out, world, scale, dark, legacy, baseline):
    page = browser.new_page(viewport={"width":1440,"height":864},device_scale_factor=scale,
                            color_scheme="dark" if dark else "light",service_workers="block")
    errors=[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            errors.append([r.request.method,u.path])
            return r.abort()
        if u.path.startswith("/api/"):
            return r.fulfill(json=api(u.path,True))
        path=(dist/unquote(u.path.lstrip("/"))).resolve()
        if path.is_relative_to(dist) and path.is_file():
            return r.fulfill(path=path)
        return r.abort()
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.on("pageerror",lambda err:errors.append(str(err)[:220]))
    page.add_init_script("("+TRACE+")(); localStorage.setItem('chatcoder.world',"+json.dumps(world)+");")
    page.set_default_timeout(8000)
    page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    canvas=page.locator(".workspace-empty canvas[aria-hidden=true]").first
    canvas.wait_for(timeout=30000)
    page.wait_for_function("()=>qaDraw.some(d=>d.shapes>0)")
    page.wait_for_timeout(380)
    first=canvas.evaluate(INFO)
    name=world+("-old" if legacy else "")
    assert first["world"]==world and first["pointer"]=="none",first
    assert first["inert"]=="true",first
    if not baseline:
        assert first["plugin"]==(None if legacy else "home-texture"),first
    shape = page.evaluate("qaDraw.at(-1)")
    base = canvas.evaluate("c=>qaPixels(c)")
    assert base["ink"] and shape["shapes"],(name,base,shape)
    def point(x,y):
        page.mouse.move(first["x"]+x*first["w"],first["y"]+y*first["h"])
        page.wait_for_timeout(115)
    def reset():
        page.mouse.move(18,21)
        page.wait_for_timeout(140)
    def frames():
        return page.evaluate("qaDraw.splice(0)")
    frames()
    point(.54,.54)
    hot=canvas.evaluate("c=>qaPixels(c)")
    local=frames()
    page.wait_for_timeout(180)
    assert not frames(), "指针停住后不应继续重绘"
    point(.09,.13)
    point(.87,.77)
    reset()
    after=canvas.evaluate("c=>qaPixels(c)")
    restored=frames()
    result=dict(view=first,static=shape,hover=local,initial=base,hot=hot,reset=after,restoreDraw=restored)
    print(name,"initial",shape,"hover",local,"changed",hot["changed"],"reset",after,flush=True)
    if not baseline:
        assert hot["changed"]>1 and len(local)==1,(name,result)
        assert local[0]["w"]*local[0]["h"]<first["w"]*first["h"]*.42,(name,result)
        assert local[0]["shapes"]<shape["shapes"]*.6,(name,result)
        # 裁剪边界至多允许极少量抗锯齿差异，不可残留高亮。
        result["restored"]=after["max"]<=2 and after["sum"]<=100
    if world=="graphite":
        for mode,system in [("off",False),("reduced",False),("full",True)]:
            page.evaluate("m=>document.documentElement.dataset.motion=m",mode)
            page.emulate_media(reduced_motion="reduce" if system else "no-preference")
            page.wait_for_timeout(120)
            frames()
            point(.41,.6)
            reset()
            draws=frames()
            result[mode]=len(draws)
            if not baseline:
                assert not draws,(name,mode,draws)
        page.emulate_media(reduced_motion="no-preference")
        page.wait_for_timeout(150)
        point(.35,.31)
        result["resumed"]=len(frames())
        if not baseline:
            assert result["resumed"]>0
        page.emulate_media(reduced_motion="reduce")
        page.wait_for_timeout(150)
        if not baseline:
            page.wait_for_function("()=>qaDraw.length>0",timeout=1500)
            state=canvas.evaluate("c=>qaPixels(c)")
            result["motionReset"]=state
            print("偏好切换",name,state,frames(),canvas.evaluate(INFO),flush=True)
            result["restored"] &= state["max"]<=2 and state["sum"]<=100
        reset()
        frames()
        for width,height in [(940,710),(640,660),(1200,780)]:
            page.set_viewport_size({"width":width,"height":height})
            page.wait_for_timeout(500)
            geom=canvas.evaluate(INFO)
            assert abs(geom["px"]-geom["w"]*scale)<=1 and abs(geom["py"]-geom["h"]*scale)<=1,geom
        result["resize"]=geom
    page.screenshot(path=str(out/(name+".png")))
    assert not errors,(name,errors)
    page.close()
    return result


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--baseline",action="store_true")
    args=p.parse_args()
    dist,out=args.dist.resolve(),args.out.resolve()
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    out.mkdir(parents=True,exist_ok=True)
    report=dict(index=sha256((dist/"index.html").read_bytes()).hexdigest(),baseline=args.baseline,results={})
    scenarios=[("graphite",1.25,False,False),("graphite",1.25,False,True)]
    if not args.baseline:
        scenarios += [("forest",1,True,False),("campfire",1.5,False,False),("breeze",1.25,True,False),
                      ("tide",2,False,False),("sakura",1,True,False)]
    with sync_playwright() as pw:
        engine=pw.chromium.launch(headless=True)
        for world,scale,dark,old in scenarios:
            row=exercise(engine,dist,out,world,scale,dark,old,args.baseline)
            report["results"][world+("-old" if old else "")]=row
            (out/"texture.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        engine.close()
    if not args.baseline:
        failures={k:(v["reset"],v.get("motionReset")) for k,v in report["results"].items() if not v["restored"]}
        assert not failures,failures
