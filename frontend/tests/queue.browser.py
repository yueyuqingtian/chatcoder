"""真实应用 + 纯内存服务。断连丢回执不自动重发，明确拒绝可退回新轮。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,legacy=False,denial=False):
    turns,_=base["catalog"][30]
    latest=turns[-1]
    latest.update(status="running", completed_at=None)
    writes,errors,blocked,held=[],[],[],[]
    wires={}
    def route(r):
        url=urlsplit(r.request.url)
        path=url.path
        if url.hostname!="local.ui":
            blocked.append("outside")
            return r.abort()
        if r.request.method!="GET":
            if path in ["/api/turns/30050/inputs","/api/turns"] and r.request.method=="POST":
                info=r.request.post_data_json
                writes.append({"path":path,"content":info["content"],"tracked":bool(info.get("request_id"))})
                if path=="/api/turns":
                    return r.fulfill(json=dict(id=30051,session_id=30,status="running",started_at=base["stamp"]))
                held.append(r)
                return
            blocked.append(path)
            return r.abort()
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        item=(dist/unquote(path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        r.abort()
    def connect(ws):
        if urlsplit(ws.url).path!="/ws/sessions/30":
            return
        def received(msg):
            if json.loads(msg)["event"]=="sync.request":
                wires["chat"]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(received)
    page=browser.new_page(viewport={"width":1320,"height":852},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:100]))
    page.set_default_timeout(6500)
    page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
    box=page.locator(".chat-panel textarea.composer-input").first
    tray=page.locator(".chat-panel .cc-queue")
    row=tray.locator(".cc-queue-item")
    def take():
        for _ in range(80):
            if held:
                return held.pop(0)
            page.wait_for_timeout(25)
        raise AssertionError((writes,blocked,errors))
    def record(state):
        state.update(legacy=legacy,writes=writes,blocked=blocked,errors=errors)
        (out/("queue-denied.json" if denial else "queue-old.json" if legacy else "queue.json")).write_text(json.dumps(state,ensure_ascii=False,indent=2),encoding="utf8")
        print(state,flush=True)
    try:
        expect(page.locator(".chat-panel")).to_contain_text("摘要 30 轮次 50 已保存。")
        if denial:
            box.fill("一条已接收")
            box.press("Enter")
            expect(row).to_have_count(1)
            flush=tray.get_by_role("button",name=re.compile("立即发送"))
            flush.first.click()
            waitAck=take()
            waitAck.fulfill(json={"ok":True,"queued":True})
            expect(row).to_have_count(0)
            box.fill("仅确认后补发")
            box.press("Alt+Enter")
            waitAck=take()
            latest.update(status="completed",completed_at="2026-11-01T05:04:10Z")
            waitAck.fulfill(json={"ok":False,"queued":False,"error":"turn_not_running"})
            expect(box).to_have_value("")
            page.wait_for_timeout(800)
            assert len(writes)==3 and writes[-1]["path"]=="/api/turns",writes
            assert writes[-1]["content"]==writes[1]["content"]=="仅确认后补发"
            assert not errors and not blocked
            record({"knownPositive":True,"knownNegative":True})
            return
        if not legacy:
            page.set_viewport_size({"width":718,"height":720})
            for i in range(1,26):
                box.fill("排队："+str(i)+("。持续滚动"*80 if i==25 else ""))
                box.press("Enter")
                expect(box).to_have_value("")
            expect(row).to_have_count(12)
            next_page=tray.get_by_role("button",name="下一页")
            next_page.click()
            expect(row.first).to_contain_text("排队：13")
            next_page.click()
            expect(row).to_have_count(1)
            preview=tray.locator(".cc-queue-text")
            preview.focus()
            preview.press("Enter")
            expect(preview).to_have_attribute("aria-expanded","true")
            assert len(preview.inner_text())>240
            preview.press("Escape")
            expect(preview).to_have_attribute("aria-expanded","false")
            row.locator(".tone-danger").click()
            expect(row).to_have_count(12)
            expect(row.last).to_contain_text("排队：24")
            assert len(writes)==0
            for _ in range(24):
                row.first.locator(".tone-danger").click()
            expect(row).to_have_count(0)
            page.set_viewport_size({"width":1320,"height":852})
        box.fill("在途一")
        box.press("Enter")
        expect(row).to_have_count(1)
        expect(box).to_have_value("")
        flush=tray.get_by_role("button",name=re.compile("立即发送"))
        flush.first.click()
        take().abort("connectionclosed")
        page.wait_for_timeout(600)
        queuedUnknown="待核对" in tray.inner_text()
        box.fill("在途二")
        box.press("Alt+Enter")
        take().abort("connectionclosed")
        page.wait_for_timeout(600)
        detached=box.input_value()
        before=row.count()
        latest.update(status="completed",completed_at="2026-11-01T05:04:10Z")
        wires["chat"].send(json.dumps(dict(seq=1,event="turn.completed",payload={"session_id":30,"turn_id":30050})))
        page.wait_for_timeout(1400)
        result={"unknown":queuedUnknown,"draft":detached,"rows":before,"after":row.count()}
        record(result)
        assert queuedUnknown and detached=="在途二" and before==1 and row.count()==1
        assert len(writes)==2 and all(item["tracked"] for item in writes)
        expect(flush).to_have_count(0)
        tray.get_by_role("button",name="编辑",exact=True).click()
        expect(box).to_have_value("在途二\n在途一")
        expect(row).to_have_count(0)
        assert len(writes)==2 and not blocked and not errors
        record({**result,"recovered":True,"paged25":not legacy})
    except Exception:
        page.screenshot(path=str(out/"queue-probe.png"))
        raise
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for legacy in [False,True]:
            run(browser,args.dist.resolve(),args.out,legacy)
        run(browser,args.dist.resolve(),args.out,denial=True)
        browser.close()