"""只读合成侧聊：工具回执快速到达与旧 HTTP 快照晚到并发。"""
import json,re,sys,time
from playwright.sync_api import expect
from panels.panel_fixture import open_panel,base

ordinary="--ordinary" in sys.argv
if ordinary:sys.argv.remove("--ordinary")
strict="--strict" in sys.argv
if strict:sys.argv.remove("--strict")
sides=[dict(base["sessions"][0],id=i,title="侧聊"+str(i),side_parent_id=30) for i in (101,102)]
hist={}
for sid in (101,102):
    turns,msgs=base["history"](sid)
    msgs[1]["content"]["text"]="侧聊 "+str(sid)
    turns[0].update(status="running",completed_at=None)
    hist[sid]=(turns[:1],msgs[:2])
def api(method,path,args,req):
    if method!="GET":return
    if path.endswith("/side-sessions"):return sides
    m=re.fullmatch(r"/api/turns/sessions/(10[12])(/messages)?",path)
    if m:return hist[int(m[1])][1 if m[2] else 0]
    for s in sides:
        if path=="/api/sessions/"+str(s["id"]):return s
    if re.fullmatch(r"/api/turns/sessions/10[12]/.*",path):
        return base["fixture"](re.sub(r"/sessions/10[12]/","/sessions/1/",path))

with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    tabs=chat.get_by_role("tab")
    body=chat.locator(".sd-body")
    wires={}
    def connect(ws):
        def got(msg):
            if json.loads(msg)["event"]=="sync.request":
                wires["side"]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(got)
    tabs.first.click()
    expect(body).to_contain_text("侧聊 101")
    page.route_web_socket(re.compile(r"^wss?://local\.ui/ws/sessions/102"),connect)
    tabs.nth(1).click()
    expect(body).to_contain_text("侧聊 102")
    for _ in range(70):
        if wires:break
        page.wait_for_timeout(25)
    assert wires
    ws=wires["side"]
    seq=0
    def send(event,**payload):
        global seq
        seq+=1
        ws.send(json.dumps(dict(seq=seq,event=event,payload=payload)))
    if strict:
        # 分批到达时，正文必须按序；结束时清空，后续对账不复活临时内容。
        chunks = [f"段{i:02}" for i in range(48)]
        for part in chunks:
            send("token.delta", turn_id=102001, delta=part)
        whole = "".join(chunks)
        expect(body).to_contain_text(whole, timeout=10000)
        assert whole not in page.locator(".chat-panel .message-flow").first.inner_text()
        send("token.done", turn_id=102001)
        expect(body).not_to_contain_text(whole)
        page.wait_for_timeout(180)
        assert whole not in body.inner_text()
    held=[]
    def hold(route):
        assert route.request.method=="GET"
        held.append(route)
    page.route(re.compile(r"^https?://local\.ui/api/turns/sessions/102/messages(?:\?|$)"),hold)
    rows=hist[102][1]
    tail=dict(rows[-1],id=rows[-1]["id"]+1,content={"text":"不可回退 · 最新"})
    first=time.perf_counter()
    for n in range(40):
        delay=first+n/20-time.perf_counter()
        if delay>0:page.wait_for_timeout(delay*1000)
        send("tool.result",turn_id=102001,call_key="loop-"+str(n),ok=True)
    for _ in range(40):
        if held:break
        page.wait_for_timeout(30)
    assert held
    page.wait_for_timeout(250)
    count=len(held)
    send("message.created",msg=tail)
    expect(body).to_contain_text("不可回退 · 最新")
    for r in held[:count]:r.fulfill(json=rows)
    page.wait_for_timeout(400)
    retained="不可回退 · 最新" in body.inner_text()
    if strict:
        for _ in range(24):
            if len(held)>count:break
            page.wait_for_timeout(40)
        assert len(held)==2,len(held)
    # 末次对账为较新的真实快照，不重复插入尾项。
    rows.append(tail)
    for r in held[count:]:r.fulfill(json=rows)
    page.wait_for_timeout(250)
    total=len(held)
    if strict:
        # 最后一批工具结果尚未开始回读，轮次结束必须立即取最新快照，并取消定时补读。
        send("tool.result",turn_id=102001,call_key="final",ok=True)
        send("turn.completed",turn_id=102001)
        for _ in range(70):
            if len(held)>total:break
            page.wait_for_timeout(25)
        assert len(held)==total+1,len(held)
        held[total].fulfill(json=rows)
        page.wait_for_timeout(700)
        assert len(held)==total+1,len(held)
    report=dict(results=40,blockedReads=count,totalReads=total,finalChecks=len(held)-total,retainedBeforeFinish=retained)
    if strict:report.update(streamChunks=len(chunks),streamCleared=True)
    print(report,flush=True)
    (cfg.out/"side-burst.json").write_text(json.dumps(report,indent=2),encoding="utf8")
    if strict:
        assert retained and count==1 and total==2, report
        assert body.inner_text().count("不可回退 · 最新")==1
