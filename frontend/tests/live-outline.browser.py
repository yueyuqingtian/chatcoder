"""真实普通入口，短历史窗口 + 全程跳点。延迟响应必须服从最新一次定位意图。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import runpy
import re
import json
from playwright.sync_api import sync_playwright, expect


base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
all_rows = base["catalog"][30][1]


def run(browser, dist, mode):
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
            if mode == "offline" or (mode in ("flaky", "away", "denied") and log["outline"] == 1):
                return r.fulfill(status=403 if mode == "denied" else 503, json={"detail":"合成大纲错误"})
        if path == "/api/turns/sessions/30/messages/page":
            args = parse_qs(url.query)
            if "before_id" in args:
                calls.append("older")
                return r.fulfill(json=history(all_rows[:60]))
            if "turn_id" in args or "around_id" in args:
                calls.append("around")
                requested = int(args.get("turn_id", ["0"])[0])
                rows = [row for row in all_rows if row["turn_id"] == requested]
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

    page = browser.new_page(viewport={"width": 1280, "height": 850}, service_workers="block", reduced_motion="reduce")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:160]))
    page.set_default_timeout(6500)
    try:
        page.goto("https://local.ui/index.html", timeout=85000)
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        flow = page.locator(".chat-panel .message-flow").first
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        rail = page.locator(".chat-panel .jump-dots").first
        ticks = rail.locator(".jump-tick-btn")
        expect(ticks.last).to_be_attached()
        if mode == "away":
            page.locator(".sb-session-title").filter(has_text="工作记录 29").first.click()
            expect(flow).to_contain_text("摘要 29 轮次 50 已保存。")
        if mode in ("flaky", "denied", "offline", "away"):
            page.wait_for_timeout(1900)
            log["last"] = ticks.last.get_attribute("aria-label")
            log["other"] = mode == "away" and "摘要 30 轮次" not in flow.inner_text()
            return log
        page.wait_for_timeout(400)
        log["last"] = ticks.last.get_attribute("aria-label")
        if mode != "control":
            previous = rail.locator(".jump-pager-btn.is-prev")
            for _ in range(10):
                if previous.is_disabled():
                    break
                previous.press("Enter")
                page.wait_for_timeout(75)
            log["first"] = ticks.first.get_attribute("aria-label")
            ticks.first.press("Enter")
            for _ in range(140):
                if held:
                    break
                page.wait_for_timeout(20)
            assert len(held) == 1, log
            if mode == "stale":
                page.wait_for_timeout(160)
                ticks.last.press("Enter")
                page.wait_for_timeout(190)
            handle, rows = held.pop()
            assert len(rows) == 2, log
            handle.fulfill(json=history(rows if mode != "wrong" else all_rows[2:4]))
            page.wait_for_timeout(1050)
            log["target"] = "摘要 30 轮次 01 已保存。" in flow.inner_text()
            log["wrong"] = "摘要 30 轮次 02 已保存。" in flow.inner_text()
            if mode == "correct":
                return log
        flow.hover()
        page.mouse.wheel(0, -9800)
        page.wait_for_timeout(1300)
        log["position"] = flow.evaluate("e=>e.scrollTop")
        return log
    finally:
        print(log, flush=True)
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    args = p.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    assert (args.dist / "index.html").is_file() and not (args.dist / "performance.html").exists()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        checks = [run(browser, args.dist.resolve(), m)
                  for m in ("flaky", "denied", "away", "control", "correct", "stale", "wrong", "offline")]
        browser.close()
    (args.out / "live-outline.json").write_text(json.dumps(checks, indent=2, ensure_ascii=False), encoding="utf8")
    assert all(not r["errors"] and not r["blocked"] for r in checks)
    flaky, denied, away, control, correct, stale, wrong, offline = checks
    assert control["calls"].count("older") == 1 and correct["target"]
    if not args.before:
        assert flaky["outline"] == 2 and flaky["last"] == "跳转到第 50 条"
        assert denied["outline"] == away["outline"] == 1 and away["other"]
        assert offline["outline"] == 2 and offline["last"] == "跳转到第 20 条"
        for r in (stale, wrong):
            assert not r["target"] and not r["wrong"] and r["calls"].count("older") == 1, r
            assert r["calls"].count("around") == 1, r
