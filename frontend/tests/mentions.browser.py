"""plan-20261229-at-mentions：正式工作台产物搭配本地模拟网络，检查交互和投递。"""
from pathlib import Path
from urllib.parse import urlsplit, parse_qs, unquote
import json
import re
import runpy
import sys
from playwright.sync_api import sync_playwright, expect

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
dist = Path(sys.argv[1]).resolve()
out = Path(sys.argv[2]).resolve()
out.mkdir(exist_ok=True, parents=True)


def run(page, narrow=False):
    errors, posts, searches = [], [], []
    def route(r):
        req = r.request
        url = urlsplit(req.url)
        path, query = url.path, parse_qs(url.query)
        if url.hostname != "local.ui":
            return r.abort()
        if path == "/api/batch":
            return r.fulfill(json={"results":[dict(id=item["id"],ok=False,status=404,error=dict(code="route_unavailable"))
                                             for item in req.post_data_json["requests"]]})
        if req.method != "GET":
            posts.append((path,req.post_data_json))
            return r.fulfill(json={"ok":True,"queued":True})
        if path == "/api/sessions/mention-candidates":
            q = query.get("query",[""])[0]
            items = [dict(row,project_name="测试",side_kind=None) for row in base["sessions"] if row["id"]!=30 and q in row["title"]]
            return r.fulfill(json={"items":items[:20],"next_cursor":None})
        if path.endswith("/files/search"):
            searches.append(query)
            q = query.get("q",[""])[0]
            if q=="broken":
                return r.fulfill(status=503,json={"detail":"测试失败"})
            choices = ["src/main.ts","src/auth.ts",".github/workflows/build.yml","src/tools/"]
            return r.fulfill(json=[p for p in choices if q in p])
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        item=(dist/unquote(path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()

    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:ws.on_message(
        lambda data:ws.send(json.dumps(dict(event="sync.response",seq=0,payload={"current_seq":0}))) if json.loads(data)["event"]=="sync.request" else None))
    page.on("pageerror",lambda error:errors.append(str(error)[:200]))
    page.set_default_timeout(6000)
    page.goto("https://local.ui/index.html",timeout=90000)
    home=page.locator(".wb-home textarea.composer-input").first
    expect(home).to_be_visible()
    home.fill("首页@auth")
    hp=page.locator(".wb-home .native-inline-mention")
    hp.get_by_text("auth.ts",exact=True).click()
    expect(home).to_have_value("首页")
    expect(page.locator(".wb-home .composer-ref-chip")).to_have_count(1)
    assert "session_id" not in searches[-1]
    page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
    panel=page.locator(".chat-panel").first
    expect(panel.locator(".cc-send.is-stop")).to_be_visible()
    box=panel.locator("textarea.composer-input").first
    menu=panel.locator(".native-inline-mention")
    chips=panel.locator(".composer-ref-chip")
    if narrow:
        page.set_viewport_size(dict(width=650,height=675))
        page.wait_for_timeout(350)
    try:
        box.fill("保留后文")
        box.evaluate("e=>e.setSelectionRange(2,2)")
        panel.get_by_role("button",name="引用文件或会话").click()
        menu.get_by_text("auth.ts",exact=True).click()
        expect(box).to_have_value("保留后文")
        chips.locator(".composer-chip-remove").click()
        expect(chips).to_have_count(0)
        box.fill("邮箱 a@example.com")
        expect(menu).to_have_count(0)
        box.fill("分析")
        page.keyboard.down("Shift")
        page.keyboard.down("Digit2")
        page.keyboard.up("Shift")
        page.keyboard.up("Digit2")
        expect(menu).to_be_visible()
        expect(menu.get_by_text("main.ts",exact=True)).to_be_visible()
        expect(menu.get_by_text("工作记录 01",exact=True)).to_be_visible()
        assert searches[-1]["mode"]==["mention"] and searches[-1]["session_id"]==["30"]
        assert menu.evaluate("(e)=> e.parentElement.matches('.native-composer') && !e.closest('.cc-toolbar')")
        area=menu.bounding_box()
        assert area["y"]>=0 and area["height"]>100 and area["x"]>=0,area
        expect(menu.get_by_text("main.ts", exact=True)).to_be_in_viewport()
        page.wait_for_timeout(200)
        page.screenshot(path=out/("narrow.png" if narrow else "menu.png"))
        menu.get_by_role("button",name="更多会话").click()
        expect(menu.get_by_text("工作记录 16",exact=True)).to_be_visible()
        box.press("ArrowDown")
        assert box.get_attribute("aria-activedescendant")
        menu.locator("select").select_option("all")
        expect(box).to_be_focused()
        menu.get_by_role("switch").click()
        expect(box).to_be_focused()
        menu.get_by_role("button",name="文件",exact=True).click()
        expect(menu.locator("select")).to_have_count(0)
        box.press("Escape")
        expect(menu).to_have_count(0)
        box.fill("分析@auth")
        expect(menu.locator('[role="option"]')).to_have_count(1)
        box.press("Enter")
        expect(chips).to_have_count(1)
        expect(box).to_have_value("分析")
        expect(box).to_be_focused()
        box.fill("对照@main.ts 后文")
        box.evaluate("(e)=>{e.setSelectionRange(5,5);e.dispatchEvent(new MouseEvent('click',{bubbles:true}))}")
        expect(menu.get_by_text("main.ts",exact=True)).to_be_visible()
        box.press("Tab")
        expect(box).to_have_value("对照 后文")
        expect(chips).to_have_count(2)
        box.fill("继续@不存在")
        box.press("Enter")
        expect(box).to_have_value("继续@不存在")
        assert not posts, posts
        box.press("Escape")
        box.fill("继续abc")
        panel.get_by_role("button",name="引用文件或会话").click()
        expect(menu.get_by_text("工作记录 01",exact=True)).to_be_visible()
        menu.get_by_text("工作记录 01",exact=True).click()
        expect(chips).to_have_count(3)
        expect(box).to_be_focused()
        box.fill("继续@broken")
        expect(menu.get_by_text("文件查找失败",exact=False).first).to_be_visible()
        box.press("Escape")
        box.fill("继续")
        box.evaluate("""e=>{
          e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
          e.value="继续@auth";
          e.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}));
        }""")
        expect(menu).to_have_count(0)
        box.evaluate("""e=>e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))""")
        expect(menu.locator('[role="option"]')).to_have_count(1)
        box.press("Enter")
        expect(chips).to_have_count(3)
        box.fill("继续@src")
        expect(menu.get_by_text("tools/",exact=True)).to_be_visible()
        menu.get_by_text("tools/",exact=True).click()
        expect(chips).to_have_count(4)
        assert not errors, errors
        box.press("Alt+Enter")
        page.wait_for_timeout(500)
        assert posts and posts[-1][0].endswith("/inputs"),posts
        payload=posts[-1][1]
        assert [r["kind"] for r in payload["refs"]]==["file","file","session","dir"],payload
        assert payload["content"]=="继续",payload
        expect(chips).to_have_count(0)
        panel.locator(".msg-ref-chip").filter(has_text="上个会话").last.click()
        expect(page.locator(".chat-panel .message-flow").first).to_contain_text("摘要 29")
        expect(page.locator(".native-inline-mention")).to_have_count(0)
        assert not errors, errors
        print("通过", "窄屏" if narrow else "宽屏",area, "引用",payload["refs"],flush=True)
    finally:
        print("页面异常",errors,"投递数",len(posts),flush=True)
        page.screenshot(path=out/"last.png")
        page.close()


if __name__=="__main__":
    turns,history=base["catalog"][30]
    turns[-1].update(status="running",completed_at=None)
    history.pop()
    history[-3]["content"]["refs"]=[dict(kind="session",value="29",label="上个会话",project_label="测试",target_project_id=1,archived=False)]
    with sync_playwright() as main:
        browser=main.chromium.launch(headless=True)
        try:
            for narrow in (False,True):
                run(browser.new_page(viewport=dict(width=1250,height=840),service_workers="block"),narrow)
        finally:
            browser.close()
