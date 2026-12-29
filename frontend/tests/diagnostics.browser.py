"""设置页的显式诊断、工作区级清理与全局清理。全程是假数据，阻断真实后端。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
workspace = "D:/临时 workspace/青 岛#1"
workspaces = [
    {"workspace": workspace, "file_count": 2, "size_mb": 0.1, "orphan_count": 0, "retention_days": 7},
    {"workspace": "D:/" + "long/" * 60, "file_count": 5, "size_mb": 0.3, "orphan_count": 2},
]


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    calls, cleans, errors = [], [], []
    checks = {"git": {"ok": True, "detail": "2.43"}, "runtime": {"ok": False, "detail": "离线"}}
    planned = []

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            return req.abort()
        if url.path == "/api/diagnostics":
            assert parse_qs(url.query) == {"include_checkpoint_inventory": ["1"]}
            calls.append(req.request.method)
            data = checks if len(calls) == 1 else [{"name": "git", "ok": True}]
            return req.fulfill(json=planned.pop(0) if planned else {"checks": data, "checkpoints": workspaces})
        if url.path == "/api/diagnostics/checkpoints/cleanup":
            assert req.request.method == "POST"
            scope = parse_qs(url.query)
            cleans.append(scope)
            result = {"kept": 2} if scope else {"deleted": 2}
            return req.fulfill(json={"ok": True, "results": [result]})
        if url.path.startswith("/api/"):
            return req.fulfill(json=base(url.path, False))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 820}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        page.set_default_timeout(8000)
        page.goto("http://local.ui/index.html", timeout=90000)
        page.locator('.wb-shell[data-native-shell="vue"]').wait_for()
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click(timeout=30000)
        page.locator('.wb-settings button[data-page="diagnostics"]').click()
        panel = page.locator('[data-native-settings="diagnostics"]')
        panel.wait_for()
        assert not calls and not cleans
        panel.get_by_role("button", name="开始检查").click()
        panel.get_by_text("1 项需关注 · 1 项正常").wait_for()
        assert panel.get_by_text("7 个文件 · 0.4 MB", exact=False).count() == 1
        page.screenshot(path=str(out / "diagnostics.png"))
        for width in (960, 640):
            page.set_viewport_size({"width": width, "height": 720})
            page.wait_for_timeout(360)
            assert panel.evaluate("el=>el.scrollWidth <= el.clientWidth+1")
            assert page.evaluate("document.documentElement.scrollWidth===innerWidth")
        page.set_viewport_size({"width": 1280, "height": 820})
        page.wait_for_timeout(350)
        single = panel.get_by_role("button", name="清理 " + workspace, exact=True)
        refresh = panel.get_by_role("button", name="运行诊断", exact=True)
        missing = panel.get_by_text("快照未核对", exact=False)
        global_clean = panel.get_by_role("button", name="清理 checkpoint", exact=True)
        confirm = page.get_by_role("button", name="确认清理", exact=True)
        single.click()
        confirm.wait_for()
        planned.append({"checks": checks, "checkpoint_inventory": "unavailable", "checkpoints": []})
        # Force a new check while the original prompt is still mounted. It must
        # expire the old action, even if an already-scheduled click reaches the handler.
        refresh.evaluate("element=>element.click()")
        missing.wait_for()
        panel.get_by_text("1 项需关注 · 1 项正常").wait_for()
        assert not confirm.count() and not single.count() and not global_clean.count()
        assert not panel.get_by_text("7 个文件 · 0.4 MB", exact=False).count() and not cleans
        for sweep, payload in enumerate((
            {"checkpoint_inventory": "unrecognized", "checkpoints": workspaces},
            {"checkpoints": [workspaces[0], {"workspace": " "}]},
        )):
            header = "partial %s" % sweep
            planned.append({"checks": {"git": {"ok": True, "detail": header}}, **payload})
            refresh.click()
            panel.get_by_text(header, exact=True).wait_for()
            missing.wait_for()
            assert not global_clean.count() and not single.count() and not confirm.count() and not cleans
        planned.append({"checks": checks, "checkpoints": []})
        refresh.click()
        missing.wait_for(state="detached")
        panel.get_by_text("1 项需关注 · 1 项正常").wait_for()
        assert not global_clean.count() and not single.count()
        refresh.click()
        single.wait_for()
        single.click()
        page.get_by_role("button", name="取消", exact=True).last.click()
        page.wait_for_timeout(300)
        assert not cleans
        single.click()
        page.get_by_role("button", name="确认清理", exact=True).click()
        panel.get_by_text("仍在 7 天保留期内", exact=False).wait_for()
        panel.get_by_text("全部 1 项正常").wait_for()
        assert cleans == [{"workspace": [workspace]}]
        panel.get_by_role("button", name="清理 checkpoint", exact=True).click()
        page.get_by_role("button", name="确认清理", exact=True).click()
        panel.get_by_text("已清理 2 个 checkpoint 文件。").wait_for()
        expect(global_clean).to_be_enabled()
        panel.locator('[role="alert"]').wait_for(state="detached")
        assert len(calls) == 8 and calls == ["GET"] * 8
        assert cleans == [{"workspace": [workspace]}, {}]
        browser.close()
    result = {"errors": errors, "analyze": calls, "clean": cleans, "cancelledBeforeWrite": True,
              "partialInventoryGate": True, "widths": [640, 960, 1280]}
    (out / "diagnostics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print(result)
    assert not errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    opts = parser.parse_args()
    run(opts.dist.resolve(), opts.out.resolve())
