"""普通工作台通过内存 WebSocket 回放单行思考，校验窄窗内最后一段实际可见。"""
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy,sys
from playwright.sync_api import sync_playwright

before="--before" in sys.argv
if before:sys.argv.remove("--before")
dist,out=[Path(p).resolve() for p in sys.argv[1:3]]
assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
out.mkdir(exist_ok=True,parents=True)
db=runpy.run_path(str(Path(__file__).parents[1]/"sessions.browser.py"))
report,errors,wires={},[],{}
def route(req):
    u=urlsplit(req.request.url)
    if u.hostname!="local.ui" or req.request.method!="GET":
        errors.append((u.hostname,u.path))
        return req.abort()
    if u.path.startswith("/api/"):return req.fulfill(json=db["fixture"](u.path))
    item=(dist/unquote(u.path.lstrip("/"))).resolve()
    if item.is_relative_to(dist) and item.is_file():return req.fulfill(path=item)
    return req.abort()

def bind(ws):
    if urlsplit(ws.url).path!="/ws/sessions/30":return
    def receive(raw):
        if json.loads(raw)["event"]=="sync.request":
            wires["chat"]=ws
            ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
    ws.on_message(receive)

def send(name,seq=0,**kw):
    wires["chat"].send(json.dumps(dict(event=name,seq=seq,payload=dict(session_id=30,agent_id=1,**kw)),ensure_ascii=False))

probe="""host=>{
  const row=host.querySelector('.thinking-ticker-line:not(.is-prev)');
  const flow=host.closest('.message-flow'), chat=host.closest('.chat-panel');
  const box=node=>node.getBoundingClientRect();
  const a=box(host),b=box(row),c=box(chat);
  const visible=Math.min(a.right,c.right)-Math.max(a.left,c.left);
  const x=-(new DOMMatrixReadOnly(getComputedStyle(row).transform)).m41;
  return {live:!!host.closest('[data-card-renderer=vue]'),length:row.textContent.length,
    text:row.textContent.slice(-5),x:Math.round(x),w:Math.round(a.width),inner:Math.round(b.width),
    available:Math.round(c.width),visible:Math.round(visible),end:Math.round(b.right-Math.min(a.right,c.right)),
    gap:flow.scrollHeight-flow.clientHeight-flow.scrollTop,overflow:flow.scrollWidth-flow.clientWidth,
    previous:host.querySelectorAll('.is-prev').length};
}"""
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    p=browser.new_page(viewport={"width":1320,"height":820},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),bind)
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    p.set_default_timeout(9500)
    p.goto("https://local.ui/index.html",timeout=90000)
    p.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    for _ in range(40):
        if wires:break
        p.wait_for_timeout(50)
    assert wires and not p.evaluate("!!(window.QA||window.issueFrame)")
    try:
        send("turn.started",1,turn_id=30051)
        head=p.locator(".chat-panel .thinking-ticker").last
        send("thinking.delta",delta="校对")
        head.wait_for()
        p.wait_for_timeout(330)
        for i,(mode,system,w) in enumerate((("full",False,1320),("reduced",False,960),("off",False,640),("full",True,390))):
            key=mode+"-system" if system else mode
            p.set_viewport_size(dict(width=w,height=820))
            p.emulate_media(reduced_motion="reduce" if system else "no-preference")
            p.evaluate("v=>document.documentElement.dataset.motion=v",mode)
            p.wait_for_timeout(330)
            last="校对已结束"
            line="第"+str(i)+"轮 "+"每一页的图文关系，核对章节次序。"*36+last
            send("thinking.delta",delta="\n"+line)
            head.get_by_text(line,exact=True).wait_for(state="attached")
            p.wait_for_timeout(370)
            row=report[key]=head.evaluate(probe)
            print(key,row,flush=True)
            p.screenshot(path=str(out/(key+".png")))
        (out/"motion-entry.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
    except BaseException:
        p.screenshot(path=str(out/"failure.png"))
        print("errors",errors,flush=True)
        raise
    finally:browser.close()
assert not errors,errors
if not before:
    for key,row in report.items():
        assert row["live"] and row["text"]=="校对已结束" and row["w"]==row["visible"],(key,row)
        assert row["overflow"]<=1 and abs(row["gap"])<=2 and abs(row["end"])<=2,(key,row)
