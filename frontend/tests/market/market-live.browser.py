"""市场两入口 × 两个隔离 HTTP 服务。缓存数据；只登记未启用的文本样本，拒绝网络和扫描。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

HERE = Path(__file__).resolve().parent
api = runpy.run_path(str(HERE.parent / "workbench.browser.py"))["api"]
helper = runpy.run_path(str(HERE.parent / "installed/ordinary_inventory.py"))
browsers = [helper["BROWSE"].format(k) for k in ("plugin", "skill", "connector")]


def button(root, label):
    return root.get_by_role("button", name=label, exact=True)


def trial(browser, dist, out, side, legacy, invoke, seed):
    label = side + ("-legacy" if legacy else "-vue")
    page = browser.new_page(viewport={"width": 1280, "height": 820}, service_workers="block")
    page.set_default_timeout(9000)
    writes, reads, hashes, bad, unrelated = [], [], {}, [], []
    stage = False
    initial, mapping = [], {}
    summary = (f"skills?summary=true&id={seed['manual']}", "mcp-servers?summary=true&id=2")

    def serve(r):
        u = urlsplit(r.request.url)
        method = r.request.method
        name = u.path[5:] + ("?" + u.query if u.query else "")
        if u.hostname != "local.ui":
            bad.append("external")
            return r.abort()
        if method == "GET" and name in (*browsers, *helper["PAGES"], *summary):
            reads.append(name)
            data = invoke("GET", name)
            if seed.get("aliases") and name in browsers[:2]:
                cards = data["items"]
                if name == browsers[0]:
                    assert len(cards) == data["installedCount"] == 1
                    item, = cards
                    assert item["name"] == "paper-translation" and item["localName"] == "paper"
                    assert item["localId"] is None and "localConflict" not in item
                    mapping["plugin"] = [item["id"], item["name"], item["localName"]]
                else:
                    remote, = [c for c in cards if c["id"] == "skill:proof-two"]
                    assert remote["localConflict"] is True and remote["localName"] is None
                    assert remote["localId"] is None and remote["enabled"] is False
                    assert remote["installed"] is True
                    actual = {c["localId"] for c in cards if c.get("group") == "local"}
                    assert actual.issuperset({seed["manual"], seed["second"]})
                    mapping["conflict"] = [remote["id"], sorted(actual)]
        elif (method, name) in {("PATCH", "plugins/paper/enabled"), ("PATCH", "skills/" + str(seed["manual"])),
                                  ("POST", "market/install"), ("DELETE", "mcp-servers/2")}:
            payload = r.request.post_data_json if r.request.post_data else None
            writes.append([method, name, payload])
            data = invoke(method, name, payload)
        elif method != "GET" or u.path.startswith("/api/market/"):
            bad.append((method, u.path))
            return r.abort()
        elif u.path.startswith("/api/"):
            if u.path in {"/api/projects", "/api/sessions", "/api/models", "/api/providers",
                                    "/api/sessions/subsession-index"}:
                (unrelated if stage else initial).append(name)
            return r.fulfill(json=api(u.path, False))
        else:
            item = (dist / unquote(u.path.lstrip("/"))).resolve()
            if item.is_file() and item.is_relative_to(dist):
                return r.fulfill(path=item)
            return r.abort()
        key = f"{len(writes)}:{name}"
        digest = sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        assert hashes.setdefault(key, digest) == digest
        return r.fulfill(json=data)

    page.route(re.compile(r"^https?://"), serve)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:110]))
    panel = page.locator(".market-panel")
    kinds = panel.locator('.mkt-topbar [aria-label="拓展类型"] button')
    modal = page.get_by_role("dialog")

    def card(title):
        return panel.locator(".mkt-card").filter(has=page.get_by_text(title, exact=True)).first

    def toggle(title, enabled):
        control = card(title).get_by_role("switch")
        expect(control).to_have_attribute("aria-checked", str(enabled).lower())
        return control

    def detail(title):
        card(title).get_by_text(title, exact=True).first.click()
        expect(modal.first).to_be_visible()

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        if legacy:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        plugin = toggle("文稿笔记", False)
        # 左侧栏初始归档数在 240ms 后取数。进入实际操作前等它完成；不排除操作后任何会话读取。
        if legacy:
            for _ in range(200):
                if any("archived_only=true" in x for x in initial):
                    break
                page.wait_for_timeout(25)
            assert any("archived_only=true" in x for x in initial), initial
        stage = True
        plugin.click()
        expect(page.locator(".ui-dialog-message")).to_contain_text("连接器")
        button(page, "取消").click()
        expect(page.locator(".ui-dialog-message")).to_have_count(0)
        assert not writes
        plugin.click()
        button(page, "继续").click()
        toggle("文稿笔记", True)
        detail("文稿笔记")
        button(modal.first, "停用").click()
        expect(button(modal.first, "启用")).to_be_enabled()
        button(modal.first, "启用").click()
        expect(page.locator(".ui-dialog-message")).to_contain_text("连接器")
        button(page, "取消").click()
        expect(page.locator(".ui-dialog-message")).to_have_count(0)
        expect(button(modal.first, "启用")).to_be_enabled()
        page.keyboard.press("Escape")
        expect(modal).to_have_count(0)
        assert writes == [["PATCH", "plugins/paper/enabled", {"enabled": v}] for v in (True, False)]
        kinds.nth(1).click()
        if seed.get("aliases"):
            blocked = card("同名待核对")
            expect(button(blocked, "核对已安装")).to_be_visible()
            expect(blocked.get_by_role("switch")).to_have_count(0)
            detail("同名待核对")
            expect(modal).to_contain_text("对应多个本机条目")
            expect(button(modal, "核对已安装")).to_be_visible()
            for forbidden in ("安装到本机", "启用", "停用", "卸载", "删除"):
                expect(button(modal, forbidden)).to_have_count(0)
            page.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            toggle("第二份校读", False)
            assert len(writes) == 2 and set(mapping) == {"plugin", "conflict"}
        toggle("校读助手", False).click()
        toggle("校读助手", True)
        assert writes[-1] == ["PATCH", f"skills/{seed['manual']}", {"is_active": True, "auto_load": True}]
        kinds.nth(2).click()
        toggle("view", False)
        button(card("读者目录"), "安装 读者目录").click()
        toggle("读者目录", False).click()
        expect(page.locator(".ui-dialog-message")).to_contain_text("连接器")
        button(page, "取消").click()
        expect(page.locator(".ui-dialog-message")).to_have_count(0)
        assert len(writes) == 4 and writes[-1][2] == {
            "kind": "connector", "ident": "local", "display_name": "读者目录", "description": "Offline QA",
        }
        detail("读者目录")
        button(modal.first, "删除").click()
        button(page, "删除").last.click()
        expect(modal).to_have_count(0)
        expect(button(card("读者目录"), "安装 读者目录")).to_be_visible()
        assert writes[-1] == ["DELETE", "mcp-servers/2", None]
        assert len(writes) == 5 and not unrelated and not bad, (writes, unrelated, bad)
        assert [reads.count(k) for k in summary] == [2, 2], reads
        print(label, "writes", len(writes), "reads", len(reads), "blocked", len(bad), mapping, flush=True)
    finally:
        stats = dict(writes=writes, reads=reads, hashes=hashes, blocked=bad, unrelated=unrelated, initial=initial, mapping=mapping)
        (out / (label + ".json")).write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf8")
        page.close()
    return writes, hashes


def main():
    args = ArgumentParser()
    args.add_argument("dist", type=Path)
    args.add_argument("out", type=Path)
    args.add_argument("--exe", type=Path, required=True)
    args.add_argument("--sha256", required=True)
    args.add_argument("--aliases", action="store_true", help="需要两端支持 localName 和 localConflict")
    command = args.parse_args()
    dist, out = command.dist.resolve(), command.out.resolve()
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    out.mkdir(parents=True, exist_ok=True)
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), "native", command.sha256, flush=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for legacy in (False, True):
            results = []
            for side in helper["LANES"]:
                with helper["catalog"](side, command.exe.resolve(), command.sha256, True, command.aliases) as (invoke, seed):
                    results.append(trial(browser, dist, out, side, legacy, invoke, seed))
            assert results[0] == results[1], "双端响应或提交不一致"
        browser.close()


if __name__ == "__main__":
    main()
