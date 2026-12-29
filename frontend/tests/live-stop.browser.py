"""普通工作台入口：回看、跨页追加、跳回、停止后落库。仅本地模拟 HTTP 与 WS。"""
from argparse import ArgumentParser
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy
from playwright.sync_api import sync_playwright, expect


base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
TIMELINE = """flow=>{
  const top=flow.getBoundingClientRect().top;
  const rows=[...flow.querySelectorAll('.message-flow-virtual-item')];
  const row=rows.find(e=>e.getBoundingClientRect().bottom>top+1);
  return {index:row?.dataset.index,offset:row?.getBoundingClientRect().top-top,
    gap:flow.scrollHeight-flow.scrollTop-flow.clientHeight,
    mounted:rows.length,overflow:flow.scrollWidth-flow.clientWidth};
}"""


def run(browser, dist, out, before=False, width=1260, switch=False, cancelled=False):
    assert (dist / "index.html").is_file() and not (dist / "performance.html").exists()
    errors, blocked, writes, held = [], [], [], []
    wires, result = {}, {"width": width, "before": before}
    turns, history = base["catalog"][30] = base["history"](30)
    saved = history.pop()
    body = "归档前的增量正文"
    saved["content"] = {"text": body}
    start = datetime.now(timezone.utc) - timedelta(days=45, hours=13, minutes=3)
    turns[-1].update(status="running", started_at=start.isoformat(), completed_at=None)
    allowed = {"/api/turns/30050/cancel", "/api/sessions/30/stop"}

    def route(r):
        url = urlsplit(r.request.url)
        path = url.path
        if url.hostname != "local.ui":
            blocked.append("outside")
            return r.abort()
        if r.request.method != "GET":
            if r.request.method == "POST" and path in allowed:
                writes.append(path)
                held.append(r)
                return
            blocked.append(path)
            return r.abort()
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        item = (dist / unquote(path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()

    def connect(ws):
        sid = urlsplit(ws.url).path.split("/")[-1]
        if urlsplit(ws.url).path not in ("/ws/sessions/30", "/ws/sessions/29"):
            return

        def receive(message):
            if json.loads(message)["event"] == "sync.request":
                wires[sid] = ws
                ws.send(json.dumps(dict(seq=0, event="sync.response", payload={"current_seq": 0})))

        ws.on_message(receive)

    def event(name, payload, seq=0):
        wires["29" if switch and seq else "30"].send(json.dumps(dict(seq=seq, event=name, payload=payload)))

    page = browser.new_page(viewport={"width": 1260, "height": 850}, reduced_motion="reduce", service_workers="block")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda error: errors.append(str(error)[:160]))
    page.set_default_timeout(9000)
    try:
        page.goto("https://local.ui/index.html", timeout=90000)
        assert page.evaluate("!window.QA && !window.issueFrame")
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".chat-panel").first
        flow = panel.locator(".message-flow").first
        timer = panel.locator(".loader-worktime").last
        jump = panel.locator(".flow-scroll-bottom-btn").first
        stop = panel.locator(".cc-send.is-stop")
        expect(stop).to_be_visible()
        expect(timer).to_be_visible()
        for _ in range(120):
            if wires:
                break
            page.wait_for_timeout(25)
        assert wires, "本地模拟握手未完成"
        page.set_viewport_size({"width": width, "height": 820})
        page.wait_for_timeout(850)
        result["timer"] = timer.inner_text()
        result["initial"] = flow.evaluate(TIMELINE)
        if not before:
            assert "45 天 13 小时" in result["timer"], result
        flow.focus()
        flow.hover()
        page.mouse.wheel(0, -1850)
        jump.wait_for()
        page.wait_for_timeout(600)
        result["noUpdate"] = jump.get_attribute("data-has-update") != "true"
        initial = result["reading"] = flow.evaluate(TIMELINE)
        box = panel.locator("textarea.composer-input").first
        box.focus()
        event("thinking.delta", dict(session_id=30, turn_id=30050, agent_id=1, delta="过程"))
        page.wait_for_timeout(150)
        assert jump.get_attribute("data-has-update") != "true"
        for chunk in body:
            event("token.delta", dict(session_id=30, turn_id=30050, agent_id=1, delta=chunk))
        if not before:
            expect(jump).to_have_attribute("data-has-update", "true")
            expect(jump).to_have_accessible_name("有新回复，回到底部")
        page.wait_for_timeout(450)
        current = result["after"] = flow.evaluate(TIMELINE)
        result["indicator"] = jump.evaluate("""e=>{
          const t=getComputedStyle(e,"::before");
          return {label:e.getAttribute("aria-label"),size:t.width,display:t.display,content:t.content};
        }""")
        expect(box).to_be_focused()
        assert result["noUpdate"] and current["index"] == initial["index"], result
        assert abs(current["offset"] - initial["offset"]) <= 2, result
        assert current["overflow"] <= 1 and current["gap"] > 500, result
        if not before:
            assert result["indicator"]["content"] != "none", result
        jump.focus()
        jump.press("Enter")
        jump.wait_for(state="detached")
        if not before:
            expect(flow).to_be_focused()
        expect(flow).to_contain_text(body)
        page.wait_for_timeout(750)
        result["back"] = flow.evaluate(TIMELINE)
        assert abs(result["back"]["gap"]) <= 2, result
        expect(stop).to_be_visible()
        stop.press("Enter")
        for _ in range(100):
            if len(held) == 2:
                break
            page.wait_for_timeout(25)
        assert len(writes) == 2 and set(writes) == allowed, (writes, blocked, errors)
        expect(stop).to_have_count(0)
        box.fill("新的独立草稿")
        page.wait_for_timeout(200)
        result["preservedWhileStopping"] = body in flow.inner_text()
        if not before:
            expect(flow.locator("[data-stopped-preview]")).to_have_count(1)
            assert result["preservedWhileStopping"] and flow.inner_text().count(body) == 1, result
        if switch:
            # 在两个 HTTP 回执都悬挂时切会话。再在新 WS 注入旧会话的迟到终态。
            page.locator(".sb-session-title").filter(has_text="工作记录 29").first.click()
            expect(flow).to_contain_text("摘要 29 轮次 50 已保存。")
            expect(flow.locator("[data-stopped-preview]")).to_have_count(0)
            box.fill("只属于新会话")
            for _ in range(120):
                if "29" in wires:
                    break
                page.wait_for_timeout(25)
            assert "29" in wires
        if cancelled:
            turns[-1].update(status="cancelled", completed_at=datetime.now(timezone.utc).isoformat())
            event("turn.updated", {"session_id": 30, "turn_id": 30050, "status": "cancelled"}, 1)
            page.wait_for_timeout(220)
            result["heldAfterCancelled"] = flow.inner_text().count(body) == 1
            result["previewAfterCancelled"] = flow.locator("[data-stopped-preview]").count()
            if not before:
                assert result["heldAfterCancelled"] and result["previewAfterCancelled"] == 1, result
        history.append(saved)
        turns[-1].update(status="cancelled" if cancelled else "interrupted", completed_at=datetime.now(timezone.utc).isoformat())
        for r in held:
            r.fulfill(json={"ok": True, "turns": 1, "agent_managers": 0, "workflows_paused": 0})
        event("message.created", {"msg": saved}, 1 + int(cancelled))
        event("turn.interrupted", {"session_id": 30, "turn_id": 30050}, 2 + int(cancelled))
        if switch:
            page.wait_for_timeout(800)
            expect(flow.locator("[data-stopped-preview]")).to_have_count(0)
            expect(flow).not_to_contain_text(body)
            expect(flow).to_contain_text("摘要 29 轮次 50 已保存。")
            expect(box).to_have_value("只属于新会话")
            result.update(writes=writes, stale=False, newDraft=True, errors=errors, blocked=blocked)
            assert len(writes) == 2 and not errors and not blocked, result
            print(result, flush=True)
            (out / "live-stop-switched.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")
            return
        expect(flow).to_contain_text(body)
        page.wait_for_timeout(600)
        expect(box).to_have_value("新的独立草稿")
        expect(flow.locator("[data-stopped-preview]")).to_have_count(0)
        result.update(writes=writes, preservedCopies=flow.inner_text().count(body),
                      drafts=True, blocked=blocked, errors=errors)
        assert len(writes) == 2 and result["preservedCopies"] == 1, result
        assert not errors and not blocked, result
        print(result, flush=True)
        (out / f"live-stop-{width}.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")
    except Exception:
        print(result, errors, blocked, writes, flush=True)
        page.screenshot(path=str(out / f"live-stop-failed-{width}.png"))
        raise
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    parser.add_argument("--switch", action="store_true")
    parser.add_argument("--cancelled", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for width in (1260, 390):
            run(browser, args.dist.resolve(), args.out.resolve(), args.before, width, cancelled=args.cancelled)
        if args.switch:
            run(browser, args.dist.resolve(), args.out.resolve(), False, 1260, True)
        browser.close()
