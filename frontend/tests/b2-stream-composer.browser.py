"""Normal composer shortcuts and draft preservation against the shipping bundle."""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import runpy
from urllib.parse import parse_qs, urlsplit, unquote

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))


def exercise(page, args, report):
    session = dict(base["sessions"][-1], permission_mode="agent", approval_mode="ask")

    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui":
            report["blocked"].append(u.path)
            return req.abort()
        # plan-fix21-1 合并读取未登记时，逐个走夹具中的同一套只读路由。
        if req.request.method=="POST" and u.path=="/api/batch":
            parts = req.request.post_data_json["requests"]
            return req.fulfill(json=dict(results=[
                dict(id=part["id"], ok=False, status=404, error=dict(code="route_unavailable"))
                for part in parts
            ]))
        if req.request.method == "PATCH" and u.path == "/api/sessions/30":
            body = req.request.post_data_json
            report["writes"].append(body)
            session.update(body)
            return req.fulfill(json=session)
        if req.request.method != "GET":
            report["blocked"].append(u.path)
            return req.abort()
        if args.usage and u.path in ("/api/turns/sessions/29/usage","/api/turns/sessions/30/usage"):
            sid=int(u.path.split("/")[-2])
            report["usage_reads"].append(sid)
            if sid==30:return req.fulfill(json={"total":1543,"context_window":10000,"source":"api_last"})
            if report["usage_reads"].count(29)==1:return req.fulfill(json={"total":0,"context_window":0})
            return req.fulfill(json={"total":4,"context_window":1000,"source":"est"})
        if u.path == "/api/sessions":
            return req.fulfill(json=[*base["sessions"][:-1], session])
        if u.path == "/api/sessions/30":
            return req.fulfill(json=session)
        if u.path == "/api/sessions/mention-candidates":
            report["mention_queries"].append(parse_qs(u.query))
            return req.fulfill(json={"items":[{"status":"active","side_kind":None,**row} for row in [dict(id=29,project_id=1,title="已有会话"),
                dict(id=30,project_id=1,title="当前会话"),
                dict(id=31,project_id=1,title="归档会话",status="archived"),
                dict(id=32,project_id=2,title="外项目"),
                dict(id=33,project_id=1,title="机器人",side_kind="bot")]],"next_cursor":None})
        if u.path == "/api/projects/1/files/search":
            report["file_queries"].append(parse_qs(u.query))
            return req.fulfill(json=["docs/test.md", "../bad.md", ".env", "D:/private.md"])
        if u.path.endswith("/files/search") or u.path == "/api/preview/resource":
            report["blocked"].append(u.path)
            return req.abort()
        if u.path.startswith("/api/"):
            return req.fulfill(json=base["fixture"](u.path))
        target = (args.dist / unquote(u.path.lstrip("/"))).resolve()
        if target.is_relative_to(args.dist) and target.is_file():
            return req.fulfill(path=target)
        return req.abort()

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda _: None)
    page.on("pageerror", lambda e: report["errors"].append(str(e)))
    page.goto("https://local.ui/index.html")
    page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
    mode = page.locator(".native-composer .cc-mode-chip")
    approval = page.locator(".native-composer .cc-approval-chip")
    field = page.locator(".native-composer textarea")
    field.fill("保留原文")
    field.press("Shift+Tab")
    expect(mode).to_have_attribute("aria-label", re.compile("计划"))
    expect(approval).to_have_attribute("aria-label", re.compile("逐次询问"))
    expect(field).to_be_focused()
    expect(field).to_have_value("保留原文")

    popup = page.locator("[data-composer-palette]")
    field.fill("开头  结尾")
    field.evaluate("(e)=>e.setSelectionRange(3,3)")
    field.press_sequentially("/re")
    expect(popup).to_be_visible()
    expect(popup.get_by_role("option")).to_have_count(1)
    expect(popup.get_by_role("option")).to_contain_text("/read")
    page.set_viewport_size({"width":390,"height":650})
    expect(popup).to_be_visible()
    assert popup.evaluate("e=>{const r=e.getBoundingClientRect();return r.left >= -1 && r.right <= innerWidth + 1}")
    page.screenshot(path=args.out / "composer-palette-open-390.png")
    field.press("Enter")
    page.set_viewport_size({"width":1360,"height":820})
    expect(popup).not_to_be_visible()
    expect(mode).to_have_attribute("aria-label", re.compile("只读"))
    expect(field).to_have_value("开头  结尾")
    expect(field).to_be_focused()

    field.press("Shift+Tab")
    expect(mode).to_have_attribute("aria-label", re.compile("智能体"))
    field.press("End")
    field.press_sequentially(" /p")
    expect(popup).to_be_visible()
    field.press("Escape")
    expect(popup).not_to_be_visible()
    expect(field).to_have_value("开头  结尾 /p")
    if args.refs:
        field.press("End")
        field.press_sequentially(" @")
        refs = page.locator(".native-inline-mention")
        expect(refs).to_be_visible()
        expect(field).to_be_focused()
        entries = refs.locator(".mention-option")
        expect(entries).to_have_count(1)
        expect(entries).to_contain_text("已有会话")
        assert not report["file_queries"]
        field.press_sequentially("test")
        option = refs.get_by_role("option").filter(has_text="docs/test.md")
        expect(option).to_have_count(1)
        expect(field).to_be_focused()
        option.hover()
        field.press("Enter")
        expect(refs).not_to_be_visible()
        expect(field).to_have_value("开头  结尾 /p ")
        expect(field).to_be_focused()
        expect(page.locator(".composer-refs .composer-ref-name")).to_have_count(1)
        expect(page.locator(".composer-refs .composer-ref-name")).to_contain_text("@docs/test.md")
        assert report["mention_queries"] and all(q.get("project_id")==["1"] and q.get("current_session_id")==["30"]
            and "all_projects" not in q for q in report["mention_queries"]), report
        assert report["file_queries"] and all(q["mode"]==["path"] and q["show_hidden"]==["false"]
        and q["session_id"]==["30"] for q in report["file_queries"]), report
    if args.usage:
        ring=page.locator(".native-usage-ring")
        pop=page.locator(".native-usage-details")
        expect(ring).to_have_attribute("aria-label","上下文占用 15%")
        ring.focus()
        expect(pop).to_be_visible()
        expect(pop).to_contain_text("1,543 / 10,000")
        expect(pop).to_contain_text("上次请求的输入用量")
        ring.press("Escape"); expect(pop).not_to_be_visible()
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 29").first.click()
        expect(ring).to_have_attribute("aria-label","上下文占用")
        ring.click()
        expect(pop).to_contain_text("暂无用量数据")
        assert "1,543" not in pop.inner_text()
        pop.get_by_role("button",name="重试").click()
        expect(pop).to_contain_text("本地估算")
        expect(pop).to_contain_text("4 / 1,000")
        page.set_viewport_size({"width":390,"height":650})
        expect(pop).to_be_visible()
        assert pop.evaluate("e=>{const r=e.getBoundingClientRect();return r.left>=-1 && r.right<=innerWidth+1}")
        page.screenshot(path=args.out / "usage-ring-390.png")
        assert report["usage_reads"]==[30,29,29],report
    assert report["writes"] == [{"permission_mode":"plan"},{"permission_mode":"readonly"},{"permission_mode":"agent"}]
    assert not report["blocked"] and not report["errors"], report
    page.set_viewport_size({"width":390,"height":650})
    page.screenshot(path=args.out / "composer-palette-390.png")


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--refs", action="store_true")
    parser.add_argument("--usage", action="store_true")
    args = parser.parse_args()
    args.dist = args.dist.resolve(strict=True)
    args.out.mkdir(parents=True, exist_ok=False)
    report = dict(passed=False, writes=[], blocked=[], errors=[], file_queries=[], mention_queries=[], usage_reads=[])
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width":1360,"height":820}, reduced_motion="reduce", service_workers="block")
            page.set_default_timeout(7500)
            exercise(page, args, report)
            report["passed"] = True
    finally:
        (args.out / "report.json").write_text(json.dumps(report,ensure_ascii=False,indent=2), encoding="utf8")





