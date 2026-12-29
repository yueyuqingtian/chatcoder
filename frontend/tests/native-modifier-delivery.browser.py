"""同一纯 Vue 图的快捷键兼容。只截获合成请求；不接 API、账号、实际模型或宿主。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright
import hashlib,json,re,runpy
import sys

S=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
L=runpy.run_path(str(Path(__file__).with_name("native-local-first.browser.py")))
cases=("Control+Enter","Meta+Enter","Control+Alt+Enter","Meta+Shift+Enter","composition","Shift+Enter","Enter","Alt+Enter")
text="保留合成草稿"

def sample(browser,dist,mode,key):
    page=browser.new_page(viewport={"width":1260,"height":780},reduced_motion="reduce",service_workers="block")
    page.set_default_timeout(10000)
    managed=mode=="local"
    turns,history=S["catalog"][30]=S["history"](30)
    if mode=="running":
        turns[-1].update(status="running",completed_at=None)
    writes,errors=[],[]
    cors={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
          "access-control-allow-methods":"GET,POST,OPTIONS"}
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        path=url.path
        if url.netloc=="local.ui":
            if req.method=="GET" and not path.startswith("/api/"):
                file=(dist/unquote(path.lstrip("/"))).resolve()
                if file.is_relative_to(dist) and file.is_file():
                    return r.fulfill(path=file)
            elif not managed and path.startswith("/api/"):
                if req.method=="GET":
                    return r.fulfill(json=S["fixture"](path))
                if req.method=="POST" and path in ("/api/turns","/api/turns/30050/inputs"):
                    writes.append([path,req.post_data_json.get("content")])
                    given={"ok":True,"queued":True} if path.endswith("/inputs") else dict(turns[-1],id=30051,status="running",completed_at=None)
                    return r.fulfill(json=given)
        elif managed and url.netloc=="127.0.0.1:19991" and path.startswith("/api/"):
            if req.method=="OPTIONS":
                return r.fulfill(status=204,headers=cors)
            if req.method=="GET":
                fixture=L["F"]["content"]
                if path=="/api/sessions":
                    content=[dict(x,model_id=7,permission_mode="agent",approval_mode="ask") for x in fixture("/sessions",{})]
                elif path=="/api/turns/sessions/1/messages/page":
                    content=dict(items=[],context=[])
                elif path=="/api/turns/sessions/1":
                    content=[]
                else:
                    from urllib.parse import parse_qs
                    content=fixture(path[4:],parse_qs(url.query))
                return r.fulfill(json=content,headers=cors)
        errors.append([req.method,path])
        return r.abort()

    def connect(ws):
        u=urlsplit(ws.url)
        if u.netloc not in (("127.0.0.1:19991",) if managed else ("local.ui",)):
            errors.append(["WS",u.path])
            return ws.close()
        ws.on_message(lambda raw:ws.send('{"event":"sync.response","seq":0,"payload":{"current_seq":0}}')
            if json.loads(raw).get("event")=="sync.request" else None)
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:150]))
    if managed:
        page.add_init_script(L["F"]["MOCK"]+";"+L["bridge"])
    try:
        page.goto(("http" if managed else "https")+"://local.ui/index.html",timeout=60000)
        box=page.locator(".native-composer textarea")
        if managed:
            page.locator('[data-session-id="1"] .desk-open').click()
            page.evaluate("""()=>qaL1.change({state:'ready',bindingGeneration:'2',modelId:7,projectId:1,sessionId:1})""")
            box.fill(text)
            assert page.get_by_role("button",name="发送首条本机消息").is_enabled()
        else:
            page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
            page.locator(".ntr-flow").get_by_text("摘要 30 轮次 50 已保存。",exact=False).first.wait_for()
            box.fill(text)
        if key=="composition":
            box.evaluate("""el=>el.dispatchEvent(new KeyboardEvent('keydown',
                {key:'Enter',bubbles:true,cancelable:true,isComposing:true,keyCode:229}))""")
        else:
            box.press(key)
        page.wait_for_timeout(270)
        queued=page.locator(".native-composer .nq-item").count()>0
        local=page.evaluate("qaL1.sent.length") if managed else 0
        return dict(mode=mode,key=key,draft=box.input_value(),writes=writes,queued=queued,local=local,errors=errors)
    finally:page.close()

def legal(row):
    assert not row["errors"],row
    mode,key=row["mode"],row["key"]
    if key in ("Enter","Alt+Enter"):
        if mode=="local":return row["local"]==1 and not row["writes"]
        if mode=="running" and key=="Enter":
            return row["queued"] and not row["draft"] and not row["writes"]
        return len(row["writes"])==1 and row["writes"][0][1]==text
    if row["writes"] or row["local"] or row["queued"]:return False
    if key=="Shift+Enter":return row["draft"]==text+"\n"
    return row["draft"].replace("\n","")==text

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--red",action="store_true")
    a=p.parse_args()
    dist=a.dist.resolve(strict=True)
    manifest=(dist.parent/"native-graph.json").read_bytes()
    graph=json.loads(manifest)
    assert graph["kind"]=="desktop-vue" and not graph["react"]
    for chunk in graph["chunks"]:
        assert hashlib.sha256((dist/chunk["file"]).read_bytes()).hexdigest()==chunk["sha"]
    rows=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True,args=["--disable-background-networking"])
        for mode in ("idle","running","local"):
            for key in cases:
                row=sample(browser,dist,mode,key)
                row["ok"]=legal(row)
                rows.append(row)
                print(mode,key,row["ok"],row["writes"],row["queued"],row["local"],flush=True)
        browser.close()
    bad=[q for q in rows if not q["ok"]]
    evidence={"source":graph["sourceSha256"],"graph":hashlib.sha256(manifest).hexdigest(),"count":len(rows),
              "red":len(bad),"rows":rows}
    a.out.write_text(json.dumps(evidence,indent=2,ensure_ascii=False),encoding="utf8")
    if a.red:
        assert {(q["mode"],q["key"]) for q in bad}>={(m,k) for m in ("idle","running","local") for k in cases[:2]},bad
    else:assert not bad,bad

