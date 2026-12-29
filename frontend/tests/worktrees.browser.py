"""设置→工作树真实 UI：只走假网络和本次 Chromium 的内存配置。"""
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
    projects=[{"id":i,"name":"工坊 %03d"%i,"path":"D:/sample/%03d"%i,"archived":False,
            "rules_docs":None,"auto_scan_rules":False,"pinned":False} for i in range(1,121)]
    errors, reads, writes, held, slow = [], [], [], [], []
    listing = stale = False
    block = True

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            return req.abort()
        if url.path == "/api/projects" and listing:
            return req.fulfill(json=projects)
        detail = re.fullmatch(r"/api/projects/(\d+)/worktrees",url.path)
        if detail:
            i=int(detail[1])
            if req.request.method=="POST":
                writes.append(["create",i,req.request.post_data_json])
                return req.fulfill(json={"ok":True,"count":1})
            reads.append(i)
            rows=[{"id":i+200,"name":"试作 %03d"%i,"path":"D:/fixture/%03d"%i,
                   "branch":"样例分支","parent_project_id":i,"parent_path":"D:/sample/%03d"%i,
                   "dirty":not stale,"ahead":1,"behind":2}]
            if block:
                held.append((req,rows))
                return
            return req.fulfill(json=rows)
        candidates = re.fullmatch(r"/api/projects/(\d+)/repo-candidates",url.path)
        if candidates:
            i=int(candidates[1])
            root="D:/sample/%03d"%i
            data=[{"name":name+str(i),"path":root+path,"is_root":not path,"has_commits":bool(path),
                    "branch":"演示","dirty":False} for name,path in [("根",""),("子仓库","/sub")]]
            if i==1:
                slow.append((req,data))
                return
            assert req.request.headers.get("x-chatcoder-snapshot")=="refresh"
            return req.fulfill(json=data)
        if url.path.startswith("/api/projects/worktrees/") and req.request.method in ("DELETE","POST"):
            writes.append([req.request.method,url.path,url.query])
            return req.fulfill(json={"ok":True,"detached":True,"deleted_sessions":2,"branch_deleted":True})
        if url.path.startswith("/api/"):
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
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav = page.locator(".wb-settings")
        nav.locator('button[data-page="appearance"]').wait_for()
        page.wait_for_timeout(600)
        listing=True
        nav.locator('[data-page="worktrees"]').click()
        view=page.locator(".wb-worktrees")
        view.wait_for()
        page.wait_for_timeout(650)
        assert sorted(reads)==[1,2,3] and len(held)==3,reads
        block=False
        for req,items in held:
            req.fulfill(json=items)
        p=lambda i:view.locator('[data-project="%s"]'%i)
        p(12).locator(".wt-item").wait_for()
        page.wait_for_timeout(350)
        assert sorted(reads)==list(range(1,13)),reads
        assert view.locator("section").count()==12
        assert p(2).get_by_text("有未提交变更").is_visible()
        page.screenshot(path=str(out/"worktrees.png"))
        p(1).get_by_role("button",name="新建工作树",exact=True).click()
        dialog=page.locator(".wb-tree-modal").last
        dialog.get_by_text("正在读取仓库…").wait_for()
        page.wait_for_timeout(400)
        assert slow
        dialog.get_by_role("button",name="取消",exact=True).click()
        dialog.wait_for(state="hidden")
        p(2).get_by_role("button",name="新建工作树",exact=True).click()
        dialog.get_by_text("子仓库2",exact=True).wait_for()
        slow[0][0].fulfill(json=slow[0][1])
        page.wait_for_timeout(260)
        assert not dialog.get_by_text("子仓库1",exact=True).count()
        dialog.get_by_label("工作树名称",exact=True).fill(" 分组 B ")
        dialog.get_by_role("button",name="创建工作树",exact=True).click()
        p(2).locator(".wt-item").wait_for()
        dialog.wait_for(state="hidden")
        assert writes==[["create",2,{"name":"分组 B","repos":["D:/sample/002/sub"]}]],writes
        view.get_by_label("查找项目",exact=True).fill("工坊 109")
        p(109).locator(".wt-item").wait_for()
        assert view.locator("section").count()==1
        page.set_viewport_size({"width":640,"height":840})
        page.wait_for_timeout(360)
        assert view.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        p(109).get_by_role("button",name="删除",exact=True).click()
        stale=True
        dialog.get_by_role("button",name="确认删除",exact=True).click()
        dialog.get_by_text("工作树已更改或不存在。",exact=False).wait_for()
        assert len(writes)==1,writes
        dialog.get_by_role("button",name="取消",exact=True).click()
        dialog.wait_for(state="hidden")
        stale=False
        p(109).get_by_role("button",name="删除",exact=True).click()
        dialog.get_by_text("强制删除，放弃未提交的更改",exact=True).click()
        confirm=dialog.get_by_role("button",name="确认强制删除",exact=True)
        assert confirm.is_disabled()
        dialog.get_by_label("确认名称",exact=True).fill("试作 108")
        assert confirm.is_disabled()
        dialog.locator('.n-checkbox--checked').wait_for()
        page.wait_for_timeout(450)
        page.screenshot(path=str(out/"worktrees-confirm.png"))
        dialog.get_by_label("确认名称",exact=True).fill("试作 109")
        assert confirm.is_enabled()
        dialog.get_by_role("button",name="取消",exact=True).click()
        dialog.wait_for(state="hidden")
        assert len(writes)==1,writes
        p(109).get_by_role("button",name="删除",exact=True).click()
        dialog.get_by_role("button",name="确认删除",exact=True).click()
        dialog.wait_for(state="hidden")
        view.get_by_text("另已删除 2 个会话及消息。",exact=False).wait_for()
        assert writes[1]==["DELETE","/api/projects/worktrees/309",""],writes
        view.get_by_role("button",name="清理失效项",exact=True).click()
        dialog.get_by_role("button",name="取消",exact=True).click()
        assert len(writes)==2
        report={"errors":errors,"total":len(projects),"firstPage":12,"inflightAtHold":3,
                "staleCandidateDiscarded":True,"staleDropRejected":True,"forceConsentChecked":True,
                "writes":writes,"noOverflow":True}
        assert not errors,errors
        (out/"worktrees.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        print(json.dumps(report,ensure_ascii=False))
        browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
