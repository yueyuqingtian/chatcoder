"""Ctrl+K 预览跟随会话工作树，出错和迟到时不回落项目根目录；离线模拟，不接触本地真实会话。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright
import json,re,runpy
HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]

def case(browser,a,width,row):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    path="src/文档 #1/a.ts"
    root="项目根的文本（不是会话版本）"
    scoped="工作树文本"
    req=[]
    pending=[]
    mode="current"
    headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
             "access-control-allow-methods":"GET,OPTIONS"}
    N["REG"]["CATALOG"]["/api/sessions"]=[dict(id=1,project_id=1,title="本地分支",status="active",model_id=None,
          worktree_path="D:/synthetic/view-1",updated_at="2026-12-16T12:00:00Z")]
    N["REG"]["CATALOG"]["/api/projects"]=[dict(id=1,name="主项目",path="D:/synthetic/main",archived=False)]
    def route(r):
        u=urlsplit(r.request.url)
        k=u.path[4:] if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/") else ""
        if k not in ["/projects/1/files/search","/projects/1/read-file","/preview/text"]:return r.fallback()
        if r.request.method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if r.request.method!="GET":return r.fallback()
        from urllib.parse import parse_qs
        q=parse_qs(u.query)
        if k.endswith("/files/search"):
            req.append(["search",q.get("session_id")])
            return r.fulfill(json=[path],headers=headers)
        if k.endswith("/read-file") and q==dict(path=[path]):
            req.append(["root"])
            return r.fulfill(json=dict(content=root,path=path,size=10,truncated=False),headers=headers)
        if k=="/preview/text" and q==dict(source=["project"],session_id=["1"],project_id=["1"],path=[path]):
            req.append(["session",mode])
            if mode=="fail":return r.fulfill(json={"detail":"模拟不可读"},status=404,headers=headers)
            if mode=="slow":
                pending.append(r)
                return
            return r.fulfill(json=dict(content=scoped,path=path,size=10,kind="text",truncated=True),headers=headers)
        row["blocked"].append([k,sorted(q)])
        r.abort()
    def enter():
        p.keyboard.press("Control+k")
        field=p.locator(".cmd-center-input")
        expect(field).to_be_focused()
        field.fill("a.ts")
        expect(p.locator(".cmd-center-list [role=option]")).to_have_count(1)
        field.press("Enter")
    def leave():
        p.keyboard.press("Escape")
        expect(p.locator(".cmd-center-input")).to_be_focused()
        p.keyboard.press("Escape")
        expect(p.locator(".cmd-center-input")).to_have_count(0)
    def snap(k):
        p.wait_for_timeout(160)
        p.screenshot(path=str(a.out/f"{width}-{k}.png"))
        row["layout"][k]=p.locator(".desk-command").evaluate("e=>e.scrollWidth-e.clientWidth")
        assert row["layout"][k]<=2,row["layout"][k]
    try:
        I["init"](p,a,row)
        p.route(re.compile("^https?://"),route)
        p.keyboard.press("Escape")
        p.locator('.desk-task[data-session-id="1"] .desk-open').click()
        expect(p.locator('.desk-task.is-current[data-session-id="1"]')).to_have_count(1)
        p.set_viewport_size(dict(width=width,height=720))
        peek=p.locator(".cmd-file-peek")
        enter()
        expect(peek).to_have_text(root if a.before else scoped)
        assert req==[["search",["1"]],["root"] if a.before else ["session","current"]],req
        snap("session")
        leave()
        if not a.before:
            mode="fail"
            enter()
            expect(p.locator(".desk-command [role=alert]")).to_contain_text("暂时无法")
            assert req[-1]==["session","fail"] and ["root"] not in req
            snap("failed-read")
            leave()
            mode="slow"
            enter()
            for _ in range(20):
                if pending:break
                p.wait_for_timeout(40)
            assert pending
            leave()
            assert ["root"] not in req
        p.keyboard.press("Control+n")
        expect(p.locator(".wb-home")).to_be_visible()
        enter()
        expect(peek).to_have_text(root)
        if pending:
            pending.pop().fulfill(json=dict(content="迟到文本",path=path,size=10,kind="text",truncated=False),headers=headers)
            p.wait_for_timeout(140)
            expect(peek).to_have_text(root)
        assert req[-2:]==[["search",None],["root"]],req
        snap("project")
        leave()
        assert not row["writes"]
        row["requests"]=req
        if not a.before:
            row["expectedConsole"]=[x for x in row["errors"] if isinstance(x,str) and x.startswith("Failed to load resource: the server responded with a status of 404")]
            assert len(row["expectedConsole"])<=1
            row["errors"]=[x for x in row["errors"] if x not in row["expectedConsole"]]
    except Exception as e:
        row["errors"].append(str(e)[:580])
        p.screenshot(path=str(a.out/f"{width}-failed.png"))
    finally:p.close()
    row["passed"]=not row["errors"] and not row["blocked"]
    print(width,row["passed"],row["errors"][:1],row["blocked"][:1],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--bound",action="store_true")
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,320])
    cli.add_argument("--timeout",type=int,default=5000)
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def source():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=source(),before=a.before,dark=a.dark,passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in a.widths:
                row=report["rows"][width]=dict(passed=False,errors=[],blocked=[],writes=[],snapshots=[],layout={})
                case(b,a,width,row)
            b.close()
        assert source()==report["source"] and all(x["passed"] for x in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")

