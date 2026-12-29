"""DB 配置纯入口；仅合成项目、假账号、假连接。完全禁止网络或真实数据库写。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy
HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]

def case(browser,a,width,row):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    policy=dict(project_id=1,allow_read=True,allow_write=False,allow_ddl=False,require_approval=True,row_limit=200,timeout_s=15)
    connections=[dict(id=23,project_id=1,name="测试库",kind="mysql",host="db.example.invalid",port=3306,database="demo",
      username="demo",has_password=True,params={},is_active=False)]
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="127.0.0.1:19991" or not u.path.startswith("/api/db/"):return r.fallback()
        method=r.request.method
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,PUT,PATCH,DELETE,OPTIONS"}
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        def ok(value):return r.fulfill(json=value,headers=headers)
        path=u.path[8:]
        good=parse_qs(u.query).get("project_id")==["1"]
        if method=="GET" and good:
            if path=="policy":return ok(policy)
            if path=="connections":return ok(connections)
        data=r.request.post_data_json if r.request.post_data else {}
        row["writes"].append([method,path])
        if method=="PUT" and path=="policy" and good and data==dict(
            allow_read=True,allow_write=False,allow_ddl=False,require_approval=True,row_limit=149,timeout_s=15):
            policy.update(data)
            return ok(policy)
        if method=="PATCH" and path=="connections/23" and data.get("name")=="验收库" and \
          not {"password","project_id","params","is_active"}.intersection(data):
            connections[0].update(data)
            return ok(dict(ok=True))
        if method=="POST" and path=="connections/23/test":return ok(dict(ok=True))
        row["blocked"].append([method,path])
        r.abort()
    def snap(key):
        p.wait_for_timeout(210)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        row["layout"][key]=p.evaluate("""()=>[...document.querySelectorAll('.desk-db-modal,.desk-db-entry,.desk-db-grid,.desk-db-field,.desk-db-modal .desk-tools,.desk-db-modal .n-checkbox,.desk-db-modal .desk-form')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])""")
        if row["layout"][key]:row["errors"].append(["overflow",key])
    try:
        I["init"](p,a,row)
        p.route(re.compile("^https?://"),route)
        nav=p.locator('.wb-settings button[data-page="extensions"]')
        nav.press("Enter")
        expect(nav).to_have_attribute("aria-current","page")
        p.set_viewport_size(dict(width=width,height=720 if width<800 else 870))
        start=btn(p.locator('[data-entry="connector:17"]'),"配置")
        start.press("Enter")
        modal=p.locator(".desk-db-modal")
        expect(modal).to_contain_text("测试库")
        snap("policy")
        limit=modal.locator("input[aria-label='行数上限']")
        limit.fill("149")
        assert not row["writes"]
        btn(modal,"编辑").click()
        pwd=modal.locator("input[aria-label='密码']")
        expect(pwd).to_have_value("")
        expect(pwd).to_have_attribute("type","password")
        modal.locator("input[aria-label='连接名称']").fill("验收库")
        snap("edit")
        btn(modal,"保存连接").click()
        expect(modal).to_contain_text("连接已保存")
        expect(limit).to_have_value("149")
        btn(modal,"保存权限").click()
        expect(modal).to_contain_text("项目权限已保存")
        expect(btn(modal,"保存权限")).to_be_disabled()
        btn(modal,"测试连接").click()
        expect(modal).to_contain_text("连接成功")
        p.keyboard.press("Escape")
        expect(modal).to_have_count(0)
        expect(start).to_be_focused()
        start.click()
        expect(modal).to_contain_text("验收库")
        expect(limit).to_have_value("149")
        snap("again")
        assert row["writes"]==[["PATCH","connections/23"],["PUT","policy"],["POST","connections/23/test"]]
    except Exception as e:
        row["errors"].append(str(e)[:430]);snap("failure")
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
