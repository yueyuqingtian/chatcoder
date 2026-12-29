"""正式入口失败卡：旧轮失败不得发送后续的另一条问题。所有请求在测试进程截获。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy
from playwright.sync_api import sync_playwright, expect

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
source = "合成失败问题 49"
later = "后续问题 50 不发送"


def check(browser, dist, case, before):
    turns, messages = base["catalog"][30] = base["history"](30)
    turns[-2]["status"] = "failed"
    original, newest = messages[-4], messages[-2]
    original["content"]["text"] = source
    newest["content"]["text"] = later
    if case == "missing":
        original["content"] = {"text": ""}
    if case == "unloaded":
        messages.remove(original)
    if case == "thread":
        original["thread_id"] = 99
    if case in ("multi", "pinned"):
        injected = dict(original, id=300101, content={"text": "同轮追加，非首条"})
        messages.append(injected)
    if case == "pinned":
        turns[-2]["user_message_id"] = original["id"]
    if case == "mismatch":
        turns[-2]["user_message_id"] = newest["id"]
    if case == "expired":
        turns[-2]["status"] = "completed"
    if case == "refs":
        original["content"]["refs"] = [{"kind": "file", "value": "guide.md", "label": "guide.md"}]
        original["content"]["attachments"] = [
            {"file_id": "test", "url": "/api/uploads/local-sample", "path": "folder/sample.txt", "filename": "sample.txt"}]
    errors, blocked, sent, held = [], [], [], []
    wires = {}

    def route(r):
        url = urlsplit(r.request.url)
        name = url.path
        if url.hostname != "local.ui":
            blocked.append("outside")
            return r.abort()
        if r.request.method != "GET":
            if r.request.method == "POST" and name == "/api/turns":
                data = r.request.post_data_json
                sent.append(dict(sid=data["session_id"], text=data["content"],
                                 refs=data.get("refs"), attachments=data.get("attachments")))
                held.append(r)
                return
            blocked.append(name)
            return r.abort()
        if name.startswith("/api/"):
            return r.fulfill(json=base["fixture"](name))
        item = (dist / unquote(name.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return r.abort()
        return r.fulfill(path=item)

    def connect(ws):
        if urlsplit(ws.url).path != "/ws/sessions/30":
            return

        def receive(message):
            if json.loads(message)["event"] == "sync.request":
                wires["chat"] = ws
                ws.send(json.dumps(dict(seq=0, event="sync.response", payload={"current_seq": 0})))
        ws.on_message(receive)

    page = browser.new_page(viewport={"width": 1260, "height": 820}, service_workers="block")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda e: errors.append(str(e)[:140]))
    page.set_default_timeout(9000)
    try:
        page.goto("https://local.ui/index.html", timeout=90000)
        assert page.evaluate("!window.QA && !window.issueFrame")
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".chat-panel").first
        flow = panel.locator(".message-flow").first
        expect(flow).to_contain_text(later)
        box = panel.locator("textarea.composer-input").first
        box.fill("暂存的下一个问题")
        for _ in range(120):
            if wires:
                break
            page.wait_for_timeout(25)
        payload = dict(session_id=30, turn_id=30049, replay=True, error="第49轮未完成")
        wires["chat"].send(json.dumps({"seq": 1, "event": "turn.failed", "payload": payload}))
        if not before and case not in ("text", "refs", "pinned"):
            expect(flow).to_contain_text("未发送")
            flow.get_by_role("button", name="详情", exact=True).click()
            expect(flow.get_by_role("region", name="错误详情")).to_contain_text("第49轮未完成")
        expect(flow).to_contain_text("第49轮未完成")
        page.wait_for_timeout(500)
        retry = flow.get_by_role("button", name="重试", exact=True)
        can_retry = case in ("text", "refs", "pinned")
        if before or can_retry:
            expect(retry).to_be_visible()
            retry.evaluate("button=>{button.click();button.click()}")
            for _ in range(100):
                if held:
                    break
                page.wait_for_timeout(25)
            assert len(held) == 1, (case, sent, blocked, errors)
            held[0].fulfill(json={"id": 30051, "session_id": 30, "status": "running", "started_at": base["stamp"]})
        else:
            expect(retry).to_have_count(0)
            expect(flow).to_contain_text("未发送")
        page.wait_for_timeout(350)
        result = dict(case=case, before=before, requests=sent, blocked=blocked, errors=errors,
                      draftKept=box.input_value()=="暂存的下一个问题", queued=panel.locator(".cc-queue-item").count())
        print(result, flush=True)
        if not before:
            assert result["draftKept"] and not result["queued"] and not errors and not blocked, result
            if can_retry:
                assert sent == [dict(sid=30, text=source, refs=original["content"].get("refs"),
                                    attachments=original["content"].get("attachments"))], result
            else:
                assert not sent, result
        return result
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    parser.add_argument("--strict-source", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    root = args.dist.resolve()
    assert (root / "index.html").is_file() and not (root / "performance.html").exists()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        cases = ("text", "missing") if args.before else ("text", "missing", "unloaded", "thread", "multi", "refs")
        if args.strict_source:
            cases += ("pinned", "mismatch", "expired")
        rows = [check(browser, root, case, args.before) for case in cases]
        browser.close()
    (args.out / "live-retry.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf8")
