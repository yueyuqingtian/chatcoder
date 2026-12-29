"""普通包：合成增量、工具栏开启、主输入框组合文字跨断点。不是 Windows 原生输入法验收。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright


tests = Path(__file__).resolve().parents[1]
first = runpy.run_path(str(tests/"design/first-task.browser.py"))
base = first["fixture"]
prefix, tail, romaji, word = "顺便核对", "的位置。", "shuqian", "书签"
SID, TID = 30, 30051
SNAP = """e=>({same:e===window.qaIme.field,active:e===document.activeElement,
 inert:!!e.closest('[inert]'),start:e.selectionStart,end:e.selectionEnd,value:e.value,
 focus:document.activeElement?.className,overflow:document.documentElement.scrollWidth-innerWidth,
 sheet:!!document.querySelector('.wb-inspector-drawer'),
 tool:document.querySelector('.wc-slot-panel button')?.getAttribute('aria-expanded'),
 toolWidth:document.querySelector('.app-pane-right')?.getBoundingClientRect().width,
 live:document.querySelector('.chat-panel .streaming-tail .md-body')?.textContent?.length || 0})"""


def run(args):
    dist, out = args.dist.resolve(), args.out.resolve()
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    out.mkdir(parents=True,exist_ok=True)
    session = dict(base["sessions"][-1], model_id=7)
    turns, history = base["catalog"][SID]
    errors, blocked, sent, sockets = [], [], [], {}
    report = dict(control=args.fit_control, ime="Chromium CDP", nativeIme=False, frames={}, errors=errors, blocked=blocked, requests=sent)

    def route(r):
        req, u = r.request, urlsplit(r.request.url)
        path = u.path
        if u.hostname!="local.ui":
            blocked.append("outside")
            return r.abort()
        if req.method!="GET":
            if req.method=="POST" and path in ["/api/turns",f"/api/turns/{TID}/inputs"]:
                data=req.post_data_json
                sent.append(dict(path=path,text=data.get("content"),model=data.get("model_id"),sid=data.get("session_id")))
                return r.fulfill(json=dict(id=TID+1,session_id=SID,status="running",started_at=base["stamp"]))
            blocked.append(req.method+" "+path)
            return r.abort()
        for known, value in [("/api/models",[first["model"]]),("/api/providers",[first["provider"]]),
                             ("/api/sessions",[session]),(f"/api/sessions/{SID}",session)]:
            if path==known:
                return r.fulfill(json=value)
        if path.endswith("/outline"):
            return r.fulfill(json=dict(items=[],revision=1))
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        item = (dist/unquote(path.lstrip("/"))).resolve()
        return r.fulfill(path=item) if item.is_file() and item.is_relative_to(dist) else r.abort()

    def connect(ws):
        if urlsplit(ws.url).path!=f"/ws/sessions/{SID}":
            return
        def received(message):
            if json.loads(message)["event"]=="sync.request":
                sockets["session"]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(received)

    def emit(name,seq=0,**payload):
        sockets["session"].send(json.dumps(dict(seq=seq,event=name,payload=payload),ensure_ascii=False))

    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        p=b.new_page(viewport=dict(width=1260,height=810), service_workers="block")
        p.set_default_timeout(11000)
        p.route(re.compile("^https?://"),route)
        p.route_web_socket(re.compile("^wss?://"),connect)
        p.on("pageerror",lambda exc: errors.append(str(exc)[:160]))
        field=p.locator(".chat-panel textarea.composer-input").first
        panel=p.locator(".wc-slot-panel button").first
        live=p.locator(".chat-panel .streaming-tail").first

        def capture(key):
            data=report["frames"][key]=field.evaluate(SNAP)
            print(key,data,flush=True)
            report["events"]=p.evaluate("window.qaIme.trace")
            (out/"composition.json").write_text(json.dumps(report,indent=2,ensure_ascii=False),encoding="utf8")
            p.screenshot(path=str(out/(key+".png")))
            return data

        try:
            p.goto("http://local.ui/index.html",timeout=90000)
            p.locator(".sb-session-title").first.click()
            field.wait_for()
            if panel.get_attribute("aria-expanded")!="true":
                panel.click()
            p.locator(".app-pane-right:not(.collapsed)").wait_for()
            for _ in range(80):
                if sockets:break
                p.wait_for_timeout(25)
            assert sockets
            emit("turn.started",1,session_id=SID,turn_id=TID)
            live.wait_for()
            assert live.get_attribute("data-live-renderer")=="vue"
            field.fill(prefix+tail)
            field.evaluate("""(e,pos)=>{
              e.setSelectionRange(pos,pos);
              window.qaIme={field:e,trace:[]};
              for(const type of ['compositionstart','compositionupdate','compositionend','keydown','keyup','blur'])
                e.addEventListener(type,x=>qaIme.trace.push({type,key:x.key,code:x.keyCode,ime:x.isComposing,data:x.data}));
            }""",len(prefix))
            cdp=p.context.new_cdp_session(p)
            cdp.send("Input.imeSetComposition",{"text":romaji,"selectionStart":3,"selectionEnd":6})
            expected=capture("initial")
            assert expected["active"] and expected["value"]==prefix+romaji+tail and expected["tool"]=="true"
            assert expected["start"]==len(prefix)+3 and expected["end"]==len(prefix)+6
            count=0
            sizes=(960,724,800,735,840,724) if args.fit_control else (960,724,723,718,640,390)
            for width in sizes:
                p.set_viewport_size(dict(width=width,height=780))
                for step in range(48):
                    emit("token.delta",session_id=SID,agent_id=1,delta="预览")
                    count+=1
                    if step%12==11:p.wait_for_timeout(25)
                p.wait_for_function("n=>document.querySelector('.chat-panel .streaming-tail .md-body')?.textContent?.length===n",arg=2*count)
                p.wait_for_timeout(160)
                stage=capture(str(width))
                assert not sent
                assert all(stage[k]==expected[k] for k in ("value","active","same","start","end","inert")),width
                assert stage["overflow"]<=1 and not stage["sheet"]
                if width<724:
                    assert stage["tool"]=="false" and stage["toolWidth"]<1, stage
            enter=dict(key="Enter",code="Enter",windowsVirtualKeyCode=229,nativeVirtualKeyCode=229)
            cdp.send("Input.dispatchKeyEvent",dict(enter,type="rawKeyDown"))
            cdp.send("Input.insertText",{"text":word})
            cdp.send("Input.dispatchKeyEvent",dict(enter,type="keyUp"))
            p.wait_for_timeout(320)
            candidate=capture("candidate")
            assert candidate["active"] and candidate["same"] and candidate["value"]==prefix+word+tail and not sent
            assert any(e["type"]=="compositionend" and e.get("data")==word for e in report["events"])
            assert any(e["type"]=="keydown" and (e.get("ime") or e.get("code")==229) for e in report["events"])
            p.set_viewport_size(dict(width=1024,height=780))
            p.wait_for_timeout(450)
            restored=capture("restored")
            assert restored["active"] and restored["same"] and restored["value"]==prefix+word+tail
            assert restored["tool"]=="true" and not restored["sheet"] and restored["toolWidth"]>=280
            final=dict(history[-1],id=history[-1]["id"]+1,turn_id=TID,content=dict(text="预览"*count))
            history.append(final)
            turns.append(dict(turns[-1],id=TID))
            emit("message.created",2,msg=final)
            emit("turn.completed",3,session_id=SID,turn_id=TID)
            live.wait_for(state="detached")
            p.wait_for_timeout(320)
            assert not sent
            ready=capture("settled")
            assert ready["active"] and ready["value"]==prefix+word+tail
            assert ready["tool"]=="true" and not ready["sheet"]
            field.press("Enter")
            p.wait_for_timeout(680)
            report.update(candidateSends=0,syntheticDeltas=count)
            capture("submitted")
            assert len(sent)==1 and sent[0]["path"]=="/api/turns" and sent[0]["text"]==prefix+word+tail
            assert sent[0]["sid"]==SID and not blocked and not errors
        except BaseException:
            print("blocked",blocked,"errors",errors,"writes",sent,flush=True)
            p.screenshot(path=str(out/"failed.png"))
            raise
        finally:
            b.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--fit-control",action="store_true",help="对照组：不触发极窄抽屉断点，不能用作正式断点验收。")
    run(cli.parse_args())
