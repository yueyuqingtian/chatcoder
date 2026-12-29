"""设置 → 工作流。隔离所有网络，只允许本地编译产物。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist,out,editor):
    out.mkdir(exist_ok=True,parents=True)
    saved={"workflow_enabled":False,"workflow_max_concurrent_global":5,
           "workflow_max_concurrent_per_session":0,"workflow_token_budget_per_run":170000,
           "workflow_hot_files":"sample.ts","opaque_field":"禁止回写"}
    templates=[{"key":"starter","name":"示例模板","source":"preset","enabled":True,
                "description":"内置","plan":{"flows":[{"nodes":[{"id":1},{"id":2}]}]}}]
    templates.extend(dict(templates[0],source="user",key=f"item-{i}",name=f"我的流程 {i}") for i in range(1,45))
    errors,unexpected,writes,actions,pool=[],[],[],[],[]
    commits=[]
    templates[1]["plan"]={"title":"历史模板","extra":17,"flows":[{"key":"flow-1","title":"第一段",
        "isolation":"shared","nodes":[{"key":"step-1","title":"提交物","kind":"execute","unchanged":88}]}]}
    fail=unavailable=False
    def route(req):
        nonlocal fail,unavailable
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            unexpected.append(url.hostname)
            return req.abort()
        method=req.request.method
        if url.path=="/api/settings/global":
            if method=="PUT":
                payload=req.request.post_data_json
                writes.append(payload)
                if fail:
                    fail=False
                    return req.fulfill(status=422,json={"detail":"合成失败"})
                saved.update(payload)
            return req.fulfill(json=saved)
        if url.path=="/api/workflows/pool":
            pool.append(1)
            return req.fulfill(json={"global":{"in_use":2,"limit":5},"queued":3,
                "programs":{"running":4,"paused":0}})
        if url.path=="/api/workflows/templates" and method=="GET":
            if unavailable:
                unavailable=False
                return req.fulfill(status=400,json={"detail":"合成模板加载失败"})
            return req.fulfill(json=templates)
        if url.path.startswith("/api/workflows/templates"):
            actions.append([method,url.path])
            if url.path.endswith("/item-1") and method=="PATCH":
                value=req.request.post_data_json
                commits.append(value)
                if len(commits)==1:
                    return req.fulfill(status=422,json={"detail":{"errors":[{"code":"missing","path":"flows[0].nodes[0].acceptance",
                        "message":"需要补充验收条件","suggestion":"请填写验收标准"}]}})
                target=next(t for t in templates if t["key"]=="item-1")
                target.update(value)
                return req.fulfill(json=target)
            if url.path.endswith("/starter/copy") and method=="POST":
                fresh=dict(templates[0],key="copy",name="复制的模板",source="user")
                templates.insert(1,fresh)
                return req.fulfill(json=fresh)
            if url.path.endswith("/copy") and method=="PATCH":
                body=req.request.post_data_json
                assert body=={"enabled":False}
                templates[1].update(body)
                return req.fulfill(json=templates[1])
            if url.path.endswith("/copy") and method=="DELETE":
                templates.pop(1)
                return req.fulfill(json={"ok":True})
            if url.path=="/api/workflows/templates" and method=="POST":
                fresh=dict(templates[0],key="new",name=req.request.post_data_json["name"],source="user",
                           description="",plan={"title":"示例工作流","flows":[]})
                templates.insert(1,fresh)
                return req.fulfill(json=fresh)
            unexpected.append(method+" workflow")
            return req.fulfill(status=404,json={})
        if url.path.startswith("/api/"):
            return req.fulfill(json=api(url.path,False))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1380,"height":900},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:240]))
        page.set_default_timeout(9000)
        page.goto("http://local.ui/index.html",wait_until="load",timeout=90000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=page.locator(".wb-settings")
        target=nav.locator('button[data-page="workflows"]')
        target.wait_for()
        unavailable=True
        target.click()
        root=page.locator(".wb-flow-settings")
        root.get_by_role("button",name="刷新模板",exact=True).click()
        cards=root.locator("[data-template]")
        cards.first.wait_for()
        assert cards.count()==20 and not writes
        assert root.get_by_text("5（自定义）",exact=True).count()
        assert root.get_by_text("2 / 5",exact=True).count()==1
        assert root.get_by_text("不限",exact=True).count()>=1
        page.wait_for_timeout(220)
        page.screenshot(path=str(out/"workflow.png"))
        activate=root.locator('[aria-label="启用工作流"]').first
        assert activate.get_attribute("aria-checked")=="false"
        activate.click()
        root.get_by_text("已保存",exact=True).wait_for()
        assert writes==[{"workflow_enabled":True}],writes
        raw=root.get_by_label("单次运行 token 预算",exact=True)
        assert raw.input_value()=="170000"
        raw.fill("8")
        raw.fill("")
        page.wait_for_timeout(430)
        assert len(writes)==1,writes
        raw.fill("320000")
        page.wait_for_timeout(530)
        assert writes[-1]=={"workflow_token_budget_per_run":320000}
        fail=True
        root.get_by_role("button",name="独立工作树",exact=True).click()
        retry=root.get_by_role("button",name="重试保存",exact=True)
        retry.wait_for()
        root.get_by_role("button",name="每次都问我",exact=True).click()
        page.wait_for_timeout(400)
        assert len(writes)==3,writes
        retry.click()
        root.get_by_text("已保存",exact=True).wait_for()
        assert writes[-1]=={"workflow_isolation_default":"worktree","workflow_conflict_policy":"ask"},writes
        lookup=root.get_by_label("查找模板",exact=True)
        lookup.fill("流程 42")
        assert cards.count()==1
        lookup.fill("")
        preset=root.locator('[data-template="starter"]')
        assert preset.locator("button").count()==1
        preset.get_by_text("复制为我的模板",exact=True).click()
        copied=root.locator('[data-template="copy"]')
        copied.wait_for()
        copied.locator('[role="switch"]').click()
        copied.get_by_text("已停用",exact=True).wait_for()
        copied.get_by_text("删除",exact=True).click()
        dialog=page.locator(".n-dialog")
        dialog.get_by_text("取消",exact=True).click()
        dialog.wait_for(state="hidden")
        assert len(actions)==2
        copied.get_by_text("删除",exact=True).click()
        dialog.get_by_text("删除",exact=True).click()
        copied.wait_for(state="hidden")
        assert len(actions)==3
        root.get_by_role("button",name="新建模板",exact=True).click()
        page.get_by_text(re.compile("编辑模板：我的模板")).first.wait_for()
        page.keyboard.press("Escape")
        page.wait_for_timeout(530)
        assert len(actions)==4
        if editor:
            user=root.locator('[data-template="item-1"]')
            user.get_by_text("编辑",exact=True).click()
            modal=page.locator(".wb-flow-editor")
            modal.wait_for()
            draft=modal.locator(".wb-flow-draft")
            assert draft.count()==1
            draft.get_by_label("模板名称",exact=True).fill("新的草稿")
            draft.get_by_role("button",name="新增子工作流",exact=True).click()
            draft.locator('[aria-label="依赖的子工作流"]').get_by_text("第一段",exact=True).click()
            draft.get_by_role("button",name="添加步骤",exact=True).click()
            draft.get_by_label("步骤标题",exact=True).fill("执行记录")
            draft.get_by_role("button",name="上移",exact=True).click()
            draft.get_by_role("button",name="下移",exact=True).click()
            draft.get_by_role("button",name="删除步骤",exact=True).click()
            page.locator(".n-dialog").get_by_text("删除",exact=True).click()
            page.locator(".n-dialog").wait_for(state="hidden")
            modal.get_by_role("button",name="保存",exact=True).click()
            draft.get_by_text("定位到 1.1",exact=True).wait_for()
            assert draft.get_by_label("步骤标题",exact=True).input_value()=="提交物"
            assert draft.locator(".flow-plan-field .flow-plan-error").count()==1
            page.wait_for_timeout(260)
            page.screenshot(path=str(out/"editor.png"))
            draft.get_by_label("验收标准",exact=True).fill("  可演示  \n  \n  可回退")
            modal.get_by_role("button",name="取消",exact=True).click()
            page.locator(".n-dialog").get_by_text("保留编辑",exact=True).click()
            page.locator(".n-dialog").wait_for(state="hidden")
            page.set_viewport_size({"width":640,"height":710})
            page.wait_for_timeout(410)
            assert modal.evaluate("e=>e.scrollWidth<=e.clientWidth+2")
            modal.get_by_role("button",name="保存",exact=True).click()
            modal.wait_for(state="hidden")
            user.get_by_text("新的草稿",exact=True).wait_for()
            assert len(actions)==6 and len(commits)==2
            plan=commits[-1]["plan"]
            assert plan["extra"]==17 and plan["flows"][0]["isolation"]=="shared"
            assert plan["flows"][1]["depends_on"]==["flow-1"]
            assert len(plan["flows"][1]["nodes"])==1
            node=plan["flows"][0]["nodes"][0]
            assert node["unchanged"]==88 and node["acceptance"]==["可演示","可回退"],node
            page.set_viewport_size({"width":1380,"height":900})
            root.locator('[data-template="item-2"]').get_by_text("编辑",exact=True).click()
            modal.get_by_text("模板格式无法安全编辑，原数据未改变。",exact=True).wait_for()
            assert modal.get_by_role("button",name="保存",exact=True).is_disabled()
            page.keyboard.press("Escape")
            modal.wait_for(state="hidden")
        page.set_viewport_size({"width":718,"height":820})
        page.wait_for_timeout(550)
        assert root.evaluate("x=>x.scrollWidth<=x.clientWidth+1")
        hot=root.get_by_label("热点文件",exact=True)
        hot.fill("entry.ts\nwidgets.ts")
        nav.locator('button[data-page="appearance"]').click()
        root.wait_for(state="hidden")
        page.wait_for_timeout(410)
        assert writes[-1]=={"workflow_hot_files":"entry.ts\nwidgets.ts"}
        n=len(pool)
        page.wait_for_timeout(5200)
        assert len(pool)==n
        assert all(set(body)<=set(k for k in body if k.startswith("workflow_")) for body in writes)
        assert not errors and not unexpected,(errors,unexpected)
        result={"global":writes,"templates":actions,"pool":n,"pollingStopped":True,
            "visibleRows":20,"seedRows":45,"narrow":True,"errors":errors,"unexpected":unexpected}
        if editor:
            result["editor"]={"blockedMalformed":True,"width":640,"keptDraft":True,"inlineIssue":True,
                "addedFlow":True,"movedDeleted":True,"value":commits[-1]}
        print(result)
        (out/"workflow.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--editor",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.editor)
