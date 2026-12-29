"""普通入口：主代理 ID 与子线程 ID 属于不同命名空间。模拟网络只在页内。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))


def run(browser, dist, before, legacy=False):
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    turns, history = base["catalog"][30] = base["history"](30)
    turns[-1].update(status="running", completed_at=None)
    history.pop()
    errors, sockets, checks = [], [], {}

    def route(r):
        url = urlsplit(r.request.url)
        if url.hostname == "local.ui" and url.path == "/api/batch" and r.request.method == "POST":
            return r.fulfill(json={"results": [
                dict(id=part["id"], ok=False, status=404, error=dict(code="route_unavailable"))
                for part in r.request.post_data_json["requests"]
            ]})
        if url.hostname != "local.ui" or r.request.method != "GET":
            errors.append(f"{r.request.method} {url.path}")
            return r.abort()
        if url.path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](url.path))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()

    def connect(ws):
        if urlsplit(ws.url).path != "/ws/sessions/30":
            return

        def incoming(data):
            if json.loads(data)["event"] == "sync.request":
                sockets.append(ws)
                ws.send(json.dumps(dict(seq=0, event="sync.response", payload={"current_seq": 0})))

        ws.on_message(incoming)

    def event(name, payload):
        sockets[-1].send(json.dumps(dict(seq=0, event=name, payload=payload)))

    page = browser.new_page(viewport={"width": 1200, "height": 800}, reduced_motion="reduce", service_workers="block")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda error: errors.append(str(error)[:150]))
    page.set_default_timeout(8000)
    try:
        page.goto("https://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        assert page.evaluate("!window.QA && !window.issueFrame")
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".chat-panel").first
        flow = panel.locator(".message-flow").first
        expect(panel.locator(".cc-send.is-stop")).to_be_visible()
        for _ in range(100):
            if sockets:
                break
            page.wait_for_timeout(25)
        assert sockets
        box = panel.locator("textarea.composer-input").first

        base_frame = dict(session_id=30, agent_id=1, turn_id=30050)
        worker = dict(base_frame, thread_id=1, agent_id=91)
        tail = page.locator(".chat-panel .streaming-tail .md-body")
        event("token.delta", dict(base_frame, delta="第一段"))
        expect(tail).to_have_text("第一段")
        event("token.done", dict(worker, full_text="线程完成"))
        event("token.delta", dict(base_frame, delta="仍可增长"))
        page.wait_for_timeout(500)
        checks["independentDone"] = tail.text_content() == "第一段仍可增长"
        event("token.done", dict(base_frame, full_text="主轮完成"))
        expect(tail).to_have_text("主轮完成")
        archived = dict(history[-2], id=300101, turn_id=30050, sender_id=91,
                        thread_id=1, content={"text": "线程完成"})
        event("message.created", {"msg": archived})
        event("token.delta", dict(base_frame, delta="不应重复"))
        page.wait_for_timeout(500)
        checks["independentArchive"] = tail.text_content() == "主轮完成"
        checks["isolated"] = "线程完成" not in flow.inner_text()
        event("message.created", {"msg": dict(history[-2], id=300102, turn_id=30050,
                                              content={"text": "主轮完成"})})
        expect(tail).to_have_count(0)
        event("token.delta", dict(base_frame, delta="下一段"))
        expect(tail).to_have_text("下一段")
        checks["nextSegment"] = True
        if not before:
            # plan-flow-1229 通过正式会话视图验证，避免只测事件处理而漏掉视图属性透传。
            added = dict(history[-1], id=300103, content={"text": "追加要求"})
            history.append(added)
            event("message.created", {"msg": added})
            event("token.delta", dict(base_frame, delta="收到要求"))
            live = panel.locator(".streaming-tail")
            expect(live).to_contain_text("收到要求")
            expect(flow.get_by_text("追加要求", exact=True)).to_have_count(1)
            text = live.inner_text()
            checks["injectedOrder"] = text.index("下一段") < text.index("追加要求") < text.index("收到要求")
            page.locator(".sb-session-title").filter(has_text="工作记录 29").first.click()
            expect(live).to_have_count(0)
            expect(flow.get_by_text("追加要求", exact=True)).to_have_count(0)
            page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
            expect(live).to_contain_text("追加要求")
            text = live.inner_text()
            checks["restoredOrder"] = text.index("下一段") < text.index("追加要求") < text.index("收到要求")
        row = {"before": before, "legacy": legacy, "checks": checks, "errors": errors}
        print(row, flush=True)
        return row
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as main:
        browser = main.chromium.launch(headless=True)
        try:
            rows = [run(browser, args.dist.resolve(), args.before, legacy) for legacy in (False, True)]
        finally:
            browser.close()
    (args.out / "live-channels.json").write_text(json.dumps(rows, indent=2), encoding="utf8")
    for row in rows:
        assert not row["errors"]
        if args.before:
            assert not row["checks"]["independentDone"] and not row["checks"]["independentArchive"]
        else:
            assert all(row["checks"].values())
