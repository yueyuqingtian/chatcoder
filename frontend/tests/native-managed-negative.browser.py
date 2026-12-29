"""Browser-only negative controls for the managed tasks panel. Every network route is intercepted."""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
import hashlib, json, re, runpy
from playwright.sync_api import expect, sync_playwright

F = runpy.run_path(str(Path(__file__).with_name("design") / "native-tools.browser.py"))
root = re.compile(r"/api/sessions/([12])/bg-processes(/idx-[0-9a-f]{32}/stop)?$")
task_selector = "[data-native-background]"
start_selector = "[data-native-background-start]"
stop_selector = "[data-native-background-stop]"
writes = {"start": "/api/symbol-index/rebuild"}

def exercise(browser, dist, case):
    page = browser.new_page(viewport={"width": 1450, "height": 820}, service_workers="block")
    page.set_default_timeout(7500)
    data = {"case": case, "reads": [], "writes": [], "errors": [], "blocked": []}
    pending, via = [], {}
    rows = {"1": case.startswith("stop-") or case in ("gone", "switch"), "2": case == "switch"}
    failure = {"denied": 403, "unsupported": 404, "fetch-failure": 503}.get(case)
    def item(sid):
        return dict(shell_id="idx-"+sid*32, session_id=int(sid), kind="symbol-index", phase="process", elapsed=1,
                    turn_id=None, command="合成索引", cwd="D:/isolated-demo/"+sid, started_at=1)
    headers = {"access-control-allow-origin":"http://local.ui", "access-control-allow-headers":"*",
               "access-control-allow-methods":"GET,POST,OPTIONS"}
    def route(r):
        req = r.request
        u = urlsplit(req.url)
        if u.netloc=="local.ui" and req.method=="GET":
            f=(dist/u.path[1:]).resolve()
            if f.is_relative_to(dist) and f.is_file():
                return r.fulfill(path=f)
        if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/"):
            if req.method=="OPTIONS": return r.fulfill(status=204, headers=headers)
            task = root.fullmatch(u.path)
            if task:
                sid, ending = task.groups()
                if req.method=="GET" and not ending:
                    data["reads"].append(int(sid))
                    if failure and (case!="fetch-failure" or len(data["reads"])==1):
                        return r.fulfill(status=failure, json={"error":{"code":"fixture_error"}}, headers=headers)
                    returned = [item(sid)] if rows[sid] else []
                    if case=="wrong-owner": returned=[item("2" if sid=="1" else "1")]
                    return r.fulfill(json={"items":returned}, headers=headers)
                if req.method=="POST" and ending:
                    data["writes"].append(u.path)
                    if case=="switch":
                        pending.append(r)
                        return
                    if case=="gone":
                        rows[sid]=False
                        return r.fulfill(status=404, json={"error":{"code":"fixture_gone"}}, headers=headers)
                    if case=="stop-unknown":
                        return r.abort("connectionreset")
                    if case=="stop-false":
                        rows[sid]=False  # natural exit is not a successful manual stop
                        return r.fulfill(json={"ok":True,"stopped":False,"returncode":0}, headers=headers)
                    if case=="stop-permission":
                        return r.fulfill(status=403, json={"error":{"code":"fixture_denied"}}, headers=headers)
            if u.path==writes["start"] and req.method=="POST" and case=="start-unconfirmed":
                data["writes"].append(u.path)
                assert req.post_data_json=={"session_id":1,"workspace":"D:/isolated-demo/1"}
                return r.fulfill(json={"status":"indexing"},headers=headers)
            if req.method=="GET" and not u.path.startswith("/api/debug/"):
                return r.fulfill(json=F["content"](u.path[4:],parse_qs(u.query)),headers=headers)
        data["blocked"].append([req.method,u.path])
        return r.abort()
    def wire(socket):
        u=urlsplit(socket.url)
        if u.netloc!="127.0.0.1:19991" or not re.fullmatch(r"/ws/(global|sessions/[12])",u.path):
            data["blocked"].append(["WS",u.path])
            socket.close()
            return
        def recv(text):
            msg=json.loads(text)
            if msg.get("event")=="sync.request":
                via[u.path]=socket
                socket.send(json.dumps({"event":"sync.response","seq":0,"payload":{"current_seq":0}}))
        socket.on_message(recv)
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),wire)
    page.add_init_script(F["MOCK"]+"""
        window.chatcoderAPI.getNativeCapabilities=async()=>({
            isolated:true,protocols:[],git:false,checkModels:false,textUploads:false
        });
    """)
    page.on("pageerror",lambda err:data["errors"].append(str(err)[:180]))
    try:
        page.goto("http://local.ui/index.html",timeout=60000)
        def select(value):
            page.locator(f'[data-session-id="{value}"] .desk-open').click()
            expect(page.locator(".native-chat .ntr-flow")).to_contain_text("离线消息")
        select(1)
        box=page.locator(".native-composer textarea")
        box.fill("未发送的甲方草稿")
        page.locator(".wc-slot-panel button").click()
        page.locator('.rp-launch [data-panel-key="task-summary"]').press("Enter")
        task=page.locator(".ni-frame:not([hidden]) "+task_selector)
        if case in ("denied","unsupported","wrong-owner","fetch-failure"):
            expect(task).to_have_attribute("data-state","unavailable" if case in ("denied","unsupported") else "failed")
            expect(task.locator(start_selector)).to_have_count(0)
            expect(task.locator(stop_selector)).to_have_count(0)
            expect(task).not_to_contain_text("没有运行中")
            if case=="fetch-failure":
                task.get_by_role("button",name="重新读取").click()
                expect(task).to_have_attribute("data-state","ready")
        elif case in ("empty","wrong-frame","start-unconfirmed"):
            expect(task).to_have_attribute("data-state","ready")
            expect(task).to_contain_text("没有运行中")
            expect(task.locator(stop_selector)).to_have_count(0)
            if case=="wrong-frame":
                for _ in range(50):
                    if "/ws/sessions/1" in via: break
                    page.wait_for_timeout(30)
                assert "/ws/sessions/1" in via
                page.wait_for_timeout(330)
                before=len(data["reads"])
                socket=via["/ws/sessions/1"]
                event=lambda sid,k,name="exited":json.dumps({"event":"bg.process."+name,"seq":k,"payload":{
                    "session_id":sid,"shell_id":"idx-"+"1"*32,"kind":"symbol-index","returncode":0}})
                socket.send(event(2,10))
                page.wait_for_timeout(430)
                assert len(data["reads"])==before
                socket.send(event(1,11))
                for _ in range(30):
                    if len(data["reads"])>before: break
                    page.wait_for_timeout(30)
                assert len(data["reads"])==before+1
                socket.send(event(1,12,"unconfirmed"))
                expect(task.get_by_role("alert")).to_contain_text("未确认索引进程已退出")
                expect(task).not_to_contain_text("已停止索引任务")
            if case=="start-unconfirmed":
                task.locator(start_selector).evaluate("b=>{b.click();b.click()}")
                expect(task.get_by_role("alert")).to_contain_text("未确认索引任务")
                expect(task).not_to_contain_text("索引任务已提交")
                assert data["writes"]==[writes["start"]]
        else:
            expect(task.locator(stop_selector)).to_be_enabled()
            task.locator(stop_selector).evaluate("b=>{b.click();b.click()}")
            if case=="switch":
                for _ in range(40):
                    if pending: break
                    page.wait_for_timeout(30)
                assert len(pending)==1
                select(2)
                box.fill("未发送的乙方草稿")
                expect(task.locator(stop_selector)).to_be_enabled()
                pending[0].fulfill(json={"ok":True,"stopped":True,"phase":"process","returncode":0x2a11},headers=headers)
                page.wait_for_timeout(300)
                expect(task).not_to_contain_text("已停止索引任务")
                expect(task.locator(stop_selector)).to_be_enabled()
            else:
                expect(task.get_by_role("alert")).to_contain_text("未确认停止结果")
                expect(task).not_to_contain_text("已停止索引任务")
            assert data["writes"]==["/api/sessions/1/bg-processes/idx-"+"1"*32+"/stop"]
        if case in ("denied","unsupported","fetch-failure","wrong-owner","empty","wrong-frame"):
            assert not data["writes"]
        expect(box).to_have_value("未发送的乙方草稿" if case=="switch" else "未发送的甲方草稿")
        assert not data["blocked"] and not data["errors"],data
        data["pass"]=True
        return data
    finally:
        page.close()

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    assert __debug__ and not a.out.is_relative_to(a.dist)
    a.out.mkdir(parents=True)
    before=F["bind"](a.dist)
    rows=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True,args=["--disable-background-networking"])
        try:
            for case in ("denied","unsupported","fetch-failure","wrong-owner","empty","wrong-frame","start-unconfirmed",
                         "stop-false","stop-unknown","stop-permission","gone","switch"):
                rows.append(exercise(browser,a.dist,case))
                print(case,"ok",flush=True)
        finally:
            browser.close()
            assert F["bind"](a.dist)==before
            result=dict(passed=len(rows)==12,scope="intercepted HTTP/WS only",fixtures=rows,build=before,
                driver=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
            (a.out/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf8")

