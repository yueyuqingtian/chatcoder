"""工作台弹窗夹具。所有 UI 在一次性无外网浏览器中运行，只有内存合成数据。"""
from argparse import ArgumentParser
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs,unquote,urlsplit
import re,runpy
from playwright.sync_api import sync_playwright,expect

source=runpy.run_path(str(Path(__file__).parents[1]/"workbench.browser.py"))
project=dict(id=1,name="新月工作区",path="D:/sample/site",archived=False,rules_docs=None,pinned=False)
def button(panel,label):
    return panel.get_by_role("button",name=label,exact=True)
def check(panel):
    assert panel.evaluate("e=>e.scrollWidth<=e.clientWidth+1")

@contextmanager
def workspace(projects=False):
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    dist,out=args.dist.resolve(),args.out.resolve()
    out.mkdir(exist_ok=True,parents=True)
    blocked,errors=[],[]
    state=SimpleNamespace(projects=projects,out=out)
    def route(r):
        req=r.request
        path=urlsplit(req.url)
        if path.hostname!="local.ui" or req.method!="GET":
            blocked.append((req.method,path.hostname,path.path))
            return r.abort()
        if path.path.startswith("/api/"):
            if path.path=="/api/projects":
                return r.fulfill(json=[project] if state.projects else [])
            return r.fulfill(json=source["api"](path.path,False))
        item=(dist/unquote(path.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():return r.fulfill(path=item)
        return r.abort()
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        page=state.page=b.new_page(viewport={"width":1380,"height":900},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        page.set_default_timeout(6500)
        page.emulate_media(reduced_motion="reduce")
        try:
            page.goto("http://local.ui/index.html",timeout=90000)
            yield state
            assert not errors and not blocked,(errors,blocked)
        except Exception:
            print("errors",errors,"blocked",blocked,flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            b.close()
