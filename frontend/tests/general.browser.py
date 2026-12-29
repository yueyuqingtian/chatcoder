"""常规设置真实 UI：只走假网络和本次 Chromium 的内存配置。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist, out, native=False):
    out.mkdir(exist_ok=True, parents=True)
    saved = {
        "terminal_font":"旧字体","terminal_shell":"auto","enhanced_search":True,
        "http_proxy":"http://synthetic.invalid","show_message_search":False,
        "context_sanitize_enabled":True,"context_sanitize_keywords":["示例","第二组"],
        "default_context_sanitize_keywords":["示例"],
        "agent_max_output_tokens":3200,
        "agent_retry_intervals":"10,20,20",
        "opaque_unowned_field":"不得回写",
    }
    errors, held, writes = [], [], []
    delay = fail = False

    def route(req):
        nonlocal fail
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            errors.append("blocked external origin")
            return req.abort()
        if url.path == "/api/settings/global":
            if req.request.method == "PUT":
                body = req.request.post_data_json
                writes.append(body)
                if fail:
                    fail = False
                    return req.fulfill(status=422,json={"detail":"合成失败"})
                saved.update(body)
            elif delay and req.request.method == "GET":
                held.append(req)
                return
            return req.fulfill(json=saved)
        if url.path.startswith("/api/"):
            if req.request.method != "GET":
                errors.append(f"unexpected {req.request.method} {url.path}")
                return req.abort()
            return req.fulfill(json=api(url.path, False))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width":1400,"height":900}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:240]))
        page.set_default_timeout(7000)
        page.goto("http://local.ui/index.html", wait_until="load", timeout=90000)
        if native:
            page.locator(".wb-shell[data-native-shell=vue]").wait_for()
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        else:
            page.get_by_role("button", name="连接模型",exact=True).click()
        nav = page.locator(".wb-settings")
        nav.locator('button[data-page="appearance"]').wait_for()
        if native:
            nav.locator('button[data-page="diagnostics"]').click()
            page.locator('.settings-tex-host[data-active-setting="diagnostics"]').wait_for()
        page.wait_for_timeout(600)
        delay = True
        nav.locator('button[data-page="general"]').click()
        view = page.locator(".wb-general")
        view.wait_for()
        page.wait_for_timeout(500)
        assert held and not writes
        assert not view.locator("input").count()
        if native:
            # 加载中与读取失败阶段也必须有且仅有一组扩展；真实表单不能替换插槽。
            attachment=view.locator(".gen-extension [data-slot-item]")
            control=view.get_by_role("switch",name="显示检查卡片")
            assert attachment.count()==1
            anchor=attachment.element_handle()
            view.get_by_role("button",name="检查显示",exact=True).click()
            attachment.get_by_text(re.compile("1400 × 900")).wait_for()
        delay = False
        held.pop().fulfill(status=500,json={"detail":"合成读取失败"})
        view.get_by_role("button",name="重试",exact=True).click()
        view.get_by_text("工作环境",exact=True).wait_for()
        assert view.get_by_text("自定义（3200）",exact=True).is_visible()
        assert view.locator('input[type="password"]').count() == 1
        assert "synthetic.invalid" not in view.inner_text()
        assert view.locator("input").count() and not writes
        view.get_by_role("button",name="检查显示",exact=True).wait_for()
        if native:
            assert anchor.evaluate("el=>el.isConnected") and attachment.count()==1
            control.click()
            attachment.wait_for(state="detached")
            assert not anchor.evaluate("el=>el.isConnected")
            control.press("Space")
            attachment.wait_for()
            assert attachment.count()==1 and not writes
        page.screenshot(path=str(out/"general.png"))
        view.get_by_role("button",name="English",exact=True).click()
        view.get_by_text("Interface Language",exact=True).wait_for()
        assert page.locator('html[lang="en"][data-lang="en"]').count()==1
        view.get_by_role("button",name="中文",exact=True).click()
        view.get_by_text("界面语言",exact=True).wait_for()
        assert page.locator('html[lang="zh-CN"][data-lang="zh"]').count()==1
        page.wait_for_timeout(430)
        assert writes and writes[-1]=={"language":"zh"} and all(list(p)==["language"] for p in writes),writes
        writes.clear()
        view.locator(".n-switch").nth(1).click()
        view.locator(".n-switch").nth(2).click()
        page.wait_for_timeout(580)
        assert writes == [{"show_message_search":True,"suggestion_enabled":True}],writes
        fail = True
        view.locator(".n-switch").first.click()
        retry = view.get_by_role("button", name="重试保存",exact=True)
        retry.wait_for()
        page.wait_for_timeout(450)
        assert len(writes) == 2
        retry.click()
        view.get_by_text("已保存 ✓", exact=True).wait_for()
        assert len(writes)==3 and writes[1]==writes[2]=={"enhanced_search":False}
        tags = view.locator('[data-kind="retry"]')
        assert tags.locator(".n-tag").count()==3
        tags.locator("input").fill("3601")
        tags.locator("input").press("Enter")
        tags.get_by_role("alert").wait_for()
        tags.locator("input").fill("0，60")
        tags.locator("input").press("Enter")
        assert tags.locator(".n-tag").count()==5
        page.wait_for_timeout(450)
        assert writes[-1] == {"agent_retry_intervals":"10,20,20,0,60"}
        words = view.locator('[data-kind="keywords"]')
        if native:
            # 两条合成事件分开测：部分 Windows 输入法仅保留 229，不带 isComposing。
            field=words.locator("input")
            field.fill("未确认的候选")
            n=len(writes)
            for state in ({"isComposing":True},{"keyCode":229}):
                field.dispatch_event("keydown",{"key":"Enter","code":"Enter",**state})
                assert field.input_value()=="未确认的候选" and words.locator(".n-tag").count()==2
            page.wait_for_timeout(345)
            assert len(writes)==n
        words.locator("input").fill("测试，第二组;第三组")
        words.locator("input").press("Enter")
        assert words.locator(".n-tag").count()==4
        words.get_by_role("button", name="测试", exact=True).click()
        words.locator("input").fill("测试新词")
        words.locator("input").press("Enter")
        words.get_by_role("button", name="测试新词",exact=True).wait_for()
        page.wait_for_timeout(480)
        assert writes[-1] == {"context_sanitize_keywords":["示例","第二组","测试新词","第三组"]}
        words.get_by_role("button",name="恢复默认",exact=True).click()
        nav.locator('button[data-page="appearance"]').click()
        page.locator(".wb-appearance").wait_for()
        if native:
            assert not page.locator(".gen-extension [data-slot-item]").count()
        assert writes[-1] == {"context_sanitize_keywords":None}
        nav.locator('button[data-page="general"]').click()
        view.get_by_text("工作环境",exact=True).wait_for()
        assert words.locator(".n-tag").count()==1
        if native:assert attachment.count()==1
        page.set_viewport_size({"width":640,"height":820})
        page.wait_for_timeout(500)
        assert view.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        words.scroll_into_view_if_needed()
        page.screenshot(path=str(out/"general-narrow.png"))
        report={"errors":errors,"readFailureProtected":True,"writeFailureRetry":True,
            "edits":[list(w) for w in writes],"flushOnExit":True,"keywordReset":True,
            "privateFieldMasked":True,"staleFieldLeak":any("opaque_unowned_field" in w or "http_proxy" in w for w in writes)}
        if native:
            report.update(native=True,extensionReattached=True,compositionGuards=2)
        assert not report["staleFieldLeak"] and not errors,report
        (out/"general.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        print(json.dumps(report,ensure_ascii=False))
        browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--native",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.native)
