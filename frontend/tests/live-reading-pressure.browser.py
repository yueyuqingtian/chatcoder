"""真实普通包，合成 4096 轮：历史回看、翻前一页、流中输入与增量回执同场。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy
import subprocess
import time
from playwright.sync_api import expect, sync_playwright
from entry_metrics import EntryProbe

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

HEAD = """(flow,anchor)=>{
  const top=flow.getBoundingClientRect().top;
  const rows=[...flow.querySelectorAll('.message-flow-virtual-item')];
  const first=rows.find(e=>e.getBoundingClientRect().bottom>top+2);
  // 上一行的尾部可能进入原有 10px 顶部留白。比较同一条消息，而非窗口下标。
  const row=anchor?rows.find(e=>e.querySelector('[data-message-id="'+anchor+'"]')):first;
  const message=row?.querySelector('[data-message-id]');
  const identity=message?.dataset.messageId;
  const name=row?.innerText.match(/历史第[0-9]+轮/)?.[0];
  return {name,id:identity,position:message?.getBoundingClientRect().top-top,
          index:row?.dataset.index,offset:row?.getBoundingClientRect().top-top,
          firstIndex:first?.dataset.index,firstBottom:first?.getBoundingClientRect().bottom-top,
          gap:flow.scrollHeight-flow.clientHeight-flow.scrollTop,overflow:flow.scrollWidth-flow.clientWidth,
          mounted:rows.length};
}"""


def run(browser, dist, out, legacy=False, width=1260):
    sid, n = 30, 4096
    turn0 = 30000
    turns, history = [], []
    source = base["history"](sid)
    for i in range(n):
        tid = turn0 + i + 1
        turns.append(dict(source[0][0], id=tid))
        for j in range(2):
            label = f"历史第{i + 1}轮"
            answer = "已核对样式与数据。" if i % 4 != 2 else "已比对所有路径。\n\n- 内容一致\n- 页码正确\n- 页面未跳动"
            history.append(dict(source[1][j], id=1 + i * 2 + j, turn_id=tid,
                                content={"text": label if j == 0 else label + answer}))
    base["catalog"][sid] = (turns, history)
    calls, held, sockets, errors = [], [], [], []
    revision = 1

    def route(r):
        url = urlsplit(r.request.url)
        if url.hostname != "local.ui" or r.request.method != "GET":
            errors.append("unexpected request")
            return r.abort()
        if url.path == "/api/turns/sessions/30/messages/page":
            args = parse_qs(url.query)
            first = "initial"
            if "before_id" in args:
                first = "older"
                pos = int(args["before_id"][0]) - 1
                items = history[max(0, pos - 100):pos]
            elif "after_id" in args:
                first = "refresh"
                pos = int(args["after_id"][0])
                items = history[pos:pos + 100]
            else:
                items = history[-100:]
            lower = items[0]["id"] if items else None
            upper = items[-1]["id"] if items else None
            payload = dict(items=items, context=[], revision=revision, before_id=lower, after_id=upper,
                           boundary_turn_ids=[], has_after=bool(upper and upper < len(history)),
                           has_before=bool(lower and lower > 1))
            calls.append([first, lower, upper, len(items)])
            if first == "older" and not held:
                held.append((r, payload))
                return
            return r.fulfill(json=payload)
        if url.path == "/api/turns/sessions/30/messages":
            errors.append("unexpected full read")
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

    def send(name, payload, seq=0):
        sockets[-1].send(json.dumps(dict(seq=seq, event=name, payload={**payload, "session_id": sid}),
                                   ensure_ascii=False))

    replay = json.loads(subprocess.check_output(["node", str(Path(__file__).resolve().parents[2] /
                       "tools" / "bench-replay.cjs"), "--json"], encoding="utf8"))
    page = browser.new_page(viewport={"width": 1260, "height": 856}, service_workers="block", reduced_motion="reduce")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda e: errors.append(str(e)[:160]))
    page.set_default_timeout(8000)
    try:
        page.goto("https://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        assert page.evaluate("!window.QA && !window.issueFrame")
        start = time.perf_counter()
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".chat-panel").first
        flow = panel.locator(".message-flow").first
        expect(flow).to_contain_text(f"历史第{n}轮")
        visible_ms = round((time.perf_counter() - start) * 1000, 2)
        page.set_viewport_size({"width": width, "height": 856})
        page.wait_for_timeout(600)
        assert sockets
        new_id = turn0 + n + 1
        # 常规顺序：用户消息先到，读者回看开始后本轮只会有回复。
        first = dict(source[1][0], id=len(history) + 1, turn_id=new_id, content={"text": "这一轮"})
        history.append(first)
        send("message.created", {"msg": first}, 1)
        send("turn.started", {"turn_id": new_id}, 2)
        expect(flow.locator(".streaming-tail")).to_be_visible()
        page.wait_for_timeout(420)
        flow.hover()
        page.mouse.wheel(0, -120000)
        for _ in range(120):
            if held:
                break
            page.wait_for_timeout(25)
        assert len(held) == 1, calls
        if args.move_while_waiting:
            # 当前旧页请求已经发出。继续阅读另一条，不得跳回最初的网络请求位置。
            page.mouse.wheel(0, 1730)
        page.wait_for_timeout(360)
        origin = flow.evaluate(HEAD)
        assert origin["name"] and origin["id"] and origin["gap"] > 1000, origin
        flow.evaluate("""(el,id)=>{
            const rows = [...el.querySelectorAll('.message-flow-virtual-item')];
            const anchor = rows.find(row=>row.querySelector('[data-message-id="'+id+'"]'));
            const churn = { mounted:0, removed:0, lostAnchor:false };
            const observer = new MutationObserver(records=>{
                for(const record of records){
                    for(const node of record.addedNodes){
                        if(node.classList?.contains('message-flow-virtual-item')) churn.mounted++;
                    }
                    for(const node of record.removedNodes){
                        if(node.classList?.contains('message-flow-virtual-item')) churn.removed++;
                        if(node===anchor) churn.lostAnchor=true;
                    }
                }
            });
            observer.observe(anchor.parentNode, {childList:true});
            window.getChurn = ()=>{observer.disconnect();return {...churn, anchorReused:el.contains(anchor)}};
        }""", origin["id"])
        probe = EntryProbe(page)
        trace = []
        if args.timeline:
            probe.client.on("Tracing.dataCollected", lambda data: trace.extend(data["value"]))
            probe.client.send("Tracing.start", {
                "categories": "devtools.timeline,blink.user_timing,v8,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack",
                "transferMode": "ReportEvents",
            })
        page.evaluate("""()=>{
          window.readTasks = [];
          window.readStart = performance.now();
          window.readObserver = new PerformanceObserver(list=>{
            for (const e of list.getEntries()) window.readTasks.push([Math.round(e.startTime-window.readStart),e.duration]);
          });
          window.readObserver.observe({entryTypes:['longtask']});
        }""")
        if args.profile:
            probe.client.send("Profiler.enable")
            probe.client.send("Profiler.start")
        start = time.perf_counter()
        for i, item in enumerate(replay["events"], 1):
            delay = item["at_ms"] - (time.perf_counter() - start) * 1000
            if delay > 1:
                page.wait_for_timeout(delay)
            send(item["event"], dict(item["payload"], turn_id=new_id))
            if i == 124:
                page.evaluate("performance.mark('read-older');window.readPrepend=Math.round(performance.now()-window.readStart)")
                held[0][0].fulfill(json=held[0][1])
            probe.step(i)
        elapsed = round((time.perf_counter() - start) * 1000, 2)
        if args.profile:
            profile = probe.client.send("Profiler.stop")["profile"]
            (out / "reading.cpuprofile").write_text(json.dumps(profile), encoding="utf8")
        if args.timeline:
            complete = []
            probe.client.on("Tracing.tracingComplete", lambda data: complete.append(True))
            probe.client.send("Tracing.end")
            for _ in range(100):
                if complete:
                    break
                page.wait_for_timeout(40)
            mark = next(row for row in trace if row.get("name") == "read-older")
            window = [item for item in trace if item.get("tid") == mark["tid"]
                      and -10000 < item.get("ts", 0) - mark["ts"] < 220000 and item.get("dur", 0) >= 400]
            (out / "reading-frame.json").write_text(json.dumps(window), encoding="utf8")
        metrics = probe.finish()
        metrics.update(page.evaluate("""()=>{window.readObserver.disconnect();
            return {prepend: window.readPrepend, tasks: window.readTasks, churn:window.getChurn()}}"""))
        page.wait_for_timeout(350)
        streaming = flow.evaluate(HEAD, origin["id"])
        jump = panel.locator(".flow-scroll-bottom-btn").first
        badge = jump.get_attribute("data-has-update")
        answer = replay["finalMessages"][-1]["content"]["text"]
        turns.append(dict(turns[-1], id=new_id))
        msg = dict(source[1][1], id=len(history) + 1, turn_id=new_id, content={"text": answer})
        history.append(msg)
        send("message.created", {"msg": msg}, 3)
        revision = 2
        send("turn.completed", {"turn_id": new_id}, 4)
        page.wait_for_timeout(1250)
        finished = flow.evaluate(HEAD, origin["id"])
        if jump.count():
            jump.focus()
            jump.press("Enter")
        expect(flow).to_contain_text(answer)
        page.wait_for_timeout(500)
        back = flow.evaluate(HEAD)
        draft = panel.locator("textarea.composer-input").first.input_value()
        result = dict(legacy=legacy, width=width, moved=args.move_while_waiting, calls=calls, visibleMs=visible_ms, elapsed=elapsed,
                      origin=origin, streaming=streaming, finished=finished, badge=badge,
                      metrics=metrics, back=back, draft=draft == "草" * 8,
                      copies=flow.inner_text().count(answer), errors=errors)
        print(result, flush=True)
        return result
    except BaseException:
        print("failed", errors, calls, flush=True)
        page.screenshot(path=out/"reading-failed.png")
        raise
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--width", type=int, default=1260)
    parser.add_argument("--move-while-waiting", action="store_true")
    parser.add_argument("--stable-anchor", action="store_true")
    parser.add_argument("--legacy", action="store_true")
    parser.add_argument("--compare", action="store_true")
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--timeline", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    assert not (args.dist / "performance.html").exists()
    with sync_playwright() as main:
        browser = main.chromium.launch(headless=True)
        try:
            rounds = (True, False, False, True) if args.compare else (args.legacy,)
            cases = [run(browser, args.dist.resolve(), args.out, legacy, args.width) for legacy in rounds]
        finally:
            browser.close()
    (args.out / f"reading-{args.width}.json").write_text(json.dumps(cases, indent=2, ensure_ascii=False), encoding="utf8")
    for case in cases:
        assert not case["errors"] and case["draft"] and case["copies"] == 1
        assert abs(case["back"]["gap"]) <= 2 and case["back"]["overflow"] <= 1
        if args.move_while_waiting:
            assert case["origin"]["id"] != "8093", case
        if args.stable_anchor:
            churn = case["metrics"]["churn"]
            assert churn["anchorReused"] and not churn["lostAnchor"], churn
        if not case["legacy"]:
            assert case["badge"] == "true"
        for head in (case["streaming"], case["finished"]):
            assert head["name"] == case["origin"]["name"] and head["id"] == case["origin"]["id"], case
            assert abs(head["position"] - case["origin"]["position"]) <= 2, case
            assert abs(head["offset"] - case["origin"]["offset"]) <= 2
            assert head["overflow"] <= 1
