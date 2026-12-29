"""普通 Vue / ?legacy=1 × Python / Rust，真实目录 API。合成文字插件；不载入任何第三方代码。"""
from argparse import ArgumentParser
from collections import Counter
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

HERE = Path(__file__).resolve().parent
api = runpy.run_path(str(HERE.parent / "workbench.browser.py"))["api"]
helper = runpy.run_path(str(HERE / "ordinary_inventory.py"))


def button(root, label):
    return root.get_by_role("button", name=label, exact=True)


def run(browser, dist, out, side, legacy, invoke, seed):
    shell = "legacy" if legacy else "vue"
    label = f"{side}-{shell}"
    calls, unexpected, writes, signatures, checks = [], [], [], {}, {}
    readbacks, redundant = [], []
    page = browser.new_page(viewport={"width": 1280, "height": 800}, service_workers="block")
    page.set_default_timeout(9000)

    def serve(r):
        u = urlsplit(r.request.url)
        method = r.request.method
        route = u.path[5:] + ("?" + u.query if u.query else "")
        if u.hostname != "local.ui":
            unexpected.append("external")
            return r.abort()
        if u.path.startswith(("/api/skills", "/api/mcp-servers", "/api/microapps", "/api/plugins/")):
            if method == "GET" and (route in helper["PAGES"] or re.fullmatch(r"(?:skills|mcp-servers)\?id=\d+", route)):
                calls.append(route)
                if writes:
                    readbacks.append((len(writes), route))
                data = invoke(method, route)
            elif (method, route) in {("PATCH", "plugins/paper/enabled"), ("PATCH", f"skills/{seed['manual']}"),
                                     ("DELETE", "plugins/paper")}:
                payload = r.request.post_data_json if r.request.post_data else None
                writes.append([method, route, payload])
                data = invoke(method, route, payload)
            else:
                unexpected.append(method + " " + route)
                return r.abort()
            key = f"{len(writes)}:{route}"
            digest = sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
            assert signatures.setdefault(key, digest) == digest
            return r.fulfill(json=data)
        if method != "GET":
            unexpected.append(method + " " + u.path)
            return r.abort()
        if u.path.startswith("/api/"):
            if writes and u.path in ("/api/projects", "/api/models", "/api/providers", "/api/sessions", "/api/sessions/subsession-index"):
                redundant.append(u.path)
            return r.fulfill(json=api(u.path, False))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return r.abort()
        return r.fulfill(path=item)

    def state(name, enabled):
        el = page.get_by_role("switch", name=name + " 启用状态", exact=True)
        expect(el).to_have_attribute("aria-checked", str(enabled).lower())
        return el

    def entry(name):
        key = ".inst-row" if legacy else "[data-entry]"
        return page.locator(key).filter(has=page.get_by_text(name, exact=True))

    def details(name):
        entry(name).locator(".inst-hit" if legacy else ".wb-installed-item").click()
        modal = page.locator(".inst-detail" if legacy else ".wb-ins-modal")
        modal.wait_for()
        return modal

    def close(modal):
        page.keyboard.press("Escape")
        expect(modal).to_have_count(0)

    page.route(re.compile(r"^https?://"), serve)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda error: unexpected.append(str(error)[:110]))
    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        if legacy:
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            nav = page.locator(".app-pane-left").get_by_text(re.compile("^(拓展|扩展|扩展管理)$")).first
        else:
            button(page, "连接模型").click()
            nav = page.locator('.wb-settings [data-page="extensions"]')
        nav.wait_for()
        nav.click()
        state("文稿笔记", False)
        state("outline", seed["initialActive"])
        state("校读助手", False)
        state("view", False)
        expect(entry("读者便笺")).to_have_count(1)
        expect(entry("读者便笺").get_by_role("switch")).to_have_count(0)
        checks["deactivatedOnInstall"] = not seed["initialActive"]
        assert set(calls) == set(helper["PAGES"]), calls
        modal = details("outline")
        expect(modal).to_contain_text("SKILL.md")
        expect(modal).not_to_contain_text("缩略图外的章节正文")
        close(modal)
        modal = details("view")
        expect(modal).to_contain_text("http://127.0.0.1:30180")
        expect(modal).not_to_contain_text("metadata")
        close(modal)
        assert [call for call in calls if "?id=" in call] == [
            f"skills?id={seed['skill']}", f"mcp-servers?id={seed['connector']}",
        ]
        # 手动技能 is_active=true 但 auto_load=false，显式开启时需连同 auto_load 修复。
        state("校读助手", False).click()
        state("校读助手", True)
        state("校读助手", True).click()
        state("校读助手", False)
        assert writes == [
            ["PATCH", f"skills/{seed['manual']}", {"is_active": True, "auto_load": True}],
            ["PATCH", f"skills/{seed['manual']}", {"is_active": False}],
        ]
        control = state("文稿笔记", False)
        control.click()
        page.wait_for_timeout(300)
        checks["pluginConfirmation"] = len(writes) == 2
        if checks["pluginConfirmation"]:
            expect(page.locator(".ui-dialog-message")).to_contain_text("连接器")
            button(page, "取消").click()
            expect(page.locator(".ui-dialog-message")).to_have_count(0)
            assert len(writes) == 2
            control.click()
            button(page, "继续").click()
        state("文稿笔记", True)
        state("outline", True)
        state("view", True)
        assert len(writes) == 3 and writes[-1] == ["PATCH", "plugins/paper/enabled", {"enabled": True}]
        modal = details("文稿笔记")
        expect(modal).to_contain_text("已启用")
        button(page, "停用").click()
        expect(modal).to_be_visible()
        page.wait_for_timeout(650)
        checks["freshInspector"] = "已停用" in modal.inner_text() and "已启用" not in modal.inner_text()
        assert len(writes) == 4 and writes[-1] == ["PATCH", "plugins/paper/enabled", {"enabled": False}]
        close(modal)
        state("文稿笔记", False)
        state("outline", False)
        state("view", False)
        if checks["pluginConfirmation"] and checks["freshInspector"]:
            modal = details("文稿笔记")
            button(page, "启用").click()
            expect(page.get_by_text(re.compile("连接器.*(联网|访问|连接|服务|网络)")).last).to_be_visible()
            button(page, "取消").click()
            # Radix 保留退场中的确认弹窗，等关闭完成再向下层详情发送 Esc。
            expect(page.locator(".ui-dialog-message")).to_have_count(0)
            expect(modal).to_be_visible()
            close(modal)
            state("view", False).click()
            expect(page.locator(".ui-dialog-message")).to_contain_text("连接器")
            button(page, "取消").click()
            expect(page.locator(".ui-dialog-message")).to_have_count(0)
            assert len(writes) == 4
        control = entry("文稿笔记")
        button(control, "移除").click()
        expect(page.locator(".ui-dialog-message")).to_contain_text("文稿笔记")
        checks["removeNotice"] = "连接器" in page.locator(".ui-dialog-message").inner_text()
        button(page, "卸载").click()
        expect(control).to_have_count(0)
        expect(entry("view")).to_have_count(0)
        expect(entry("outline")).to_have_count(0)
        state("校读助手", False)
        expect(entry("读者便笺")).to_have_count(1)
        assert writes[-1] == ["DELETE", "plugins/paper", None] and len(writes) == 5
        expected = [(i, "skills?summary=true") for i in (1, 2)]
        expected += [(i, endpoint) for i in (3, 4, 5) for endpoint in helper["PAGES"][:3]]
        checks["readScope"] = sorted(readbacks) == sorted(expected)
        checks["noGlobalRefresh"] = not redundant
        # 设置页与市场复用导入弹层。无效文本应保留，不能发起创建或清空当前列表。
        button(page.locator(".inst-page"), "添加").first.click()
        page.get_by_text("添加连接器（JSON 导入）", exact=True).first.click()
        editor = page.get_by_label("MCP JSON 配置", exact=True)
        editor.fill("{")
        button(page, "确认导入").click()
        page.wait_for_timeout(280)
        checks["invalidImport"] = (editor.count() == 1 and editor.input_value() == "{" and
                                   editor.get_attribute("aria-invalid") == "true" and
                                   page.get_by_text(re.compile("JSON 格式有误")).count() == 1)
        assert len(writes) == 5 and not unexpected, unexpected
        print(label, checks, "writes", len(writes), "rechecks", len(readbacks), "bootstrap", len(redundant), flush=True)
    finally:
        record = dict(checks=checks, writes=writes, reads=dict(Counter(calls)), unexpected=unexpected,
                      readbacks=readbacks, unrelated=dict(Counter(redundant)),
                      normalizedResponseHashes=signatures)
        (out / (label + ".json")).write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf8")
        page.close()
    return record


def main():
    ap = ArgumentParser()
    ap.add_argument("dist", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--exe", type=Path, required=True)
    ap.add_argument("--sha256", required=True)
    args = ap.parse_args()
    dist, out = args.dist.resolve(), args.out.resolve()
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    out.mkdir(parents=True, exist_ok=True)
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), "native", args.sha256, flush=True)
    failures = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for legacy in (False, True):
            results = []
            for side in helper["LANES"]:
                with helper["catalog"](side, args.exe.resolve(), args.sha256) as (invoke, seed):
                    trial = run(browser, dist, out, side, legacy, invoke, seed)
                    results.append(trial)
                    if not all(trial["checks"].values()):
                        failures.append((side, legacy, trial["checks"]))
            left, right = results
            if left["writes"] != right["writes"] or left["normalizedResponseHashes"] != right["normalizedResponseHashes"]:
                failures.append(("HTTP mismatch", legacy))
        browser.close()
    assert not failures, failures


if __name__ == "__main__":
    main()
