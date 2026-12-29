"""主入口离线故障注入：只截获隔离页面的首包，未打开真实用户资料。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright, expect


api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist, out):
    html = (dist / "index.html").read_text(encoding="utf-8")
    entry = re.search(r'<script[^>]*type="module"[^>]*src="\./assets/([^"]+)"', html).group(1)
    url = "https://local.ui/index.html?entry=demo#draft"
    pending, unexpected, errors, steps = [], [], [], []
    mode = "missing"
    attempts = 0

    def route(req):
        nonlocal attempts
        loc = urlsplit(req.request.url)
        if loc.hostname != "local.ui" or req.request.method != "GET":
            unexpected.append((loc.hostname, req.request.method, loc.path))
            return req.abort()
        if loc.path.startswith("/api/"):
            return req.fulfill(json=api(loc.path, False))
        path = (dist / unquote(loc.path.lstrip("/"))).resolve()
        if not path.is_relative_to(dist) or not path.is_file():
            return req.abort()
        if loc.path == "/assets/" + entry:
            attempts += 1
            if mode == "missing":
                return req.abort()
            if mode == "throw":
                return req.fulfill(content_type="text/javascript", body="throw Error('synthetic-entry');")
            if mode == "delayed":
                pending.append((req, path))
                return
        return req.fulfill(path=path)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 390, "height": 540}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:120]) if str(e) != "synthetic-entry" else None)
        page.set_default_timeout(30000)
        panel = page.locator("#boot-state")
        message = page.locator("#boot-message")
        actions = page.locator("#boot-actions")
        retry = page.get_by_role("button", name="重新加载")
        legacy = page.get_by_role("button", name="用兼容布局打开")

        def verify(legacy_mode):
            page.locator(".app-center").first.wait_for(timeout=60000)
            expect(panel).to_have_count(0)
            expect(page.locator("#root[aria-busy]")).to_have_count(0)
            expect(page.locator(".wb-shell")).to_have_count(0 if legacy_mode else 1)
            loc = urlsplit(page.url)
            assert loc.fragment == "draft" and "entry=demo" in loc.query
            assert ("legacy=1" in loc.query) == legacy_mode

        page.goto(url, wait_until="load")
        expect(message).to_have_attribute("role", "alert")
        expect(retry).to_be_visible()
        expect(legacy).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert attempts == 1
        steps.append("missing")
        mode = "normal"
        retry.click()
        verify(False)
        steps.append("retry")
        mode = "throw"
        page.goto(url.replace("#draft", "&case=throw#draft"), wait_until="load")
        expect(message).to_have_attribute("role", "alert")
        assert "synthetic-entry" not in panel.inner_text()
        steps.append("throw")
        mode = "normal"
        legacy.click()
        verify(True)
        steps.append("compatibility")
        mode = "missing"
        page.reload(wait_until="load")
        expect(retry).to_be_visible()
        expect(legacy).to_be_hidden()
        steps.append("no-loop")
        mode = "delayed"
        page.goto(url, wait_until="commit")
        expect(message).to_have_text("正在打开工作台…", timeout=6500)
        expect(actions).to_be_hidden()
        count = attempts
        expect(actions).to_be_visible(timeout=22000)
        expect(message).to_contain_text("继续等待")
        assert attempts == count and len(pending) == 1 and page.url == url
        steps.append("wait")
        mode = "normal"
        req, path = pending.pop()
        req.fulfill(path=path)
        verify(False)
        steps.append("resume")
        browser.close()
    result = dict(steps=steps, attempts=attempts, errors=errors, unexpected=unexpected)
    out.mkdir(parents=True, exist_ok=True)
    (out / "boot.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(result)
    assert not errors and not unexpected and attempts == 6


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    run(args.dist.resolve(), args.out.resolve())
