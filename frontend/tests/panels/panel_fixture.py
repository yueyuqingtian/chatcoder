"""右栏测试共用夹具：所有 API 都是本地内存；无真实 shell、文件、侧会话、网络或 IPC。"""
from argparse import ArgumentParser
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote, urlsplit, parse_qs
from types import SimpleNamespace
import re
import runpy
from playwright.sync_api import sync_playwright

base=runpy.run_path(str(Path(__file__).parents[1]/"sessions.browser.py"))
root="D:/sample/site"

def button(container,name):
    return container.get_by_role("button",name=name,exact=True)

def status():
    return {"root":root,"branch":"main","state":"normal","ahead":0,"behind":0,
            "staged":[],"unstaged":[],"conflicts":[],"untracked":[],"clean":True,
            "detached":False,"upstream":None,"oid":None,"repos":[]}

def defaults(path):
    if path in ("/api/git/status-all","/api/git/status"):
        return status()
    if path=="/api/git/branches":
        return {"local":[],"remote":[]}
    if path in ("/api/browser/bookmarks","/api/browser/history"):
        return {"items":[],"folders":[],"total":0}
    if path=="/api/git/log":
        return []
    if path in ("/api/preview/children","/api/projects/1/tree"):
        return {"path":root,"children":[{"name":"sample.md","path":root+"/sample.md","type":"file"}]}
    if path.endswith("/permissions"):
        return {"permissions":[]}
    if path.endswith("/breakpoints"):
        return {"breakpoints":[]}
    return base["fixture"](path)

@contextmanager
def open_panel(key, api, *,width=1560,height=920,legacy=False,ordinary=False):
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    dist,out=args.dist.resolve(),args.out
    out.mkdir(exist_ok=True,parents=True)
    # plan-20261216-qa-onboarding：显式验证普通入口，不把 performance 夹具结果计作正式包。
    if ordinary:
        assert (dist/"index.html").is_file() and not (dist/"performance.html").exists(), "需要普通前端包"
        entry = "index.html" + ("?legacy=1" if legacy else "")
    else:
        assert (dist/"performance.html").is_file(), "需要 QA 包；测试普通包时显式传 ordinary=True"
        entry = "performance.html?panels=1" + ("&legacy=1" if legacy else "")
    errors,unexpected,requests=[],[],[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        path,method=u.path,req.method
        if u.hostname!="local.ui":
            unexpected.append(u.hostname)
            return r.abort()
        if not path.startswith("/api/"):
            item=(dist/unquote(path.lstrip("/"))).resolve()
            return r.fulfill(path=item) if method=="GET" and item.is_relative_to(dist) and item.is_file() else r.abort()
        # plan-fix21-1 合并读取未登记时，逐个走夹具中的同一套只读路由。
        if method=="POST" and path=="/api/batch":
            parts = r.request.post_data_json["requests"]
            return r.fulfill(json=dict(results=[
                dict(id=part["id"], ok=False, status=404, error=dict(code="route_unavailable"))
                for part in parts
            ]))
        args={k:v[-1] for k,v in parse_qs(u.query).items()}
        requests.append((method,path,args))
        value=api(method,path,args,req)
        if value is not None:
            return r.fulfill(json=value)
        if method!="GET":
            unexpected.append((method,path))
            return r.abort()
        return r.fulfill(json=defaults(path))
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":width,"height":height},service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        page.on("console",lambda m:errors.append(m.text[:180]) if m.type=="error" else None)
        page.set_default_timeout(10000)
        panel=page.locator(".app-pane-right:not(.collapsed)")
        def show(key):
            panel.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
            page.locator('.rp-menu-add [data-panel-key="'+key+'"]').click()
        try:
            page.goto("https://local.ui/"+entry,timeout=90000)
            # 新、旧壳的选择由 legacy 参数决定，不由是否包含 QA 入口决定。
            page.locator(".app-shell:not(.wb-shell)" if legacy else ".wb-shell").wait_for()
            page.locator(".sb-session-title").first.click()
            page.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
            toggle=page.locator(".wc-slot-panel button").first
            if toggle.get_attribute("aria-expanded")!="true":
                toggle.click()
            show(key)
            yield SimpleNamespace(page=page,panel=panel,out=out,show=show,requests=requests)
            assert not errors and not unexpected,(errors,unexpected)
        except Exception:
            print("errors:",errors[:3],"blocked:",unexpected[:4],"recent:",requests[-5:],flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()
