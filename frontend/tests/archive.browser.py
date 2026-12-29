"""归档交互与意外状态变化：离线内存数据，所有变更请求只抵达本地 Playwright 路由。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    projects = [
        {"id":7,"name":"离线示例","path":"D:/sample/demo","archived":True},
        {"id":8,"name":"关联工作树","path":"D:/sample/wt","archived":False,"parent_project_id":7},
    ]
    sessions = [
        {"id":7,"title":"归档记录","status":"archived","project_id":7},
        {"id":8,"title":"当前记录","status":"active","project_id":8},
    ]+[{"id":i+100,"title":"历史条目 "+str(i),"status":"archived","project_id":None} for i in range(4500)]
    # Existing Python/Rust projections expose stable creation/owner identity.
    for row in projects:
        row["created_at"]="2026-12-19 04:00:01"
        row.setdefault("parent_project_id",None)
    for row in sessions:
        row["created_at"]="2026-12-19 04:00:01"
        row["side_parent_id"]=None
    errors, purges, restores = [], [], []
    fail=False

    def route(req):
        nonlocal fail
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            errors.append(url.scheme)
            return req.abort()
        if url.path.startswith("/api/"):
            if url.path=="/api/projects" and url.query=="include_archived=true":
                if fail:
                    fail=False
                    return req.fulfill(status=422,json={"detail":"模拟异常"})
                return req.fulfill(json=projects)
            if url.path=="/api/sessions" and url.query=="include_archived=true":
                return req.fulfill(json=sessions)
            if url.path=="/api/archive/purge":
                assert req.request.method=="POST"
                data=req.request.post_data_json
                assert data["scope_project_ids"]==[7] and data["scope_session_ids"]==[]
                assert "project_ids" not in data and "session_ids" not in data
                linked=[row for row in sessions if row["project_id"] in (7,8)]
                token=("%064x"%len(linked))
                if data["archive_action"]=="preview":
                    return req.fulfill(json={"scope":token,"projects":2,"linked_projects":1,
                        "main_sessions":len(linked),"active_main_sessions":sum(row["status"]=="active" for row in linked),
                        "related_sessions":0})
                assert data["archive_action"]=="confirm"
                if data["expected_scope"]!=token:
                    return req.fulfill(status=409,json={"detail":"影响范围已变化，请核对列表后重新确认"})
                purges.append(data)
                projects.clear()
                sessions[:]=[s for s in sessions if s["project_id"] is None]
                return req.fulfill(json={"ok":True,"deleted_projects":2,"deleted_sessions":3,
                                         "freed_bytes":5242880,"compacted":True})
            if url.path.startswith("/api/sessions/") and req.request.method=="PATCH":
                assert req.request.post_data_json=={"status":"active"}
                sid=int(url.path.split("/")[-1])
                restores.append(sid)
                if sid==102:
                    return req.fulfill(json={"ok":True})
                row=next(item for item in sessions if item["id"]==sid)
                row["status"]="active"
                return req.fulfill(json=row)
            return req.fulfill(json=api(url.path,False))
        item=(dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1320,"height":870},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda err:errors.append(str(err)[:240]))
        page.set_default_timeout(8000)
        page.goto("http://local.ui/index.html",timeout=90000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        page.locator('.wb-settings button[data-page="archive"]').click()
        view=page.locator(".wb-archive")
        search=view.get_by_role("textbox",name="搜索归档")
        button=lambda name:view.get_by_role("button",name=name,exact=True)
        view.get_by_text("共 4502 项",exact=False).wait_for()
        assert view.locator(".ar-row").count()==40
        button("全选搜索结果").click()
        view.get_by_text("已选 4502 项",exact=False).wait_for()
        search.fill("D:/sample/demo")
        view.get_by_text("共 1 项 · 已选 0 项").wait_for()
        button("全选搜索结果").click()
        button("批量删除").click()
        dialog=page.get_by_role("dialog")
        dialog.get_by_text("含 1 个附属工作树项目",exact=False).wait_for()
        assert "其中 1 个未归档" in dialog.inner_text()
        dialog.get_by_role("button",name="取消").click()
        dialog.wait_for(state="detached")
        assert not purges
        button("批量删除").click()
        dialog.get_by_text("其中 1 个未归档",exact=False).wait_for()
        sessions.append({"id":83,"title":"新记录","project_id":8,"status":"active"})
        dialog.get_by_role("button",name="永久删除",exact=True).click()
        view.get_by_text("影响范围已变化",exact=False).wait_for()
        dialog.wait_for(state="detached")
        assert not purges
        button("批量删除").click()
        dialog.get_by_text("其中 2 个未归档",exact=False).wait_for()
        page.wait_for_timeout(450)
        page.screenshot(path=str(out/"archive-confirm.png"))
        dialog.get_by_role("button",name="永久删除",exact=True).click()
        view.get_by_text("释放 5 MB",exact=False).wait_for()
        assert purges==[{"archive_action":"confirm","scope_project_ids":[7],"scope_session_ids":[],
                         "expected_scope":"%064x"%3}],purges
        search.fill("历史条目")
        view.get_by_text("共 4500 项",exact=False).wait_for()
        for n in range(5):
            view.locator(".ar-row").nth(n).locator(".n-checkbox").click()
        button("批量恢复").click()
        view.get_by_text("1 项恢复结果未核对",exact=False).wait_for()
        view.get_by_text("已恢复 4 项，状态已核对。").wait_for()
        assert view.locator("[data-restore-state=unverified]").count()==1
        assert button("批量恢复").is_disabled()
        view.get_by_text("共 4496 项 · 已选 1 项",exact=False).wait_for()
        assert sorted(restores)==[100,101,102,103,104],restores
        fail=True
        button("刷新").click()
        view.get_by_text("操作已暂停",exact=False).wait_for()
        assert button("批量删除").is_disabled()
        button("刷新").click()
        view.get_by_text("操作已暂停",exact=False).wait_for(state="detached")
        page.set_viewport_size({"width":640,"height":760})
        page.wait_for_timeout(390)
        assert view.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        page.screenshot(path=str(out/"archive.png"))
        browser.close()
    result={"errors":errors,"archived":4502,"mounted":40,"purges":purges,"restores":restores,
            "cancelled":True,"scopeChanged":True,"busyGuard":True,"recovered":True}
    (out/"archive.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    print(result)
    assert not errors,errors


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
