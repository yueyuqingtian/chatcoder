"""普通构建：设置插件只在打开时载入，延迟模块不回挂；断开单页时仅由用户决定重试或兼容。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "workbench.browser.py"))["api"]
modules = ("Appearance", "AppearancePanel", "ClassicAbout", "About")


def trial(browser, dist, out, case):
    old = case.startswith("legacy")
    delay = case.endswith("late")
    page = browser.new_page(viewport={"width": 1250, "height": 760}, service_workers="block", reduced_motion="reduce")
    page.set_default_timeout(11500)
    calls, scripts, held, bad = [], [], [], []
    goal = "AppearancePanel" if old else "Appearance"
    target = "ClassicAbout" if old else "About"
    report = dict(case=case, scripts=scripts, bad=bad)
    def serve(r):
        u = urlsplit(r.request.url)
        if u.hostname != "local.ui" or r.request.method != "GET":
            bad.append([r.request.method, u.path])
            return r.abort()
        if u.path.startswith("/api/"):
            calls.append(u.path)
            return r.fulfill(json=api(u.path, False))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return r.abort()
        module = item.name.partition("-")[0]
        if item.suffix == ".js" and module in modules:
            scripts.append(module)
            if module == goal:
                if delay:
                    held.append((r, item))
                    return
                return r.fulfill(status=503, content_type="text/plain", body="offline setting fixture")
        return r.fulfill(path=item)

    page.route(re.compile("^https?://"), serve)
    page.route_web_socket(re.compile("^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:120]))
    def opened(label):
        current = page.locator(".ui-page-title").last
        expect(current).to_have_text(label)
        expect(page.locator(".settings-loading")).to_have_count(0)
        expect(page.locator("[data-settings-failed]")).to_have_count(0)
        expect(page.locator(".ui-page-cards").last).not_to_contain_text("此面板出现异常")

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if old else ""), timeout=95000)
        if old:
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            nav = page.locator(".settings-sidebar .sb-list button.sb-nav-item")
            appearance, about = [nav.filter(has_text=x).first for x in ("外观", "关于")]
        else:
            page.get_by_role("button", name="连接模型", exact=True).click()
            nav = page.locator(".wb-settings button[data-page]")
            appearance, about = [page.locator('.wb-settings button[data-page="' + x + '"]') for x in ("appearance", "about")]
        expect(nav).to_have_count(21)
        assert not scripts, scripts
        appearance.click()
        if delay:
            for _ in range(200):
                if held:
                    break
                page.wait_for_timeout(40)
            assert held and len(held) == 1
            expect(page.locator(".settings-loading")).to_be_visible()
            about.click()
            route, path = held.pop()
            route.fulfill(path=path)
            opened("关于")
            expect(about).to_have_attribute("aria-current", "page")
            page.wait_for_timeout(250)
            opened("关于")
            assert scripts == [goal, target] and len(held) == 0, scripts
            expect(page.locator(".world-grid,.wb-appearance")).to_have_count(0)
            appearance.click()
            opened("外观")
            expect(page.locator(".world-grid" if old else ".wb-appearance").first).to_be_visible()
            assert scripts == [goal, target]
        else:
            marker = "legacy" if old else "vue"
            failure = page.locator('[data-settings-failed="' + marker + '"]')
            again = failure.get_by_role("button", name="重试", exact=True)
            compat = failure.get_by_role("button", name="仅此页用兼容视图", exact=True)
            expect(failure).to_be_visible()
            assert scripts == [goal]
            again.click()
            expect(failure).to_be_visible()
            expect(again).to_have_count(0)
            expect(failure).to_contain_text("重试后仍未加载")
            assert 1 <= len(scripts) <= 2 and set(scripts) == {goal}
            if old:
                expect(compat).to_have_count(0)
                failure.get_by_role("button", name="仅此页试用新版视图", exact=True).click()
            else:
                compat.click()
            opened("外观")
            expect(page.locator(".wb-appearance" if old else ".world-grid")).to_be_visible()
            assert scripts[-1] == ("Appearance" if old else "AppearancePanel")
            assert urlsplit(page.url).query == ("legacy=1" if old else "")
            about.click()
            opened("关于")
            assert scripts[-1] == target
            if not old:
                expect(page.locator(".wb-about")).to_be_visible()
        assert not bad and not held
        report.update(reads=len(calls), finalUrl=urlsplit(page.url).query)
        print(case, scripts, "reads", len(calls), "bad", bad, flush=True)
    finally:
        for req, _ in held:
            req.abort()
        (out / (case + ".json")).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf8")
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    args = p.parse_args()
    dist = args.dist.resolve()
    assert not (dist / "performance.html").exists()
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for label in ("vue-late", "legacy-late", "vue-failure", "legacy-failure"):
            trial(browser, dist, args.out, label)
        browser.close()
