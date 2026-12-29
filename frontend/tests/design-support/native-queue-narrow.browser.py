"""基于 native-queue.browser.py 的隔离工作区，直接检查窄栏排队、停止、暂停与重新排序。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

base=runpy.run_path(str(Path(__file__).parent.parent/"sessions.browser.py"))

def run(browser,dist,out,width,rec):
    status="cancelled"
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
        page.set_viewport_size(dict(width=width,height=580))
        page.wait_for_timeout(240)
        def snap(name):
            page.wait_for_timeout(180)
            page.screenshot(path=str(out/f"{width}-{name}.png"))
            rect=page.evaluate("""()=>[...document.querySelectorAll('.native-composer,.nq,.nq-controls,.nq-line,.nq-preview,.composer-queue,.composer-stop,.native-compose-tools')].map(e=>{
                const r=e.getBoundingClientRect(),center=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
                return {el:e.className,overflow:e.scrollWidth-e.clientWidth,x:r.x,y:r.y,w:r.width,h:r.height,
                    hit:e===center||e.contains(center),inside:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1}
            })""")
            rec["steps"][name]=rect
            for e in rect:
                if e["el"]=="nq-preview":continue
                if e["overflow"]>2 or not e["inside"] and "nq-" not in e["el"]:errors.append([name,e["el"],e["overflow"],e["inside"]])
                if "composer-queue" in e["el"] or "composer-stop" in e["el"]:
                    if not e["hit"]:errors.append([name,"not reachable",e["el"]])
        stop=page.locator(".native-composer .composer-stop")
        add=page.locator(".native-composer .composer-queue")
        for i in range(4):
            box.fill("第"+str(i+1)+"条 "+("较长的中文测试内容"*12 if i==2 else "排队待办"))
            if i==3:snap("running")
            add.click()
            expect(row).to_have_count(i+1)
        assert not writes
        preview=tray.locator(".nq-preview")
        preview.nth(1).press("Enter")
        expect(preview.nth(1)).to_have_attribute("aria-expanded","true")
        tray.get_by_role("button",name="上移",exact=True).first.click()
        expect(preview.first).to_contain_text("第2条")
        box.fill("保留的草稿")
        snap("expanded")
        stop.click()
        for _ in range(120):
            if held:break
            page.wait_for_timeout(30)
        assert len(held)==1
        latest.update(status=status,completed_at="2026-11-01T05:04:10Z")
        for i,event in enumerate(["turn.updated","turn.interrupted","session.completed"],1):
            wires["30"].send(json.dumps(dict(seq=i,event=event,payload=dict(session_id=30,turn_id=30050,status=status,replay=True,subagent_pending=0))))
        expect(tray).to_contain_text("排队已暂停")
        expect(row).to_have_count(4)
        expect(box).to_have_value("保留的草稿")
        preview.nth(2).click()
        expect(preview.nth(2)).to_have_attribute("aria-expanded","true")
        for item in tray.locator(".nq-controls button:enabled").all():
            item.click(trial=True,timeout=2300)
        snap("paused")
        assert not writes
        tray.get_by_role("button",name="立即发送",exact=True).nth(2).click()
        page.wait_for_timeout(400)
        expect(box).to_have_value("保留的草稿")
        assert len(writes)==1 and "第3条" in str(writes[0]["content"]) and writes[0]["session"]==30
    except Exception as e:
        errors.append(str(e)[:490]);page.screenshot(path=str(out/f"{width}-failure.png"))
    finally:page.close()
    rec.update(passed=not errors and not blocked,errors=errors,blocked=blocked,held=held,writes=len(writes))
    print(width,rec["passed"],errors[:4],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    n=runpy.run_path(str(Path(__file__).parent.parent/"design/native-pages.browser.py"))
    report=dict(build=n["bind"](a.dist),script=n["digest"](Path(__file__)),passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in [320,390]:
                row=report["rows"][width]=dict(steps={},passed=False)
                run(b,a.dist,a.out,width,row)
            b.close()
        assert n["bind"](a.dist)==report["build"] and all(x["passed"] for x in report["rows"].values())
        report["passed"]=True
    finally:
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
