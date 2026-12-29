"""首页徽章：只使用普通构建、真实焦点路径和离线合成服务。"""
import json
import re
import runpy
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright

TESTS=Path(__file__).resolve().parents[1]
api=runpy.run_path(str(TESTS/"workbench.browser.py"))["api"]
CHECK="""el=>{
  const dots=Array.from(el.querySelectorAll('.es-dot'));
  const active=dots.findIndex(b=>b.getAttribute('aria-current')==='true');
  const children=[...document.querySelectorAll('.es-note-sway')];
  const note=document.querySelector('.es-note');
  const size=el.getBoundingClientRect();
  const pos=[size.x,size.y,size.width,size.height].map(Math.round);
  return {active,stops:dots.filter(d=>d.tabIndex===0).length,
    focus:dots.indexOf(document.activeElement),label:el.querySelector('.es-badge').ariaLabel,
    chip:dots[active]?.ariaLabel, content:children[active]?.innerText, pos,
    note:note?.getAttribute('data-open'),phase:el.dataset.phase,
    plugin:!!el.querySelector('[data-plugin="badge-options"]'),overflow:document.documentElement.scrollWidth-innerWidth,
    ink:[getComputedStyle(el).getPropertyValue('--nx'),getComputedStyle(el).getPropertyValue('--ny')].map(Number),
    anim:el.getAnimations({subtree:true}).filter(a=>a instanceof CSSAnimation && a.playState==='running').length,
    current:dots.filter(b=>b.getAttribute('aria-current')==='true').length}
}"""


def case(b,dist,out,name,w,h,en,legacy,base):
    page=b.new_page(viewport={"width":w,"height":h},service_workers="block",color_scheme="dark" if en else "light")
    page.set_default_timeout(6500)
    errors=[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            errors.append([u.path,r.request.method])
            return r.abort()
        if u.path.startswith("/api/"):
            return r.fulfill(json=api(u.path,False))
        f=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not f.is_relative_to(dist) or not f.is_file():
            return r.abort()
        return r.fulfill(path=f)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:180]))
    if en:
        page.add_init_script("""localStorage.setItem('chatcoder.ui-prefs',
            JSON.stringify({globalFontSize:18,language:'en'}));localStorage.setItem('chatcoder.world','forest');""")
    page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    holder=page.locator(".es-badge-wrap").first
    hero=holder.locator(".es-badge")
    hero.wait_for(timeout=30000)
    editor=page.locator(".es-composer textarea").first
    editor.fill("保留我的草稿")
    page.wait_for_timeout(430)
    snaps={}
    def shot(label):
        v=snaps[label]=holder.evaluate(CHECK)
        assert v["current"]==1 and v["overflow"]<=1,(name,label,v)
        return v
    old=shot("initial")
    hero.focus()
    for key in ("ArrowRight","ArrowRight","ArrowRight","ArrowLeft"):
        page.keyboard.press(key)
    page.wait_for_timeout(740)
    new=shot("arrows")
    page.keyboard.press("Tab")
    inspect=shot("dot")
    page.screenshot(path=str(out/(name+"-dot.png")))
    page.keyboard.press("Tab")
    escaped=page.evaluate("!document.activeElement?.closest('.es-badge-wrap')")
    print(name,"tab stops",old["stops"],"arrows",old["active"],new["active"],"focused",inspect["focus"],
          "left",escaped,"locale",old["chip"],flush=True)
    if not base:
        assert old["stops"]==1 and new["active"]==(old["active"]+2)%8
        assert inspect["focus"]==new["active"] and escaped
        assert new["pos"]==old["pos"] and old["plugin"]!=legacy
        if en:
            assert "Badge" in old["chip"] and "Try" in new["content"] and "Dada" in old["label"]
            assert new["note"]==inspect["note"]=="true",new
        page.keyboard.press("Shift+Tab")
        for key,index in [("Home",0),("ArrowLeft",7),("ArrowRight",0),("End",7)]:
            page.keyboard.press(key)
            item=shot(key)
            assert item["focus"]==item["active"]==index and item["stops"]==1,item
        page.keyboard.press("Escape")
        page.wait_for_timeout(290)
        assert shot("dismiss")["note"]=="false"
        hero.hover(position={"x":18,"y":21})
        page.wait_for_timeout(380)
        assert any(abs(x)>.04 for x in shot("tilt")["ink"])
        page.evaluate("document.documentElement.dataset.motion='reduced'")
        page.wait_for_timeout(150)
        reduced=shot("reduced")
        assert not any(reduced["ink"]) and reduced["phase"]=="idle" and reduced["anim"]==0,reduced
        hero.click()
        assert shot("instant")["active"]==0
        page.evaluate("document.documentElement.dataset.motion='full'")
        page.emulate_media(reduced_motion="reduce")
        page.wait_for_timeout(160)
        hero.click()
        item=shot("system")
        assert item["phase"]=="idle" and item["active"]==1 and not any(item["ink"]),item
        assert item["anim"]==0,item
        dots=holder.locator(".es-dot")
        dots.nth(5).click()
        assert shot("click")["active"]==5
        assert editor.input_value()=="保留我的草稿"
        page.screenshot(path=str(out/(name+"-quiet.png")))
    page.close()
    assert not errors,errors
    return {"states":snaps,"tabLeaves":escaped,"errors":errors}


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--baseline",action="store_true")
    a=p.parse_args()
    source,target=a.dist.resolve(),a.out.resolve()
    assert (source/"index.html").is_file() and not (source/"performance.html").exists()
    target.mkdir(parents=True,exist_ok=True)
    results={}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for spec in [("standard",1440,900,False,False),("narrow",640,660,False,False),
                     ("english",1420,1350,True,False),("legacy",1360,900,False,True)]:
            results[spec[0]]=case(browser,source,target,*spec,a.baseline)
            (target/"badge.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()
