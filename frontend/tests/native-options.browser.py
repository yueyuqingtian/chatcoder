"""离线普通入口，状态/操作授权、模型与已选引用。只在本地内存中记录 PATCH。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit,parse_qs,unquote
import re,json,runpy
from playwright.sync_api import sync_playwright,expect

fixture=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
def check(browser,dist,out,width,refs):
    p=browser.new_page(viewport={"width":width,"height":730},service_workers="block",reduced_motion="reduce")
    errors=[]; writes=[]; reads=[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname=="local.ui":
            if r.request.method=="PATCH" and u.path=="/api/sessions/30":
                body=r.request.post_data_json
                writes.append(body)
                return r.fulfill(json={**fixture["sessions"][-1],**body})
            if r.request.method=="GET":
                if u.path=="/api/sessions/mention-candidates":
                    query=parse_qs(u.query)
                    reads.append(query)
                    hidden=[dict(id=32,project_id=7,title="异项目"),dict(id=31,project_id=1,title="机器人",side_kind="bot")]
                    items=fixture["sessions"][-3:]
                    if query.get("query",[""])[0]=="29":items=items[1:2]
                    return r.fulfill(json=dict(items=[{"status":"active","side_kind":None,**row} for row in hidden+items],next_cursor=None))
                if u.path.startswith("/api/"):return r.fulfill(json=fixture["fixture"](u.path))
                f=(dist/unquote(u.path.lstrip("/"))).resolve()
                if f.is_relative_to(dist) and f.is_file():return r.fulfill(path=f)
        errors.append([r.request.method,u.path])
        return r.abort()
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:120]))
    p.set_default_timeout(5000)
    try:
        p.goto("https://local.ui/index.html")
        p.locator(".native-composer textarea").first.wait_for()
        toggle=p.locator(".wb-nav-cluster .sb-nav-arrow[aria-expanded]").first
        if toggle.get_attribute("aria-expanded")=="false":toggle.click()
        p.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        p.locator(".message-flow").first.wait_for()
        field=p.locator(".native-composer textarea")
        field.fill("只保存草稿")
        button=p.locator(".cc-approval-chip")
        button.click()
        modal=p.locator('[data-turn-menu="approval"]')
        expect(modal).to_be_visible()
        modal.get_by_text("完全访问",exact=True).click()
        expect(modal.get_by_text("确认切换",exact=True)).to_be_visible()
        expect(modal.get_by_role("button",name="取消")).to_be_focused()
        overflow=modal.evaluate("el=>Math.max(el.scrollWidth-el.clientWidth,el.getBoundingClientRect().right-innerWidth)")
        assert overflow<=1,overflow
        p.screenshot(path=out/f"options-{width}.png")
        p.keyboard.press("Control+n")
        expect(modal).to_be_visible()
        p.keyboard.press("Escape")
        expect(modal).not_to_be_visible()
        expect(button).to_be_focused()
        expect(field).to_have_value("只保存草稿")
        assert not writes
        button.click()
        modal.get_by_text("自动审批",exact=True).click()
        expect(modal.get_by_text("确认切换",exact=True)).to_be_visible()
        modal.get_by_role("button",name="取消").click()
        expect(button).to_be_focused()
        assert not writes
        mode=p.locator(".cc-mode-chip")
        mode.click()
        choices=p.locator('[data-turn-menu="mode"]')
        choices.get_by_text("只读",exact=True).click()
        expect(choices).not_to_be_visible()
        expect(mode).to_have_attribute("aria-label",re.compile("只读"))
        expect(button).to_have_attribute("aria-label",re.compile("逐次询问"))
        assert writes==[{"permission_mode":"readonly"}],writes
        if refs:
            field.fill("只保存草稿 ")
            field.press("@")
            ref=p.locator(".native-ref-sheet")
            expect(ref).to_be_visible()
            q=ref.locator("input").first
            expect(q).to_be_focused()
            expect(ref.get_by_role("option")).to_have_count(2)
            q.fill("29")
            expect(ref.get_by_role("option")).to_have_count(1)
            expect(ref.get_by_role("option")).to_contain_text("工作记录 29")
            q.press("Enter")
            expect(ref).not_to_be_visible()
            expect(field).to_be_focused()
            expect(field).to_have_value("只保存草稿 ")
            expect(p.locator(".native-files .n-tag")).to_have_count(1)
            for _ in range(2):
                p.evaluate("""()=>dispatchEvent(new CustomEvent("chatcoder:composer-microapp",
                 {detail:{appId:"sample",label:"示例",version:"1.0.0"}}))""")
            expect(p.locator(".native-files .n-tag")).to_have_count(2)
            expect(p.locator(".native-files")).to_contain_text("示例")
            expect(p.locator(".native-ref-note")).to_be_visible()
            assert reads and all(x["project_id"]==["1"] and x["current_session_id"]==["30"] for x in reads)
            p.screenshot(path=out/f"references-{width}.png")
        assert not errors and len(writes)==1,(errors,writes)
        return dict(width=width,overflow=overflow,writes=writes,reads=reads,errors=errors,session=30)
    except BaseException:
        print(errors,writes,reads)
        p.screenshot(path=out/f"failed-{width}.png")
        raise
    finally:p.close()
if __name__=="__main__":
    a=ArgumentParser()
    a.add_argument("dist",type=Path)
    a.add_argument("out",type=Path)
    a.add_argument("--refs",action="store_true")
    args=a.parse_args()
    args.out.mkdir(parents=True,exist_ok=False)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            rows=[check(browser,args.dist.resolve(),args.out,w,args.refs) for w in (1360,390,320)]
            (args.out/"messages.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf-8")
            print("PASS",rows)
        finally:browser.close()
