"""无 QA 探针的普通 index，Rust 空库冷启动。静态文件取打包输出，API/WS 经只读回环代理接临时服务。"""
from argparse import ArgumentParser
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit,unquote
import hashlib,json,re,runpy,shutil,subprocess,tempfile
from playwright.sync_api import sync_playwright

repo=Path(__file__).resolve().parents[2]
helpers=runpy.run_path(str(repo/"tools/bench-linked-worktrees.py"))
safe={
    "/api/approvals/pending","/api/models","/api/providers","/api/settings/global","/api/settings/terminal/options",
    "/api/skills","/api/sessions","/api/sessions/subsession-index","/api/mcp-servers","/api/microapps","/api/projects",
    "/api/plugins/installed","/api/workflows/pool","/api/usage/stats","/api/subagents","/api/settings/ai-rules",
    "/api/health","/api/workflows/templates","/api/hooks","/api/exec-policy","/api/exec-policy/tools",
    "/api/permission-profiles","/api/scheduled-tasks","/api/memories","/api/memories/counts",
    "/api/symbol-index/workspaces",
}

@contextmanager
def serve(source):
    with tempfile.TemporaryDirectory(prefix="chatcoder-front-rust-") as scratch:
        root=Path(scratch).resolve()
        target=root/source.name
        shutil.copyfile(source,target)
        db=root/"isolated.db"
        env=helpers["COMMON"]["isolated_env"](root)
        env.update(CHATCODER_SQLITE=str(db),SERVER_PORT="0")
        proc=subprocess.Popen([str(target),"--init-empty"],env=env,cwd=root,stdin=subprocess.DEVNULL,
                              creationflags=helpers["CREATE"],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        try:
            origin=helpers["connect"](proc,db)
            assert re.fullmatch(r"http://127\.0\.0\.1:\d+",origin)
            yield origin
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


@contextmanager
def packaged(dist,backend):
    # Chromium 将 route.fulfill 顶层页面标记为未知地址空间，随后拒绝本地 WS。
    # 使用真正的只读回环静态源和仅转发冷启动路径的测试反向代理，保留浏览器网络保护。
    import asyncio,socket,threading
    from aiohttp import ClientSession,WSMsgType,web
    loop=asyncio.new_event_loop()
    async def fetch(req):
        if req.method!="GET":
            raise web.HTTPMethodNotAllowed(req.method,["GET"])
        if req.path in safe:
            async with ClientSession() as client:
                async with client.get(backend+req.raw_path,allow_redirects=False) as response:
                    return web.Response(body=await response.read(),status=response.status,content_type="application/json")
        if req.path=="/ws/global":
            async with ClientSession() as client:
                async with client.ws_connect("ws"+backend[4:]+req.path) as upstream:
                    downstream=web.WebSocketResponse()
                    await downstream.prepare(req)
                    async def relay(src,dst):
                        async for message in src:
                            if message.type!=WSMsgType.TEXT:
                                break
                            await dst.send_str(message.data)
                    routes={asyncio.create_task(relay(src,dst)) for src,dst in ((upstream,downstream),(downstream,upstream))}
                    try:
                        await asyncio.wait(routes,return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        for task in routes:
                            task.cancel()
                        await asyncio.gather(*routes,return_exceptions=True)
                        await downstream.close()
                    return downstream
        file=(dist/req.path.lstrip("/")).resolve()
        if not file.is_relative_to(dist) or not file.is_file():
            raise web.HTTPNotFound()
        page=web.FileResponse(file)
        if file==dist/"index.html":
            page.headers["Content-Security-Policy"]="connect-src 'self' ws://127.0.0.1:"+str(port)+"/ws/global"
        if file.suffix in (".js",".mjs"):
            page.content_type="text/javascript"
        return page
    app=web.Application()
    app.router.add_get("/{path:.*}",fetch)
    service=web.AppRunner(app,access_log=None,shutdown_timeout=2)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
        async def start():
            await service.setup()
            await web.SockSite(service,sock).start()
        loop.run_until_complete(start())
        thread=threading.Thread(target=loop.run_forever,daemon=True)
        thread.start()
        try:
            yield "http://127.0.0.1:"+str(port)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            thread.join()
            loop.run_until_complete(service.cleanup())
            loop.run_until_complete(loop.shutdown_default_executor())
            loop.close()


def run(dist,out,source):
    out.mkdir(exist_ok=True,parents=True)
    assert not (dist/"performance.html").exists()
    rows=[]
    with serve(source) as backend,packaged(dist,backend) as origin,sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for legacy in (False,True):
            pages,reads,blocked,errors,sockets=[],[],[],[],[]
            page=browser.new_page(viewport={"width":1380,"height":880},service_workers="block")
            def route(req):
                url=urlsplit(req.request.url)
                if url.scheme+"://"+url.netloc!=origin:
                    blocked.append("outside")
                    return req.abort()
                if url.path.startswith("/api/"):
                    if req.request.method=="GET" and url.path in safe:
                        return req.continue_()
                    blocked.append(req.request.method+" "+url.path)
                    return req.abort()
                file=(dist/unquote(url.path.lstrip("/"))).resolve()
                if not file.is_relative_to(dist) or not file.is_file():
                    return req.abort()
                return req.continue_()
            def receive(res):
                name=urlsplit(res.url).path
                if name.startswith("/api/"):
                    reads.append([name,res.status])
            def snap(name):
                page.wait_for_timeout(380)
                result=page.evaluate("""()=>({
                  qa:!!(window.QA||window.issueFrame),
                  overflow:document.documentElement.scrollWidth-innerWidth,
                  alerts:[...document.querySelectorAll('[role=alert]')].filter(e=>e.getBoundingClientRect().width).length
                })""")
                pages.append({"name":name,**result})
                assert not result["qa"] and result["overflow"]<=1 and not result["alerts"],result
            page.route(re.compile(r"^https?://"),route)
            cdp=page.context.new_cdp_session(page)
            cdp.send("Network.enable")
            cdp.on("Network.webSocketCreated",lambda e:sockets.append("global" if e["url"]=="ws"+origin[4:]+"/ws/global" else "unexpected"))
            cdp.on("Network.webSocketHandshakeResponseReceived",lambda e:sockets.append(e["response"]["status"]))
            cdp.on("Network.webSocketClosed",lambda e:sockets.append("closed"))
            page.on("pageerror",lambda exc:errors.append(str(exc)[:180]))
            page.on("response",receive)
            page.set_default_timeout(11000)
            try:
                page.goto(origin+"/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
                page.locator(".es-composer .composer-input").first.wait_for()
                assert page.locator('[data-prompt-renderer="vue"]').count()==int(not legacy)
                snap("first")
                page.set_viewport_size({"width":640,"height":710})
                snap("narrow")
                page.set_viewport_size({"width":1380,"height":880})
                if legacy:
                    page.evaluate("""()=>window.dispatchEvent(new CustomEvent("chatcoder:open-settings-tab",{detail:{tab:"models"}}))""")
                    page.locator(".models-page").wait_for()
                    snap("models")
                else:
                    page.get_by_role("button",name="连接模型",exact=True).click()
                    page.locator(".wb-models").wait_for()
                    snap("models")
                    for tab,selector in [("general",".wb-general"),("appearance",".wb-appearance")]:
                        page.locator('.wb-settings [data-page="'+tab+'"]').click()
                        page.locator(selector).wait_for()
                        snap(tab)
                page.screenshot(path=out/("cold-legacy.png" if legacy else "cold.png"))
            finally:
                record={"legacy":legacy,"checks":pages,"reads":reads,"blocked":blocked,"errors":errors,"sockets":sockets}
                rows.append(record)
                report={"backendHash":hashlib.sha256(source.read_bytes()).hexdigest(),"runs":rows}
                (out/"cold.json").write_text(json.dumps(report,indent=2),encoding="utf8")
                print(record,flush=True)
                cdp.detach()
                page.close()
            assert not errors and not blocked
            assert all(code==200 for _,code in reads),reads
            assert {"/api/providers","/api/projects","/api/models","/api/sessions"}<={name for name,_ in reads}
            assert sockets[:]==["global",101],sockets
        browser.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("exe",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.exe.resolve(strict=True))
