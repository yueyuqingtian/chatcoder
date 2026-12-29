"""普通入口：建轮请求的迟到回执，不得覆盖 WS 确认的停止、完成或更新轮次。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))


def run(browser, dist, mode):
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    turns, history = base["catalog"][30] = base["history"](30)
    errors, sockets, writes, held = [], [], [], []
    incoming_turn = dict(id=30051, session_id=30, status="running",
                         started_at="2026-11-01T05:01:10Z", completed_at=None)
    event_id = dict(session_id=30, turn_id=30051)
    question = "在回执之前"
    answer = "已经收到的回答"

    def route(r):
        url = urlsplit(r.request.url)
        if url.hostname != "local.ui":
            errors.append("outside")
            return r.abort()
        if r.request.method != "GET":
            writes.append(url.path)
            if url.path == "/api/turns" and r.request.method == "POST":
                data = r.request.post_data_json
                assert data["content"] == question and data["session_id"] == 30
                held.append(r)
                return
            if url.path in ("/api/turns/30051/cancel", "/api/sessions/30/stop") and mode == "stopped":
                return r.fulfill(json={"ok": True, "turns": 1})
            errors.append(url.path)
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

    page = browser.new_page(viewport={"width": 1200, "height": 825}, reduced_motion="reduce", service_workers="block")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda error: errors.append(str(error)[:120]))
    page.set_default_timeout(8000)
    try:
        page.goto("https://local.ui/index.html", timeout=90000)
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".chat-panel").first
        flow = panel.locator(".message-flow").first
        box = panel.locator("textarea.composer-input").first
        stop = panel.locator(".cc-send.is-stop")
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        for _ in range(100):
            if sockets:
                break
            page.wait_for_timeout(25)
        assert sockets
        box.fill(question)
        box.press("Enter")
        for _ in range(150):
            if held:
                break
            page.wait_for_timeout(20)
        assert len(held) == 1, (writes, errors)
        if mode == "unconfirmed":
            # 对照：没有 started、落库或其他成功依据。只允许手动再次提交。
            held[0].fulfill(status=503, json={"detail": "gateway temporarily unavailable"})
            page.wait_for_timeout(820)
            assert len(held) == 1 and not stop.is_visible()
            draft = box.input_value() == question
            expect(panel.locator(".err-title")).to_be_visible()
            summary = panel.locator(".err-summary").inner_text()
            if panel.locator(".err-actions [aria-expanded=false]").count():
                panel.locator(".err-actions [aria-expanded=false]").first.click()
                expect(panel.locator(".err-detail")).to_be_visible()
            error_visible = "gateway temporarily unavailable" in panel.inner_text()
            if draft:
                box.press("Enter")
                for _ in range(120):
                    if len(held) == 2:
                        break
                    page.wait_for_timeout(25)
            if len(held) == 2:
                held[1].fulfill(json=incoming_turn)
                page.wait_for_timeout(400)
            data = {"mode": mode, "draft": draft, "error": error_visible, "message": summary, "errors": errors,
                    "manual": len(held) == 2, "writes": writes, "running": stop.is_visible()}
            print(data, flush=True)
            return data
        turns.append(dict(incoming_turn))
        event("turn.started", event_id)
        event("turn.updated", dict(event_id, status="running"))
        history.append(dict(history[-2], id=300101, turn_id=30051, content={"text": question}))
        event("message.created", {"msg": history[-1]})
        event("token.delta", dict(event_id, delta=answer, agent_id=1))
        expect(flow).to_contain_text(answer)
        if mode == "stopped":
            # 覆盖保持草稿的发送态，让停止按钮可见。
            box.fill("")
            expect(stop).to_be_visible()
            stop.click()
            expect(stop).to_have_count(0)
        if mode not in ("control", "failed_http"):
            terminal = "cancelled" if mode == "stopped" else "completed"
            turns[-1].update(status=terminal, completed_at="2026-11-01T05:01:21Z")
            history.append(dict(history[-2], id=300102, turn_id=30051, content={"text": answer}))
            event("message.created", {"msg": history[-1]})
            event("turn.updated", dict(event_id, status=terminal))
            event("turn.interrupted" if mode == "stopped" else "turn.completed", event_id)
            page.wait_for_timeout(500)
            if mode == "newer":
                turns.append(dict(incoming_turn, id=30052))
                event("turn.started", dict(event_id, turn_id=30052))
                event("token.delta", dict(event_id, turn_id=30052, agent_id=1, delta="新的一轮"))
                expect(flow).to_contain_text("新的一轮")
        box.fill("未发送的第二份草稿")
        if mode in ("failed_http", "failed_after_done"):
            held[0].fulfill(status=503, json={"detail": "gateway temporarily unavailable"})
        else:
            held[0].fulfill(json=incoming_turn)
        page.wait_for_timeout(850)
        if mode == "newer":
            event("token.delta", dict(event_id, turn_id=30052, agent_id=1, delta="仍在继续"))
            page.wait_for_timeout(350)
        draft = box.input_value()
        box.fill("")
        page.wait_for_timeout(160)
        data = {"mode": mode, "draft": draft == "未发送的第二份草稿", "running": stop.is_visible(),
                "copies": flow.inner_text().count(answer), "writes": writes, "errors": errors,
                "falseErrors": panel.locator(".flow-error-card").count(),
                "newerContinues": mode != "newer" or "新的一轮仍在继续" in flow.inner_text()}
        print(data, flush=True)
        return data
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    parser.add_argument("--case")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as main:
        browser = main.chromium.launch(headless=True)
        try:
            modes = (args.case,) if args.case else ("control", "completed", "stopped", "newer", "failed_http", "failed_after_done", "unconfirmed")
            rows = [run(browser, args.dist.resolve(), mode) for mode in modes]
        finally:
            browser.close()
    (args.out / "live-submit-order.json").write_text(json.dumps(rows, indent=2), encoding="utf8")
    for row in rows:
        if row["mode"] == "unconfirmed":
            assert not row["errors"] and row["draft"] and row["manual"] and row["running"], row
            assert row["error"] and row["writes"] == ["/api/turns", "/api/turns"], row
            if not args.before:
                assert "gateway temporarily unavailable" in row["message"], row
            continue
        assert not row["errors"] and row["draft"] and row["writes"].count("/api/turns") == 1, row
        if args.before:
            if row["mode"] == "completed":
                assert row["running"]
            continue
        assert row["running"] == (row["mode"] in ("control", "newer", "failed_http")), row
        assert row["copies"] == 1 and row["newerContinues"] and row["falseErrors"] == 0, row
