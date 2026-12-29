"""plan-20261216-letterpress：在真正的工作台壳里检查阅读索引、查找、项目和会话行。
复用 sessions.browser.py 的项目/会话合成数据。不会连接任何本机服务。
"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

suite = runpy.run_path(str(Path(__file__).resolve().parents[1]/"sessions.browser.py"))
probe = runpy.run_path(str(Path(__file__).with_name("state.browser.py")))["PROBE"]


def run(dist, out):
    assert (dist/"index.html").is_file()
    out.mkdir(parents=True,exist_ok=True)
    rows, errors = {}, []

    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui":
            return req.abort()
        if u.path.startswith("/api/"):
            search = re.fullmatch(r"/api/turns/sessions/(\d+)/messages/search", u.path)
            if search:
                data=suite["catalog"][int(search[1])][1]
                hits=[dict(id=m["id"], turn_id=m["turn_id"], snippet=m["content"]["text"]) for m in data[-3::2]]
                return req.fulfill(json=dict(items=hits,has_more=False))
            return req.fulfill(json=suite["fixture"](u.path))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        page=b.new_page(viewport={"width":1440,"height":900},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:200]))
        page.set_default_timeout(7500)
        page.goto("https://local.ui/index.html",wait_until="load",timeout=90000)
        page.locator(".wb-shell").wait_for(timeout=30000)
        page.wait_for_timeout(800)

        def size(w):
            page.set_viewport_size({"width":w,"height":900 if w>860 else 740})
            page.wait_for_timeout(320)

        def examine(name,target):
            page.mouse.move(2,2)
            page.evaluate("document.activeElement?.blur()")
            target.scroll_into_view_if_needed()
            page.wait_for_timeout(100)
            idle=target.evaluate(probe)
            target.hover()
            page.wait_for_timeout(260)
            over=target.evaluate(probe)
            page.mouse.move(2,2)
            page.keyboard.press("Tab")
            target.focus()
            page.wait_for_timeout(260)
            focus=target.evaluate(probe)
            rows[name]=dict(idle=idle,hover=over,focus=focus)
            print(name,idle["geometry"],over["geometry"],focus["geometry"],focus["focus"],focus["hit"],flush=True)
            page.screenshot(path=str(out/(name+".png")))
            assert focus["focus"] and focus["hit"] and over["hover"],name
            assert idle["geometry"]==over["geometry"]==focus["geometry"],name
            assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")

        project=page.locator(".sb-project-name").first
        session=page.locator(".sb-session-title").first
        if not session.count():
            project.click()
        examine("project",project)
        examine("session",session)
        session.click()
        page.locator(".chat-panel .message-flow-outer").first.wait_for()
        page.locator(".chat-panel .message-flow").get_by_text(re.compile("轮次 50")).first.wait_for()
        page.locator(".titlebar-more-btn").click()
        page.get_by_text("切换阅读索引",exact=True).click()
        page.locator(".reader-scroll").wait_for()
        for w in (1440,860,718,640):
            size(w)
            target=page.locator("button.reader-round").last
            awaitable=page.locator(".reader-scroll").first
            awaitable.evaluate("e=>e.scrollTop=e.scrollHeight")
            page.wait_for_timeout(260)
            examine("reader-"+str(w),target)
            assert page.locator(".reader-row").count()<=40
        page.keyboard.press("Enter")
        page.locator(".chat-panel .message-flow-outer").first.wait_for()
        page.wait_for_timeout(420)
        page.keyboard.press("Control+f")
        finder=page.get_by_role("search",name="查找会话")
        field=finder.get_by_role("textbox",name="搜索消息内容")
        field.fill("摘要")
        finder.get_by_text("1/2",exact=True).wait_for()
        for w in (640,718,860,1440):
            size(w)
            examine("find-"+str(w),finder.get_by_role("button",name="下一个"))
            assert finder.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
            assert field.input_value()=="摘要"
        page.keyboard.press("Enter")
        finder.get_by_text("2/2",exact=True).wait_for()
        field.press("Escape")
        finder.wait_for(state="detached")
        assert page.evaluate("document.activeElement.classList.contains('message-flow')")
        b.close()
    (out/"reading.json").write_text(json.dumps(dict(rows=rows,errors=errors),ensure_ascii=False,indent=2),encoding="utf8")
    assert not errors, errors

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    run(a.dist.resolve(),a.out.resolve())
