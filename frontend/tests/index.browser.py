"""离线工作区索引页：实时进度、禁用项过滤、切库时旧结果不回流。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
a, b = "D:/tmp/甲", "D:/tmp/乙#2"


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    delayed, searches, reads, writes, errors = [], [], [], [], []
    read_failure = {"on": False}
    entries = [
        {"workspace": p, "name": n, "enabled": on, "status": "ready" if on else "off",
         "files": 2, "symbols": 3, "last_updated": None, "progress": 0, "error": None}
        for p, n, on in ((a, "甲项目", True), (b, "乙项目", True))
    ]

    def hit(name):
        return {"hits": [{"name": name, "kind": "function", "file_path": "test.ts", "line_start": 3, "line_end": 5}]}

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            return req.abort()
        if url.path == "/api/symbol-index/workspaces":
            reads.append(True)
            if read_failure["on"]:
                return req.fulfill(status=503, json={"error": {"code": "http_503", "message": "synthetic unavailable"}})
            return req.fulfill(json={"workspaces": entries})
        if url.path == "/api/symbol-index/search":
            args = parse_qs(url.query)
            searches.append(args)
            if args["workspace"] == [a]:
                delayed.append(req)
                return
            return req.fulfill(json=hit("乙项目函数"))
        if url.path in ("/api/symbol-index/disable", "/api/symbol-index/enable"):
            args = req.request.post_data_json
            assert args == {"workspace": b}
            writes.append([url.path, b])
            entries[1].update(enabled=url.path.endswith("enable"))
            return req.fulfill(json={"ok": True})
        if url.path == "/api/diagnostics/symbol-index/rebuild":
            assert parse_qs(url.query)["workspace"] == [b]
            writes.append([url.path, b])
            return req.fulfill(json={"ok": True, "submitted": True})
        if url.path.startswith("/api/"):
            return req.fulfill(json=base(url.path, False))
        file = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not file.is_file() or not file.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=file)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 820}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        page.set_default_timeout(7000)
        page.goto("http://local.ui/index.html", timeout=90000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click(timeout=30000)
        page.locator('.wb-settings button[data-page="index"]').click()
        panel = page.locator('[data-native-settings="index"]')
        panel.locator(".wi-row").nth(1).wait_for()
        count = len(reads)
        emit = """detail=>window.dispatchEvent(new CustomEvent('chatcoder:symbol-index-progress',{detail}))"""
        for num in range(1, 16):
            page.evaluate(emit, {"workspace": b, "status": "scanning", "files_scanned": num, "progress": num})
        panel.get_by_text("已发现 15 个文件", exact=False).wait_for()
        page.evaluate(emit, {"workspace": b, "status": "parsing", "files_scanned": 10, "files_total": 15, "progress": 70})
        panel.get_by_text("已解析 10 / 共 15 个文件", exact=False).wait_for()
        assert len(reads) == count
        page.evaluate(emit, {"workspace": b, "status": "ready", "progress": 100})
        page.wait_for_timeout(500)
        assert len(reads) == count + 1
        field = panel.locator('input[aria-label="检索符号"]')
        field.fill("模型")
        field.press("Enter")
        for _ in range(50):
            if delayed:
                break
            page.wait_for_timeout(35)
        assert delayed, searches
        panel.locator(".n-select").click()
        page.locator(".n-base-select-option").filter(has_text="乙项目").click()
        panel.get_by_role("button", name="检索", exact=True).click()
        panel.get_by_text("乙项目函数", exact=True).wait_for()
        delayed.pop().fulfill(json=hit("甲项目函数"))
        page.wait_for_timeout(300)
        assert panel.locator(".wi-hit").count() == 1 and "乙项目函数" in panel.inner_text()
        page.screenshot(path=str(out / "index.png"))
        row = panel.locator(".wi-row").nth(1)
        refresh = panel.get_by_role("button", name="刷新", exact=True)
        read_failure["on"] = True
        refresh.click()
        panel.locator('[data-index-error="error"]').wait_for(state="visible")
        assert row.is_visible() and not panel.locator(".wi-hit").count()
        assert field.is_disabled() and panel.get_by_role("button", name="检索", exact=True).is_disabled()
        assert row.get_by_role("button", name="查符号", exact=True).is_disabled()
        assert row.get_by_role("button", name="重建", exact=True).is_disabled()
        assert row.get_by_role("button", name="关闭索引", exact=True).is_disabled()
        assert len(searches) == 2 and len(writes) == 0
        read_failure["on"] = False
        refresh.click()
        panel.locator('[data-index-error="error"]').wait_for(state="hidden")
        assert field.is_enabled() and row.get_by_role("button", name="查符号", exact=True).is_enabled()
        for name in ("重建", "关闭索引", "开启索引"):
            row.get_by_role("button", name=name, exact=True).click()
            page.wait_for_timeout(300)
        assert len(writes) == 3 and not panel.locator(".wi-hit").count()
        for w in (960, 640):
            page.set_viewport_size({"width": w, "height": 710})
            page.wait_for_timeout(360)
            assert panel.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        page.set_viewport_size({"width": 1280, "height": 820})
        page.locator('.wb-settings button[data-page="diagnostics"]').click()
        panel.wait_for(state="detached")
        n = len(reads)
        page.evaluate(emit, {"workspace": b, "status": "ready"})
        page.wait_for_timeout(300)
        assert len(reads) == n
        browser.close()
    result = {"errors": errors, "queries": searches, "writes": writes, "listReads": len(reads),
              "incrementalEvents": 16, "lateResponseIgnored": True, "noPostUnmountRead": True}
    (out / "index.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print(result)
    assert not errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    opts = parser.parse_args()
    run(opts.dist.resolve(), opts.out.resolve())
