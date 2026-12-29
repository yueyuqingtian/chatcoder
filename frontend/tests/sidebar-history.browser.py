"""主侧栏的后台计数、已归档视图、恢复和历史子项；仅本地合成记录。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, urlsplit, unquote
from playwright.sync_api import sync_playwright, Error as PlaywrightError
import json,re,runpy


ref=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
base=ref["fixture"]
sample=ref["sessions"][0]


def exercise(browser,dist,out,legacy):
    context=browser.new_context(viewport={"width":1280,"height":860},service_workers="block")
    page=context.new_page()
    held,errors,outside,writes=[],[],[],[]
    report={"legacy":legacy,"projects":0,"scoped":0,"background":0,"events":[]}
    active=[dict(sample,id=i,title=f"活动项 {i}") for i in range(1,2401)]
    archive=[dict(sample,id=90141,title="迁移前任务",status="archived",project_id=42)]
    old=dict(sample,id=90142,title="过期响应",status="archived")
    child=dict(sample,id=90143,title="历史子项",side_parent_id=2400,plan_awaiting=True)
    project={"id":1,"name":"演示项目","path":"D:/sample/ui","archived":False,"pinned":False}
    hidden=dict(project,id=42,name="历史工作区",path="D:/sample/old",archived=True)
    fail=True
    def route(req):
        nonlocal fail
        u=urlsplit(req.request.url)
        q=parse_qs(u.query)
        if u.hostname!="local.ui":
            outside.append(u.scheme)
            return req.abort()
        if u.path.startswith("/api/"):
            if req.request.method not in ("GET","HEAD"):
                if req.request.method=="PATCH" and u.path=="/api/sessions/90141":
                    writes.append(req.request.post_data_json)
                    item=archive.pop()
                    item.update(status="active")
                    active.append(item)
                    return req.fulfill(json=item)
                if u.path.startswith(("/api/projects","/api/sessions")):
                    outside.append(req.request.method)
                return req.fulfill(json={})
            if u.path=="/api/projects":
                if q.get("include_archived")==["true"]:
                    report["projects"]+=1
                    if fail:
                        fail=False
                        return req.fulfill(status=400,json={"detail":"合成失败"})
                    return req.fulfill(json=[project,hidden])
                return req.fulfill(json=[project])
            if u.path=="/api/sessions":
                if q.get("include_archived")==["true"]:
                    if q.get("archived_only")!=["true"]:
                        outside.append("missing archived_only")
                        return req.fulfill(json=[])
                    report["scoped"]+=1
                    if report["scoped"]==1:
                        held.append(req)
                        return None
                    data=active+archive if legacy else archive
                    report["events"].append(len(data))
                    return req.fulfill(json=data)
                return req.fulfill(json=active)
            if u.path=="/api/sessions/subsession-index":
                return req.fulfill(json=[child])
            return req.fulfill(json=base(u.path))
        path=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not path.is_file() or not path.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=path)
    page.add_init_script("""localStorage.setItem('chatcoder:sidebar-view','project');
      localStorage.setItem('chatcoder:collapsed-projects','{"1":false}');""")
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.set_default_timeout(11000)
    page.goto("http://local.ui/index.html",timeout=90000)
    children=page.locator(".sb-subsession[data-renderer=vue]")
    children.wait_for()
    parent=page.locator(".sb-session").filter(has_text="活动项 2400").first
    assert parent.locator(".st-waiting").count()==1
    assert children.locator(".st-waiting").count()==1
    assert children.locator(".sb-slot-pin").count()==0
    fold=parent.locator(".sb-sub-toggle")
    fold.click()
    page.wait_for_timeout(520)
    assert fold.get_attribute("aria-expanded")=="false"
    fold.click()
    children.get_by_text("历史子项",exact=True).wait_for()
    children.locator(".sb-session-title").press("Shift+F10")
    menu=page.locator(".sb-floating-menu")
    menu.wait_for()
    assert menu.locator('[role="menuitem"]').count()==4
    page.keyboard.press("Escape")
    menu.wait_for(state="hidden")
    page.wait_for_timeout(400)
    assert report["projects"]==0 and len(held)==report["scoped"]==1,report
    report["background"]=report["scoped"]
    page.locator(".sb-archived-toggle").click()
    retry=page.get_by_role("button",name="重试",exact=True).first
    retry.wait_for()
    assert page.locator(".sb-archived-row").count()==0
    retry.click()
    row=page.locator(".sb-archived-row[data-renderer=vue]")
    row.wait_for()
    assert row.count()==1
    assert page.locator(".sb-archived-project-name").first.inner_text()=="历史工作区"
    try:
        held[0].fulfill(json=[old])
    except PlaywrightError:
        report["cancelled"]=True
    page.wait_for_timeout(530)
    assert row.inner_text().find("迁移前任务")!=-1
    assert page.get_by_text("过期响应",exact=True).count()==0
    page.screenshot(path=str(out/("archive-old.png" if legacy else "archive-new.png")))
    row.locator(".sb-session-title").press("Enter")
    page.locator('.sb-archived-toggle[aria-pressed="false"]').wait_for()
    page.wait_for_timeout(590)
    assert writes==[{"status":"active"}],writes
    assert report["projects"]==2 and not errors and not outside,(report,errors,outside)
    report.update({"writes":writes,"errors":errors,"outside":outside,"rows":len(active)-1,
                   "staleSuppressed":True,"child":True,"retry":True})
    context.close()
    return report


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[exercise(browser,args.dist.resolve(),args.out,old) for old in (False,True)]
        browser.close()
    print(results)
    (args.out/"sidebar-history.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
