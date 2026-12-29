"""手动导入和社区安装使用同一个本机登记窗口。全程合成回执，不接收外部连接。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

sample = runpy.run_path(str(Path(__file__).parent / "micro-catalog.browser.py"))
button, local, cloud = (sample[k] for k in ("button", "local", "cloud"))
package = {"name": "offline.ccapp", "mimeType": "application/zip", "buffer": b"example"}


def trial(browser, dist, out, old, prior):
    page = browser.new_page(viewport={"width": 1240, "height": 780}, service_workers="block")
    page.set_default_timeout(8000)
    lane = "old" if old else "vue"
    pending, writes, bad, rows = [], [], [], []
    stats = dict(lane=lane, writes=writes, bad=bad)

    def route(r):
        u = urlsplit(r.request.url)
        if u.hostname != "local.ui":
            bad.append("external")
            return r.abort()
        if r.request.method == "POST" and u.path in {"/api/community/install", "/api/microapps/import"}:
            writes.append(u.path)
            return pending.append(r)
        if r.request.method != "GET":
            bad.append((r.request.method, u.path))
            return r.abort()
        if u.path == "/api/microapps":
            return r.fulfill(json={"apps": rows, "count": len(rows)})
        if u.path == "/api/community/list":
            return r.fulfill(json={"apps": [cloud(1), cloud(2)], "count": 2, "enabled": True, "stale": False})
        if u.path == "/api/market/browse":
            return r.fulfill(json={"items": [], "total": 0, "page": 1, "lastPage": 1, "categories": []})
        if u.path.startswith("/api/"):
            return r.fulfill(json=sample["fixture"]["base"](u.path, False))
        asset = (dist / unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_file() and asset.is_relative_to(dist) else r.abort()

    page.route(re.compile("^https?://"), route)
    page.route_web_socket(re.compile("^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:120]))
    top = page.locator(".mkt-topbar")
    tabs = top.locator('[aria-label="拓展类型"] button')
    cards = page.locator(".mkt-microapp .mkt-card:not(.is-skeleton)")
    choose = page.locator(".market-panel input.mkt-hidden-file")
    action = button(top, "导入微应用包")

    def install(n):
        return button(cards.filter(has_text="社区便笺" + str(n)), "安装")

    def wait_for_pending():
        for _ in range(180):
            if pending:
                break
            page.wait_for_timeout(30)
        assert len(pending) == 1 and not bad, stats

    def respond(n):
        rows.append(local(n))
        pending.pop().fulfill(json={"appId": "note-" + str(n), "version": "1.0.0", "ok": True, "enabled": False})
        expect(button(cards.filter(has_text="本机便笺" + str(n)), "注入到输入框")).to_be_enabled()

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if old else ""), timeout=90000)
        if old:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        tabs.nth(3).click()
        expect(install(1)).to_be_enabled()
        install(1).click()
        wait_for_pending()
        expect(install(1)).to_be_disabled()
        stats["canChooseDuringInstall"] = action.is_enabled()
        # 模拟较早打开的文件选择器迟到，不能依赖按钮禁用才保证互斥。
        choose.set_input_files(package)
        page.wait_for_timeout(170)
        stats["overlap"] = len(pending)
        if prior:
            return
        assert not stats["canChooseDuringInstall"] and len(pending) == len(writes) == 1, stats
        tabs.nth(0).click()
        tabs.nth(3).click()
        expect(install(2)).to_be_visible()
        expect(install(2)).to_be_disabled()
        expect(action).to_be_disabled()
        install(2).dispatch_event("click")
        page.wait_for_timeout(120)
        assert len(writes) == 1
        respond(1)
        expect(action).to_be_enabled()
        choose.set_input_files(package)
        wait_for_pending()
        expect(action).to_be_disabled()
        expect(install(2)).to_be_disabled()
        choose.set_input_files(package)
        install(2).dispatch_event("click")
        page.wait_for_timeout(120)
        assert len(pending) == 1 and len(writes) == 2
        pending.pop().fulfill(status=409, json={"message": "仅合成：不予登记"})
        expect(action).to_be_enabled()
        expect(install(2)).to_be_enabled()
        choose.set_input_files(package)
        wait_for_pending()
        respond(3)
        expect(action).to_be_enabled()
        assert not bad and not pending and writes == ["/api/community/install"] + ["/api/microapps/import"] * 2
    finally:
        for request in pending:
            request.abort()
        (out / (lane + ".json")).write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf8")
        print(stats, flush=True)
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--prior", action="store_true")
    args = parser.parse_args()
    dist = args.dist.resolve()
    assert not (dist / "performance.html").exists()
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(browser, dist, args.out, old, args.prior)
        browser.close()
