"""纯 Vue 生产入口 + 纯内存服务。只上传当下模型和会话里明确选择的文本，切换目标不能带旧附件自动续发。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote, parse_qs
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,mode):
    base["sessions"][-1]["model_id"]=1
    base["catalog"][30]=base["history"](30)
    uploads,models=[],[]
    turns,_=base["catalog"][30]
    latest=turns[-1]
    latest.update(status="running", completed_at=None)
    writes,errors,blocked,held=[],[],[],[]
    wires={}
    receipt=dict(file_id="example",filename="document.txt",path="demo/document.txt",
                 url="/api/uploads/example",size=8,mime_type="text/plain",type="text")
    def route(r):
        url=urlsplit(r.request.url)
        path=url.path
        if url.netloc!="127.0.0.1:19991":
            blocked.append("outside")
            return r.abort()
        if r.request.method!="GET":
            if path=="/api/sessions/30" and r.request.method=="PATCH":
                model=r.request.post_data_json["model_id"]
                models.append(model)
                base["sessions"][-1]["model_id"]=model
                return r.fulfill(json=base["sessions"][-1])
            if path=="/api/upload" and r.request.method=="POST":
                uploads.append(parse_qs(url.query))
                return r.fulfill(json=receipt)
            if path=="/api/turns" and r.request.method=="POST":
                data=r.request.post_data_json
                writes.append(dict(sid=data["session_id"],model=data["model_id"],text=data["content"],
                                   matches=data["attachments"]==[receipt]))
                return r.fulfill(json=dict(id=30051,session_id=30,status="running",started_at=base["stamp"]))
            blocked.append(path)
            return r.abort()
        if path=="/api/models":
            return r.fulfill(json=[dict(id=i,is_active=True,provider_active=True,name=f"模拟模型{i}",model_id=f"local{i}")
                                  for i in (1,2)])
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
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={
                    "last_seq":0,"current_seq":0,"count":0,"reset_required":False})))
        ws.on_message(received)
    page=browser.new_page(viewport={"width":1320,"height":852},service_workers="block")
    page.add_init_script("""window.chatcoderAPI={getBackendPort:async()=>19991,getNativeCapabilities:async()=>
        ({isolated:true,protocols:['openai'],git:false,checkModels:false,textUploads:true})}""")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:100]))
    page.set_default_timeout(6500)
    page.goto("http://127.0.0.1:19991/index.html",timeout=90000)
    page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 30").first.click()
    box=page.locator(".native-composer textarea").first
    tray=page.locator(".native-composer .nq")
    row=tray.locator(".nq-item")
    try:
        expect(page.locator(".chat-panel")).to_contain_text("摘要 30 轮次 50 已保存。")
        question="核对这份清单"
        box.fill(question)
        with page.expect_file_chooser() as picker:
            page.locator(".native-composer").get_by_role("button",name="添加附件",exact=True).click()
        picker.value.set_files({"name":"document.txt","buffer":b"DEMOONLY","mimeType":"text/plain"})
        expect(page.locator(".native-files")).to_contain_text("document.txt")
        box.press("Enter")
        expect(row).to_have_count(1)
        assert not writes and not uploads
        box.fill("独立草稿")
        seq = 0
        if mode!="same":
            modern = page.locator(".native-composer .cc-model-chip")
            if modern.count():
                # Model switching is intentionally locked during a live turn. Cancelling
                # preserves the queue but must not auto-send a queued file.
                expect(modern).to_be_disabled()
                latest.update(status="cancelled",completed_at="2026-11-01T05:03:55Z")
                for event in ("turn.updated", "turn.completed", "session.completed"):
                    seq += 1
                    wires["30"].send(json.dumps(dict(seq=seq,event=event,payload=dict(
                        session_id=30,turn_id=30050,status="cancelled",subagent_pending=0))))
                expect(modern).to_be_enabled()
                expect(row).to_have_count(1)
                assert not writes and not uploads
            for desired in ([2] if mode=="other" else [2,1]):
                modern = page.locator(".native-composer .cc-model-chip")
                model = modern if modern.count() else page.locator(".native-composer .n-select").last
                model.click()
                option = page.get_by_role("menuitemradio") if modern.count() else page.locator(".n-base-select-option")
                option.filter(has_text=f"模拟模型{desired}").click()
                expect(model).to_contain_text(f"模拟模型{desired}")
                expect(tray).to_contain_text("模型已变更")
        assert not writes and not uploads
        latest.update(status="completed",completed_at="2026-11-01T05:04:10Z")
        for n,event in enumerate(["turn.updated","turn.completed","session.completed"],seq+1):
            wires["30"].send(json.dumps(dict(seq=n,event=event,payload=dict(
                session_id=30,turn_id=30050,status="completed",subagent_pending=0))))
        page.wait_for_timeout(750)
        expect(box).to_have_value("独立草稿")
        if mode=="same":
            expect(row).to_have_count(0)
            assert uploads==[{"turn_session_id":["30"],"turn_model_id":["1"]}],uploads
            assert writes==[dict(sid=30,model=1,text=question,matches=True)],writes
        else:
            expect(row).to_have_count(1)
            restore=row.get_by_role("button",name="移回输入框")
            restore.click()
            expect(box).to_have_value("独立草稿")
            box.fill("")
            restore.click()
            expect(box).to_have_value(question)
            expect(page.locator(".native-files")).to_contain_text("document.txt")
            assert not writes and not uploads
        assert not errors and not blocked
        return dict(mode=mode,uploads=uploads,writes=writes,models=models,draft=True,blocked=blocked,errors=errors)
    except Exception:
        print(mode,errors,blocked,models,writes,uploads)
        page.screenshot(path=out/f"files-{mode}.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            rows=[]
            for mode in ("same","other","return"):
                row=run(browser,args.dist.resolve(),args.out,mode)
                print(row,flush=True)
                rows.append(row)
            (args.out/"native-queue-files.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
        finally:
            browser.close()


