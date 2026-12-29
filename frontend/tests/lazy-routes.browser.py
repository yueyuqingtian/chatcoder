"""真实静态路径：只阻滞本地市场 chunk。迟到回包不能抢焦点、触发网络或抹掉下一份草稿。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit,parse_qs
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

fixture=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
market=runpy.run_path(str(Path(__file__).with_name("market")/"market.browser.py"))["result"]

def run(browser,dist,out):
    delayed,seen,queries,errors,blocked=[],[],[],[],[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            blocked.append((r.request.method,u.hostname,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            if u.path=="/api/market/browse":
                q={k:v[-1] for k,v in parse_qs(u.query).items()}
                queries.append(q)
                return r.fulfill(json=market(q))
            return r.fulfill(json=fixture(u.path,True))
        path=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not path.is_relative_to(dist) or not path.is_file():return r.abort()
        if path.suffix==".js":
            seen.append(path.name)
            if re.fullmatch(r"MarketPort-.*\.js",path.name):
                delayed.append((r,path))
                return
        return r.fulfill(path=path)
    page=browser.new_page(viewport={"width":1440,"height":900},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:100]))
    page.set_default_timeout(8000)
    try:
        page.goto("https://local.ui/index.html",timeout=60000)
        composer=page.locator(".es-composer textarea").first
        expect(composer).to_be_visible()
        before=list(seen)
        assert not [s for s in before if re.match(
            r"^(Workspace|MarketPanel|MarketPort|Workflow|TaskSummary|BrowserPanel|Diagnostics|Side|Subagent|MicroAppPanel)-",s
        )],before
        primary=page.locator(".wb-primary")
        skills=primary.locator('[data-nav="skills"]')
        skills.click()
        for _ in range(100):
            if delayed:break
            page.wait_for_timeout(25)
        assert delayed,seen
        expect(page.get_by_text("正在加载拓展…",exact=True)).to_be_visible()
        primary.locator('[data-nav="chat"]').click()
        expect(composer).to_be_visible()
        composer.fill("未发送的另一份草稿")
        composer.press("Home")
        composer.press("Shift+ArrowRight")
        selection=lambda:composer.evaluate("e=>[e.selectionStart,e.selectionEnd]")
        assert selection()==[0,1]
        r,path=delayed[0]
        r.fulfill(path=path)
        page.wait_for_timeout(530)
        expect(composer).to_be_focused()
        expect(composer).to_have_value("未发送的另一份草稿")
        assert selection()==[0,1] and not queries,queries
        assert not page.locator(".market-panel").count()
        skills.click()
        expect(page.locator(".wb-market-grid .mkt-card")).to_have_count(40)
        assert len(queries)==1 and len(delayed)==1 and not errors and not blocked,(queries,errors,blocked)
        data=dict(entryScripts=len(before),marketChunkReads=len(delayed),lateRequests=0,
                  explicitRequests=len(queries),rows=40,selection=[0,1],focused=True,errors=errors,blocked=blocked)
        print(data,flush=True)
        (out/"lazy-routes.json").write_text(json.dumps(data,indent=2),encoding="utf8")
    except Exception:
        print("errors",errors,"blocked",blocked,"scripts",seen[-12:],"queries",queries,flush=True)
        page.screenshot(path=str(out/"lazy-failure.png"))
        raise
    finally:
        page.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        run(b,args.dist.resolve(),args.out)
        b.close()
