"""微应用目录普通构建门禁。API 和导入回执均在内存；不调用桌面、社区或真实文件。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).parent / "market.browser.py"))
button = fixture["button"]


def local(n):
    return {"appId": "note-" + str(n), "name": "本机便笺" + str(n), "version": "1.0.0",
            "description": "整理草稿和句读" * 8, "perms": ["read:example"], "sizeBytes": 12345,
            "installedVersions": ["1.0.0"], "origin": {"source": "import", "authorName": "演示"}}


def cloud(n):
    return dict(appId="note-" + str(n), name="社区便笺" + str(n), version="1.0.0",
                authorName="离线样本", desc="演示便笺与项目清单", size=150610, perms=["query:example"])


def trial(browser, dist, out, old, prior):
    page = browser.new_page(viewport={"width": 1250, "height": 790}, service_workers="block")
    page.set_default_timeout(9500)
    lane = "fallback" if old else "vue"
    rows = [local(1)]
    source = [cloud(i) for i in range(1, 1201)]
    pending, writes, reads, bad = [], [], [], []
    report = dict(lane=lane, writes=writes, reads=reads, bad=bad)
    first, stale = True, False

    def route(r):
        nonlocal first
        req = r.request
        u = urlsplit(req.url)
        target = u.path
        if u.hostname != "local.ui":
            bad.append("external")
            return r.abort()
        if req.method == "POST" and target in {"/api/community/install", "/api/microapps/import"}:
            writes.append(target)
            pending.append(r)
            return
        if req.method != "GET":
            bad.append((req.method, target))
            return r.abort()
        if target == "/api/microapps":
            reads.append("local")
            return r.fulfill(json={"apps": rows, "count": len(rows)})
        if target == "/api/community/list":
            reads.append("community")
            if first:
                first = False
                return pending.append(r)
            if stale:
                return r.fulfill(status=503, json={"message": "离线"})
            return r.fulfill(json={"apps": source, "enabled": True, "count": len(source), "stale": False})
        if target == "/api/market/browse":
            return r.fulfill(json={"items": [], "total": 0, "page": 1, "lastPage": 1, "categories": []})
        if target.startswith("/api/"):
            return r.fulfill(json=fixture["base"](target, False))
        asset = (dist / unquote(target.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_file() and asset.is_relative_to(dist) else r.abort()

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:120]))
    top = page.locator(".mkt-topbar")
    tabs = top.locator('[aria-label="拓展类型"] button')
    region = page.locator(".mkt-microapp")
    cards = region.locator(".mkt-card:not(.is-skeleton)")

    def wait_for(test):
        for _ in range(180):
            if test():
                return
            page.wait_for_timeout(40)
        raise AssertionError(report)

    def take(endpoint):
        wait_for(lambda: pending)
        assert len(pending) == 1
        pkt = pending.pop()
        assert urlsplit(pkt.request.url).path == "/api/" + endpoint
        return pkt

    def card(title):
        return cards.filter(has=page.get_by_text(title, exact=True))

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if old else ""), timeout=90000)
        if old:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        tabs.nth(3).click()
        expect(region).to_be_visible()
        wait_for(lambda: pending and "local" in reads)
        page.wait_for_timeout(800)
        report["firstLocal"] = card("本机便笺1").count()
        # 同一版本本机项与社区项只出现一次；上方未返回前本机项必须已可用。
        take("community/list").fulfill(json={"apps": source, "enabled": True, "count": len(source), "stale": False})
        expect(card("本机便笺1")).to_be_visible(timeout=30000)
        expect(card("本机便笺1")).to_contain_text("已发布", timeout=30000)
        expect(card("社区便笺1")).to_have_count(0)
        report["mounted"] = cards.count()
        if prior:
            return
        assert report["firstLocal"] == 1
        assert report["mounted"] <= 90
        first_action = button(card("本机便笺1"), "注入到输入框")
        first_action.press("End")
        last = button(card("社区便笺1200"), "安装")
        expect(last).to_be_focused()
        last.press("Home")
        expect(first_action).to_be_focused()
        assert cards.count() <= 90
        search = top.get_by_label("搜索市场", exact=True)
        search.fill("社区便笺1200")
        expect(cards).to_have_count(1)
        wait_for(lambda: not pending)
        start = len(reads)
        install = button(card("社区便笺1200"), "安装")
        install.click()
        reply = take("community/install")
        assert reply.request.post_data_json == {"appId": "note-1200", "version": "1.0.0"}
        expect(install).to_be_disabled()
        reply.fulfill(json={"appId": "mistake", "version": "1.0.0", "ok": True, "enabled": False})
        expect(page.get_by_text(re.compile("未能确认.*已安装")).last).to_be_visible()
        expect(install).to_be_enabled()
        expect(button(region, "注入到输入框")).to_have_count(0)
        assert len(writes) == 1
        start = len(reads)
        install.click()
        reply = take("community/install")
        rows.append(local(1200))
        search.fill("note-1200")
        reply.fulfill(json={"appId": "note-1200", "version": "1.0.0", "ok": True, "enabled": False})
        expect(button(card("本机便笺1200"), "注入到输入框")).to_be_enabled()
        expect(card("社区便笺1200")).to_have_count(0)
        assert reads[start:] == ["local"], reads[start:]
        # 无外部窗口。打开菜单后只检查入口，不点击查看、发布、运行、撤回等动作。
        button(card("本机便笺1200"), "本机便笺1200 更多操作").click()
        expect(page.get_by_text("查看界面", exact=True).last).to_be_visible()
        expect(page.get_by_text("发布到社区", exact=True)).to_have_count(0)
        page.keyboard.press("Escape")
        start = len(reads)
        upload = page.locator(".market-panel input.mkt-hidden-file")
        upload.set_input_files({"name": "offline.ccapp", "mimeType": "application/zip", "buffer": b"demo"})
        reply = take("microapps/import")
        button_import = button(top, "导入微应用包")
        expect(button_import).to_be_disabled()
        assert b"offline.ccapp" in reply.request.post_data_buffer
        rows.append(local(1300))
        reply.fulfill(json={"ok": True, "appId": "note-1300", "version": "1.0.0", "enabled": False,
                            "message": "已导入微应用库；默认不启用，需要到拓展页手动注入"})
        search.fill("note-1300")
        expect(button(card("本机便笺1300"), "注入到输入框")).to_be_enabled()
        expect(button_import).to_be_enabled()
        assert reads[start:] == ["local"], reads[start:]
        # 社区刷新失败时保留上次展示，明确显示失败；本机项可用。
        stale = True
        button(top, "刷新市场内容").click()
        expect(region).to_contain_text("无法读取社区")
        expect(button(card("本机便笺1300"), "注入到输入框")).to_be_enabled()
        search.fill("note-1200")
        page.set_viewport_size({"width": 320, "height": 620})
        page.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
        page.wait_for_timeout(450)
        sizes = card("本机便笺1200").evaluate("el=>[el.clientWidth,el.scrollWidth,el.clientHeight,el.scrollHeight]")
        report["narrow"] = sizes
        assert sizes[0] >= sizes[1] - 1 and sizes[2] >= sizes[3] - 1, sizes
        card("本机便笺1200").scroll_into_view_if_needed()
        page.wait_for_timeout(220)
        for name in ("注入到输入框", "本机便笺1200 更多操作"):
            action = button(card("本机便笺1200"), name)
            expect(action).to_be_in_viewport(ratio=0.98)
            assert action.evaluate("""el=>{const r=el.getBoundingClientRect();
              return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
                  &&el.scrollWidth<=el.clientWidth+1}""")
        assert not bad and not pending and len(writes) == 3
        page.screenshot(path=str(out / (lane + ".png")))
    finally:
        for request in pending:
            request.abort()
        (out / (lane + ".json")).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
        print(report, flush=True)
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--prior", action="store_true")
    args = p.parse_args()
    path = args.dist.resolve()
    assert not (path / "performance.html").exists()
    print("ordinary", sha256((path / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(browser, path, args.out, old, args.prior)
        browser.close()
