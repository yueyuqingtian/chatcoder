"""隔离的纯 Vue 工作台消息入口。无真实网络和服务端；不是桌面包集成验收。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json, re, subprocess, time
from playwright.sync_api import sync_playwright, expect
from entry_metrics import EntryProbe

def run(browser,dist,out,mode,width):
    data=json.loads(subprocess.check_output(["node",str(Path(__file__).resolve().parents[2]/"tools"/"bench-replay.cjs"),"--json"],encoding="utf8"))
    sid=data["sessionId"]
    code=mode=="code"
    if code:
        tokens=[s for i in range(315) for s in (f"const v{i} = ",f"i + {i}; // value\n")]
        text="".join(tokens)
        tokens[0]="~~~ts\n"+tokens[0]
        parts=[ev for ev in data["events"] if ev["event"]=="token.delta"]
        assert len(parts)==len(tokens)==630
        for evt,chunk in zip(parts,tokens):
            evt["payload"]["delta"]=chunk
        data["finalMessages"][-1]["content"]["text"]="~~~ts\n"+text+"~~~"
    else:
        text=data["finalMessages"][-1]["content"]["text"]
    errors,blocked=[],[]
    page=browser.new_page(viewport={"width":width,"height":856},service_workers="block")
    page.set_default_timeout(6500)
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            blocked.append("outside")
            return r.abort()
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda s:blocked.append("socket"))
    page.on("pageerror",lambda e:errors.append(str(e)[:170]))
    flow=page.locator(".ntr-flow")
    def emit(event,payload):
        page.evaluate("f=>play.deliver(f)",dict(event=event,payload=payload))
    def patch(**state):
        page.evaluate("value=>play.patch(value)",state)
    def metrics():
        return flow.evaluate("""e=>({gap:e.scrollHeight-e.clientHeight-e.scrollTop,
           overflow:e.scrollWidth-e.clientWidth,height:e.clientHeight,
           rows:e.querySelectorAll('.ntr-window-row').length})""")
    try:
        page.goto("https://local.ui/tests/native-stream.html", timeout=90000)
        expect(flow).to_be_visible()
        patch(sessionId=sid,messages=data["messages"],turns=data["turns"])
        expect(flow).to_contain_text("第 200 轮检查结果")
        page.wait_for_timeout(480)
        first=metrics()
        page.screenshot(path=out/f"native-{mode}-{width}-history.png")
        if mode=="read":
            source=data["messages"][:2]
            history=[]
            turns=[]
            for i in range(4096):
                tid=i+1
                turns.append(dict(data["turns"][0], id=tid,user_message_id=tid*2-1))
                history.extend([dict(source[0],id=tid*2-1,turn_id=tid,content={"text":f"历史第{tid}轮"}),
                                dict(data["messages"][9],id=tid*2,turn_id=tid,content={"text":"已验证。\n\n- 新消息\n- 无遮挡" if i%4 else "已验证。"})])
            patch(sessionId=sid,turns=turns,messages=history[-100:],more=True)
            expect(flow).to_contain_text("历史第4096轮")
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
                page.evaluate("e=>play.deliver(e)",event)
                if k==124:patch(messages=history[-200:])
                probe.step(k)
            perf=probe.finish()
            page.wait_for_timeout(340)
            after=anchor.evaluate("n=>[n===kept,n.getBoundingClientRect().top]")
            badge=page.locator(".ntr-back").get_attribute("data-has-update")
            page.locator(".ntr-back").click()
            page.wait_for_timeout(360)
            settled=metrics()
            result=dict(mode=mode,width=width,first=first,offset=offset,after=after,badge=badge,
                        settled=settled,perf=perf,counts=page.evaluate("play.totals()"),errors=errors,blocked=blocked)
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
                page.evaluate("e=>play.deliver(e)",event)
                probe.step(k)
            page.wait_for_function("([s,t])=>document.querySelector(s)?.textContent===t",arg=[selector,text])
            perf=probe.finish()
            elapsed=round((time.perf_counter()-start)*1000,2)
            order=page.evaluate("window.trace")
            page.screenshot(path=out/f"native-{mode}-{width}-live.png")
            for msg in data["finalMessages"]:
                emit("message.created",{"msg":msg})
            emit("turn.completed",{"turn_id":201,"session_id":sid})
            page.wait_for_timeout(480)
            settled=metrics()
            marker="const v312" if code else "预览"*630
            count=flow.text_content().count(marker)
            result=dict(mode=mode,width=width,first=first,elapsed=elapsed,order=order,perf=perf,
                        settled=settled,count=count,counts=page.evaluate("play.totals()"),errors=errors,blocked=blocked)
        page.screenshot(path=out/f"native-{mode}-{width}-after.png")
        (out/f"native-{mode}-{width}.json").write_text(json.dumps(result,indent=2),encoding="utf8")
        print(result,flush=True)
        assert not errors and not blocked and first["gap"]<=2 and abs(settled["gap"])<=2 and settled["overflow"]<=1
        if mode=="read":
            assert after[0] and abs(after[1]-offset)<=2 and badge=="true" and result["counts"]["earlier"]==1,result
        else:
            assert count==1 and not order["wrong"] and not order["backwards"],result
    except BaseException:
        print("failed",mode,errors,blocked,page.locator("body").inner_text()[-340:],flush=True)
        page.screenshot(path=out/f"native-{mode}-{width}-failed.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--mode",choices=["text","code","read","all"],default="all")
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
