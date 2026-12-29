"""明暗 × 世界：实点深度轨道、恢复默认、键盘与高对比、保存/重启。"""
from pathlib import Path
import runpy,json
from argparse import ArgumentParser
from playwright.sync_api import sync_playwright

w=runpy.run_path(str(Path(__file__).with_name("worlds.browser.py")))
values=w["values"]
prefs="""()=>{
 const el=document.documentElement;
 const css=getComputedStyle(el);
 return {
   mode:el.dataset.theme,world:el.dataset.world,chosen:localStorage.getItem('chatcoder.world'),
   saved:localStorage.getItem('chatcoder.theme'),depth:css.getPropertyValue('--theme-depth').trim(),
   side:css.getPropertyValue('--sidebar-depth').trim(),
   button:getComputedStyle(document.querySelector('.n-switch--active .n-switch__button')).backgroundColor
 };
}"""


def depth(page,root,name,label):
    area=root.locator(".ap-range[data-pref="+name+"]")
    slider=area.get_by_role("slider",name=label)
    reset=area.get_by_role("button",name="重置"+label)
    rail=area.locator(".n-slider-rail")
    assert reset.is_disabled()
    slider.press("ArrowRight")
    assert reset.is_enabled()
    rail.scroll_into_view_if_needed()
    box=rail.bounding_box()
    assert box and box["width"]>60
    rows=[]
    for fraction in (.05,.95):
        page.mouse.click(box["x"]+box["width"]*fraction,box["y"]+box["height"]/2)
        page.wait_for_timeout(90)
        data=page.evaluate(values)
        rows.append(dict(page.evaluate(prefs),**{k:data[k] for k in ("react","sidebar","mark","panel","foreground")}))
    reset.click()
    assert reset.is_disabled()
    assert rows[0]["mark"]==rows[1]["mark"] and rows[0]["panel"]==rows[1]["panel"]
    if name=="themeDepth":
        assert rows[0]["depth"]!=rows[1]["depth"] and rows[0]["react"]!=rows[1]["react"],rows
        assert rows[0]["sidebar"]==rows[1]["sidebar"] and rows[0]["side"]==rows[1]["side"]
    else:
        assert rows[0]["side"]!=rows[1]["side"] and rows[0]["sidebar"]!=rows[1]["sidebar"],rows
        assert rows[0]["react"]==rows[1]["react"] and rows[0]["depth"]==rows[1]["depth"]
    after=page.evaluate(prefs)
    assert after["side"]=="18%" and after["depth"]=="65%",after
    return rows


def run(dist,out):
    out.mkdir(parents=True,exist_ok=True)
    result={}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page,nav,root,errors=w["view"](browser,dist,"light")
        wrap=root.get_by_role("switch",name="代码块自动换行")
        if wrap.get_attribute("aria-checked")!="true":wrap.click()
        for scheme,button in [("dark","深色"),("light","浅色")]:
            root.get_by_role("button",name=button,exact=True).click()
            page.wait_for_function("v=>document.documentElement.dataset.theme===v",arg=scheme)
            for world in w["worlds"]:
                root.locator('[data-world-id="'+world+'"]').click()
                page.wait_for_function("v=>document.documentElement.dataset.world===v",arg=world)
                data=page.evaluate(prefs)
                assert data["chosen"]==world and data["mode"]==data["saved"]==scheme,data
                a=depth(page,root,"themeDepth","主题色深度")
                b=depth(page,root,"sidebarDepth","左侧面板背景深度")
                print(scheme,world,a[0]["react"],a[1]["react"],b[0]["sidebar"],b[1]["sidebar"],data["button"],flush=True)
                result[scheme+"-"+world]=dict(base=data,depth=a,side=b)
                (out/"depth.json").write_text(json.dumps(result,indent=2),encoding="utf8")
            page.emulate_media(forced_colors="active")
            page.set_viewport_size({"width":640,"height":660})
            choice=root.locator(".ap-choice [aria-pressed=true]").first
            choice.scroll_into_view_if_needed()
            page.keyboard.press("Tab")
            choice.focus()
            assert choice.evaluate("e=>e.matches(':focus-visible')&&getComputedStyle(e).textDecorationLine.includes('underline')")
            wrap.focus()
            assert wrap.evaluate("e=>getComputedStyle(e).outlineStyle=='solid'"),"no visible switch ring"
            page.screenshot(path=str(out/(scheme+"-contrast.png")))
            page.emulate_media(forced_colors="none")
            page.set_viewport_size({"width":1440,"height":900})
        page.reload(timeout=90000)
        page.wait_for_function("()=>document.documentElement.dataset.world==='sakura' && document.documentElement.dataset.theme==='light'")
        assert not errors,errors
        browser.close()
        print("restart=sakura/light; 12 depth pairs; 2 high contrast; no write requests",flush=True)


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    run(a.dist.resolve(),a.out.resolve())
