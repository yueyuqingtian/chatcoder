"""普通入口 × 两壳，市场写入回执与登记别名。只派发固定内存 HTTP，不读本机目录、不执行插件。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).parent / "market.browser.py"))
button = base["button"]


def trial(browser, dist, out, legacy, conflicts):
    page = browser.new_page(viewport={"width": 1170, "height": 810}, service_workers="block")
    page.set_default_timeout(8000)
    lane = "fallback" if legacy else "vue"
    mode, active = "alias", True
    pending, writes, reads, bad = [], [], [], []

    def installed():
        rows = [{"name": "paper", "marketId": "edition", "installed": True, "enabled": active}]
        if mode == "collision":
            rows.append(dict(rows[0], name="review"))
        return rows

    def browse():
        source = base["result"]({"kind": "plugin"})
        remote = dict(base["item"]("plugin", 1), id="plugin:edition", marketId="edition", localId=None,
                      group=None, source="qoder", displayName="书页·市场", name="remote-name", enabled=active)
        local = dict(remote, id="plugin:local:paper", marketId=None, source="local", group="local",
                     name="paper", displayName="书页·本机")
        sample = dict(base["item"]("plugin", 2), id="plugin:next", name="other", displayName="另册")
        rows = [local, remote, sample]
        if conflicts:
            remote["localName"] = "paper"
            rows.append(dict(remote, id="plugin:ambiguous", marketId="ambiguous", name="dangling",
                             localName=None, localConflict=True, displayName="同名待核对"))
        return dict(source, ok=True, kind="plugin", items=rows, page=1, lastPage=1, total=len(rows))

    def route(r):
        req = r.request
        u = urlsplit(req.url)
        if u.hostname != "local.ui":
            bad.append("external")
            return r.abort()
        api = u.path.startswith("/api/")
        target = u.path[5:] + ("?" + u.query if u.query else "")
        if req.method != "GET":
            writes.append([req.method, u.path])
            if req.method == "PATCH" and target == "plugins/paper/enabled":
                assert req.post_data_json == {"enabled": not active}
                if mode == "alias":
                    pending.append(r)
                    return
                return r.fulfill(json={"ok": True, "name": "wrong" if mode == "wrong" else "paper",
                                      "enabled": not active})
            if req.method == "POST" and target == "market/install":
                assert req.post_data_json["ident"] == "next"
                if mode == "failed":
                    return r.fulfill(json={"ok": False, "kind": "plugin", "name": "other"})
                return r.fulfill(json={"ok": True, "kind": "plugin", "name": "other"})
            bad.append((req.method, u.path))
            return r.abort()
        if api:
            if u.path == "/api/market/browse":
                reads.append(["browse", mode])
                return r.fulfill(json=browse())
            if target == "plugins/installed":
                reads.append(["installed", mode])
                return r.fulfill(json=installed())
            if target in ("skills?summary=true", "mcp-servers?summary=true"):
                rows = [{"name": "paper:proof", "source": "plugin", "is_active": active, "id": 83}]
                reads.append([target, mode])
                return r.fulfill(json=rows)
            return r.fulfill(json=base["base"](u.path, False))
        asset = (dist / unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_file() and asset.is_relative_to(dist) else r.abort()

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda error: bad.append(str(error)[:120]))
    cards = page.locator(".market-panel .mkt-card")

    def card(title):
        return cards.filter(has=page.get_by_text(title, exact=True))

    remote, local = [card(title).get_by_role("switch") for title in ("书页·市场", "书页·本机")]

    def check(enabled):
        for switch in (remote, local):
            expect(switch).to_have_attribute("aria-checked", str(enabled).lower())
            expect(switch).to_have_attribute("aria-disabled", "false")

    def wait_for(fn):
        for _ in range(160):
            if fn():
                return
            page.wait_for_timeout(30)
        raise AssertionError((mode, writes, reads, bad))

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        if legacy:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        expect(cards).to_have_count(4 if conflicts else 3)
        if conflicts:
            blocked = card("同名待核对")
            expect(button(blocked, "核对已安装")).to_be_visible()
            expect(blocked.get_by_role("switch")).to_have_count(0)
            blocked.get_by_text("同名待核对", exact=True).first.click()
            modal = page.get_by_role("dialog")
            expect(modal).to_contain_text("对应多个本机条目")
            expect(button(modal, "核对已安装")).to_be_visible()
            for forbidden in ("安装到本机", "启用", "停用", "卸载", "删除"):
                expect(button(modal, forbidden)).to_have_count(0)
            page.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            assert not writes
        check(True)
        remote.click()
        wait_for(lambda: pending)
        assert len(pending) == len(writes) == 1 and not bad
        # Naive Switch 是 div[role=switch]，不是带 disabled 属性的 button。
        # 除检查实际辅助属性和退出 Tab 队列，还向这两处各派发一次点击，确认没有第二次写入。
        for switch in (local, remote):
            expect(switch).to_have_attribute("aria-disabled", "true")
            assert switch.evaluate("el=>el.tabIndex") < 0
            switch.dispatch_event("click")
        page.wait_for_timeout(120)
        assert len(writes) == 1 and not bad
        active = False
        pending.pop().fulfill(json={"ok": True, "enabled": False, "name": "paper"})
        check(False)
        assert reads.count(["browse", "alias"]) == 1, reads
        # 模态确认写入前重新识别唯一登记；歧义、错名回执、旧清单三种情况都不预置成功。
        for mode, expected in (("collision", 1), ("wrong", 2), ("stale", 3)):
            remote.click()
            button(page, "继续").click()
            wait_for(lambda: ["browse", mode] in reads)
            expect(page.get_by_text(re.compile("未能确认这次变更")).last).to_be_visible()
            check(False)
            assert len(writes) == expected and not bad, (mode, writes, bad)
        for mode, expected in (("failed", 4), ("missing", 5)):
            target = button(card("另册"), "安装 另册")
            target.click()
            wait_for(lambda: ["browse", mode] in reads)
            expect(target).to_be_enabled()
            expect(card("另册").get_by_role("switch")).to_have_count(0)
            assert len(writes) == expected and not bad
        assert ["installed", "missing"] in reads and ["installed", "failed"] not in reads
        if conflicts:
            button(card("同名待核对"), "核对已安装").click()
            expect(page.locator(".inst-page")).to_be_visible()
            assert len(writes) == 5 and not bad
        print(lane, "conflict" if conflicts else "old-DTO", "alias + busy + collision + wrong identity + stale catalog + explicit failure + missing receipt OK",
              flush=True)
    finally:
        for r in pending:
            r.abort()
        stats = dict(mode=mode, reads=reads, writes=writes, bad=bad)
        (out / (lane + ".json")).write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf8")
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--conflicts", action="store_true")
    args = p.parse_args()
    path = args.dist.resolve()
    assert not (path / "performance.html").exists()
    print("ordinary", sha256((path / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(b, path, args.out, old, args.conflicts)
        b.close()
