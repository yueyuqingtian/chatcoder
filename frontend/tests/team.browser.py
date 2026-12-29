"""成员设置页：纯内存接口、无外部模型和工具。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    items=[{"id":i,"name":"member"+str(i),"display_name":"角色"+str(i),"execution_mode":"readonly",
        "is_active":True,"builtin":i<3,"revision":3,"description":"演示","model_id":None,"reasoning_effort":None,
        "system_prompt":None,"default_prompt":"模板"+str(i),"runtime_rules":"固定",
        "preview":{"standard":"通用预览","ta3":"格式预览"}} for i in range(1,49)]
    errors,writes,outside=[],[],[]
    cfg={"max_concurrent_subagents":4}
    fail=True
    def route(req):
        nonlocal fail
        u=urlsplit(req.request.url)
        verb=req.request.method
        if u.hostname!="local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path=="/api/settings/global":
            if verb=="PUT":
                body=req.request.post_data_json
                writes.append(["update",body])
                cfg.update(body)
            return req.fulfill(json=cfg)
        if u.path=="/api/subagents":
            if verb=="POST":
                body=req.request.post_data_json
                row=dict(items[0],id=90,display_name=body["name"],builtin=False,revision=1,**body)
                items.append(row)
                writes.append([verb,body])
                return req.fulfill(json=row)
            return req.fulfill(json=items)
        if u.path.startswith("/api/subagents/"):
            key=int(u.path.split("/")[-1])
            row=next(d for d in items if d["id"]==key)
            if verb=="PATCH":
                body=req.request.post_data_json
                writes.append([verb,key,body])
                if fail:
                    fail=False
                    row.update(revision=4,description="并行保存")
                    return req.fulfill(status=409,json={"detail":"模拟版本冲突"})
                assert body["revision"]==row["revision"]
                row.update(body)
                if "name" in body:row["display_name"]=body["name"]
                if "reset" in body:row["system_prompt"]=None
                row["revision"]+=1
            if verb=="DELETE":
                items.remove(row)
                writes.append([verb,key])
                return req.fulfill(json={"ok":True})
            return req.fulfill(json=row)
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
        page.locator('.wb-settings button[data-page="subagents"]').click()
        root=page.locator(".wb-team")
        panel=root.locator('[data-detail="1"]')
        panel.wait_for()
        assert root.locator("[data-member]").count()==24
        assert writes==[],writes
        root.get_by_label("单会话并发上限",exact=True).fill("42")
        page.wait_for_timeout(600)
        assert writes==[["update",{"max_concurrent_subagents":30}]],writes
        name=panel.get_by_label("成员名称",exact=True)
        name.fill("新名称")
        reload=panel.get_by_text("加载最新版本，保留草稿")
        reload.wait_for()
        assert writes[-1]==["PATCH",1,{"name":"新名称","revision":3}]
        reload.click()
        panel.get_by_text("保存修改",exact=True).click()
        panel.get_by_text("已保存",exact=True).wait_for()
        assert name.input_value()=="新名称"
        assert panel.get_by_label("职责说明",exact=True).input_value()=="并行保存"
        assert writes[-1]==["PATCH",1,{"name":"新名称","revision":4}]
        prompt=panel.get_by_label("角色提示词",exact=True)
        prompt.fill("私有示例")
        panel.get_by_text("运行预览",exact=True).click()
        panel.get_by_text("TA3",exact=True).click()
        page.wait_for_timeout(450)
        assert prompt.input_value()=="格式预览"
        assert writes[-1]==["PATCH",1,{"system_prompt":"私有示例","revision":5}]
        panel.get_by_text("还原默认",exact=True).click()
        page.get_by_role("button",name="恢复",exact=True).click()
        page.wait_for_timeout(440)
        assert prompt.input_value()=="模板1"
        assert writes[-1]==["PATCH",1,{"reset":"prompt","revision":6}]
        page.screenshot(path=str(out/"team.png"))
        root.get_by_text("新增成员",exact=True).click()
        d=page.locator(".wb-team-dialog")
        d.get_by_label("新成员名称").fill("测试成员")
        page.get_by_role("button",name="创建成员",exact=True).click()
        added=root.locator('[data-detail="90"]')
        added.wait_for()
        assert writes[-1]==["POST",{"name":"测试成员","execution_mode":"readonly"}]
        page.set_viewport_size({"width":640,"height":710})
        page.wait_for_timeout(460)
        assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        added.get_by_text("返回成员",exact=True).click()
        root.get_by_label("筛选团队成员").fill("测试成员")
        assert root.locator("[data-member]").count()==1
        root.locator('[data-member="90"]').press("Enter")
        added.get_by_text("删除成员",exact=True).click()
        page.get_by_role("button",name="删除",exact=True).click()
        added.wait_for(state="detached")
        assert writes[-1]==["DELETE",90]
        result={"seed":48,"mounted":24,"writes":writes,"versionConflictMerged":True,
                "narrow":True,"errors":errors,"outside":outside}
        assert len(writes)==7 and not errors and not outside,result
        print(result)
        (out/"team.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve())
