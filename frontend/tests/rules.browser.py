"""离线设置页：切项目时回包与防抖互相跨越，检查范围、顺序、失败后的草稿与卸载。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from hashlib import sha256
import json
import re
import runpy
from playwright.sync_api import sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
a, b = "D:/临时/甲", "D:/临时/乙#2"
active = [{"id": i + 1, "name": name, "path": path, "archived": False}
          for i, (name, path) in enumerate([("甲项目", a), ("乙项目", b)])]


def run(dist, out, native=False, classic=False):
    out.mkdir(exist_ok=True, parents=True)
    delayed, changes, requests, errors = [], [], [], []
    values = {a: "最初的甲", b: "最初的乙"}
    common = "全局演示"
    enabled = True
    fail = True
    wrong_receipt = native
    wrong_toggle = native
    wrong_read = False
    scans = []
    outside = []

    def config(path):
        return {"project_path": path, "workdir_rules": values.get(path, ""), "global_rules": common,
                "sources": [{"source": "demo", "label": "示范来源", "enabled": enabled}]}

    def route(req):
        nonlocal common, enabled, fail, wrong_receipt, wrong_toggle, wrong_read
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            outside.append(url.hostname)
            return req.abort()
        if url.path == "/api/projects":
            return req.fulfill(json=active)
        if url.path == "/api/settings/ai-rules":
            if req.request.method == "PUT":
                payload = req.request.post_data_json
                changes.append(payload)
                path = payload.get("project_path")
                if "workdir_rules" in payload:
                    if fail and payload["workdir_rules"] == "重试草稿":
                        fail = False
                        return req.fulfill(status=500, json={"detail": "模拟失败"})
                    if wrong_receipt and payload["workdir_rules"] == "错位成功回执":
                        wrong_receipt=False
                        return req.fulfill(json={**config(b), "workdir_rules":"错位成功回执"})
                    values[path] = payload["workdir_rules"]
                if "global_rules" in payload:
                    common = payload["global_rules"]
                if "enabled_sources" in payload:
                    if wrong_toggle:
                        wrong_toggle=False
                        return req.fulfill(json=config(path))
                    enabled = "demo" in payload["enabled_sources"]
                return req.fulfill(json=config(path))
            path = parse_qs(url.query).get("project_path", [""])[0]
            requests.append(path)
            if wrong_read:
                wrong_read=False
                return req.fulfill(json=config(a if path==b else b))
            if requests.count(a) == 1 and path == a:
                delayed.append(req)
                return
            return req.fulfill(json=config(path))
        if url.path == "/api/settings/ai-rules/scan":
            path = parse_qs(url.query)["path"][0]
            scans.append(path)
            return req.fulfill(json=[{"path": path + "/EXAMPLE.md", "source": "demo", "exists": True}])
        if url.path.startswith("/api/"):
            return req.fulfill(json=base(url.path, False))
        file = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not file.is_file() or not file.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=file)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 860}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        page.set_default_timeout(7000)
        page.goto("http://local.ui/index.html", timeout=90000)
        page.locator(".wb-shell").wait_for(timeout=30000)
        page.wait_for_timeout(700)
        if native:
            page.locator('.wb-shell[data-native-shell=vue] .sb-user-settings').first.click()
            page.locator('.wb-settings button[data-page="rules"]').click()
        else:
            page.evaluate("window.dispatchEvent(new CustomEvent('chatcoder:open-settings-tab',{detail:{tab:'rules'}}))")
        panel = page.locator('[data-native-settings="rules"]')
        panel.wait_for()
        for _ in range(50):
            if delayed:
                break
            page.wait_for_timeout(35)
        assert delayed, requests

        def choose(name):
            panel.locator(".n-select").click()
            page.locator(".n-base-select-option").filter(has_text=name).click()

        editor = panel.locator('textarea[aria-label="项目规则"]')
        if classic:
            assert native
            textareas=panel.locator(".wr-area textarea")
            shape=textareas.evaluate_all("""a=>a.map(e=>{const r=e.getBoundingClientRect();return [e.rows,r.top,r.bottom,r.height]})""")
            assert len(shape)==2 and all(r[0]==8 and r[3]>=160 for r in shape) and shape[0][2]<=shape[1][1],shape
        global_editor = panel.locator('textarea[aria-label="全局规则"]')
        choose("乙项目")
        panel.get_by_text(b + "/EXAMPLE.md", exact=True).wait_for()
        delayed.pop().fulfill(json=config(a))
        page.wait_for_timeout(250)
        assert editor.input_value() == values[b] and global_editor.input_value() == common
        assert panel.get_by_text(a + "/EXAMPLE.md", exact=True).count() == 0
        editor.fill("乙项目新值")
        choose("甲项目")
        panel.get_by_text(a + "/EXAMPLE.md", exact=True).wait_for()
        assert values[b] == "乙项目新值" and values[a] == editor.input_value() == "最初的甲"
        assert changes == [{"workdir_rules": "乙项目新值", "project_path": b}], changes
        editor.fill("重试草稿")
        panel.get_by_role("button", name="重试保存").wait_for()
        assert editor.input_value() == "重试草稿" and values[a] == "最初的甲"
        panel.get_by_role("button", name="重试保存").click()
        panel.get_by_text("已保存", exact=True).wait_for()
        assert values[a] == "重试草稿"
        if native:
            editor.fill("错位成功回执")
            panel.get_by_role("button",name="重试保存").wait_for()
            assert editor.input_value()=="错位成功回执" and values[a]=="重试草稿"
            panel.get_by_role("button",name="重试保存").click()
            panel.get_by_text("已保存",exact=True).wait_for()
            switch=panel.get_by_role("switch",name="示范来源")
            switch.click()
            panel.get_by_text("更新未确认，已恢复上次读取的状态。").wait_for()
            assert enabled and switch.get_attribute("aria-checked")=="true"
            before=len(scans)
            page.locator("#native-page-actions").get_by_role("button",name="重新扫描").click()
            page.wait_for_timeout(240)
            assert len(scans)==before+1 and scans[-1]==a
            wrong_read=True
            choose("乙项目")
            panel.get_by_role("button",name="重试读取").wait_for()
            assert editor.is_disabled() and editor.input_value()==""
            assert not panel.get_by_role("switch").count()
            panel.get_by_role("button",name="重试读取").click()
            panel.get_by_text(b+"/EXAMPLE.md",exact=True).wait_for()
            assert editor.input_value()==values[b]
            choose("甲项目")
            panel.get_by_text(a+"/EXAMPLE.md",exact=True).wait_for()
        panel.get_by_role("switch", name="示范来源").click()
        page.wait_for_timeout(250)
        assert not enabled
        page.screenshot(path=str(out / "rules.png"))
        global_editor.fill("卸载时保存")
        page.locator('.wb-settings button[data-page="diagnostics"]').click()
        page.locator('[data-native-settings="diagnostics"]').wait_for()
        assert common == "卸载时保存" and changes[-1] == {"project_path": a, "global_rules": common}
        assert len(changes) == (8 if native else 5), changes
        browser.close()
    report = {"errors": errors, "reads": requests, "syntheticWrites": changes,
              "delayedFirstRead": True, "failedOnce": not fail, "lastSaved": common}
    if native:
        meta=json.loads((dist.parent/"native-graph.json").read_text(encoding="utf-8-sig"))
        report.update(native=True,source=meta["sourceSha256"],index=sha256((dist/"index.html").read_bytes()).hexdigest(),mismatchedReadBlocked=True,mismatchedWriteRetried=True,switchReverted=True,headerScan=True,outside=outside)
        if classic:report["stackedEditors"]=shape
        assert not outside
    (out / "rules.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(report)
    assert not errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--native",action="store_true")
    parser.add_argument("--classic-layout",action="store_true")
    opts = parser.parse_args()
    run(opts.dist.resolve(), opts.out.resolve(), opts.native, opts.classic_layout)
