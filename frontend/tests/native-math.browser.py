"""真实 Vue 页面 + 内存路由；KaTeX 按需加载、未闭合公式与原文复制、小窗局部滚动。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright,expect
base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,width):
    resources=[]
    base["catalog"][30]=base["history"](30)
    errors,blocked,sockets=[],[],[]
    page=browser.new_page(viewport={"width":width,"height":770},service_workers="block")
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
            resources.append(file.name)
            return r.fulfill(path=file)
        return r.abort()
    def connect(ws):
        if urlsplit(ws.url).path!="/ws/sessions/30":return
        def incoming(raw):
            if json.loads(raw)["event"]=="sync.request":
                sockets.append(ws)
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(incoming)
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    owner={"session_id":30,"turn_id":30051}
    def emit(event,**extra):
        sockets[-1].send(json.dumps(dict(seq=0,event=event,payload={**owner,**extra})))
    inline=r"\sqrt{x^2+y^2}"
    block=r"\sum_{n=1}^{N} \frac{1}{n^2} \leq \frac{\pi^2}{6}"
    wide="+".join("x_{"+str(i)+"}" for i in range(38))
    broken=r"\frac{1}{"
    code="$not_an_expression$"
    ask="行内 $"+inline+"$（距离）。\n\n$$\n"+block+"\n$$\n\n"
    body=ask+"代码 "+chr(96)+code+chr(96)+"\n\n$$\n"+wide+"\n$$\n\n未完成 $"+broken+"$"
    def inspect(view):
        expect(view.locator(".ntr-formula[data-math=ready]")).to_have_count(3)
        expect(view.locator(".ntr-formula .katex-mathml annotation").first).to_have_text(inline)
        expect(view.locator(".ntr-formula .katex-mathml annotation").nth(1)).to_have_text(block)
        expect(view.locator(".ntr-formula[data-math=source]")).to_have_text(broken)
        expect(view.locator(".md-inline-code")).to_have_text(code)
        assert view.locator(".ntr-formula a, .ntr-formula img").count()==0
        page.evaluate("async()=>{await document.fonts.ready}")
        geo=view.evaluate("""e=>{const f=e.closest('.ntr-flow'),nodes=e.querySelectorAll('.ntr-formula-block'),
            wide=nodes[nodes.length-1];return {overflow:f.scrollWidth-f.clientWidth,
            scroll:wide.scrollWidth-wide.clientWidth,visible:wide.clientWidth,
            styles:getComputedStyle(wide).overflowX}}""")
        assert geo["overflow"]<=1 and geo["scroll"]>16 and geo["styles"]=="auto",geo
        return geo
    try:
        page.goto("https://local.ui/index.html")
        if page.locator(".app-pane-left[inert]").count():
            page.get_by_role("button",name=re.compile("展开侧栏")).first.click()
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        flow=page.locator(".ntr-flow")
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        for _ in range(120):
            if sockets:break
            page.wait_for_timeout(16)
        assert sockets
        emit("turn.started")
        emit("token.delta",delta="行内 $"+inline)
        live=flow.locator(".ntr-tail .ntr-markup")
        expect(live).to_contain_text(inline)
        assert not [r for r in resources if r.startswith(("mathRenderer","KaTeX"))]
        emit("token.delta",delta=body[len("行内 $"+inline):])
        first=inspect(live)
        turn=dict(base["catalog"][30][0][-1],id=30051,status="completed")
        row=dict(base["catalog"][30][1][-1],id=300101,turn_id=30051,content={"text":body})
        base["catalog"][30][0].append(turn)
        base["catalog"][30][1].append(row)
        emit("message.created",msg=row)
        emit("turn.completed",status="completed")
        article=flow.locator("[data-message-id='300101'] .ntr-markup")
        last=inspect(article)
        flow.locator("[data-row-key='t:30051'] .scope-ai").get_by_role("button",name="复制",exact=True).click()
        assert page.evaluate("window.copies.at(-1)")==body
        fonts=[r for r in resources if r.endswith(".woff2") and r.startswith("KaTeX")]
        module=[r for r in resources if r.startswith("mathRenderer") and r.endswith(".js")]
        assert fonts and len(module)==1,(fonts,module)
        assert not errors and not blocked
        result=dict(width=width,visible=first,archived=last,module=module,fonts=fonts,copy=True,
                    malformed=True,external=blocked,errors=errors)
        print(result,flush=True)
        page.screenshot(path=out/f"math-{width}.png")
        return result
    except Exception:
        print(errors,blocked,[r for r in resources if r.startswith(("mathRenderer","KaTeX"))])
        page.screenshot(path=out/f"math-{width}-failure.png")
        raise
    finally:
        page.close()


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            rows=[run(browser,args.dist.resolve(),args.out,width) for width in (1260,320)]
            (args.out/"native-math.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
        finally:
            browser.close()
