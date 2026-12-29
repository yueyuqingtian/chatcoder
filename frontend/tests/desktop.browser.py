"""桌面设置：模拟所有路由，严禁真实内核启动，不读取文件。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,writes,outside=[],[],[]
    cfg={"desktop_enabled":True,"browser_enabled":False,"desktop_screenshot_max_dim":0}
    records=[{"id":i,"scope":"desktop","app_name":"示例"+str(i),"intent":"测试项"+str(i),"principle":"测试",
        "pitfalls":"","usage_count":0,"source":"user","steps":[]} for i in range(1,56)]
    def route(req):
        u=urlsplit(req.request.url)
        verb=req.request.method
        if u.hostname!="local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path=="/api/settings/global":
            if verb=="PUT":
                body=req.request.post_data_json
                writes.append(body)
                cfg.update(body)
            return req.fulfill(json=cfg)
        if u.path=="/api/desktop/status":
            return req.fulfill(json={"core_found":False,"running":False})
        if u.path=="/api/desktop/recipes" and verb=="GET":
            rows=[records[-1]] if u.query else records
            return req.fulfill(json={"items":rows,"count":len(rows)})
        if u.path=="/api/desktop/recipes" and verb=="POST":
            body=req.request.post_data_json
            writes.append(body)
            row=dict(body,id=100,source="user",steps=[],usage_count=0)
            records.insert(0,row)
            return req.fulfill(json={"created":True,"item":row})
        if u.path=="/api/desktop/recipes/100" and verb=="PUT":
            body=req.request.post_data_json
            writes.append(body)
            records[0].update(body)
            return req.fulfill(json={"item":records[0]})
        if u.path=="/api/desktop/recipes/delete" and verb=="POST":
            body=req.request.post_data_json
            writes.append(body)
            assert body=={"ids":[100]}
            del records[0]
            return req.fulfill(json={"deleted":1})
        if u.path.startswith("/api/desktop/"):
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
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=page.locator(".wb-settings")
        nav.locator('button[data-page="desktop"]').click()
        root=page.locator(".wb-desktop")
        root.get_by_text("未找到内核",exact=True).wait_for()
        def button(title):
            return root.get_by_role("button",name=title,exact=True)
        assert button("立即检测").is_disabled()
        assert not writes
        root.get_by_label("内置浏览器",exact=True).first.click()
        modal=page.locator(".n-dialog")
        modal.get_by_text("取消",exact=True).click()
        modal.wait_for(state="hidden")
        assert not writes
        dim=root.get_by_label("截图缩放长边",exact=True)
        dim.fill("9999")
        button("操作路线").click()
        first=root.locator('[data-recipe="1"]')
        first.wait_for()
        assert writes==[{"desktop_screenshot_max_dim":4096}],writes
        assert root.locator("[data-recipe]").count()==24
        page.set_viewport_size({"width":640,"height":710})
        page.wait_for_timeout(440)
        button("新增").click()
        form=page.locator(".wb-recipe-form")
        save=page.get_by_role("button",name="保存",exact=True)
        save.click()
        assert form.get_by_role("alert").count()==3
        form.get_by_label("应用名",exact=True).fill("示例")
        form.get_by_label("操作意图",exact=True).fill("标题")
        form.get_by_label("通用原则",exact=True).fill("合成展示")
        assert save.evaluate("e=>e.getBoundingClientRect().bottom<=innerHeight")
        page.screenshot(path=str(out/"recipe.png"))
        save.click()
        added=root.locator('[data-recipe="100"]')
        added.wait_for()
        assert writes[-1]=={"scope":"desktop","app_name":"示例","intent":"标题","principle":"合成展示","pitfalls":""}
        added.get_by_text("编辑",exact=True).click()
        form.get_by_label("坑点",exact=True).fill("无")
        save.click()
        form.wait_for(state="detached")
        assert writes[-1]["pitfalls"]=="无"
        added.locator(".n-checkbox").click()
        button("删除所选").click()
        modal.get_by_text("取消",exact=True).click()
        modal.wait_for(state="hidden")
        assert len(writes)==3
        button("删除所选").click()
        modal.get_by_text("确认",exact=True).click()
        added.wait_for(state="hidden")
        assert writes[-1]=={"ids":[100]}
        root.locator("form input").first.fill("55")
        button("搜索").click()
        root.locator('[data-recipe="55"]').wait_for()
        assert root.locator("[data-recipe]").count()==1
        assert button("清空").is_disabled()
        assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        button("基础配置").click()
        dim.wait_for()
        assert dim.input_value()=="4096"
        assert len(writes)==4 and not errors and not outside,(writes,errors,outside)
        result={"seed":55,"mounted":24,"writes":writes,"guardedProbe":True,"clearDisabledWhenFiltered":True,
          "narrow":True,"errors":errors,"outside":outside}
        print(result)
        (out/"desktop.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve())
