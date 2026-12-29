"""实际 index.html + 标准浏览器 WebSocket 客户端；服务器及 HTTP 均仅在本测试进程内模拟。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import hashlib,json,re,runpy,subprocess,time
from playwright.sync_api import sync_playwright

fixture=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
def run(dist,out,legacy=False,measure=False,fence=False):
    out.mkdir(parents=True,exist_ok=True)
    data=json.loads(subprocess.check_output(["node",str(Path(__file__).resolve().parents[2]/"tools"/"bench-replay.cjs"),"--json"],encoding="utf8"))
    if fence:
        # 不动原 2k fixture、时间轴或工具事件。另造 315 行 TS，只有正式回执补闭栏。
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
    sid=data["sessionId"]
    sessions=[{**fixture["sessions"][0],"id":sid,"title":"流式样本"},fixture["sessions"][1]]
    history=list(data["messages"])
    turns=[{**t,"has_write_records":False} for t in data["turns"]]
    wires,errors,readings={},[],[]
    def route(req):
        url=urlsplit(req.request.url)
        name=url.path
        if url.hostname!="local.ui":
            errors.append("非本地地址")
            return req.abort()
        if measure and req.request.method!="GET":
            errors.append("输入探针意外写请求")
            return req.abort()
        if name=="/api/sessions":
            return req.fulfill(json=sessions)
        if name==f"/api/sessions/{sid}":
            return req.fulfill(json=sessions[0])
        prefix=f"/api/turns/sessions/{sid}"
        if name.startswith(prefix):
            tail=name[len(prefix):]
            if tail=="/messages/page":
                readings.append(len(history))
                return req.fulfill(json={"items":history,"before_id":1,"after_id":len(history),"revision":1,
                      "context":[],"has_before":False,"has_after":False,"boundary_turn_ids":[]})
            if tail=="/messages":
                return req.fulfill(json=history)
            if not tail:
                return req.fulfill(json=turns)
            if tail=="/outline":
                return req.fulfill(json={"items":[],"revision":1})
            return req.fulfill(json=fixture["fixture"]("/api/turns/sessions/1"+tail))
        if name.startswith("/api/"):
            return req.fulfill(json=fixture["fixture"](name))
        path=(dist/unquote(name.lstrip("/"))).resolve()
        if not path.is_file() or not path.is_relative_to(dist):
            return req.abort()
        req.fulfill(path=path)

    def connect(ws):
        match=re.fullmatch(r"/ws/sessions/(\d+)",urlsplit(ws.url).path)
        if not match:
            return
        def received(msg):
            if json.loads(msg).get("event")=="sync.request":
                wires[int(match[1])]=ws
                ws.send(json.dumps({"seq":0,"event":"sync.response","payload":{"current_seq":0}}))
        ws.on_message(received)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1320,"height":854},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),connect)
        page.on("pageerror",lambda e:errors.append(str(e)[:160]))
        page.on("console",lambda m:errors.append(m.text[:160]) if m.type=="error" else None)
        page.set_default_timeout(9800)
        page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
        page.locator(".sb-project-name").first.wait_for()
        titles=page.locator(".sb-session-title")
        if not titles.count():
            page.locator(".sb-project-name").first.click()
        def choose(label,marker,session):
            titles.filter(has_text=label).first.click()
            page.wait_for_function("""v=>document.querySelector('.chat-panel .message-flow:not(.is-positioning)')?.innerText.includes(v)""",arg=marker)
            for _ in range(40):
                if session in wires:
                    break
                page.wait_for_timeout(50)
            assert session in wires,(wires.keys(),errors)
        def send(target,event,payload,seq=0):
            wires[target].send(json.dumps({"event":event,"payload":payload,"seq":seq},ensure_ascii=False))
        stream=page.locator(".chat-panel .streaming-tail").first
        try:
            choose("流式样本","第 200 轮检查结果",sid)
            page.wait_for_timeout(450)
            send(sid,"turn.started",{"session_id":sid,"turn_id":201},1)
            stream.wait_for()
            assert (stream.get_attribute("data-live-renderer")=="vue")== (not legacy)
            assert page.evaluate("!window.QA && !window.issueFrame")
            page.evaluate(r"""([expected,fence])=>{
              const flow=document.querySelector('.chat-panel .message-flow');
              const result={first:0,last:0,backwards:0,wrong:0,samples:0};
              window.sampleLive=result;
              new MutationObserver(()=>{
                const body=flow.querySelector('.streaming-tail .md-body');
                const entity=fence?body?.querySelector("pre code"):body;
                const raw=entity?.textContent??"";
                const text=fence&&raw!==expected?raw.replace(/\n$/,""):raw;
                if(!text.length)return;
                if(!result.first)result.first=text.length;
                if(text.length<result.last)result.backwards++;
                if(!expected.startsWith(text))result.wrong++;
                result.last=text.length;
                result.samples++;
              }).observe(flow,{characterData:true,subtree:true,childList:true});
            }""",[text,fence])
            probe=None
            if measure:
                from entry_metrics import EntryProbe
                probe=EntryProbe(page)
            start=time.perf_counter()
            for expected,ev in enumerate(data["events"],start=1):
                assert ev["seq"]==expected
                delay=ev["at_ms"]-(time.perf_counter()-start)*1000
                if delay>1:
                    page.wait_for_timeout(delay)
                send(sid,ev["event"],ev["payload"])
                if probe:probe.step(expected)
            elapsed=round((time.perf_counter()-start)*1000,2)
            selector=".md-body pre code" if fence else ".md-body"
            page.wait_for_function("([v,s])=>document.querySelector('.chat-panel .streaming-tail '+s)?.textContent===v",arg=[text,selector])
            settled_ms=round((time.perf_counter()-start)*1000,2)
            interaction=probe.finish() if probe else None
            stats=page.evaluate("window.sampleLive")
            actual=stream.locator(selector).text_content()
            if fence:
                assert (stream.locator(selector).get_attribute("data-live-code")=="vue") == (not legacy)
                assert actual==text
            assert not stats["backwards"] and not stats["wrong"] and stats["last"]==len(text),stats
            history.extend(data["finalMessages"])
            turns.append({**turns[-1],"id":201})
            for seq,msg in enumerate(data["finalMessages"],2):
                send(sid,"message.created",{"msg":msg},seq)
            send(sid,"turn.completed",{"turn_id":201,"session_id":sid},4)
            stream.wait_for(state="detached")
            if fence:
                page.wait_for_function("v=>[...document.querySelectorAll('.chat-panel .message-flow pre code')].some(e=>e.textContent===v)",arg=text)
            else:
                page.wait_for_function("v=>document.querySelector('.chat-panel .message-flow')?.innerText.includes(v)",arg=text)
            page.wait_for_timeout(500)
            geometry=page.evaluate("""([text,fence])=>{
              const flow=document.querySelector('.chat-panel .message-flow');
              return {gap:flow.scrollHeight-flow.clientHeight-flow.scrollTop,
                overflow:flow.scrollWidth-flow.clientWidth,copies:fence?
                  [...flow.querySelectorAll('pre code')].filter(e=>e.textContent===text).length:flow.innerText.split(text).length-1};
            }""",[text,fence])
            assert geometry["copies"]==1 and geometry["overflow"]<=1 and abs(geometry["gap"])<=2,geometry
            choose("工作记录 02","摘要 02 轮次 50",2)
            send(2,"turn.started",{"session_id":2,"turn_id":2051},1)
            stream.wait_for()
            send(2,"turn.completed",{"session_id":sid,"turn_id":201},2)
            send(2,"token.delta",{"session_id":2,"agent_id":1,"delta":"来自下一会话"})
            stream.get_by_text("来自下一会话",exact=True).wait_for()
            assert ("const v312" if fence else "预览预览") not in page.locator(".chat-panel .message-flow").inner_text()
            result={"historyRead":readings,"legacy":legacy,"events":len(data["events"]),"elapsedMs":elapsed,
                "live":stats,"switch":"no mixed text","settled":geometry,"errors":errors,
                "body_sha256":hashlib.sha256(actual.encode()).hexdigest(),"completionMs":settled_ms,"fence":fence}
            if interaction:result["interaction"]=interaction
            print(result,flush=True)
            name=("code-flow" if fence else "interactive-flow" if measure else "app-flow")+("-legacy" if legacy else "")+".json"
            (out/name).write_text(json.dumps(result,indent=2),encoding="utf8")
            assert not errors
            return result
        except BaseException:
            print("WS",wires.keys(),readings,errors[:4],page.locator("body").inner_text()[-400:])
            page.screenshot(path=out/"failed-flow.png")
            raise
        finally:
            browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--legacy",action="store_true")
    parser.add_argument("--measure",action="store_true",help="键盘输入、帧耗时、可见 DOM，真实普通入口")
    parser.add_argument("--compare",action="store_true",help="同一工作树两种入口 ABBA；不是最初发布包")
    parser.add_argument("--fence",action="store_true",help="同一组事件与时序，正文改为 TS 代码")
    args=parser.parse_args()
    if args.compare:
        assert not args.legacy and not (args.dist/"performance.html").exists()
        rows=[run(args.dist.resolve(),args.out.resolve()/str(i+1),legacy,True,args.fence)
              for i,legacy in enumerate((True,False,False,True))]
        assert len({row["body_sha256"] for row in rows})==1
        (args.out/("code-flow.json" if args.fence else "interactive-flow.json")).write_text(json.dumps(rows,indent=2),encoding="utf8")
    else:
        run(args.dist.resolve(),args.out.resolve(),args.legacy,args.measure,args.fence)
