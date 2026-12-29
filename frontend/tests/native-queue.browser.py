"""纯 Vue 生产入口 + 纯内存服务。区分完成续发与需要人工确认的异常结束。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,status, before=False, reverse=False, switch=False):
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
            if path in ("/api/turns/30050/cancel","/api/sessions/30/stop") and status=="cancelled":
                held.append(path)
                return r.fulfill(json={"ok":True,"turns":1})
            if path in ["/api/turns/30050/inputs","/api/turns"] and r.request.method=="POST":
                info=r.request.post_data_json
                writes.append({"path":path,"content":info["content"],"session":info.get("session_id"),"tracked":bool(info.get("request_id"))})
                if path=="/api/turns":
                    return r.fulfill(json=dict(id=30051,session_id=30,status="running",started_at=base["stamp"]))
                return r.fulfill(json={"ok":True,"queued":True})
            blocked.append(path)
            return r.abort()
        if re.fullmatch("/api/turns/sessions/[0-9]+",path):
            return r.fulfill(json=sorted(base["fixture"](path),key=lambda t:-t["id"]))
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        item=(dist/unquote(path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        r.abort()
    def connect(ws):
        if urlsplit(ws.url).path not in ("/ws/sessions/30","/ws/sessions/29"):
            return
        def received(msg):
            if json.loads(msg)["event"]=="sync.request":
                wires[urlsplit(ws.url).path.split("/")[-1]]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(received)
    page=browser.new_page(viewport={"width":1320,"height":852},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:100]))
    page.set_default_timeout(6500)
    page.goto("https://local.ui/index.html",timeout=90000)
    page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 30").first.click()
    box=page.locator(".native-composer textarea").first
    tray=page.locator(".native-composer .nq")
    row=tray.locator(".nq-item")
    try:
        expect(page.locator(".chat-panel")).to_contain_text("摘要 30 轮次 50 已保存。")
        question="留在队列，不是草稿"
        box.fill(question)
        box.press("Enter")
        expect(row).to_have_count(1)
        assert not writes
        if status=="cancelled":
            page.locator(".native-composer .composer-stop").first.click()
            for _ in range(100):
                if len(held)==1:
                    break
                page.wait_for_timeout(20)
            assert len(held)==1, held
        box.fill("未发送草稿")
        latest.update(status=status,completed_at="2026-11-01T05:04:10Z")
        payload=dict(session_id=30,turn_id=30050,status=status,replay=True)
        def emit(name,seq,extra=None,sid="30"):
            wires[sid].send(json.dumps(dict(seq=seq,event=name,payload={**payload,**(extra or {})})))
        event={"cancelled":"interrupted","blocked":None}.get(status,status)
        events=["turn.updated"]+(["turn."+event] if event else [])
        if reverse:
            events.reverse()
        emit(events[0],1)
        page.wait_for_timeout(250)
        early=len(writes)
        if len(events)>1:
            emit(events[1],2)
        emit("session.completed",len(events)+1,{"subagent_pending":0})
        page.wait_for_timeout(600)
        result=dict(status=status,before=before,reverse=reverse,switch=switch,stop=held,early=early,automatic=len(writes),row=row.count(),
                    draft=box.input_value()=="未发送草稿",blocked=blocked,errors=errors)
        if not writes and status!="completed" and row.count():
            if not before:
                expect(tray).to_contain_text("排队已暂停")
            # 旧完成重复投递不应解锁已暂停的队列。
            emit("turn.completed",len(events)+2,{"turn_id":30049,"status":"completed"})
            page.wait_for_timeout(350)
            result["afterStale"]=len(writes)
            if switch:
                page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 29").first.click()
                expect(page.locator(".chat-panel")).to_contain_text("摘要 29 轮次 50 已保存。")
                expect(row).to_have_count(0)
                box.fill("另一会话草稿")
                for _ in range(100):
                    if "29" in wires:
                        break
                    page.wait_for_timeout(20)
                emit("turn.updated",1,None,"29")
                page.wait_for_timeout(320)
                expect(box).to_have_value("另一会话草稿")
                expect(row).to_have_count(0)
                page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 30").first.click()
                expect(row).to_have_count(1)
                expect(row).to_contain_text(question)
                page.wait_for_timeout(450)
                result["afterSwitch"]=len(writes)
                result["restoredDraft"]=box.input_value()=="未发送草稿"
            flush=tray.get_by_role("button",name=re.compile("立即发送"))
            result["manualButton"]=flush.count()
            if flush.count():
                flush.first.evaluate("e=>{e.click();e.click()}")
                page.wait_for_timeout(350)
                result["afterManual"]=len(writes)
                result["rowsAfterManual"]=row.count()
                result["manualDraft"]=box.input_value()=="未发送草稿"
        result["writes"]=writes
        print(result,flush=True)
        assert result["draft"] and not blocked and not errors, result
        return result
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--before",action="store_true")
    p.add_argument("--reverse",action="store_true")
    p.add_argument("--switch",action="store_true")
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    assert (args.dist/"index.html").is_file() and not (args.dist/"performance.html").exists()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[run(browser,args.dist.resolve(),args.out,s,args.before,reverse,args.switch)
                 for reverse in ([False,True] if args.reverse else [False])
                 for s in ["cancelled","interrupted","failed","blocked","completed"]]
        browser.close()
    (args.out/"native-queue.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
    for r in results:
        completed=r["status"]=="completed"
        if not args.before:
            assert r["automatic"]==int(completed) and r["row"]==int(not completed),r
            assert len(r["writes"])==1 and r["writes"][0]["path"]=="/api/turns",r
            assert r["writes"][0]["content"]=="留在队列，不是草稿" and r["writes"][0]["session"]==30,r
            if not completed:
                assert r["afterStale"]==0 and r["afterManual"]==1 and r["rowsAfterManual"]==0 and r["manualDraft"],r
                if args.switch:
                    assert r["afterSwitch"]==0 and r["restoredDraft"],r
