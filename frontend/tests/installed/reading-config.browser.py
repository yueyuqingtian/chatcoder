"""独立测试包，不是普通入口。只用本地自编模块与实际 Node 计数宿主；IPC 为内存。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy
import subprocess

from playwright.sync_api import expect, sync_playwright

here = Path(__file__).resolve().parent
runtime = runpy.run_path(str(here / "cordis-host.browser.py"))
name = runtime["name"]
bridge = runtime["bridge"].replace("window.countFixtureListeners=", """
  window.sendInstalled=rows=>status.forEach(cb=>cb(rows));
  window.countFixtureListeners=""")
loader = b'<!doctype html><html lang="zh-CN"><body><main id="desk"></main></body></html>'


def trial(browser, bundle, out):
    worker = runtime["Reading"]()
    page = browser.new_page(viewport={"width": 1360, "height": 850}, service_workers="block")
    errors = []
    def local(route):
        if route.request.method == "GET" and route.request.url == "http://local.ui/reading":
            return route.fulfill(body=loader,content_type="text/html; charset=utf-8")
        errors.append("未预期的资源请求")
        route.abort()
    page.route(re.compile("^https?://"),local)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.set_default_timeout(7000)
    page.expose_function("fixtureReading",worker.invoke)
    try:
        page.goto("http://local.ui/reading")
        page.evaluate(bridge)
        page.add_script_tag(type="module",content=bundle)
        panel=page.locator(".wb-dsh")
        panel.wait_for()
        section=panel.get_by_role("button",name="阅读选项",exact=True)
        switch=panel.get_by_role("switch",name=name+" 启用状态",exact=True)
        resources=page.locator("[data-slot-item]")
        section.click()
        expect(resources).to_have_attribute("data-plugin",name)
        resources.get_by_role("button",name="返回阅读列表").click()
        expect(resources).to_have_count(0)
        assert worker.log[-1]["value"]=="2章"
        def detail():
            panel.get_by_role("button",name="查看插件 "+name,exact=True).click()
            dialog=page.get_by_role("dialog").last
            expect(dialog).to_contain_text(name)
            return page.get_by_role("dialog").first
        detail()
        for label,unit,key in [("插件配置","书签","plugins.bundle.config:"+name),
                               ("章节显示","章","plugins.row.config:"+name+"#reading")]:
            page.get_by_role("button",name=label,exact=True).click()
            expect(resources).to_have_attribute("data-slot-item",key)
            expect(resources.locator("[data-mode=page]")).to_have_count(1)
            resources.get_by_role("button",name="采用"+unit).click()
            expect(resources.get_by_role("status")).to_have_text(unit)
            page.keyboard.press("Escape")
            expect(resources).to_have_count(0)
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog")).to_have_count(0)
        switch.click()
        expect(switch).to_have_attribute("aria-checked","false")
        expect(section).to_have_count(0)
        expect(switch).to_be_enabled()
        assert worker.log[-1]["value"] is None
        detail()
        expect(page.get_by_role("button",name="插件配置",exact=True)).to_have_count(0)
        page.keyboard.press("Escape")
        switch.click()
        expect(switch).to_have_attribute("aria-checked","true")
        expect(switch).to_be_enabled()
        expect(section).to_have_count(1)
        assert worker.log[-1]["value"]=="2章"
        detail()
        page.get_by_role("button",name="章节显示",exact=True).click()
        expect(resources.get_by_role("status")).to_have_text("章")
        page.evaluate("""async()=>{
          const rows=await chatcoderAPI.cordisStatus();
          sendInstalled(rows.map(row=>({...row,version:'1.2.4'})));
        }""")
        expect(resources).to_have_count(0)
        expect(page.get_by_role("dialog")).to_have_count(0)
        expect(section).to_have_count(0)
        expect(panel).to_contain_text("v1.2.4")
        assert page.evaluate("localStorage.getItem('fixture.bundle')")=="书签"
        assert page.evaluate("localStorage.getItem('fixture.row')")=="章"
        page.evaluate("finish()")
        page.wait_for_function("countFixtureListeners().every(n=>n===0)")
        events=page.evaluate("window.events")
        assert events==["mount","release","mount","release"],events
        assert not errors,errors
        return {"isolatedOnly":True,"slots":3,"events":events,"versionMismatchHidden":True,
                "steps":worker.log,"listeners":0,"errors":errors}
    except Exception:
        print("errors",errors,"steps",worker.log,flush=True)
        page.screenshot(path=str(out/"reading-error.png"))
        raise
    finally:
        worker.close()
        page.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("out",type=Path)
    args=cli.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    stage=subprocess.run(["node",str(here/"reading-config.mjs")],capture_output=True,encoding="utf8",timeout=120)
    assert stage.returncode==0,stage.stderr[:1200]
    bundle=stage.stdout
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        data=trial(browser,bundle,args.out)
        browser.close()
    (args.out/"result.json").write_text(json.dumps(data,indent=2,ensure_ascii=False),encoding="utf8")
    print(data)
