"""在封闭的 Chromium 页面内打开 Vue 桌面壳和真实业务面板；不启动 shell、IPC、外部程序或服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy
from playwright.sync_api import sync_playwright


shared = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
fixture = shared["fixture"]
menu = ["task-summary", "workflow", "files", "git", "browser", "terminal", "debug", "side"]


def run(dist, out):
    out.mkdir(parents=True, exist_ok=True)
    errors, unexpected, checks = [], [], []

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            unexpected.append(url.scheme)
            return req.abort()
        if url.path.startswith("/api/"):
            result = fixture(url.path)
            if "/debug/" in url.path and url.path.endswith("/breakpoints"):
                result = {"breakpoints": []}
            if url.path.endswith("/messages/page") and "thread_id" in url.query:
                result = {"items": [], "context": [], "has_before": False, "has_after": False,
                          "before_id": None, "after_id": None, "revision": 0, "boundary_turn_ids": []}
            if url.path.endswith("/messages") and "thread_id" in url.query:
                result = []
            if url.path in ("/api/git/status-all", "/api/git/status"):
                result = {"root": "D:/sample/site", "branch":"main", "state":"normal", "ahead":0, "behind":0,
                          "staged": [], "unstaged": [], "conflicts": [], "untracked": [], "clean":True,
                          "detached":False, "upstream":None, "oid":None, "repos":[]}
            if url.path == "/api/git/branches":
                result = {"local": [], "remote": []}
            if url.path in ("/api/browser/bookmarks", "/api/browser/history"):
                result = {"items": [], "folders": [], "total": 0}
            if url.path == "/api/git/log":
                result = []
            if url.path in ("/api/preview/children", "/api/projects/1/tree"):
                result = {"path": "D:/sample/site", "children": [{"name":"sample.md", "path":"D:/sample/site/sample.md", "type":"file"}]}
            if url.path.endswith("/permissions"):
                result = {"permissions": []}
            return req.fulfill(json=result)
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1560, "height": 920}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda err: errors.append(str(err)[:260]))
        page.on("console", lambda msg: errors.append(msg.text[:280]) if msg.type == "error" else None)
        page.set_default_timeout(6500)

        def check(panel):
            page.wait_for_timeout(475)
            row = page.evaluate("""name=>{
              const shell = document.querySelector('.wb-shell');
              const pane = shell.querySelector('.app-pane-right');
              const active = pane.querySelector('.rp-content > [role=tabpanel]:not([aria-hidden=true])');
              const box = active?.getBoundingClientRect();
              return {name, width:innerWidth, selected:active?.dataset.panelKey??null,
                      bounds:box && [box.x,box.y,box.width,box.height].map(Math.round),
                      visible:active?.childElementCount||0, overflow:document.documentElement.scrollWidth-innerWidth,
                      alert:[...document.querySelectorAll('[role=alert]')].filter(x=>x.offsetHeight).map(x=>x.innerText.slice(0,90))};
            }""", panel)
            print(row, flush=True)
            checks.append(row)
            assert row["selected"] == panel and row["bounds"][2] > 100 and row["bounds"][3] > 100, row
            assert not row["alert"] and row["visible"] and not row["overflow"], row

        try:
            page.goto("https://local.ui/performance.html?panels=1", wait_until="load", timeout=90000)
            page.locator(".wb-shell").wait_for(timeout=30000)
            page.locator(".sb-session-title").first.click()
            page.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
            toggle = page.locator(".wc-slot-panel button").first
            if toggle.get_attribute("aria-expanded") != "true":
                toggle.click()
            panel = page.locator(".app-pane-right:not(.collapsed)")
            panel.wait_for()
            for key in menu:
                panel.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
                page.locator(f'.rp-menu-add [data-panel-key="{key}"]').click()
                check(key)
            for key in ("subagent", "microapp"):
                page.evaluate("id => syntheticPanel(id)", key)
                check(key)
            assert panel.locator('.rp-tabs [role=tab]').count() == 10
            panel.locator('.rp-tabs [role=tab][aria-selected="true"]').press("Home")
            check("task-summary")
            panel.locator('.rp-tabs [role=tab][aria-selected="true"]').press("End")
            check("microapp")
            panel.locator('.rp-tabs [role=tab][aria-selected="true"]').press("ArrowRight")
            check("task-summary")
            page.screenshot(path=str(out / "panels.png"))
            page.set_viewport_size({"width": 640, "height": 680})
            page.locator('.wb-shell[data-size="sm"]').wait_for()
            if toggle.get_attribute("aria-expanded") != "true":
                toggle.click()
            check("task-summary")
            page.screenshot(path=str(out / "panels-small.png"))
            toggle.click()
            page.locator(".app-pane-right.collapsed").wait_for(state="attached")
            page.locator(".chat-panel .message-flow").first.wait_for()
        except BaseException:
            print("面板异常", errors[:5], unexpected[:3], page.locator("body").inner_text()[-580:], flush=True)
            page.screenshot(path=str(out / "panels-failure.png"))
            raise
        finally:
            browser.close()
    print("页面错误", errors[:5], "外部请求", unexpected[:5])
    report = {"checks": checks, "errors": errors, "unexpected": unexpected}
    (out / "panels.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    assert len(checks) == 14 and not errors and not unexpected


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    run(args.dist.resolve(), args.out.resolve())
