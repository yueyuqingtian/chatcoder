"""纯 Vue 普通宿主 HTTP+WebSocket 回放。无真实网络和服务端；不是桌面包集成验收。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote,parse_qs
import json, re, subprocess, time, runpy
from playwright.sync_api import sync_playwright, expect
from entry_metrics import EntryProbe

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,mode,width):
    data=json.loads(subprocess.check_output(["node",str(Path(__file__).resolve().parents[2]/"tools"/"bench-replay.cjs"),"--json"],encoding="utf8"))
    sid=data["sessionId"]
    code=mode in ("code","longcode")
    if mode=="rich":
        blocks=[(f"### 批次 {i:03}",
                 f"在 **第{i:03}节** 比较 `segment-{i}` 的滚动与定位，核对保留的草稿和任务状态。",
                 f"上一轮的归档不会覆盖当前流式内容；请查看 **结果 {i:03}**。") for i in range(210)]
        tokens=[chunk+"\n\n" for block in blocks for chunk in block]
        text="".join(chunk.removeprefix("### ").replace("**","").replace("`","") for block in blocks for chunk in block)
        parts=[ev for ev in data["events"] if ev["event"]=="token.delta"]
        assert len(parts)==len(tokens)==630
        for evt,chunk in zip(parts,tokens):
            evt["payload"]["delta"]=chunk
        data["finalMessages"][-1]["content"]["text"]="".join(tokens)
    elif code:
        note=("检查当前代码的文字是否准确；"*15) if mode=="longcode" else "value"
        tokens=[s for i in range(315) for s in (f"const v{i} = ",f"i + {i}; // {note}\n")]
        text="".join(tokens)
        tokens[0]="~~~ts\n"+tokens[0]
        parts=[ev for ev in data["events"] if ev["event"]=="token.delta"]
        assert len(parts)==len(tokens)==630
        for evt,chunk in zip(parts,tokens):
            evt["payload"]["delta"]=chunk
        data["finalMessages"][-1]["content"]["text"]="~~~ts\n"+text+"~~~"
    else:
        text=data["finalMessages"][-1]["content"]["text"]
    errors,blocked,sockets,held=[],[],[],[]
    reads=[]
    turns=list(data["turns"])
    history=list(data["messages"])
    if mode=="read":
        history=[]
        turns=[]
        source=data["messages"]
        for i in range(4096):
            tid=i+1
            turns.append(dict(data["turns"][0],id=tid,user_message_id=tid*2-1))
            history.extend([dict(source[0],id=tid*2-1,turn_id=tid,content={"text":f"历史第{tid}轮"}),
                            dict(source[9],id=tid*2,turn_id=tid,content={"text":"已验证。\n\n- 新消息\n- 无遮挡" if i%4 else "已验证。"})])
    session = dict(base["sessions"][-1], id=sid, title="合成工作记录")
    base["catalog"][sid]=turns,history
    def deliver(req, page):
        req.fulfill(json=page)
    def earlier(before):
        chunk=history[max(0,before-101):before-1]
        return dict(items=chunk,context=[],has_before=chunk[0]["id"]>1 and (not args.oldest or before==8193),has_after=before<=8192,
                    before_id=chunk[0]["id"],after_id=chunk[-1]["id"],revision=1,boundary_turn_ids=[])
    def connect(ws):
        if urlsplit(ws.url).path != f"/ws/sessions/{sid}":
            return
        def incoming(data):
            if json.loads(data)["event"]=="sync.request":
                sockets.append(ws)
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(incoming)
    page=browser.new_page(viewport={"width":max(width,1140),"height":856},service_workers="block")
    page.set_default_timeout(6500)
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            blocked.append("outside")
            return r.abort()
        if u.path=="/api/sessions":
            return r.fulfill(json=[session])
        if u.path==f"/api/sessions/{sid}":
            return r.fulfill(json=session)
        if u.path==f"/api/turns/sessions/{sid}/messages/page":
            query=parse_qs(u.query)
            before=int(query.get("before_id",[8193])[0])
            reads.append(before if "before_id" in query else 0)
            if mode=="read":
                if "before_id" in query:
                    held.append((r,earlier(before)))
                    return
                return deliver(r,earlier(8193))
        if u.path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](u.path))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:170]))
    flow=page.locator(".ntr-flow")
    def emit(event,payload):
        sockets[-1].send(json.dumps(dict(seq=0,event=event,payload=payload)))
    def dispatch(event):
        sockets[-1].send(json.dumps(event))
    def metrics():
        return flow.evaluate("""e=>({gap:e.scrollHeight-e.clientHeight-e.scrollTop,
           overflow:e.scrollWidth-e.clientWidth,height:e.clientHeight,
           rows:e.querySelectorAll('.ntr-window-row').length})""")
    try:
        page.goto("https://local.ui/index.html", timeout=90000)
        assert page.evaluate("!window.play && !window.QA && !window.issueFrame")
        page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="合成工作记录").first.click()
        expect(flow).to_be_visible()
        expect(flow).to_contain_text("历史第4096轮" if mode=="read" else "第 200 轮检查结果")
        if width<1140:
            page.set_viewport_size({"width":width,"height":856})
        page.wait_for_timeout(480)
        assert sockets
        first=metrics()
        page.screenshot(path=out/f"native-main-{mode}-{width}-history.png")
        if mode=="read":
            emit("turn.started",{"turn_id":4097,"session_id":sid})
            page.wait_for_timeout(380)
            flow.hover()
            page.mouse.wheel(0,-120000)
            page.wait_for_timeout(440)
            anchor=flow.locator('[data-message-id="8093"]')
            expect(anchor).to_be_visible()
            offset=anchor.evaluate("n=>{window.kept=n;return n.getBoundingClientRect().top}")
            probe=EntryProbe(page)
            start=time.perf_counter()
            for k,event in enumerate(data["events"],1):
                wait=event["at_ms"]-(time.perf_counter()-start)*1000
                if wait>0: page.wait_for_timeout(wait)
                dispatch(event)
                if k==124:
                    assert len(held)==1,reads
                    deliver(*held.pop())
                probe.step(k)
            perf=probe.finish()
            page.wait_for_timeout(340)
            after=anchor.evaluate("n=>[n===kept,n.getBoundingClientRect().top]")
            badge=page.locator(".ntr-back").get_attribute("data-has-update")
            page.locator(".ntr-back").click()
            page.wait_for_timeout(360)
            settled=metrics()
            result=dict(mode=mode,width=width,first=first,offset=offset,after=after,badge=badge,oldest=args.oldest,
                        settled=settled,perf=perf,reads=reads,errors=errors,blocked=blocked)
        else:
            emit("turn.started",{"turn_id":201,"session_id":sid})
            page.wait_for_timeout(150)
            selector=".ntr-tail pre code" if code else ".ntr-tail .ntr-markup"
            page.evaluate(r"""([selector,expected])=>{
              const stats=window.trace={last:0,wrong:0,backwards:0,samples:0};
              new MutationObserver(()=>{
                let current=document.querySelector(selector)?.textContent || "";
                if(!current)return;
                if(current!==expected)current=current.replace(/\n$/,"");
                if(!expected.startsWith(current))stats.wrong++;
                if(current.length<stats.last)stats.backwards++;
                stats.samples++;stats.last=current.length;
              }).observe(document.querySelector('.ntr-tail'),{childList:true,subtree:true,characterData:true});
            }""",[selector,text])
            probe=EntryProbe(page)
            start=time.perf_counter()
            for k,event in enumerate(data["events"],1):
                wait=event["at_ms"]-(time.perf_counter()-start)*1000
                if wait>0: page.wait_for_timeout(wait)
                dispatch(event)
                probe.step(k)
            page.wait_for_function("([s,t])=>document.querySelector(s)?.textContent===t",arg=[selector,text],timeout=12000)
            perf=probe.finish()
            elapsed=round((time.perf_counter()-start)*1000,2)
            order=page.evaluate("window.trace")
            page.screenshot(path=out/f"native-main-{mode}-{width}-live.png")
            tool={}
            if args.tools:
                group=flow.locator(".ntr-tail .ntr-tools")
                group.locator(":scope > summary").click()
                expect(group.locator(".ntr-step")).to_have_count(1)
                group.locator(".ntr-step > summary").click()
                expect(group.locator("pre")).to_contain_text("QA83")
                tool["latest"]=group.locator("pre").first.inner_text()=="QA83"
                group.locator(":scope > summary").click()
                # 真实点击工具时浏览器可能向上滚动，让摘要进入可视范围。
                page.wait_for_timeout(200)
                tool["released"]=flow.evaluate("e=>e.scrollHeight-e.scrollTop-e.clientHeight")
                if tool["released"]>2:
                    page.locator(".ntr-back").click()
                    page.wait_for_timeout(300)
                tool["back"]=metrics()["gap"]
                assert abs(tool["back"])<=2
            turns.append(dict(turns[-1],id=201))
            history.extend(data["finalMessages"])
            for msg in data["finalMessages"]:
                emit("message.created",{"msg":msg})
            emit("turn.completed",{"turn_id":201,"session_id":sid})
            page.wait_for_timeout(480)
            settled=metrics()
            marker="const v312" if code else "结果 209" if mode=="rich" else "预览"*630
            if mode=="rich":
                archived=flow.locator("[data-row-key='t:201'] .ntr-reply .ntr-markup").last
                assert archived.text_content()==text
                assert archived.locator("h3").count()==210 and archived.locator("strong").count()==420
            if code:
                assert flow.locator("[data-row-key='t:201'] .ntr-reply pre code").last.text_content()==text
            count=flow.text_content().count(marker)
            if args.tools:
                group=flow.locator("[data-row-key='t:201'] .ntr-tools")
                group.locator(":scope > summary").click()
                group.locator(".ntr-step > summary").click()
                expect(group.locator("pre")).to_contain_text("QA83")
                tool["archived"]=group.locator("pre").first.inner_text()=="QA83"
                group.locator(":scope > summary").click()
                expect(flow.locator(".ntr-tail")).to_have_count(0)
                assert tool["latest"] and tool["archived"]
            result=dict(mode=mode,width=width,first=first,elapsed=elapsed,order=order,perf=perf,tool=tool,
                        settled=settled,count=count,reads=reads,errors=errors,blocked=blocked)
        page.screenshot(path=out/f"native-main-{mode}-{width}-after.png")
        (out/f"native-main-{mode}-{width}.json").write_text(json.dumps(result,indent=2),encoding="utf8")
        print(result,flush=True)
        assert not errors and not blocked and first["gap"]<=2 and abs(settled["gap"])<=2 and settled["overflow"]<=1
        if mode=="read":
            assert after[0] and abs(after[1]-offset)<=2 and badge=="true" and reads==[0,8093],result
        else:
            assert count==1 and not order["wrong"] and not order["backwards"],result
    except BaseException:
        print("failed",mode,errors,blocked,page.locator("body").inner_text()[-340:],flush=True)
        page.screenshot(path=out/f"native-main-{mode}-{width}-failed.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--mode",choices=["text","code","longcode","read","rich","all"],default="all")
    parser.add_argument("--tools",action="store_true")
    parser.add_argument("--oldest",action="store_true")
    parser.add_argument("--width",type=int,default=1260)
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            for mode in ["text","code","read"] if args.mode=="all" else [args.mode]:
                run(browser,args.dist.resolve(),args.out,mode,args.width)
        finally:
            browser.close()
