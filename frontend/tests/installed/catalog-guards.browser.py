"""两壳目录异常：并发点击、错误回执、联动缺失、移除后仍在；全程内存网络。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

API = runpy.run_path(str(Path(__file__).resolve().parents[1] / "workbench.browser.py"))["api"]


def button(root, label):
    return root.get_by_role("button", name=label, exact=True)


def trial(browser, dist, out, legacy):
    page = browser.new_page(viewport={"width": 1280, "height": 800}, service_workers="block")
    writes, blocked, held = [], [], []
    phase = "start"
    page.set_default_timeout(9000)

    def serve(r):
        req = r.request
        u = urlsplit(req.url)
        if u.hostname != "local.ui":
            blocked.append("external")
            return r.abort()
        if req.method == "PATCH" and u.path == "/api/plugins/writing/enabled":
            assert req.post_data_json == {"enabled": False}
            writes.append("disable")
            if phase == "delay":
                held.append(r)
                return
            assert phase == "inconsistent"
            return r.fulfill(json={"ok": True, "enabled": False, "name": "writing"})
        if req.method == "DELETE" and u.path == "/api/plugins/writing":
            assert phase == "retained"
            writes.append("remove")
            return r.fulfill(json={"ok": True, "name": "writing"})
        if req.method != "GET":
            blocked.append(req.method + " " + u.path)
            return r.abort()
        if u.path == "/api/plugins/installed":
            return r.fulfill(json=[dict(name="writing", installed=True, displayName="章节助手",
                                        enabled=phase in ("start", "delay", "wrong"))])
        if u.path == "/api/mcp-servers" and u.query == "summary=true":
            return r.fulfill(json=[dict(id=55, name="writing:counter", source="plugin", display_name="计数",
                                        is_active=True, transport="http")])
        if u.path.startswith("/api/"):
            return r.fulfill(json=API(u.path, False))
        local = (dist / unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=local) if local.is_file() and local.is_relative_to(dist) else r.abort()

    page.route(re.compile(r"^https?://"), serve)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: blocked.append(str(e)[:120]))
    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        if legacy:
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator(".app-pane-left").get_by_text(re.compile("^(拓展|扩展|扩展管理)$")).first.click()
        else:
            button(page, "连接模型").click()
            page.locator('.wb-settings [data-page="extensions"]').click()
        row = page.locator(".inst-row" if legacy else "[data-entry]").filter(has_text="章节助手")
        control = row.get_by_role("switch")
        expect(control).to_have_attribute("aria-checked", "true")
        phase = "delay"
        control.click()
        expect(control).to_be_disabled()
        point = control.bounding_box()
        for _ in range(4):
            page.mouse.click(point["x"] + point["width"] / 2, point["y"] + point["height"] / 2)
        assert len(held) == 1 and writes == ["disable"]
        phase = "wrong"
        held.pop().fulfill(json={"ok": True, "name": "other", "enabled": False})
        message = page.get_by_text("无法确认启停结果，请刷新目录核对当前状态。", exact=True)
        expect(message).to_be_visible()
        expect(control).to_be_enabled()
        expect(control).to_have_attribute("aria-checked", "true")
        # 首次提示自行退出后再试，以免重复提示去重遮掩第二项失败。
        expect(message).to_have_count(0, timeout=10000)
        phase = "inconsistent"
        control.click()
        expect(control).to_have_attribute("aria-checked", "false")
        expect(message).to_be_visible()
        expect(page.get_by_role("switch", name="计数 启用状态")).to_have_attribute("aria-checked", "true")
        phase = "retained"
        button(row, "移除").click()
        button(page, "卸载").click()
        expect(page.get_by_text("无法确认移除结果，请刷新目录核对。", exact=True)).to_be_visible()
        expect(control).to_be_visible()
        assert writes == ["disable", "disable", "remove"] and not blocked, (writes, blocked)
        result = {"legacy": legacy, "writes": writes, "delayedClicks": 4, "mismatch": True,
                  "linkedStateGuard": True, "retained": True, "unexpected": blocked}
        print(result)
        (out / ("legacy.json" if legacy else "vue.json")).write_text(json.dumps(result, indent=2), encoding="utf8")
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(chromium, args.dist.resolve(), args.out.resolve(), old)
        chromium.close()
