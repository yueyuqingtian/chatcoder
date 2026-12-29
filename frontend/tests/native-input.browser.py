"""隔离主入口：补充输入的 IME、重复键、未知回执、切走和草稿身份。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out):
    for sid in (30,29):
        base["catalog"][sid][0][-1].update(status="running",completed_at=None)
    pending,writes,blocked,errors=[],[],[],[]
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        path=url.path
        if url.hostname!="local.ui":
            blocked.append("outside")
            return r.abort()
        if req.method!="GET":
            if re.fullmatch("/api/turns/(30050|29050)/inputs",path) and req.method=="POST":
                body=req.post_data_json
                writes.append((path,body["content"],body.get("request_id")))
                pending.append(r)
                return
            blocked.append([req.method,path])
            return r.abort()
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        file=(dist/unquote(path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return r.fulfill(path=file)
        return r.abort()
    page=browser.new_page(viewport={"width":1260,"height":752},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    page.set_default_timeout(5500)
    def choose(sid):
        page.locator(".desk-task .desk-open").filter(has_text=f"工作记录 {sid}").first.click()
        expect(page.locator(".ntr-flow")).to_contain_text(f"摘要 {sid} 轮次 50 已保存。")
        expect(page.locator(".composer-stop")).to_be_enabled()
    def sent(count):
        for _ in range(120):
            if len(writes)>=count:
                break
            page.wait_for_timeout(16)
        assert len(writes)==count,(count,writes)
    def approve(index):
        pending[index].fulfill(json={"ok":True,"queued":True})
        page.wait_for_timeout(150)
    try:
        page.goto("https://local.ui/index.html")
        choose(30)
        box=page.locator(".native-composer textarea")
        box.fill("同轮补充")
        box.evaluate("""el=>el.dispatchEvent(new KeyboardEvent('keydown',
          {key:'Enter',bubbles:true,cancelable:true,isComposing:true,altKey:true}))""")
        page.wait_for_timeout(120)
        expect(box).to_have_value("同轮补充")
        assert not writes
        box.press("Alt+Enter")
        sent(1)
        box.press("Alt+Enter")
        sent(1)
        pending[0].fulfill(status=503,json={"detail":"未获确认"})
        page.wait_for_timeout(300)
        expect(box).to_have_value("同轮补充")
        assert len(writes)==1
        box.press("Alt+Enter")
        sent(2)
        assert writes[0]==writes[1] and bool(writes[1][2])
        box.fill("保留新稿")
        approve(1)
        expect(box).to_have_value("保留新稿")
        page.evaluate("""()=>window.dispatchEvent(new CustomEvent("chatcoder:global-settings",
          {detail:{queueMessageMode:"immediate"}}))""")
        box.press("Enter")
        sent(3)
        assert writes[2][2]!=writes[0][2]
        choose(29)
        box.fill("另一会话")
        box.press("Enter")
        sent(4)
        approve(2)
        expect(box).to_have_value("另一会话")
        approve(3)
        expect(box).to_have_value("")
        choose(30)
        expect(box).to_have_value("")
        box.fill("不自动续发")
        box.press("Enter")
        sent(5)
        pending[4].fulfill(json={"ok":False,"queued":False,"error":"turn_not_running"})
        page.wait_for_timeout(350)
        expect(box).to_have_value("不自动续发")
        page.evaluate("""()=>window.dispatchEvent(new CustomEvent("chatcoder:composer-microapp",
            {detail:{appId:"demo",version:"1",label:"演示"}}))""")
        expect(page.locator(".native-files")).to_contain_text("演示")
        box.press("Enter")
        page.wait_for_timeout(220)
        assert len(writes)==5
        box.press("Alt+Enter")
        expect(page.locator(".nq-item")).to_contain_text("演示")
        assert not blocked and not errors
        assert [p for p,_,_ in writes]==["/api/turns/"+str(sid)+"050/inputs" for sid in (30,30,30,29,30)]
        result={"writes":[[p,t] for p,t,_ in writes],"unique":len(set(k for _,_,k in writes)),
                "tracked":all(k for _,_,k in writes),"ime":True,"cross":True,"draft":True,
                "blocked":blocked,"errors":errors}
        print(result)
        (out/"input.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    except BaseException:
        print(errors,blocked,[(p,t) for p,t,_ in writes])
        page.screenshot(path=out/"input-failed.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:run(browser,args.dist.resolve(),args.out)
        finally:browser.close()
