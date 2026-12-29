"""plan-20261216-qa-onboarding：只走普通压缩包，切换统计维度不能重复查库或丢掉迟到结果。
Playwright 离线造数，覆盖精简/旧服完整/失败/空值/旧渲染器。无真实账号、会话及服务端。
"""
from argparse import ArgumentParser
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
import json
import re
import runpy
from urllib.parse import parse_qs, unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

TESTS = Path(__file__).resolve().parents[1]
first = runpy.run_path(str(TESTS / "design/first-task.browser.py"))
api = runpy.run_path(str(TESTS / "workbench.browser.py"))["api"]
stamp = "2026-12-16T01:00:00Z"
session = dict(first["fixture"]["sessions"][0], created_at=stamp, last_activity_at=stamp, model_id=7)
daily = [{"date":"2025-11-16","tokens":8000},{"date":"2026-12-15","tokens":200},
         {"date":"2026-12-16","tokens":300},{"date":"2026-12-17","tokens":9000}]


def run_case(browser, dist, out, name, width, baseline):
    legacy, english = name=="legacy", name=="full"
    dark = name in ("full", "broken")
    page = browser.new_page(viewport={"width":width,"height":780},
                            color_scheme="dark" if dark else "light", timezone_id="Asia/Shanghai",
                            reduced_motion="reduce" if dark else "no-preference", service_workers="block")
    # 固定测试日期但保留时钟递增；冻结 Date.now 会令 Vue 把子按钮冒泡事件判为过期。
    page.clock.install(time=datetime(2026,12,16,9,tzinfo=timezone.utc))
    page.set_default_timeout(8000)
    errors, calls, pending = [], [], []
    payload = api("/api/usage/stats", True) if name in ("full","legacy") or baseline else {}
    payload["daily_all"] = [] if name=="empty" else daily

    def handle(r):
        req = r.request
        u = urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            errors.append([req.method, u.path])
            return r.abort()
        if u.path.startswith("/api/"):
            if u.path=="/api/usage/stats":
                calls.append(parse_qs(u.query))
                if len(calls)==1:
                    if name=="broken":
                        return r.fulfill(status=422, json={"detail":"合成错误"})
                    if name=="malformed":
                        return r.fulfill(json={"daily_all":None})
                    if name!="empty":
                        pending.append(r)
                        return
                return r.fulfill(json=payload)
            data = {"/api/models":[first["model"]], "/api/providers":[first["provider"]],
                    "/api/sessions":[session]}.get(u.path, api(u.path,True))
            return r.fulfill(json=data)
        file = (dist / unquote(u.path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return r.fulfill(path=file)
        return r.abort()

    page.route(re.compile(r"^https?://"),handle)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _: None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    if english:
        page.add_init_script("""localStorage.setItem('chatcoder.ui-prefs',
            JSON.stringify({language:'en',globalFontSize:18}))""")
    page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    card = page.locator(".es-usage").first
    card.wait_for(timeout=30000)
    title = card.locator(".es-usage-summary strong")
    field = page.locator(".es-composer textarea").first
    field.fill("合成草稿，尚不发送。")
    tabs = card.get_by_role("tab")
    token, sessions = tabs.first, tabs.last
    active = "1 session" if english else "1 个会话"
    expected = {"days":["371"]}
    vue = not legacy and not baseline
    if vue:
        expected["view"] = ["activity"]
        expect(card).to_have_attribute("data-plugin","home-activity")
    if name in ("broken", "malformed"):
        expect(card).to_have_attribute("data-activity","error")
        expect(title).to_have_text("暂时无法读取用量")
        page.screenshot(path=str(out/(name+"-retry.png")))
        button = card.get_by_role("button",name="重新加载")
        button.press("Enter")
        expect(title).to_have_text("500 tokens")
        expect(token).to_be_focused()
    elif name=="empty":
        expect(card).to_have_attribute("data-activity","empty")
        expect(title).to_have_text("0 tokens")
        expect(card.locator(".es-usage-foot")).to_contain_text("使用模型后")
    else:
        expect(card.locator(".es-heat")).to_have_attribute("aria-busy","true")
        assert len(pending)==1, calls
        if vue:
            token.press("End")
            expect(sessions).to_be_focused()
            expect(sessions).to_have_attribute("aria-selected","true")
            expect(sessions).to_have_attribute("tabindex","0")
            expect(token).to_have_attribute("tabindex","-1")
            control = sessions.get_attribute("aria-controls")
            assert control and control==card.get_by_role("tabpanel").get_attribute("id")
            expect(card.get_by_role("tabpanel")).to_have_attribute("aria-labelledby",sessions.get_attribute("id"))
        else:
            sessions.click()
        expect(title).to_have_text(active)
        pending.pop().fulfill(json=payload)
        page.wait_for_timeout(175)
        expect(title).to_have_text(active)
        if vue:
            sessions.press("Home")
            expect(token).to_be_focused()
            expect(token).to_have_attribute("aria-selected","true")
        else:
            token.click()
        expect(title).to_have_text("500 tokens")
        if not baseline:
            expect(card.locator(".es-usage-foot")).to_contain_text(
                "2 active days · 2-day streak" if english else "活跃 2 天 · 连续 2 天")
        rows = card.locator(".es-heat tbody tr")
        expect(rows).to_have_count(7)
        assert rows.evaluate_all("xs=>xs.every(r=>r.cells.length===53)")
        rows.nth(2).locator("td").nth(52).hover()
        tip = page.get_by_role("tooltip").filter(has_text="300 tokens")
        expect(tip).to_be_visible()
        if not baseline:
            expect(tip).to_contain_text("2026-12-16" if english else "2026 年 12 月 16 日")
        rows.nth(3).locator("td").nth(52).hover()
        expect(tip).not_to_be_visible()
        if vue:
            for button,key,target,label in [(token,"ArrowLeft",sessions,active),(sessions,"ArrowRight",token,"500 tokens")]:
                button.press(key)
                expect(target).to_be_focused()
                expect(title).to_have_text(label)
    expect(field).to_have_value("合成草稿，尚不发送。")
    page.wait_for_timeout(260)
    bounds = card.evaluate("""el => {
        const r=el.getBoundingClientRect(), tabs=[...el.querySelectorAll('[role=tab]')];
        return {overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth,el.scrollWidth-el.clientWidth),
          width:Math.round(r.width), clip:tabs.some(t=>t.scrollWidth>t.clientWidth+1||t.scrollHeight>t.clientHeight+2),
          tabs:tabs.map(t=>Math.round(t.getBoundingClientRect().width))};
    }""")
    print(name, calls, bounds, errors, flush=True)
    page.screenshot(path=str(out/(name+".png")))
    assert not errors and not bounds["overflow"] and not bounds["clip"], (name, errors, bounds)
    assert calls and all(q==expected for q in calls),calls
    if not baseline:
        assert len(calls)==(2 if name in ("broken","malformed") else 1),calls
    page.close()
    return dict(calls=calls,bounds=bounds,errors=errors)


if __name__=="__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    args = parser.parse_args()
    source, target = args.dist.resolve(), args.out.resolve()
    assert (source/"index.html").is_file() and not (source/"performance.html").exists()
    target.mkdir(parents=True,exist_ok=True)
    report = dict(index=sha256((source/"index.html").read_bytes()).hexdigest(),baseline=args.baseline,results={})
    cases = [("lean",640),("full",960),("legacy",1440)]
    if not args.baseline:
        cases += [("broken",640),("malformed",718),("empty",1440)]
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(headless=True)
        for name,width in cases:
            report["results"][name] = run_case(chromium,source,target,name,width,args.baseline)
            (target/"activity.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        chromium.close()
