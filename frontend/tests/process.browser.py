"""真实窗口，模拟消息更新而非执行工具；连续到达不得重置首项驻留计时。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy, time
from playwright.sync_api import sync_playwright, expect

def run(browser,dist,out,legacy=False,strict=False,actions=False):
    base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
    turns,messages=base["catalog"][30]
    latest=turns[-1]
    latest.update(status="running", completed_at=None)
    baseMsg=messages.pop()
    def record(i,kind="tool_call"):
        item=dict(tool="fs_read",call_key="preview"+str(i),args=dict(path=f"docs/note-{i:02}.txt"),ok=True,output="已读取")
        return dict(baseMsg,id=baseMsg["id"]+i*2+int(kind=="tool_result"),msg_type=kind,content=item)
    messages.extend([record(0),record(0,"tool_result"),record(1)])
    errors,blocked=[],[]
    code_requests=[]
    wires={}
    def route(r):
        url=urlsplit(r.request.url)
        path=url.path
        if url.hostname!="local.ui":
            blocked.append("outside")
            return r.abort()
        if r.request.method!="GET":
            blocked.append(path)
            return r.abort()
        if path.endswith("/outline"):return r.fulfill(json={"items":[],"revision":1})
        if re.search(r"/CodeView-[^/]+[.]js$",path):code_requests.append(path)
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
    group=page.locator(".chat-panel .tc-process-group").last
    head=group.locator(".tc-process-head").first
    def post(msg):
        messages.append(msg)
        wires["chat"].send(json.dumps(dict(seq=len(messages)-102,event="message.created",payload={"msg":msg})))
    try:
        expect(head).to_be_visible()
        if head.get_attribute("aria-expanded")=="true":
            head.click()
        expect(head).to_have_attribute("aria-expanded","false")
        for _ in range(60):
            if "chat" in wires:break
            page.wait_for_timeout(20)
        assert wires
        page.wait_for_timeout(310)
        history=[]
        first=time.perf_counter()
        for i in range(2,66):
            remaining=(i-2)*0.05-(time.perf_counter()-first)
            if remaining>0:page.wait_for_timeout(remaining*1000)
            post(record(i-1,"tool_result"))
            post(record(i))
            if i%6==0:
                history.append(head.inner_text(timeout=3000)[:80])
        page.wait_for_timeout(220)
        history.append(head.inner_text()[:80])
        duration=round(1000*(time.perf_counter()-first))
        head.focus()
        head.press("Enter")
        expect(head).to_have_attribute("aria-expanded","true")
        expect(head).to_contain_text("66 次读取")
        expect(group.locator(".tc-process-detail").first).to_be_visible()
        if actions:
            row=group.locator(".tc-process-detail .tc-row[data-tool-state=done]").first
            expect(row).to_be_visible(timeout=10000)
            assert group.locator(".tc-process-detail .tc-output").count()==0
            assert not code_requests,code_requests
            if not legacy:expect(row).to_have_attribute("data-renderer","vue-action")
            filename=row.locator(".tc-filelink")
            expect(filename).to_have_attribute("aria-label",re.compile(r"查看文件 docs/note-\d+.txt"))
            more=row.get_by_role("button",name="展开读取详情")
            more.press("Enter")
            expect(group.locator(".tc-process-detail .tc-output .cv-code").first).to_contain_text("已读取",timeout=10000)
            expect(row.locator(".tc-filelink")).to_have_count(1)
            assert len(code_requests)==1,code_requests
            row.get_by_role("button",name="收起读取详情").press("Space")
            expect(group.locator(".tc-process-detail .tc-output")).to_have_count(0)
        head.press("Space")
        expect(head).to_have_attribute("aria-expanded","false")
        expect(group.locator(".tc-process-detail")).to_have_count(0)
        state={"legacy":legacy,"renderer":head.get_attribute("data-process-renderer"),"durationMs":duration,
               "headings":history,"count":len(set(history)),"errors":errors,"blocked":blocked,"openedCode":len(code_requests)}
        print(state,flush=True)
        (out/("process-old.json" if legacy else "process.json")).write_text(json.dumps(state,ensure_ascii=False,indent=2),encoding="utf8")
        assert not errors and not blocked
        if strict:
            assert len(set(history))>=3,history
            assert legacy or state["renderer"]=="vue"
    except Exception:
        print("visible",page.locator(".chat-panel").inner_text()[-410:],"errors",errors[-2:],"blocked",blocked[-2:],flush=True)
        page.screenshot(path=str(out/"process-error.png"))
        raise
    finally:page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--strict",action="store_true")
    p.add_argument("--both",action="store_true")
    p.add_argument("--actions",action="store_true")
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        run(browser,args.dist.resolve(),args.out,False,args.strict,args.actions)
        if args.both:run(browser,args.dist.resolve(),args.out,True,args.strict,args.actions)
        browser.close()