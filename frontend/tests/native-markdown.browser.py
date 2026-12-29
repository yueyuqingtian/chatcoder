"""真实 Vue 页面 + 内存路由；富文本跨段、截断、工具、代码复制与字面标签。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright,expect
base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out):
    errors,blocked,sockets=[],[],[]
    page=browser.new_page(viewport={"width":1260,"height":770},service_workers="block")
    page.set_default_timeout(5200)
    page.add_init_script("""window.copies=[];Object.defineProperty(navigator,"clipboard",
      {value:{writeText:async text=>{window.copies.push(text)}}});""")
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        if url.hostname!="local.ui" or req.method!="GET":
            blocked.append([req.method,url.path])
            return r.abort()
        if url.path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](url.path))
        file=(dist/unquote(url.path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return r.fulfill(path=file)
        return r.abort()
    def connect(ws):
        if urlsplit(ws.url).path!="/ws/sessions/30":return
        def incoming(raw):
            if json.loads(raw)["event"]=="sync.request":
                sockets.append(ws)
                # Legacy zero-replay ACK: V41 validates the echoed cursor and shape
                # before releasing live frames; this fixture has no cursor generation.
                ws.send(json.dumps(dict(seq=0,event="sync.response",
                   payload=dict(last_seq=0,current_seq=0,count=0,reset_required=False))))
        ws.on_message(incoming)
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    owner={"session_id":30,"turn_id":30051}
    def emit(event,**extra):
        sockets[-1].send(json.dumps(dict(seq=0,event=event,payload={**owner,**extra})))
    prefix="".join(f"### 阶段{i}\n\n请核对 **摘要{i}** 和 `value{i}`。\n\n" for i in range(120))
    code='const text = "[guide]' + 'wide'*120 + '";\n\tconst value = 3;\n'
    link="https://example.invalid/read/me"
    suffix=(f"部分 **段落**。\n\n[完整说明][guide]\n\n~~~ts\n{code}~~~\n\n"+
            "<span data-qa-literal>展示原文</span>\n\n"+
            "|列|值|\n|---|---|\n|行|一|\n\n[guide]: "+link)
    def inspect(art):
        expect(art.locator("h3")).to_have_count(120)
        expect(art.locator("strong")).to_have_count(121)
        expect(art.locator("table td")).to_have_count(2)
        expect(art.locator("[data-qa-literal]")).to_have_count(0)
        expect(art).to_contain_text("<span data-qa-literal>展示原文</span>")
        expect(art.locator(".ntr-link")).to_have_attribute("aria-description",link)
        expect(art.locator(".ntr-link")).to_have_text("完整说明")
        pre=art.locator(".ntr-code pre")
        plain=art.locator(":scope > p").first
        expect(pre).to_have_text(code)
        assert pre.text_content()==code
        before=plain.evaluate("e=>getComputedStyle(e).whiteSpace")
        # The appearance fixture drives the real settings toggle; keep this node mounted
        # to exercise both preference states through the actual reader CSS.
        for state,expected in (("off","pre"),("on","pre-wrap"),("off","pre")):
            page.evaluate("v=>document.documentElement.dataset.codeWrap=v",state)
            assert pre.evaluate("e=>getComputedStyle(e).whiteSpace")==expected
            assert pre.evaluate("e=>e.scrollWidth>e.clientWidth+1")== (state=="off")
            assert plain.evaluate("e=>getComputedStyle(e).whiteSpace")==before
            assert pre.text_content()==code
        art.locator(".ntr-code-head button").click()
        page.wait_for_timeout(120)
        assert page.evaluate("window.copies.at(-1)")==code
        return art.text_content()
    try:
        page.goto("https://local.ui/index.html")
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        flow=page.locator(".ntr-flow")
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        for _ in range(120):
            if sockets:break
            page.wait_for_timeout(16)
        assert sockets
        emit("turn.started")
        emit("token.delta",delta=prefix+"部分 **段")
        live=flow.locator(".ntr-tail .ntr-markup")
        expect(live).to_contain_text("部分 **段")
        head=live.locator("h3").first
        head.evaluate("e=>window.head=e")
        emit("token.delta",delta="落**。")
        expect(live.locator("strong").last).to_have_text("段落")
        same=head.evaluate("e=>window.head===e")
        emit("tool.result",call_key="demo",tool="fs_read",ok=True,output_preview="工具末尾")
        tail=suffix.removeprefix("部分 **段落**。")
        for part in [tail[:16],tail[16:37],tail[37:74],tail[74:]]:
            emit("token.delta",delta=part)
            page.wait_for_timeout(45)
        expect(flow.locator(".ntr-tail .ntr-tools")).to_have_count(1)
        visible=inspect(live)
        turn=dict(base["catalog"][30][0][-1],id=30051,status="completed")
        row=dict(base["catalog"][30][1][-1],id=300101,turn_id=30051,content={"text":prefix+suffix})
        base["catalog"][30][0].append(turn)
        base["catalog"][30][1].append(row)
        emit("message.created",msg=row)
        emit("turn.completed",status="completed")
        art=flow.locator("[data-message-id='300101'] .ntr-markup")
        assert inspect(art)==visible
        assert page.evaluate("window.copies")==[code,code]
        assert not errors and not blocked
        result=dict(prefix=len(prefix),truncation=True,headRetained=same,headings=120,strong=121,
                    table=True,reference=True,literal=True,copy=2,match=True,wrapGeometry=True,errors=errors,blocked=blocked)
        (out/"boundary.json").write_text(json.dumps(result,indent=2),encoding="utf8")
        print(result)
    except BaseException:
        print(errors,blocked,page.locator('.ntr-flow').inner_text()[-250:])
        page.screenshot(path=out/"boundary-failed.png")
        raise
    finally:page.close()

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
