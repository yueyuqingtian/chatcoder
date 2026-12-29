"""plan-20261216-letterpress：仅隔离项目数据，验证长路径、无鼠标操作和 IME。"""
from argparse import ArgumentParser
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]


def run(dist, out):
    assert (dist/"index.html").is_file()
    out.mkdir(parents=True,exist_ok=True)
    names = ["资料_"+"WorktreePreviewExample"*6+"_报告.tsx"] + ["测试项目 "+str(i) for i in range(1,21)]
    projects = [dict(id=i+1, name=name, path="D:/samples/" + name, archived=False) for i,name in enumerate(names)]
    errors=[]

    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui":
            return req.abort()
        if u.path.startswith("/api/"):
            return req.fulfill(json=projects if u.path == "/api/projects" else api(u.path, False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        page=b.new_page(viewport={"width":640,"height":660},service_workers="block", reduced_motion="reduce")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:200]))
        page.set_default_timeout(6500)
        page.goto("http://local.ui/index.html",timeout=90000)
        trigger=page.locator(".es-ws-trigger")
        trigger.wait_for(timeout=30000)
        for w in (640,718,960,1440):
            page.set_viewport_size({"width":w,"height":660 if w==640 else 810})
            page.wait_for_timeout(420)
            trigger.focus()
            page.keyboard.press("Enter")
            pop=page.locator(".es-ws-anchor .cc-ws-pop")
            field=pop.get_by_role("combobox")
            field.wait_for()
            page.wait_for_function("() => document.activeElement.matches('.cc-ws-pop input')")
            assert pop.get_by_role("option").count()==len(names)
            field.fill("资料")
            page.wait_for_function("() => document.querySelectorAll('.cc-ws-pop [role=option]').length===1")
            field.evaluate("""e=>e.dispatchEvent(new KeyboardEvent("keydown",{
                bubbles:true,cancelable:true,key:"Enter",isComposing:true,keyCode:229}))""")
            assert pop.is_visible(), "输入法组词期间触发了选择"
            assert pop.locator(".pop-item-title").first.inner_text()==names[0]
            assert pop.locator(".pop-item-desc").first.inner_text()==projects[0]["path"]
            assert pop.evaluate("""p=>[...p.querySelectorAll('.pop-item-title,.pop-item-desc')].every(
                e=>e.scrollWidth <= e.clientWidth + 1 && e.scrollHeight<=e.clientHeight + 1)""")
            frame=pop.bounding_box()
            print("窗口",w,"弹层",frame,flush=True)
            page.screenshot(path=str(out/f"project-{w}.png"))
            assert frame and frame["x"]>=-1 and frame["x"]+frame["width"]<=w+1
            assert frame["y"]>=-1 and frame["y"]+frame["height"]<=page.viewport_size["height"]+1
            field.fill("")
            for _ in range(len(names)-1):
                page.keyboard.press("ArrowDown")
            page.wait_for_function("""() => {
              const field=document.activeElement;
              const target=document.getElementById(field.getAttribute('aria-activedescendant'));
              if(!target||target!==target.parentElement.lastElementChild)return false;
              const outer=target.parentElement.getBoundingClientRect(),b=target.getBoundingClientRect();
              return b.top>=outer.top-1 && b.bottom<=outer.bottom+1;
            }""")
            page.keyboard.press("Escape")
            pop.wait_for(state="hidden")
            assert trigger.evaluate("e=>document.activeElement===e")
        assert not errors, errors
        b.close()
        print("项目键盘、长路径、输入法、焦点回退通过")

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    run(a.dist.resolve(),a.out.resolve())
