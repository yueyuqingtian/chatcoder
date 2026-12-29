"""执行策略设置，仅使用合成内存接口。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,writes,outside=[],[],[]
    items=[{"id":i,"session_id":37 if i==1 else None,"command_pattern":"样本"+str(i),"decision":"ask",
        "justification":None,"tool_name":None} for i in range(1,53)]
    profiles=[{"name":"sample","display_name":"合成","kind":"readonly","description":"说明","tools":["fixed","hidden"],
        "hint":"合成","builtin":False}]
    failures=[409,405]
    def route(req):
        u=urlsplit(req.request.url)
        verb=req.request.method
        if u.hostname!="local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path=="/api/exec-policy" and verb=="GET":
            return req.fulfill(json=items)
        if u.path=="/api/exec-policy/tools":
            return req.fulfill(json=[{"name":"fixed" if i==0 else "stub"+str(i),"risk_level":"low","group":"core",
                "description":"模拟"} for i in range(70)])
        if u.path=="/api/permission-profiles":
            if verb=="POST":
                body=req.request.post_data_json
                writes.append(body)
                profiles[0].update(body)
            return req.fulfill(json=profiles if verb=="GET" else profiles[0])
        if u.path.startswith("/api/exec-policy/") and verb=="PATCH":
            key=int(u.path.split("/")[-1])
            body=req.request.post_data_json
            row=items[key-1]
            assert body["expected"]==row,(body,row)
            assert set(body)=={"expected","command_pattern","decision","justification","tool_name"}
            writes.append(body)
            if key==2 and failures:
                return req.fulfill(status=failures.pop(0),json={"detail":"冲突或不支持"})
            row.update({k:v for k,v in body.items() if k!="expected"})
            return req.fulfill(json=row)
        if u.path.startswith("/api/exec-policy") or (u.path.startswith("/api/") and verb!="GET"):
            outside.append([verb,u.path]);return req.abort()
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
        page.locator(".sb-user-settings").first.click()
        nav=page.locator(".wb-settings")
        nav.locator('button[data-page="policy"]').click()
        root=page.locator(".wb-policy")
        first=root.locator('[data-rule="1"]')
        first.wait_for()
        assert root.locator("[data-rule]").count()==24
        assert "会话 37" in first.inner_text()
        assert not writes
        def press(label):root.get_by_role("button",name=label,exact=True).click()
        dialog=page.locator(".n-dialog")
        confirm=dialog.get_by_text("确认",exact=True)
        first.get_by_text("编辑",exact=True).click()
        editor=page.locator(".wb-rule-edit")
        editor.get_by_label("理由说明",exact=True).fill("说明")
        page.get_by_role("button",name="保存",exact=True).click()
        dialog.get_by_text("取消",exact=True).click()
        dialog.wait_for(state="hidden")
        assert not writes
        page.get_by_role("button",name="保存",exact=True).click()
        confirm.click()
        editor.wait_for(state="detached")
        assert len(writes)==1 and writes[0]["expected"]["session_id"]==37
        for key in range(1,4):
            root.locator('[data-rule="'+str(key)+'"] .n-checkbox').click()
        press("改为拒绝")
        confirm.click()
        root.get_by_role("alert").wait_for()
        assert items[0]["decision"]=="deny" and items[1]["decision"]==items[2]["decision"]=="ask"
        assert len(writes)==3,writes
        second=root.locator('[data-rule="2"]')
        second.get_by_text("编辑",exact=True).click()
        editor.get_by_label("理由说明",exact=True).fill("第二笔")
        page.get_by_role("button",name="保存",exact=True).click()
        confirm.click()
        editor.get_by_role("alert").wait_for()
        assert "不会删除后重建" in editor.inner_text()
        assert page.get_by_role("button",name="保存",exact=True).is_disabled()
        dialog.wait_for(state="hidden")
        page.locator(".wb-rule-dialog").get_by_role("button",name="取消",exact=True).click()
        editor.wait_for(state="detached")
        press("刷新")
        press("权限模式")
        section=root.locator(".wb-profile")
        section.wait_for()
        assert len(writes)==4
        assert section.locator(".wb-policy-tools .n-checkbox").count()==30
        section.get_by_label("筛选可用工具").fill("fixed")
        assert section.locator(".wb-policy-tools .n-checkbox").count()==1
        section.get_by_label("显示名",exact=True).fill("新名称")
        press("保存模式")
        confirm.click()
        page.wait_for_timeout(450)
        assert len(writes)==5 and writes[-1]["tools"]==["fixed","hidden"]
        press("只读分析")
        assert section.get_by_label("模式名",exact=True).input_value()=="readonly_analysis"
        page.set_viewport_size({"width":640,"height":710})
        page.wait_for_timeout(430)
        assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        page.screenshot(path=str(out/"policy.png"))
        press("审批解释")
        root.locator(".wb-policy-picker button").wait_for()
        press("权限模式")
        assert section.get_by_label("模式名",exact=True).input_value()=="readonly_analysis"
        assert not errors and not outside,(errors,outside)
        result={"seed":52,"mounted":24,"catalog":70,"visibleTools":30,"writes":writes,
            "noRecreate":True,"conflictStopped":True,"narrow":True,"errors":errors,"outside":outside}
        print(result)
        (out/"policy.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve())
