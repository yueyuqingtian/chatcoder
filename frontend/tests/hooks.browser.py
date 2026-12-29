"""钩子配置界面。只响应合成的 CRUD，不调用脚本或真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

def run(dist,out,native=False):
    out.mkdir(exist_ok=True,parents=True)
    items=[{"id":i,"hook_type":"prompt","event":"post_tool_use","enabled":True,
            "prompt":"合成文本 "+str(i),"command":"","matcher":"例"+str(i)} for i in range(1,61)]
    items[1].update(hook_type="command",command="（不运行的历史示例）",prompt="",enabled=False)
    errors,writes,outside=[],[],[]
    failed=True
    def route(req):
        nonlocal failed
        u=urlsplit(req.request.url)
        verb=req.request.method
        if u.hostname!="local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path=="/api/hooks" and verb=="GET":
            if failed:
                failed=False
                return req.fulfill(status=400,json={"detail":"合成加载失败"})
            return req.fulfill(json=items)
        if u.path.startswith("/api/hooks"):
            if verb=="POST":
                if native and req.request.post_data_json.get("prompt")=="回读未出现":
                    return req.fulfill(json=dict(req.request.post_data_json,id=98))
                if req.request.post_data_json.get("prompt")=="结果未知":
                    return req.fulfill(status=400,json={"detail":"未确认"})
                row=dict(req.request.post_data_json,id=90)
                items.insert(0,row)
                writes.append([verb,row])
                return req.fulfill(json=row)
            key=int(u.path.split("/")[-1])
            row=next(d for d in items if d["id"]==key)
            if verb=="PATCH":
                body=req.request.post_data_json
                if native and body.get("matcher")=="错误身份":
                    return req.fulfill(json={**row,**body,"id":key+200})
                writes.append([verb,key,body])
                row.update(body)
                return req.fulfill(json=row)
            if verb=="DELETE":
                items.remove(row)
                writes.append([verb,key])
                return req.fulfill(json={"ok":True})
            outside.append(verb)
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
        if native:page.locator(".wb-shell[data-native-shell=vue] .sb-user-settings").first.click()
        else:page.get_by_role("button",name="连接模型",exact=True).click()
        page.locator('.wb-settings button[data-page="hooks"]').click()
        root=page.locator(".wb-hooks")
        view=page.locator(".wb-hook-form")
        root.get_by_role("alert").wait_for()
        actions=page.locator("#native-page-actions") if native else root
        create=actions.get_by_role("button",name="新建钩子",exact=True)
        assert create.is_disabled()
        actions.get_by_text("刷新",exact=True).click()
        first=root.locator('[data-hook="1"]')
        first.wait_for()
        assert root.locator("[data-hook]").count()==20
        if native:
            summary=first.locator("summary")
            assert summary.inner_text()=="合成文本 1" and not first.locator("details").evaluate("e=>e.open")
            assert actions.get_by_role("button",name="刷新",exact=True).is_visible() and create.is_visible()
        root.locator('[data-hook="2"] [role="switch"]').click()
        panel=page.locator(".n-dialog")
        panel.get_by_text("取消",exact=True).click()
        panel.wait_for(state="hidden")
        assert not writes
        first.get_by_text("编辑",exact=True).click()
        view.get_by_label("工具匹配",exact=True).fill("")
        page.get_by_role("button",name="保存",exact=True).click()
        view.wait_for(state="hidden")
        assert writes==[["PATCH",1,{"matcher":""}]],writes
        first.locator('[role="switch"]').click()
        page.wait_for_timeout(400)
        assert writes[-1]==["PATCH",1,{"enabled":False}]
        create.click()
        save=page.get_by_role("button",name="创建",exact=True)
        assert save.is_disabled()
        view.get_by_label("注入的提示词",exact=True).fill("示例说明")
        page.keyboard.press("Escape")
        panel.get_by_text("取消",exact=True).click()
        panel.wait_for(state="hidden")
        assert view.get_by_label("注入的提示词",exact=True).input_value()=="示例说明"
        save.click()
        view.wait_for(state="hidden")
        added=root.locator('[data-hook="90"]')
        added.wait_for()
        assert writes[-1][0]=="POST" and writes[-1][1]["command"]==""
        added.get_by_text("删除",exact=True).click()
        panel.get_by_text("删除",exact=True).click()
        added.wait_for(state="hidden")
        assert writes[-1]==["DELETE",90]
        root.get_by_label("筛选钩子",exact=True).fill("例41")
        assert root.locator("[data-hook]").count()==1
        page.set_viewport_size({"width":718,"height":740})
        page.wait_for_timeout(440)
        assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        page.screenshot(path=str(out/"hooks.png"))
        create.click()
        view.get_by_label("注入的提示词",exact=True).fill("结果未知")
        save.click()
        view.get_by_role("alert").wait_for()
        assert save.is_disabled()
        page.keyboard.press("Escape")
        panel.get_by_text("放弃",exact=True).click()
        view.wait_for(state="hidden")
        assert create.is_disabled()
        actions.get_by_text("刷新",exact=True).click()
        page.wait_for_timeout(370)
        assert create.is_enabled()
        if native:
            root.get_by_label("筛选钩子",exact=True).fill("")
            for editing,label,payload in [(True,"工具匹配","错误身份"),(False,"注入的提示词","回读未出现")]:
                if editing:first.get_by_text("编辑",exact=True).click()
                else:create.click()
                view.get_by_label(label,exact=True).fill(payload)
                action=page.get_by_role("button",name="保存" if editing else "创建",exact=True)
                action.click()
                view.get_by_role("alert").wait_for()
                assert action.is_disabled() and view.get_by_label(label,exact=True).input_value()==payload
                page.keyboard.press("Escape")
                panel.get_by_text("放弃",exact=True).click()
                view.wait_for(state="hidden")
                assert create.is_disabled()
                actions.get_by_text("刷新",exact=True).click()
                page.wait_for_timeout(350)
                assert create.is_enabled()
            assert not root.locator('[data-hook="98"]').count()
        result={"uncertainPostBlocked":True,"seed":60,"mounted":20,"writes":writes,"disabledOnFailure":True,
                "cancelledOptIn":True,"cancelProtected":True,"errors":errors,"outside":outside}
        if native:result.update(native=True,classicHeaderAndPreview=True,wrongIdentityBlocked=True,missingReadbackBlocked=True,source=json.loads((dist.parent/"native-graph.json").read_text(encoding="utf-8-sig"))["sourceSha256"])
        assert len(writes)==4 and not errors and not outside,result
        print(result)
        (out/"hooks.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--native",action="store_true")
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.native)
