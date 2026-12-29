"""验证会话归档的回退、拒绝、延迟与恢复；离线模拟，不接触本地真实会话。"""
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
    sessions=[dict(id=i,project_id=1,title=f"归档测试{i}",status="active",model_id=None,has_running=i==3,
                updated_at="2026-12-16T12:00:00Z") for i in (1,2,3)]
    N["REG"]["CATALOG"]["/api/sessions"]=sessions
    N["REG"]["CATALOG"]["/api/projects"]=[dict(id=1,name="测试项目",path="D:/synthetic",archived=False)]
    headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
             "access-control-allow-methods":"GET,PATCH,OPTIONS"}
    result="invalid"
    pending=[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="127.0.0.1:19991" or u.path not in ["/api/sessions","/api/sessions/2"]:return r.fallback()
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if method=="GET":return r.fulfill(json=sessions,headers=headers)
        if method=="PATCH":
            data=r.request.post_data_json
            row["writes"].append([u.path,data])
            if u.path=="/api/sessions/2" and data=={"status":"archived"}:
                if result=="invalid":return r.fulfill(json=dict(sessions[1],status="archived",id=912),headers=headers)
                if result=="late":pending.append(r);return
                sessions[1].update(data)
                return r.fulfill(json=sessions[1],headers=headers)
            if u.path=="/api/sessions/2" and data=={"status":"active"}:
                sessions[1].update(data)
                return r.fulfill(json=sessions[1],headers=headers)
        row["blocked"].append([method,u.path])
        r.abort()
    def snap(k):
        p.wait_for_timeout(160)
        p.screenshot(path=str(a.out/f"{width}-{k}.png"))
        row["layout"][k]=p.locator(".desk-task.is-current").evaluate_all("els=>els.map(el=>el.dataset.sessionId)")
    def item(n):return p.locator(f'.desk-task[data-session-id="{n}"]')
    def select(n):
        item(n).locator(".desk-open").click()
        expect(item(n).locator(".desk-open")).to_have_attribute("aria-current","page")
    def archive(confirmed=True):
        item(2).locator(".desk-more").press("Enter")
        p.once("dialog",lambda d:d.accept() if confirmed else d.dismiss())
        p.locator(".n-dropdown-menu").get_by_text("归档",exact=True).click()
    try:
        I["init"](p,a,row)
        p.route(re.compile("^https?://"),route)
        p.keyboard.press("Escape")
        select(1)
        select(2)
        item(3).locator(".desk-more").click()
        menu=p.locator(".n-dropdown-menu")
        expect(menu).to_contain_text("归档" if a.before else "归档（请先停止）")
        if not a.before:expect(menu.locator(".n-dropdown-option-body--disabled")).to_contain_text("归档")
        snap("running")
        item(2).locator(".desk-open").click()
        expect(menu).to_have_count(0)
        archive(False)
        assert not row["writes"]
        archive()
        p.wait_for_timeout(280)
        assert len(row["writes"])==1,row["writes"]
        snap("invalid")
        if a.before:
            expect(item(2).locator(".desk-open")).not_to_have_attribute("aria-current","page")
            select(2)
        else:
            expect(item(2).locator(".desk-open")).to_have_attribute("aria-current","page")
            expect(p.locator(".native-toast")).to_contain_text("未能更新")
        result="active"
        archive()
        expect(item(2)).to_have_count(0)
        if not a.before:expect(item(1).locator(".desk-open")).to_have_attribute("aria-current","page")
        snap("archived")
        p.locator(".sb-archived-toggle").click()
        page=p.locator(".desk-page[data-page=archive]")
        expect(page).to_contain_text("归档测试2")
        expect(page.locator("article")).to_have_count(1)
        p.set_viewport_size(dict(width=width,height=710))
        page.get_by_role("textbox",name="搜索已归档").fill("测试2")
        snap("search")
        btn(page,"恢复").press("Enter")
        expect(page.locator("article")).to_have_count(0)
        btn(page,"返回工作区").click()
        p.set_viewport_size(dict(width=1390,height=870))
        select(2)
        result="late"
        archive()
        for i in range(20):
            if pending:break
            p.wait_for_timeout(45)
        assert len(pending)==1
        select(1)
        sessions[1]["status"]="archived"
        pending.pop().fulfill(json=sessions[1],headers=headers)
        expect(item(2)).to_have_count(0)
        expect(item(1).locator(".desk-open")).to_have_attribute("aria-current","page")
        snap("late")
        assert row["writes"]==[["/api/sessions/2",{"status":x}] for x in ["archived","archived","active","archived"]]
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

