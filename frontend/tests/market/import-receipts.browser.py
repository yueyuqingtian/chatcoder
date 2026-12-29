"""不连接外部仓、不读真实配置。只以合成回执验证新旧入口的表单状态、错误重试和确认取消。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import re
import runpy
from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).parent / "market.browser.py"))
button = fixture["button"]


def verify(browser, path, out, old):
    page = browser.new_page(viewport={"width": 990, "height": 750}, service_workers="block")
    page.set_default_timeout(8000)
    lane = "legacy" if old else "vue"
    calls, pending, bad = [], [], []

    def route(r):
        req = r.request
        u = urlsplit(req.url)
        if u.hostname != "local.ui":
            bad.append("external")
            return r.abort()
        if req.method == "POST" and u.path in allowed:
            calls.append(u.path)
            pending.append(r)
            return
        if req.method != "GET":
            bad.append([req.method, u.path])
            return r.abort()
        if u.path == "/api/market/browse":
            return r.fulfill(json={"items": [], "total": 0, "page": 1, "lastPage": 1, "categories": []})
        if u.path.startswith("/api/"):
            return r.fulfill(json=fixture["base"](u.path, False))
        asset = (path / unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_file() and asset.is_relative_to(path) else r.abort()

    allowed = {"/api/plugins/install-dir", "/api/skills/import-local", "/api/skills/repos",
               "/api/mcp-servers/scan", "/api/mcp-servers"}
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:100]))
    modal = page.get_by_role("dialog")
    top = page.locator(".mkt-topbar")
    tabs = top.locator('[aria-label="拓展类型"] button')

    def expected(endpoint):
        for _ in range(120):
            if pending:
                assert len(pending) == 1 and calls[-1] == "/api/" + endpoint, calls
                return pending.pop()
            page.wait_for_timeout(40)
        raise AssertionError([endpoint, calls, bad])

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if old else ""), timeout=90000)
        if old:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()

        for n, action in enumerate(("安装", "导入", "导入")):
            tabs.nth(int(n > 0)).click()
            button(top, action + ("插件" if not n else "技能")).click()
            inputs = modal.locator("input:visible")
            expect(inputs).to_have_count(2)
            field = inputs.last if n == 2 else inputs.first
            value = "https://example.invalid/review.git" if n == 2 else "D:/offline/notes"
            field.fill(value)
            button(modal, action).click()
            endpoint = ("plugins/install-dir", "skills/import-local", "skills/repos")[n]
            route = expected(endpoint)
            expect(button(modal, "取消")).to_be_disabled()
            expect(field).not_to_be_editable()
            page.keyboard.press("Escape")
            expect(field).to_have_value(value)
            reply = [{"ok": False}, {"ok": True, "count": 2, "imported": ["chapter"], "skipped": []},
                     {"id": "bad", "url": "https://example.invalid/elsewhere.git"}][n]
            route.fulfill(json=reply)
            expect(button(modal, "取消")).to_be_enabled()
            expect(field).to_be_editable()
            expect(field).to_have_value(value)
            button(modal, "取消").click()
            expect(modal).to_have_count(0)
            assert len(calls) == n + 1 and not bad

        tabs.nth(2).click()
        button(top, "添加连接器").click()
        field = modal.locator("textarea")
        field.fill("草稿")
        button(modal, "扫描本机 MCP 配置").click()
        expect(modal.get_by_role("status")).to_contain_text("当前粘贴内容不会提交")
        assert len(calls) == 3
        button(modal, "取消").click()
        expect(field).to_have_value("草稿")
        expect(field).to_be_editable()
        assert len(calls) == 3
        button(modal, "扫描本机 MCP 配置").click()
        button(modal, "继续").click()
        expected("mcp-servers/scan").fulfill(json=[
            {"name": name, "transport": "http", "url": "https://example.invalid/offline", "args": []}
            for name in ("章节", "书页", "提纲")])
        a = expected("mcp-servers")
        assert a.request.post_data_json["is_active"] is False
        a.fulfill(json={"id": 11, "name": "章节", "is_active": False})
        b = expected("mcp-servers")
        b.fulfill(json={"id": 12, "name": "错误名称", "is_active": False})
        expect(modal.get_by_role("alert")).to_contain_text("已确认导入 1 项")
        expect(field).to_have_value("草稿")
        expect(button(modal, "确认导入")).to_be_disabled()
        expect(button(modal, "扫描本机 MCP 配置")).to_be_disabled()
        assert not bad and not pending and len(calls) == 6
        print(lane, "busy + three invalid receipts + confirm/cancel + partial failure OK", flush=True)
        page.screenshot(path=str(out / (lane + ".png")))
    finally:
        for request in pending:
            request.abort()
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    dist, out = args.dist.resolve(), args.out.resolve()
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for old in (False, True):
            verify(browser, dist, out, old)
        browser.close()
