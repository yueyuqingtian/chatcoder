"""纯 Vue 入口 AI 回复再生成：区分首问、轮中追加与附件引用。所有请求在测试进程截获。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy
from playwright.sync_api import sync_playwright, expect

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
source = "原始问题 50"
later = "同轮另一条输入，不重发"


def check(browser, dist, case, before):
    turns, messages = base["catalog"][30] = base["history"](30)
    turn = turns[-1]
    original, answer = messages[-2:]
    original["content"]["text"] = source
    if case in ("multi","pinned"):
        extra = dict(original, content={"text": later})
        original["id"] += 1
        answer["id"] += 1
        messages.insert(len(messages)-2, extra)
    if case in ("pinned","refs","text","attachment"):
        turn["user_message_id"] = original["id"]
    if case == "foreign":
        turn["session_id"] = 29
    if case == "cancelled":
        turn["status"] = "cancelled"
        turn["user_message_id"] = original["id"]
    if case == "partial":
        original["content"]["attachments"] = [{"path":"missing-url.txt"}]
    if case == "badrefs":
        original["content"]["refs"] = [{"kind":"file","label":"missing-value"}]
    if case == "mismatch":
        turn["user_message_id"] = messages[-4]["id"]
    if case == "inherited":
        turn["inherited"] = True
        original["content"]["fork_history"] = True
    if case == "missing":
        messages.remove(original)
    if case == "attachment":
        original["content"]["text"] = ""
    if case in ("refs","attachment"):
        original["content"]["attachments"] = [
            {"file_id":"test", "url":"/api/uploads/local-sample", "path":"folder/sample.txt", "filename":"sample.txt"}]
    if case == "refs":
        original["content"]["refs"] = [{"kind":"file","value":"guide.md","label":"guide.md"}]
    errors, blocked, sent, held = [], [], [], []
    wires = {}

    def route(r):
        url = urlsplit(r.request.url)
        name = url.path
        if url.netloc != ("127.0.0.1:19991" if args.isolated else "local.ui"):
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
        if args.isolated and name=="/api/models":
            return r.fulfill(json=[dict(id=1,is_active=True,provider_active=True,name="回环模拟",model_id="sample")])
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
    if args.isolated:
        base["sessions"][-1]["model_id"]=1
        page.add_init_script("""window.chatcoderAPI={getBackendPort:async()=>19991,getNativeCapabilities:async()=>
          ({isolated:true,protocols:['openai'],git:false,checkModels:false})}""")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda e: errors.append(str(e)[:140]))
    page.set_default_timeout(9000)
    try:
        page.goto(("http://127.0.0.1:19991" if args.isolated else "https://local.ui")+"/index.html", timeout=90000)
        assert page.evaluate("!window.QA && !window.issueFrame")
        page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        panel = page.locator(".native-chat.chat-panel").first
        flow = panel.locator(".message-flow").first
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        box = panel.locator(".native-composer textarea").first
        box.fill("暂存的下一个问题")
        for _ in range(120):
            if wires:
                break
            page.wait_for_timeout(25)
        bar = flow.locator("[data-row-key='t:30050'] .msg-actions.scope-ai")
        generate = bar.get_by_role("button", name="重新生成此回复", exact=True)
        expect(bar).to_have_count(1)
        page.wait_for_timeout(250)
        if args.isolated and case in ("refs","attachment"):
            expect(bar.locator("[data-reselect-files=true]")).to_contain_text("重新发送需再次选择附件")
        available = generate.count() > 0 and generate.is_enabled()
        if case == "switched":
            assert available
            generate.evaluate("button=>{window.earlierReply=button}")
            page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 29").first.click()
            expect(flow).to_contain_text("摘要 29 轮次 50 已保存。")
            box.fill("暂存的下一个问题")
            page.evaluate("earlierReply.click()")
        elif available:
            generate.evaluate("button=>{button.click();button.click()}")
            for _ in range(35):
                if held:
                    break
                page.wait_for_timeout(25)
            for pending in held:
                pending.fulfill(json={"id":30051,"session_id":30,"status":"running","started_at":base["stamp"]})
        page.wait_for_timeout(300)
        result = dict(case=case,before=before,available=available,requests=sent,blocked=blocked,errors=errors,
                      draftKept=box.input_value()=="暂存的下一个问题",queued=panel.locator(".cc-queue-item").count())
        print(result,flush=True)
        return result
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--before",action="store_true")
    parser.add_argument("--controls",action="store_true")
    parser.add_argument("--isolated",action="store_true")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    assert (args.dist / "index.html").is_file() and not (args.dist / "performance.html").exists()
    modes = ("text","refs","pinned","multi","mismatch","inherited","missing","attachment","unmarked")
    if args.controls:
        modes = ("foreign","cancelled","partial","badrefs","switched")
    if args.isolated:
        modes = ("text","refs","attachment")
    with sync_playwright() as main:
        browser=main.chromium.launch(headless=True)
        try:
            rows=[check(browser,args.dist.resolve(),case,args.before) for case in modes]
        finally:
            browser.close()
    name = "native-regenerate-controls" if args.controls else "native-regenerate"
    if args.isolated:name="native-regenerate-isolated"
    (args.out/(name+".json")).write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
    for row in rows:
        assert row["draftKept"] and not row["blocked"] and not row["errors"],row
        if args.before:
            continue
        mode=row["case"]
        sent=row["requests"]
        assert not row["queued"],row
        if args.isolated and mode in ("refs","attachment"):
            assert not row["available"] and not sent,row
        elif mode=="switched":
            assert not sent,row
        elif mode in ("text","refs","pinned","attachment","unmarked","cancelled"):
            assert len(sent)==1 and sent[0]["sid"]==30,row
            assert sent[0]["text"]==("" if mode=="attachment" else source),row
            if mode in ("refs","attachment"):
                assert sent[0]["attachments"][0]["path"]=="folder/sample.txt",row
            if mode=="refs":
                assert sent[0]["refs"][0]["value"]=="guide.md",row
        else:
            assert not row["available"] and not sent,row
