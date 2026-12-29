"""消息卡离线工作台。模拟本地 API 与合成卡片，不提交审批/回复、不还原、不读取真实记录。"""
from argparse import ArgumentParser
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs,unquote,urlsplit
import re,runpy
from playwright.sync_api import sync_playwright,expect

sessions=runpy.run_path(str(Path(__file__).parents[1]/"sessions.browser.py"))
stamp=sessions["stamp"]
def btn(root,label):
    return root.get_by_role("button",name=label,exact=True)

def turn(value=1):
    return dict(id=30000+value,session_id=30,status="completed",
                started_at=stamp,completed_at="2026-11-01T05:00:10Z")

def msg(number,kind,text,who="agent",value=1,**extra):
    return dict(id=300000+number,session_id=30,thread_id=None,turn_id=30000+value,sender_type=who,
                sender_id=1,msg_type=kind,content={"text":text,**extra},token_usage=0,created_at=stamp)

@contextmanager
def cards(messages,extra=None,turns=None):
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    dist,out=args.dist.resolve(),args.out.resolve()
    out.mkdir(exist_ok=True,parents=True)
    issues,blocked,reads=[],[],[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            blocked.append((req.method,u.hostname,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            reads.append(u.path)
            if extra:
                row=extra(u.path,parse_qs(u.query))
                if row is not None:return r.fulfill(json=row)
            if u.path=="/api/sessions":
                return r.fulfill(json=[] if "archived_only=true" in u.query else [sessions["sessions"][-1]])
            if u.path=="/api/turns/sessions/30":return r.fulfill(json=turns or [turn()])
            if u.path=="/api/turns/sessions/30/messages/page":
                return r.fulfill(json=dict(items=messages,context=[],has_before=False,has_after=False,
                    before_id=messages[0]["id"],after_id=messages[-1]["id"],revision=1,boundary_turn_ids=[]))
            if u.path=="/api/turns/sessions/30/messages":return r.fulfill(json=messages)
            if u.path=="/api/turns/sessions/30/outline":return r.fulfill(json={"items":[],"revision":1})
            return r.fulfill(json=sessions["fixture"](u.path))
        asset=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_relative_to(dist) and asset.is_file() else r.abort()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1360,"height":900},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:issues.append(str(e)[:200]))
        page.on("console",lambda e:issues.append(e.text[:200]) if e.type=="error" else None)
        page.emulate_media(reduced_motion="reduce")
        page.set_default_timeout(9000)
        try:
            page.goto("http://local.ui/index.html",timeout=90000)
            page.locator(".sb-session-title").first.click()
            yield SimpleNamespace(page=page,out=out,reads=reads)
            assert not issues and not blocked,(issues,blocked)
        except Exception:
            print("issues",issues[:5],"blocked",blocked[:5],"reads",reads[-8:],flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()
