"""主题 × 明暗实控件验证。只访问本地编译资源，合成档案、无系统级改动。"""
import json,re,runpy
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright

scripts=Path(__file__).resolve().parent
state=runpy.run_path(str(scripts/"state.browser.py"))
night=runpy.run_path(str(scripts/"night.browser.py"))
api,PROBE=state["api"],state["PROBE"]
worlds=["graphite","forest","campfire","breeze","tide","sakura"]
values="""()=>{
 const query=s=>document.querySelector(s);
 const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
 function color(value){
   if(!value.trim())return null;
   ctx.clearRect(0,0,1,1);ctx.fillStyle=value;ctx.fillRect(0,0,1,1);
   const rgb=ctx.getImageData(0,0,1,1).data;
   return '#'+Array.from(rgb).map(n=>n.toString(16).padStart(2,'0')).join('').replace(/^(.{6})ff$/,'$1');
 }
 function swatch(node,property){
   const e=query(node);return e?color(getComputedStyle(e).getPropertyValue(property)):null;
 }
 const paint=(q)=>swatch(q,'background-color');
 return {
   ink:swatch('.wb-shell','--wb-ink'),primary:swatch('html','--world-solid'),mark:swatch('html','--world-mark'),
   foreground:swatch('html','--text-1'),hint:swatch('html','--text-3'),panel:swatch('html','--bg-panel'),
   sidebar:swatch('html','--bg-sidebar'),react:swatch('html','--accent'),outline:swatch('html','--world-ring'),
   button:paint('.wb-appearance .n-button[aria-pressed=true]'),
   disabled:swatch('.wb-appearance button:disabled','color'),
   slider:paint('.wb-appearance .n-slider-rail__fill'),
   toggle:paint('.wb-appearance .n-switch[aria-checked=true] .n-switch__rail'),
   knob:paint('.wb-appearance .n-switch[aria-checked=true] .n-switch__button'),
   disabledOpacity:query('.wb-appearance button:disabled')&&getComputedStyle(query('.wb-appearance button:disabled')).opacity,
   rail:swatch('.wb-appearance .n-switch','--n-rail-color-active'),
   pageGlyph:swatch('.ui-page-symbol svg','color'),
   radio:swatch('.ap-world[aria-checked=true]','border-top-color'),
   archive:paint('.wb-archive .n-checkbox--checked .n-checkbox-box'),
   check:swatch('.wb-archive .n-checkbox','--n-color-checked'),
   nav:paint('.wb-settings .sb-nav-item.active'),content:paint('.app-center'),
   select:swatch('.n-base-select-option--selected','color'),
   selectBg:paint('.n-base-select-menu'),
   current:document.documentElement.dataset.world,theme:document.documentElement.dataset.theme
 };
}"""


def view(b,dist,scheme,forced=False):
    errors=[]
    page=b.new_page(viewport={"width":1440,"height":900},service_workers="block",reduced_motion="reduce",
                    color_scheme=scheme,forced_colors="active" if forced else "none")
    def intercept(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append((u.path,req.request.method))
            return req.abort()
        if u.path.startswith("/api/"):
            payload=api(u.path,False)
            if u.path=="/api/projects" and "include_archived=true" in u.query:
                payload=[dict(id=88,name="书页笔记",path="D:/sample/notebook",archived=True)]
            elif u.path=="/api/sessions" and "include_archived=true" in u.query:
                payload=[dict(id=97,title="试读反馈",status="archived",project_id=88)]
            return req.fulfill(json=payload)
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),intercept)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws: None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.set_default_timeout(9000)
    page.goto("http://local.ui/index.html",timeout=90000)
    page.locator(".wb-home .wb-steps button[aria-current]").first.click()
    nav=page.locator(".wb-settings")
    nav.locator('[data-page="appearance"]').click()
    root=page.locator(".wb-appearance")
    root.wait_for()
    assert page.evaluate("document.documentElement.dataset.world")=="graphite"
    return page,nav,root,errors


def measure(page,nav,root,out,world,scheme,baseline):
    key=scheme+"-"+world
    nav.locator('[data-page="appearance"]').click()
    pick=root.locator('[data-world-id="'+world+'"]')
    pick.click()
    page.wait_for_function("w=>document.documentElement.dataset.world===w",arg=world)
    wrap=root.get_by_role("switch",name="代码块自动换行")
    if wrap.get_attribute("aria-checked")!="true":wrap.click()
    pick.scroll_into_view_if_needed()
    button=root.locator(".n-button[aria-pressed=true]").first
    button.scroll_into_view_if_needed()
    page.mouse.move(15,12)
    page.evaluate("document.activeElement?.blur()")
    page.wait_for_timeout(290)
    data=page.evaluate(values)
    assert data["theme"]==scheme and data["current"]==world and pick.get_attribute("aria-checked")=="true"
    page.screenshot(path=str(out/(key+".png")))
    samples={}
    samples["rest"]=button.evaluate(PROBE)
    button.hover()
    page.wait_for_timeout(180)
    samples["hover"]=button.evaluate(PROBE)
    page.mouse.down()
    page.wait_for_timeout(140)
    samples["down"]=button.evaluate(PROBE)
    page.mouse.up()
    page.mouse.move(14,11)
    page.keyboard.press("Tab")
    button.focus()
    samples["focus"]=button.evaluate(PROBE)
    data["states"]=samples
    assert samples["focus"]["focus"] and samples["focus"]["hit"]
    assert all(s["geometry"]==samples["rest"]["geometry"] for s in samples.values())
    slider=root.get_by_role("slider",name="主题色深度")
    slider.focus()
    data["sliderRing"]=root.locator(".n-slider").first.evaluate("e=>getComputedStyle(e).outline")
    root.locator(".n-select").first.click()
    page.locator(".n-base-select-menu").first.wait_for()
    page.wait_for_timeout(170)
    select=page.evaluate(values)
    data.update(select=select["select"],selectBg=select["selectBg"])
    page.keyboard.press("Escape")
    nav.locator('[data-page="archive"]').click()
    check=page.locator(".wb-archive .n-checkbox").first
    check.wait_for()
    check.click()
    page.wait_for_timeout(200)
    checked=page.evaluate(values)
    data.update(archive=checked["archive"],check=checked["check"])
    if world=="graphite":page.screenshot(path=str(out/(key+"-checkbox.png")))
    print(key,[data[k] for k in ("button","slider","toggle","archive","select","ink","react")],
          [s["contrast"] for s in samples.values()],flush=True)
    return data


def contrast(a,b):
    def luminance(value):
        rgb=[int(value[i:i+2],16)/255 for i in (1,3,5)]
        return sum((v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4)*w for v,w in zip(rgb,[.2126,.7152,.0722]))
    lo,hi=sorted([luminance(a),luminance(b)])
    return round((hi+.05)/(lo+.05),2)


def run(dist,out,baseline):
    out.mkdir(exist_ok=True,parents=True)
    data={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for scheme in ["dark","light"]:
            page,nav,root,errors=view(b,dist,scheme)
            for world in worlds:
                data[scheme+"-"+world]=measure(page,nav,root,out,world,scheme,baseline)
                (out/"matrix.json").write_text(json.dumps(data,indent=2,ensure_ascii=False),encoding="utf8")
            assert not errors,errors
            page.close()
        b.close()
    if not baseline:
        for k,v in data.items():
            assert v["button"]==v["primary"] and v["slider"]==v["rail"]==v["mark"],(k,v)
            assert v["toggle"]==v["archive"]==v["mark"],(k,v)
            assert min(s["contrast"] for s in v["states"].values())>=4.5,(k,v)
            assert "solid" in v["sliderRing"] and v["select"] and v["selectBg"],(k,v)
            assert "solid" in v["states"]["focus"]["outline"] and v["select"]==v["primary"],(k,v)
            assert contrast(v["knob"],v["toggle"])>=3 and contrast(v["select"],v["selectBg"])>=4.5,(k,v)
            assert contrast(v["ink"],v["panel"])>=4.5 and contrast(v["foreground"],v["panel"])>=4.5,(k,v)
        assert len(set(v["primary"] for v in data.values()))==12


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--baseline",action="store_true")
    a=p.parse_args()
    run(a.dist.resolve(),a.out.resolve(),a.baseline)
