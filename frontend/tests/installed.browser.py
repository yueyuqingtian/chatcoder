"""已安装管理：仅模拟展示，禁止启动进程、真实安装、扫描或写入。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,outside,calls=[],[],[]
    failed=False
    skills=[{"id":i,"name":"skill_"+str(i),"display_name":"示例技能"+str(i),"is_active":True,
        "description":"简介","source":"custom","auto_load":i>1,"meta":None} for i in range(1,61)]
    mcps=[{"id":7,"name":"database","display_name":"内置连接","is_active":False,"transport":"stdio",
        "description":"","source":"builtin","meta":None},
        {"id":8,"name":"sample","display_name":"示例连接","is_active":False,"transport":"http",
        "description":"","source":"custom","meta":None}]
    def route(req):
        nonlocal failed
        u=urlsplit(req.request.url)
        verb=req.request.method
        if u.hostname!="local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path in ("/api/skills","/api/mcp-servers"):
            calls.append([u.path,u.query])
            if u.path=="/api/mcp-servers" and u.query=="summary=true" and failed:
                failed=False
                return req.fulfill(status=400,json={"detail":"模拟目录不可用"})
            if u.query=="summary=true":
                return req.fulfill(json=skills if u.path=="/api/skills" else mcps)
            if u.query=="id=1":
                return req.fulfill(json=[dict(skills[0],path="D:/demo/skill",content="不应进入面板")])
            if u.query=="id=8":
                return req.fulfill(json=[dict(mcps[-1],url="https://example.org/sample?test=hidden",env={"example":"不可见"})])
            outside.append("unexpected catalog")
            return req.abort()
        if u.path=="/api/microapps":
            return req.fulfill(json={"apps":[{"appId":"calc","name":"演示应用","version":"1.0.0","source":"local"}]})
        if u.path.startswith("/api/") and verb!="GET":
            outside.append([verb,u.path])
            return req.abort()
        if u.path.startswith("/api/"):return req.fulfill(json=api(u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1280,"height":800},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:150]))
        page.set_default_timeout(9000)
        page.goto("http://local.ui/index.html",timeout=90000)
        page.get_by_role("button",name="连接模型",exact=True).click()
        nav=page.locator(".wb-settings")
        page.wait_for_timeout(660)
        failed=True
        calls.clear()
        nav.locator('button[data-page="extensions"]').click()
        root=page.locator(".wb-installed")
        root.get_by_role("alert").wait_for()
        root.get_by_role("alert").get_by_text("重试",exact=True).click()
        root.get_by_role("alert").wait_for(state="detached")
        root.get_by_role("region",name="界面插件").wait_for()
        assert root.locator("[data-entry]").count()==24
        assert all(row[1]=="summary=true" for row in calls)
        root.get_by_role("button",name="技能 60",exact=True).click()
        first=root.locator('[data-entry="skill:1"]')
        first.wait_for()
        assert first.locator('[role="switch"]').get_attribute("aria-checked")=="false"
        first.get_by_text("详情",exact=True).click()
        page.get_by_text("D:/demo/skill",exact=True).wait_for()
        assert "不应进入面板" not in page.locator("body").inner_text()
        page.keyboard.press("Escape")
        page.get_by_text("D:/demo/skill",exact=True).wait_for(state="hidden")
        root.get_by_role("button",name="连接器 2",exact=True).click()
        db=root.locator('[data-entry="connector:7"]')
        assert db.get_by_text("移除",exact=True).count()==0
        assert db.get_by_text("配置",exact=True).count()==1
        root.locator('[data-entry="connector:8"] .wb-installed-item').press("Enter")
        page.get_by_text("https://example.org",exact=True).wait_for()
        assert "test=hidden" not in page.locator("body").inner_text()
        page.keyboard.press("Escape")
        page.get_by_text("https://example.org",exact=True).wait_for(state="hidden")
        root.get_by_role("button",name="全部 64",exact=True).click()
        search=root.get_by_label("搜索已安装项",exact=True)
        search.fill("演示应用")
        app=root.locator('[data-entry="microapp:calc"]')
        app.wait_for()
        assert app.locator('[role="switch"]').count()==0
        assert root.locator("[data-entry]").count()==1
        search.fill("示例技能")
        page.set_viewport_size({"width":640,"height":710})
        page.wait_for_timeout(500)
        assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        assert root.locator(".inst-scroll").evaluate("e=>e.clientHeight>110&&e.scrollHeight>e.clientHeight")
        assert root.locator("[data-entry]").count()==24
        page.screenshot(path=str(out/"installed.png"))
        assert not errors and not outside,(errors,outside)
        result={"seed":64,"mounted":24,"reads":calls,"catalogFailureRetried":True,
            "narrow":True,"errors":errors,"outside":outside}
        print(result)
        (out/"installed.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve())
