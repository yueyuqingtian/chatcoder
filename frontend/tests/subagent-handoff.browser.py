"""普通入口子代理交接：窗口内匿名合成数据；网络全部本地拦截，不发消息或访问真实模型。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

fixture=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))["fixture"]


def run(browser,dist,out,legacy=False,before=False):
    p=browser.new_page(viewport={"width":1340,"height":850},service_workers="block")
    p.set_default_timeout(9000)
    p.emulate_media(reduced_motion="reduce")
    sid=30
    errors,held,blocked,wires=[],[],[],{}
    hold=False
    seq=0
    mode="legacy" if legacy else "vue"
    active_title="工作记录 30"
    def route(r):
        url=urlsplit(r.request.url)
        if url.hostname!="local.ui" or r.request.method!="GET":
            blocked.append((r.request.method,url.path))
            return r.abort()
        if url.path.startswith("/api/"):
            if hold and url.path=="/api/sessions/30" and not held:
                held.append(r)
                return
            return r.fulfill(json=fixture(url.path))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():return r.abort()
        return r.fulfill(path=item)
    def connect(ws):
        match=re.fullmatch(r"/ws/sessions/(\d+)",urlsplit(ws.url).path)
        if not match:return
        def receive(msg):
            if json.loads(msg)["event"]=="sync.request":
                wires[int(match[1])]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload=dict(current_seq=0))))
        ws.on_message(receive)
    def send(event,**data):
        nonlocal seq
        seq+=1
        wires[sid].send(json.dumps(dict(seq=seq,event=event,payload=dict(session_id=sid,**data)),ensure_ascii=False))
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),connect)
    p.on("pageerror",lambda err:errors.append(str(err)[:170]))
    waiting="等待子代理结束"
    main=p.locator(".chat-panel .message-flow").first
    pulse=p.locator(".sb-session-pulse.on")
    divider=p.locator(".subagent-wakeup-divider")
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=80000)
        p.locator(".sb-project-name").first.wait_for()
        titles=p.locator(".sb-session-title")
        if not titles.count():p.locator(".sb-project-name").first.click()
        titles.filter(has_text=active_title).first.click()
        expect(main).to_contain_text("摘要 30 轮次 50")
        for _ in range(150):
            if sid in wires:break
            p.wait_for_timeout(20)
        p.wait_for_timeout(350)
        assert sid in wires
        assert bool(p.locator('.chat-panel[data-session-frame="vue"]').count())!=legacy
        hold=True
        send("session.completed",subagent_pending=2)
        expect(main).to_contain_text("2 个运行中")
        expect(pulse).to_have_count(1)
        for _ in range(150):
            if held:break
            p.wait_for_timeout(20)
        assert len(held)==1
        hold=False
        send("subagent.pending",pending=1)
        expect(main).to_contain_text(waiting)
        expect(main).not_to_contain_text("2 个运行中")
        p.locator(".titlebar-more-btn").click()
        p.locator('[data-session-action="reader"]').click()
        p.locator(".reader-scroll").wait_for()
        p.wait_for_timeout(200)
        reader=p.locator(".reader-stream")
        has_pending=reader.count()==1 and waiting in reader.inner_text()
        if not before:assert has_pending,"阅读索引把子代理等待错示为空闲"
        send("subagent.pending",pending=3)
        if not before:expect(reader).to_contain_text("3")
        p.locator(".reader-return").click()
        expect(main).to_contain_text("3 个运行中")
        send("subagent.pending",pending=0)
        expect(main).not_to_contain_text(waiting)
        expect(pulse).to_have_count(1)
        msg=dict(id=300101,session_id=sid,thread_id=None,turn_id=None,sender_type="user",
            sender_id=1,msg_type="text",content=dict(subagent_wakeup=True,text="内部回执，不展示"),
            token_usage=0,created_at="2026-11-01T05:00:11Z")
        send("message.created",msg=msg)
        send("subagent.wakeup",turn_id=30051)
        expect(divider).to_have_count(1)
        expect(divider).to_contain_text("子代理已完成")
        expect(main).not_to_contain_text("内部回执，不展示")
        expect(pulse).to_have_count(1)
        held[0].fulfill(json={**fixture("/api/sessions/30"),"title":"过期的旧轮标题","has_running":False})
        p.wait_for_timeout(400)
        kept_title=titles.filter(has_text=active_title).count()==1
        kept_running=pulse.count()==1
        if not before:
            assert kept_title and kept_running,(kept_title,kept_running)
        send("session.completed",subagent_pending=0)
        expect(pulse).to_have_count(0)
        expect(main).not_to_contain_text(waiting)
        expect(main.locator(".streaming-tail")).to_have_count(0)
        assert not errors and not blocked,(errors,blocked)
        return dict(mode=mode,seq=seq,pendingInIndex=has_pending,keptTitle=kept_title,
                    keptPulse=kept_running,terminalClear=True,blocked=blocked,errors=errors)
    except BaseException:
        print(mode,"seq",seq,"blocked",blocked,"errors",errors,
              "tail",main.inner_text()[-240:] if main.count() else "",flush=True)
        p.screenshot(path=str(out/(mode+".png")))
        raise
    finally:p.close()


if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--before",action="store_true")
    args=ap.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    rows=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for legacy in (False,True):
            row=run(browser,args.dist.resolve(),args.out,legacy,args.before)
            print(row,flush=True)
            rows.append(row)
        browser.close()
    (args.out/"subagent-handoff.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
