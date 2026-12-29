"""已归档：2,001项搜索、分页、直接恢复并打开及批量管理跳转；离线模拟，不接触本地真实会话。"""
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
    sessions=[dict(id=i,project_id=1,title="归档测试"+str(i)+("很长的标题"*11 if i==20 else ""),status="archived",
        model_id=None,updated_at="2026-12-16T12:00:00Z") for i in range(1,2001)]
    N["REG"]["CATALOG"]["/api/sessions"]=[]
    projects=[dict(id=1,name="主项目",path="D:/synthetic",archived=False),
              dict(id=2,name="旧项目",path="D:/synthetic/unique-old-directory",archived=True)]
    N["REG"]["CATALOG"]["/api/projects"]=projects[:1]
    headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
             "access-control-allow-methods":"GET,PATCH,OPTIONS"}
    shelf=p.locator(".desk-page[data-page=archive]")
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="127.0.0.1:19991" or u.path not in ["/api/sessions","/api/sessions/2000","/api/projects"]:return r.fallback()
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if method=="GET":
            db=projects if u.path=="/api/projects" else sessions
            if "include_archived=true" not in u.query:db=[i for i in db if not i.get("archived") and i.get("status")!="archived"]
            return r.fulfill(json=db,headers=headers)
        if method=="PATCH" and u.path=="/api/sessions/2000" and r.request.post_data_json=={"status":"active"}:
            row["writes"].append([u.path,"active"])
            sessions[-1]["status"]="active"
            return r.fulfill(json=sessions[-1],headers=headers)
        row["blocked"].append([method,u.path])
        r.abort()
    def snap(key):
        p.wait_for_timeout(180)
        sample=shelf.evaluate("""s=>[s,...s.querySelectorAll('section,article,.desk-tools,.n-input')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])""")
        row["layout"][key]=sample
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        assert not sample,sample
    def open_archive():
        p.set_viewport_size(dict(width=1390,height=870))
        p.locator(".sb-archived-toggle").click()
        p.set_viewport_size(dict(width=width,height=720))
        expect(shelf.locator("article")).to_have_count(40)
    try:
        I["init"](p,a,row)
        p.route(re.compile("^https?://"),route)
        p.keyboard.press("Escape")
        open_archive()
        f=shelf.get_by_role("textbox",name="搜索已归档")
        expect(shelf).to_contain_text("2001 项")
        snap("start")
        btn(shelf,"下一页").press("Enter")
        expect(shelf.locator("article").first).to_have_attribute("aria-label","归档测试40")
        expect(shelf).to_contain_text("2 / 51")
        f.fill("UNIQUE-old-directory")
        expect(shelf.locator("article")).to_have_count(1)
        expect(shelf.locator("article")).to_contain_text("旧项目")
        expect(btn(shelf,"恢复并打开")).to_have_count(0)
        snap("path")
        f.fill("#2000")
        expect(shelf.locator("article")).to_have_count(1)
        expect(shelf.locator("article")).to_contain_text("归档测试2000")
        snap("direct")
        btn(shelf,"恢复并打开").press("Enter")
        expect(p.locator(".native-chat")).to_be_visible()
        p.set_viewport_size(dict(width=1390,height=870))
        expect(p.locator('.desk-task.is-current[data-session-id="2000"]')).to_be_visible()
        open_archive()
        expect(shelf).to_contain_text("2000 项")
        btn(shelf,"批量管理").press("Enter")
        expect(p.locator(".wb-archive")).to_have_count(1)
        expect(btn(p.locator(".wb-archive"),"批量删除")).to_be_disabled()
        assert row["writes"]==[["/api/sessions/2000","active"]]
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
    cli.add_argument("--widths",type=int,nargs="+",default=[320])
    cli.add_argument("--timeout",type=int,default=5000)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def source():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=source(),dark=a.dark,passed=False,rows={})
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

