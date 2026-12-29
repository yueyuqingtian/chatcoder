"""纯 Vue 入口：同一会话迟到的旧轮消息/流式帧不得擦除或污染当前正文。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))


def run(browser, dist, out, before):
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    turns, history = base["catalog"][30] = base["history"](30)
    turns[-1].update(status="running", completed_at=None)
    history.pop()
    errors, sockets, checks = [], [], {}

    def route(r):
        url = urlsplit(r.request.url)
        if url.hostname != "local.ui" or r.request.method != "GET":
            errors.append("unexpected request")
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
        page.goto("https://local.ui/index.html", timeout=90000)
        assert page.evaluate("!window.QA && !window.issueFrame")
        page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".chat-panel").first
        flow = panel.locator(".message-flow").first
        expect(panel.locator(".native-composer .composer-stop")).to_be_visible()
        for _ in range(100):
            if sockets:
                break
            page.wait_for_timeout(25)
        assert sockets
        box = panel.locator(".native-composer textarea").first
        box.fill("新草稿不要消失")
        current = dict(session_id=30, turn_id=30050, agent_id=1)
        old = dict(current, turn_id=30049)
        stream = ".chat-panel .streaming-tail .md-body"

        def delta(value, info=current):
            event("token.delta", dict(info, delta=value))

        def snapshot(label, expected):
            page.wait_for_timeout(350)
            actual = page.evaluate("q=>document.querySelector(q)?.textContent ?? null", stream)
            checks[label] = actual == expected
            if not checks[label]:
                print(label, "expected", expected, "actual", actual, flush=True)

        delta("甲")
        expect(page.locator(stream)).to_have_text("甲")
        # 历史回答是合法的新增落库，但不能清掉阅读中的下一轮正文。
        landed = dict(history[-2], id=3000981, content={"text": "补到的上一轮结果"})
        event("message.created", {"msg": landed})
        snapshot("old_saved_text", "甲")
        checks["old_still_archived"] = "补到的上一轮结果" in flow.inner_text()
        event("message.created", {"msg": landed})
        snapshot("repeat_old_message", "甲")
        checks["old_exactly_once"] = flow.inner_text().count("补到的上一轮结果") == 1
        delta("乙")
        delta("旧轮", old)
        snapshot("old_delta", "甲乙")
        event("token.done", dict(old, full_text="旧轮完成"))
        snapshot("old_done", "甲乙")
        event("token.done", dict(old, full_text="旧轮完成"))
        event("thinking.done", dict(old, full_text="不属于当前轮的思考"))
        delta("丙", {"agent_id": 1})
        snapshot("untagged_legacy", "甲乙丙")
        event("token.done", dict(current, session_id=29, full_text="其他会话的回复"))
        delta("其他会话", dict(current, session_id=29))
        event("message.created", {"msg": dict(landed, session_id=29, id=290099, content={"text": "外部归档"})})
        snapshot("another_session", "甲乙丙")
        checks["no_other_session"] = "外部归档" not in flow.inner_text()
        event("token.done", dict(current, full_text="甲乙丙丁"))
        snapshot("current_done", "甲乙丙丁")
        # 迟到历史投送不能重置当前轮的 done 屏障，否则重复帧会进正文。
        event("message.created", {"msg": dict(landed, id=3000980, content={"text": "同一旧轮的补充"})})
        delta("完成后不应重复")
        snapshot("no_duplicate", "甲乙丙丁")
        event("message.created", {"msg": dict(landed, id=3000982, turn_id=30050, content={"text": "甲乙丙丁"})})
        expect(page.locator(stream)).to_have_count(0)
        checks["only_one"] = flow.inner_text().count("甲乙丙丁") == 1
        delta("同轮下一段")
        snapshot("next_segment", "同轮下一段")
        worker = dict(current, thread_id=1, agent_id=91)
        event("token.done",dict(worker,full_text="线程完成"))
        delta("仍可增长")
        snapshot("independent_done","同轮下一段仍可增长")
        event("token.done",dict(current,full_text="主轮完成"))
        archived=dict(landed,id=3000983,turn_id=30050,sender_id=91,thread_id=1,content={"text":"线程完成"})
        event("message.created",{"msg":archived})
        delta("不应重复")
        snapshot("independent_archive","主轮完成")
        checks["isolated"]="线程完成" not in flow.inner_text()
        event("turn.updated",dict(current,status="cancelled"))
        page.wait_for_timeout(280)
        checks["preview"]=flow.inner_text().count("主轮完成")==1
        event("token.delta",dict(current,delta="迟到的错误正文"))
        event("message.created",{"msg":dict(landed,id=3000984,turn_id=30050,content={"text":"主轮完成"})})
        event("turn.interrupted",current)
        page.wait_for_timeout(250)
        checks["copies"]=flow.inner_text().count("主轮完成")==1 and "迟到的错误正文" not in flow.inner_text()
        checks["draft"] = box.input_value() == "新草稿不要消失"
        # 保持相同输入步骤，另核实实际停止入口。
        box.fill("")
        expect(panel.locator(".native-composer .composer-stop")).to_have_count(0)
        checks["stopped"] = True
        record = {"before": before, "checks": checks, "errors": errors}
        (out / "native-owner.json").write_text(
            json.dumps(record, indent=2), encoding="utf8")
        print(record, flush=True)
        assert not errors
        if before:
            assert not checks["old_saved_text"] and not checks["old_delta"] and not checks["old_done"]
        else:
            assert all(checks.values())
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
            run(browser, args.dist.resolve(), args.out, args.before)
        finally:
            browser.close()
