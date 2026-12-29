"""普通 Vue 页真实交互。合成两会话，改名、归档、目标不接外部写入。"""
import json,re,runpy,sys
from pathlib import Path
from urllib.parse import urlsplit,unquote
from playwright.sync_api import expect,sync_playwright

fixture = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,width):
    page=browser.new_page(viewport={"width":width,"height":750},service_workers="block",reduced_motion="reduce")
    requests=[]; errors=[]; responses=[]; archived=False; wrong=True
    goal=dict(text=None,status="none",turns_used=0,max_turns=10,created_at=None)
    sessions=[dict(x) for x in fixture["sessions"]]
    def handle(r):
        nonlocal wrong,archived
        u=urlsplit(r.request.url)
        req=r.request
        if u.hostname=="local.ui":
            if u.path=="/api/sessions/30/goal":
                if req.method=="POST":
                    goal.update(text=req.post_data_json["text"],status="active")
                if req.method=="DELETE":
                    goal.update(status="completed" if u.query=="complete=true" else "cancelled")
                requests.append([req.method,u.path,goal["status"]])
                return r.fulfill(json=goal)
            if req.method=="PATCH" and u.path=="/api/sessions/30":
                body=req.post_data_json
                requests.append(["PATCH",u.path,body])
                record=sessions[-1]
                if wrong and "status" in body:
                    wrong=False
                    return r.fulfill(json=record)
                record.update(body)
                if record.get("status")=="archived": archived=True
                return r.fulfill(json=record)
            if req.method=="GET":
                if u.path=="/api/sessions":return r.fulfill(json=sessions)
                if u.path.startswith("/api/"):return r.fulfill(json=fixture["fixture"](u.path))
                f=(dist/unquote(u.path.lstrip("/"))).resolve()
                if f.is_relative_to(dist) and f.is_file():return r.fulfill(path=f)
        errors.append([req.method,u.path])
        return r.abort()
    page.route(re.compile("^https?://"),handle)
    page.route_web_socket(re.compile("^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.set_default_timeout(4000)
    def task(n):
        button=page.locator(".wb-nav-cluster .sb-nav-arrow[aria-expanded]").first
        if button.get_attribute("aria-expanded")=="false":button.click()
        page.locator(".desk-task .desk-open").filter(has_text=f"工作记录 {n}").first.click()
        page.locator(".message-flow").first.wait_for()
    def menu(name):
        more.click()
        page.locator(".n-dropdown-option-body").filter(has_text=name).first.click()
    def archive():
        menu("归档")
        page.locator(".n-dialog").get_by_role("button",name="归档",exact=True).click()
        expect(page.locator(".n-dialog")).to_have_count(0)
    try:
        page.goto("https://local.ui/index.html")
        page.locator(".native-composer textarea").first.wait_for()
        task(29)
        editor=page.locator(".native-composer textarea")
        editor.fill("早先草稿")
        task(30)
        editor.fill("留在当前任务")
        more=page.locator(".native-title .titlebar-more-btn")
        title=page.locator(".native-title .titlebar-workspace-title")
        menu("重命名")
        label=page.locator(".titlebar-rename")
        expect(label).to_be_focused()
        label.fill("新标题")
        label.dispatch_event("keydown",dict(key="Enter",isComposing=True,bubbles=True,cancelable=True))
        assert not requests
        label.press("Enter")
        expect(title).to_have_text("新标题")
        if "--before" not in sys.argv:expect(more).to_be_focused()
        if "--before" not in sys.argv:
            menu("任务目标")
            field=page.locator(".native-goal textarea")
            expect(field).to_be_focused()
            field.fill("🗒"*2001)
            expect(page.locator(".native-goal-active")).to_be_disabled()
            field.fill("复查窗口")
            page.keyboard.press("Control+n")
            expect(field).to_have_value("复查窗口")
            assert page.locator(".native-goal").evaluate("x=>x.getBoundingClientRect().width<=innerWidth")
            page.screenshot(path=out/f"goal-{width}.png")
            page.locator(".native-goal-active").dblclick()
            expect(field).to_have_count(0)
            expect(more).to_be_focused()
            menu("任务目标")
            expect(field).to_have_value("复查窗口")
            page.locator(".native-goal-completed").click()
            expect(field).to_have_count(0)
            assert goal["status"]=="completed"
            assert sum(r[0]=="POST" for r in requests)==1
            assert sum(r[0]=="DELETE" for r in requests)==1
            expect(editor).to_have_value("留在当前任务")
        archive()
        if "--before" in sys.argv:
            assert not archived
            return dict(old_route=page.locator("[data-route]").first.get_attribute("data-route"),width=width)
        expect(page.locator(".native-toast")).to_contain_text("未确认")
        assert not archived
        expect(title).to_have_text("新标题")
        expect(editor).to_have_value("留在当前任务")
        archive()
        expect(title).to_have_text("工作记录 29")
        expect(editor).to_have_value("早先草稿")
        assert archived and not errors,errors
        assert sum(x[0]=="PATCH" for x in requests)==3
        page.screenshot(path=out/f"back-{width}.png")
        return dict(width=width,requests=requests,errors=errors)
    except Exception:
        print({"width":width,"requests":requests,"errors":errors},flush=True)
        page.screenshot(path=out/f"failure-{width}.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    dist=Path(sys.argv[1]).resolve(strict=True)
    out=Path(sys.argv[2]).resolve()
    assert __debug__ and not out.is_relative_to(dist)
    out.mkdir(exist_ok=False,parents=True)
    with sync_playwright() as play:
        browser=play.chromium.launch(headless=True)
        try:
            results=[run(browser,dist,out,w) for w in [1360,390,320]]
            (out/"archive.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
            print(results)
        finally:browser.close()
