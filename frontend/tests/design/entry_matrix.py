"""同一普通产物的默认入口与 ?legacy=1 对照。只用内存项目，不调用桌面 IPC。"""
from argparse import ArgumentParser
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote,parse_qs,urlsplit
import json,re,runpy,traceback
from hashlib import sha256
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
tests=HERE.parent
session=runpy.run_path(str(tests/"sessions.browser.py"))
catalog=runpy.run_path(str(tests/"market"/"market.browser.py"))["result"]
project=dict(id=1,name="青屿工作区",path="D:/sample/site",archived=False,rules_docs=None,pinned=False)
proposal="D:/sample/北岸文档"

def button(root,text):
    return root.get_by_role("button",name=text,exact=True)

def rect(control):
    return control.evaluate("""el=>{
      const r=el.getBoundingClientRect(),cx=r.x+r.width/2,cy=r.y+r.height/2;
      const target=document.elementFromPoint(cx,cy);
      const cut=r.left<-.5||r.top<-.5||r.right>innerWidth+.5||r.bottom>innerHeight+.5;
      const blocked=!!el.closest("[inert],[hidden]")||!el.contains(target);
      return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),cut,blocked,
        obstruction:blocked?(target?.className||target?.tagName||null):null};
    }""")

def path_actions(c):
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        method,path=req.method,u.path
        if u.hostname!="local.ui":
            c.blocked.append([method,"outside"])
            return r.abort()
        if not path.startswith("/api/"):
            item=(c.dist/unquote(path.lstrip("/"))).resolve()
            if method=="GET" and item.is_relative_to(c.dist) and item.is_file():
                return r.fulfill(path=item)
            c.blocked.append([method,"unexpected-asset",path])
            return r.abort()
        args={key:v[-1] for key,v in parse_qs(u.query).items()}
        c.requests.append((method,path,args))
        if c.api:
            ans=c.api(c,method,path,args,req)
            if ans is not None:return r.fulfill(json=ans)
        if method=="POST" and path=="/api/utils/pick-directory":return r.fulfill(json={"path":proposal})
        if method!="GET":
            c.blocked.append([method,path])
            return r.abort()
        if path=="/api/projects":
            return r.fulfill(json=[v for v in c.projects if args.get("include_archived") or not v["archived"]])
        if path=="/api/market/browse":return r.fulfill(json=catalog(args))
        if path=="/api/microapps":return r.fulfill(json={"apps":[],"items":[],"total":0})
        if path=="/api/skills":
            return r.fulfill(json=[dict(id=11,name="review",display_name="文档复核",is_active=True,
              source="custom",auto_load=False,description="仅供界面验证",meta=None)])
        if path=="/api/mcp-servers":
            return r.fulfill(json=[dict(id=21,name="demo",display_name="连接样本",transport="http",is_active=False,
              source="custom",description="合成目录",meta=None)])
        if path=="/api/utils/browse-dirs":return r.fulfill(json=dict(path="",parent=None,places=[],crumbs=[],entries=[],truncated=False))
        if path.endswith("/repo-candidates"):
            return r.fulfill(json=[dict(path=project["path"],name="青屿工作区",branch="main",is_root=True,
                                        has_commits=True,dirty=False)])
        return r.fulfill(json=session["fixture"](path))
    return route

def shot(c,label):
    c.page.screenshot(path=str(c.out/(label+".png")))

def settle(p,ms=320):
    p.wait_for_timeout(ms)

def resize(p,w,h):
    p.set_viewport_size({"width":w,"height":h})
    settle(p,450)

def sidebar(p):
    pane=p.locator(".app-pane-left").first
    if not pane.evaluate("e=>!!e.getClientRects().length && e.clientWidth>1 && !e.closest('[inert]')"):
        p.keyboard.press("Control+b")
        settle(p,450)
    expect(p.locator(".sb-nav-item").first).to_be_in_viewport()

def market(c):
    p=c.page
    sidebar(p)
    p.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
    expect(p.locator(".market-panel .mkt-card").first).to_be_visible(timeout=16000)
    settle(p,450)

@contextmanager
def visit(browser,dist,out,legacy=False,api=None,qa=False,before=False):
    assert (dist/"index.html").is_file() and (dist/"performance.html").exists()==qa
    out.mkdir(parents=True,exist_ok=False)
    p=browser.new_page(viewport={"width":1360,"height":850},service_workers="block",locale="zh-CN")
    c=SimpleNamespace(page=p,dist=dist,out=out,legacy=legacy,qa=qa,before=before,projects=[project.copy()],api=api,
                      requests=[],errors=[],blocked=[],result={})
    p.route(re.compile(r"^https?://"),path_actions(c))
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:c.errors.append(str(e)[:150]))
    p.on("console",lambda m:c.errors.append(m.text[:180]) if m.type=="error" else None)
    p.set_default_timeout(5000)
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
        p.locator(".app-shell" if legacy else ".wb-shell").first.wait_for(timeout=20000)
        assert p.locator(".wb-shell").count()==int(not legacy)
        expect(p.locator(".sb-nav-item").first).to_be_visible(timeout=12000)
        settle(p,430)
        yield c
        assert not c.errors and not c.blocked,(c.errors,c.blocked)
    except Exception:
        shot(c,"failure")
        print("failure",out.name,c.errors,c.blocked,c.requests[-4:],flush=True)
        raise
    finally:
        (out/"readings.json").write_text(json.dumps(c.result,ensure_ascii=False,indent=2),encoding="utf8")
        p.close()

def run(scenarios):
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--topic",nargs="+",choices=list(scenarios))
    parser.add_argument("--qa",action="store_true")
    parser.add_argument("--before",action="store_true",help="仅测历史症状，不算修正通过")
    parser.add_argument("--shell",choices=["new","legacy","both"],default="both")
    args=parser.parse_args()
    dist=args.dist.resolve(strict=True)
    out=args.out.resolve()
    if out.exists() or out.is_relative_to(dist) or not __debug__:parser.error("采用空路径且保留断言")
    out.mkdir(parents=True)
    summary={}
    index=sha256((dist/"index.html").read_bytes()).hexdigest()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for name in args.topic or scenarios:
            step,stub=scenarios[name]
            for shell in ["new","legacy"] if args.shell=="both" else [args.shell]:
                key=shell+"-"+name
                try:
                    with visit(browser,dist,out/key,shell=="legacy",stub,args.qa,args.before) as c:step(c)
                    summary[key]=dict(passed=not args.before,observed=args.before,qa=args.qa,index=index,
                                      requests=len(c.requests),readings=c.result)
                except Exception as exc:
                    traceback.print_exc()
                    summary[key]=dict(passed=False,reason=str(exc)[:400])
                print(key,"OBSERVED" if summary[key].get("observed") else "PASS" if summary[key]["passed"] else "FAIL",flush=True)
                (out/"matrix.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()
    assert sha256((dist/"index.html").read_bytes()).hexdigest()==index
    if not all(v["passed"] or v.get("observed") for v in summary.values()):raise SystemExit(1)
