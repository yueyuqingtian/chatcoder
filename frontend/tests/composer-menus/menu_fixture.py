"""Composer 菜单回归：真实 index.html，纯内存概要条目，无 IPC、写入、模型或命令执行。"""
from argparse import ArgumentParser
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs,unquote,urlsplit
import re,runpy
from playwright.sync_api import sync_playwright,expect

api=runpy.run_path(str(Path(__file__).parents[1]/"workbench.browser.py"))["api"]

def btn(container,label):
    return container.get_by_role("button",name=label,exact=True)

def skill(i):
    return dict(name=f"qa-note-{i:04}",display_name=f"文档整理 {i:04}",id=i+1,
        is_active=True,auto_load=True,description="演示样例，不会执行。",source="custom")

def session(i,archived=False,title=""):
    return dict(id=70+i,title=title or f"示例会话 {i}",project_id=1,project_name="青屿工作区",
                status="archived" if archived and i==1 else "active",
                side_parent_id=4 if i==2 else None,side_kind="side" if i==2 else None,
                parent_title="初稿整理" if i==2 else None,last_activity_at="2026-10-24 14:00:00")

@contextmanager
def open_shell(extra=None):
    arg=ArgumentParser()
    arg.add_argument("dist",type=Path)
    arg.add_argument("out",type=Path)
    cfg=arg.parse_args()
    dist,out=cfg.dist.resolve(),cfg.out.resolve()
    out.mkdir(parents=True,exist_ok=True)
    problems,blocked,reads,pending=[],[],[],[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            blocked.append((req.method,u.hostname,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            query={key:v[0] for key,v in parse_qs(u.query).items()}
            reads.append((u.path,query))
            if extra:
                data=extra(u.path,query)
                if data is not None:return r.fulfill(json=data)
            if u.path in ("/api/skills","/api/mcp-servers"):
                if query.get("summary")!="true":
                    blocked.append(("expected summary",u.path))
                    return r.abort()
                if u.path=="/api/skills":
                    return r.fulfill(json=[skill(i) for i in range(1200)])
                return r.fulfill(json=[dict(name="local-test",id=1,display_name="演示连接",is_active=True),
                                       dict(name="inactive",id=2,is_active=False)])
            if u.path=="/api/sessions/mention-candidates":
                if query.get("query")=="older":
                    pending.append(r)
                    return
                if query.get("query")=="newer":return r.fulfill(json=dict(items=[session(1,title="刚选中的会话")],next_cursor=None))
                first=20 if query.get("cursor") else 0
                return r.fulfill(json=dict(items=[session(i,query.get("include_archived")=="true") for i in range(first,first+20)],
                    next_cursor="more" if first==0 else None))
            if u.path=="/api/projects/1/tree":
                return r.fulfill(json={"children":[{"type":"file","path":f"demo/note-{i}.md"} for i in range(81)]})
            if u.path=="/api/projects/1/files/search":
                term=query.get("q","")
                return r.fulfill(json=[f"project/{term}-{i}.md" for i in range(int(query.get("limit",20)))])
            if u.path=="/api/microapps":return r.fulfill(json={"apps":[]})
            return r.fulfill(json=api(u.path,True))
        asset=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_relative_to(dist) and asset.is_file() else r.abort()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1360,"height":860},service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda err:problems.append(str(err)[:160]))
        page.on("console",lambda m:problems.append(m.text[:160]) if m.type=="error" else None)
        page.set_default_timeout(10000)
        page.emulate_media(reduced_motion="reduce")
        try:
            page.goto("http://local.ui/index.html",timeout=90000)
            composer=page.locator(".es-composer").first
            prompt=composer.locator("textarea").first
            expect(prompt).to_be_visible()
            yield SimpleNamespace(page=page,prompt=prompt,composer=composer,reads=reads,pending=pending,out=out)
            assert not problems and not blocked,(problems,blocked)
        except Exception:
            print("problems",problems[:4],"blocked",blocked[:4],"reads",reads[-5:],flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()
