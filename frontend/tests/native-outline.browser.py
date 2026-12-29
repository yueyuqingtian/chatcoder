"""纯 Vue 主视图：按需加载提问刻度、失效/切换、回看与焦点；不操作真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import runpy
import re
import json
from playwright.sync_api import sync_playwright, expect


base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
all_rows = base["catalog"][30][1]


def run(browser, dist, mode, out):
    errors, blocked, held, calls = [], [], [], []
    log = {"mode": mode, "outline": 0, "calls": calls, "blocked": blocked, "errors": errors}

    def history(rows):
        return dict(items=rows, context=[], before_id=rows[0]["id"], after_id=rows[-1]["id"],
                    has_before=rows[0]["id"] > all_rows[0]["id"], has_after=rows[-1]["id"] < all_rows[-1]["id"],
                    revision=1, boundary_turn_ids=[])

    def route(r):
        url = urlsplit(r.request.url)
        path = url.path
        if url.hostname != "local.ui" or r.request.method != "GET":
            blocked.append(path)
            return r.abort()
        if path == "/api/turns/sessions/30/outline":
            log["outline"] += 1
            if mode == "offline" or (mode in ("flaky", "denied") and log["outline"] == 1):
                return r.fulfill(status=403 if mode == "denied" else 503, json={"detail":"合成大纲错误"})
        if path == "/api/turns/sessions/30/messages/page":
            args = parse_qs(url.query)
            if "before_id" in args:
                calls.append("older")
                return r.fulfill(json=history(all_rows[:60]))
            if "around_id" in args:
                calls.append("around")
                requested = int(args["around_id"][0])
                rows = [row for row in all_rows if requested<=row["id"]<requested+20]
                if calls.count("around") > 1:
                    return r.fulfill(status=404, json={"detail":"已过期"})
                held.append((r, rows))
                return
            if "after_id" in args:
                calls.append("refresh")
            else:
                calls.append("tail")
            return r.fulfill(json=history(all_rows[-40:]))
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        item = (dist / unquote(path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()

    page = browser.new_page(viewport={"width": 1430, "height": 850}, service_workers="block", reduced_motion="reduce")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:160]))
    page.set_default_timeout(4300)
    try:
        page.goto("https://local.ui/index.html")
        pick = page.locator(".desk-task .desk-open")
        pick.filter(has_text="工作记录 30").first.click()
        flow = page.locator(".native-chat .ntr-flow")
        editor = page.locator(".native-composer textarea")
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        editor.fill("不改写草稿")
        rail = page.locator(".ntr-outline")
        ticks = rail.locator(".jump-tick-btn")
        expect(ticks.last).to_be_visible()
        assert 1 <= ticks.count() <= 15 and log["outline"] == 0, log
        log["ticks"] = ticks.count()
        log["width"] = flow.evaluate("e=>e.clientWidth")
        log["overlap"] = rail.evaluate("""e=>e.getBoundingClientRect().right -
            e.closest('.ntr').querySelector('.ntr-window-row').getBoundingClientRect().left""")
        assert log["overlap"] <= 0,log
        if mode=="narrow":
            page.set_viewport_size({"width":390,"height":650})
            expect(rail).to_have_count(0)
            expect(editor).to_have_value("不改写草稿")
            assert not blocked and not errors and log["outline"]==0,log
            return log
        ticks.last.hover()
        if mode in ("offline","flaky","denied"):
            expect(rail.get_by_role("status")).to_have_text("仅显示已加载的提问")
            editor.hover()
            ticks.last.hover()
            page.wait_for_timeout(220)
            assert log["outline"]==(1 if mode=="denied" else 2),log
            if mode!="flaky":
                assert not blocked and not errors and "around" not in calls,log
                return log
        expect(ticks.last).to_have_attribute("aria-label","跳转到第 50 条提问")
        previous=rail.get_by_role("button",name="上一组提问")
        for _ in range(9):
            if previous.is_disabled():break
            previous.click()
        page.keyboard.press("Tab")
        expect(ticks.first).to_have_attribute("aria-label","跳转到第 1 条提问")
        ticks.first.focus()
        ticks.first.press("ArrowDown")
        expect(ticks.nth(1)).to_be_focused()
        ticks.nth(1).press("Home")
        expect(ticks.first).to_be_focused()
        expect(rail.locator(".ntr-outline-card")).to_contain_text("整理清单 01")
        if mode=="correct":
            page.screenshot(path=out/"outline.png")
        ticks.first.press("Enter")
        for _ in range(80):
            if held:break
            page.wait_for_timeout(25)
        assert len(held)==1,log
        req,rows=held[0]
        assert rows and rows[0]["id"]==300001,rows[:1]
        if mode=="away":
            pick.filter(has_text="工作记录 29").first.click()
            expect(flow).to_contain_text("摘要 29 轮次 50 已保存。")
            editor.fill("不改写草稿")
        elif mode=="manual":
            flow.dispatch_event("wheel",{"deltaY":-50})
        elif mode=="stale":
            rows=rows[2:]
        elif mode=="wrong":
            rows=[dict(row,session_id=29) for row in rows]
        req.fulfill(json=history(rows))
        target=flow.locator('[data-message-id="300001"]')
        if mode in ("correct","flaky"):
            expect(target).to_be_focused()
            expect(target).to_be_in_viewport()
            log["focus"]=True
            page.locator(".ntr-back").click()
            expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        elif mode in ("wrong","stale"):
            expect(rail.get_by_role("status")).to_have_text("该提问已无法定位")
        page.wait_for_timeout(250)
        log["stale"]=target.count()>0
        assert not log["stale"] and not errors and not blocked,log
        assert calls.count("around")==1,log
        expect(editor).to_have_value("不改写草稿")
        return log
    except Exception:
        print(log)
        page.screenshot(path=out/f"failure-{mode}.png")
        raise
    finally:
        page.close()


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[]
        try:
            for mode in ("correct","flaky","offline","denied","wrong","stale","manual","away","narrow"):
                case=run(browser,args.dist.resolve(),mode,args.out)
                print(case,flush=True)
                results.append(case)
        finally:
            browser.close()
        (args.out/"native-outline.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
