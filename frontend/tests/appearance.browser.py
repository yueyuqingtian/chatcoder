"""外观设置真实 UI：只走假网络和本次 Chromium 的内存配置。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist, out, native=False):
    out.mkdir(exist_ok=True, parents=True)
    saved = {
        "tool_card_default_form":"capsule",
        "tool_card_section_defaults":{"git":True,"bgtask":False,"plan":False,"process":True,"workflow":True,"subagent":True},
    }
    errors, held, writes = [], [], []
    delay = fail = False

    def route(req):
        nonlocal fail
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            errors.append("blocked external origin")
            return req.abort()
        if url.path == "/api/settings/global":
            if req.request.method == "PUT":
                body = req.request.post_data_json
                writes.append(body)
                if fail:
                    fail = False
                    return req.fulfill(status=422,json={"detail":"合成失败"})
                saved.update(body)
            elif delay and req.request.method == "GET":
                held.append(req)
                return
            return req.fulfill(json=saved)
        if url.path.startswith("/api/"):
            if req.request.method != "GET":
                errors.append(f"unexpected {req.request.method} {url.path}")
                return req.abort()
            return req.fulfill(json=api(url.path, False))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width":1400,"height":900}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:240]))
        page.set_default_timeout(7000)
        page.goto("http://local.ui/index.html", wait_until="load", timeout=90000)
        if native:
            page.locator(".wb-shell[data-native-shell=vue]").wait_for()
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        else:
            page.get_by_role("button", name="连接模型",exact=True).click()
        nav = page.locator(".wb-settings")
        nav.locator('button[data-page="appearance"]').wait_for()
        page.wait_for_timeout(600)
        delay = True
        nav.locator('button[data-page="appearance"]').click()
        view = page.locator(".wb-appearance")
        view.wait_for()
        page.wait_for_timeout(450)
        assert held, "未拦截工具卡首读"
        assert view.get_by_role("radio").count() == 6
        assert view.locator(".ap-mascot svg").count() == 6
        page.screenshot(path=str(out/"appearance-light.png"))
        view.get_by_role("button",name="深色",exact=True).click()
        view.get_by_role("radio",name="潮汐").click()
        view.get_by_role("radio",name="潮汐").press("ArrowRight")
        page.wait_for_function("document.documentElement.dataset.world==='sakura'")
        assert page.evaluate("document.activeElement.dataset.worldId") == "sakura"
        assert view.get_by_role("radio",name="樱时").get_attribute("aria-checked") == "true"
        assert page.evaluate("document.documentElement.dataset.theme") == "dark"
        view.get_by_role("switch",name="毛玻璃效果").click()
        view.get_by_role("button",name="深邃",exact=True).click()
        assert page.evaluate("document.documentElement.dataset.glassStrength") == "2"
        page.wait_for_timeout(425)
        page.screenshot(path=str(out/"appearance-dark.png"))
        accent=view.get_by_role("button",name="深色",exact=True).evaluate("el=>getComputedStyle(el).getPropertyValue('--n-color').trim().toLowerCase()")
        assert accent=="#f49cbe",accent
        slider = view.get_by_role("slider",name="全局字号")
        slider.press("ArrowRight")
        page.wait_for_function("document.documentElement.style.getPropertyValue('--ui-font-size')==='14.01px'")
        view.get_by_role("button",name="重置全局字号").click()
        page.wait_for_function("document.documentElement.style.getPropertyValue('--ui-font-size')==='14px'")
        view.get_by_role("switch",name="代码块自动换行").click()
        assert page.evaluate("document.documentElement.dataset.codeWrap") == "on"
        view.locator(".n-select").click()
        page.get_by_text("思源黑体（内置）",exact=True).last.click()
        page.wait_for_function("document.documentElement.style.getPropertyValue('--font-sans').includes('Source Han')")
        view.get_by_role("button",name="展开",exact=True).click()
        view.get_by_role("switch",name="Git 工具栏默认展开").click()
        assert not writes
        delay = False
        for request in held:
            request.fulfill(json=saved)
        page.wait_for_timeout(500)
        assert len(writes) == 1 and saved["tool_card_default_form"] == "expanded", writes
        assert saved["tool_card_section_defaults"] == {
            "git":False,"plan":False,"bgtask":False,"subagent":True,"workflow":True,"process":True
        }, saved
        fail = True
        view.get_by_role("switch",name="后台任务栏默认展开").click()
        view.get_by_role("button",name="重试",exact=True).wait_for()
        assert len(writes) == 2
        view.get_by_role("button",name="重试",exact=True).click()
        view.get_by_role("button",name="重试",exact=True).wait_for(state="detached")
        page.wait_for_timeout(300)
        assert len(writes) == 3 and saved["tool_card_section_defaults"]["bgtask"], writes
        nav.locator('button[data-page="diagnostics"]').click()
        view.wait_for(state="detached")
        nav.locator('button[data-page="appearance"]').click()
        view.wait_for()
        assert view.get_by_role("radio",name="樱时").get_attribute("aria-checked") == "true"
        assert view.get_by_role("button",name="展开",exact=True).get_attribute("aria-pressed") == "true"
        checks = []
        for width in (320,390,640,718,850,1100,1440,1920):
            page.set_viewport_size({"width":width,"height":800})
            page.wait_for_timeout(380)
            delta = view.evaluate("el=>[document.documentElement.scrollWidth-innerWidth,el.scrollWidth-el.clientWidth]")
            checks.append([width,*delta])
            assert max(delta)<=1, checks
            assert view.evaluate("el=>getComputedStyle(el).fontFamily.includes('Source Han')")
            assert view.evaluate("el=>getComputedStyle(el).getPropertyValue('--content-max-w').trim()==='860px'")
            if width == 640:
                page.screenshot(path=str(out/"appearance-compact.png"))
        browser.close()
    result = {"errors":errors,"worlds":6,"sizes":checks,"writes":writes,"lateRead":True,"manualRetry":True,
              "sliderStep":0.01,"reset":True,"visibleAgain":True,"accent":accent}
    if native:result["native"]=True
    (out/"appearance.json").write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
    print(result)
    assert not errors


if __name__ == "__main__":
    args=ArgumentParser()
    args.add_argument("dist",type=Path)
    args.add_argument("out",type=Path)
    args.add_argument("--native",action="store_true")
    opts=args.parse_args()
    run(opts.dist.resolve(),opts.out.resolve(),opts.native)
