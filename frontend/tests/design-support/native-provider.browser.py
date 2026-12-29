"""模型入口：纯本地隔离模拟，不使用真实账户、授权网址、登录态与外网。"""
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
    names=["ta3","workbuddy","trae","antigravity","kiro"]
    suppliers=[dict(id=i+10,name="演练"+str(i),api_format=x,base_url="",is_active=True,
        auth_status="logged_out",has_api_key=False,credential_count=0,active_credential_count=0) for i,x in enumerate(names)]
    state={"ta3":"invalid","workbuddy":"pending","trae":"pending","antigravity":"pending","kiro":"immediate"}
    def route(r):
        u=urlsplit(r.request.url)
        method=r.request.method
        if u.netloc!="127.0.0.1:19991" or not u.path.startswith("/api/providers"):return r.fallback()
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,OPTIONS"}
        def ok(v):return r.fulfill(json=v,headers=headers)
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if method=="GET" and u.path=="/api/providers":return ok(suppliers)
        for entry in suppliers:
            path="/api/providers/"+str(entry["id"])+"/"
            if not u.path.startswith(path):continue
            action=u.path[len(path):]
            if method=="GET" and action in ["credentials","models"]:return ok([])
            fmt=entry["api_format"]
            if not action.startswith(fmt+"/"):break
            op=action[len(fmt)+1:]
            if method=="POST":
                row["writes"].append([fmt,op])
                if op=="login/start":
                    if state[fmt]=="invalid":return ok(dict(authorize_url="http://rejected.invalid/login"))
                    if state[fmt]=="immediate":
                        entry["auth_status"]="logged_in"
                        return ok(dict(status="logged_in"))
                    url="https://auth.invalid/authorization?opaque=masked"
                    return ok(dict(ok=True,auth_url=url,status="pending") if fmt in ["workbuddy","antigravity"] else
                        dict(authorize_url=url,status="pending"))
                if op=="login/cancel":return ok(dict(ok=True))
                if op=="sync" and entry["auth_status"]=="logged_in":return ok(dict(ok=True,total=0,synced=0))
                if op=="logout":
                    entry["auth_status"]="logged_out"
                    return ok(dict(ok=True))
            if method=="GET" and op=="login/status":
                if state[fmt]=="success":
                    entry["auth_status"]="logged_in"
                    return ok(dict(status="success" if fmt=="antigravity" else "logged_in"))
                return ok(dict(status="pending"))
        row["blocked"].append([method,u.path])
        r.abort()
    def snap(key):
        p.wait_for_timeout(200)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        assert "opaque" not in p.locator("body").inner_text()
        row["layout"][key]=p.evaluate("""()=>[...document.querySelectorAll('.desk-login,.wb-model-connection,.wb-model-detail,.wb-model-host,.desk-login>.desk-tools')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])""")
        if row["layout"][key]:row["errors"].append(["overflow",key])
    try:
        I["init"](p,a,row)
        p.route(re.compile("^https?://"),route)
        p.evaluate("""()=>{window.calls=[];window.chatcoderAPI.openExternal=async url=>window.calls.push(new URL(url).origin)}""")
        nav=p.locator('.wb-settings button[data-page="models"]')
        nav.press("Enter")
        expect(nav).to_have_attribute("aria-current","page")
        p.set_viewport_size(dict(width=width,height=720 if width<1000 else 870))
        def select(index):
            name="演练"+str(index)
            p.locator(".wb-suppliers button[aria-label^='"+name+"，']").first.click()
            panel=p.locator(".desk-login[data-provider-format="+names[index]+"]")
            expect(panel).to_have_count(1)
            mode=p.locator(".wb-model-detail .wb-model-mode")
            expect(mode).to_be_visible()
            if mode.get_attribute("aria-expanded")=="false":mode.click()
            expect(mode).to_have_attribute("aria-expanded","true")
            expect(panel).to_be_visible()
            return panel
        panel=select(0)
        btn(panel,"登录并同步").press("Enter")
        expect(panel.locator("[role=alert]")).to_have_text("没有取得有效的登录地址。请检查供应商配置。")
        assert not p.evaluate("window.calls.length")
        panel=select(1)
        btn(panel,"登录并同步").click()
        expect(panel).to_contain_text("auth.invalid")
        snap("prompt")
        assert not p.evaluate("window.calls.length")
        btn(panel,"打开登录页").click()
        assert p.evaluate("window.calls")==["https://auth.invalid"]
        btn(panel,"取消登录").click()
        expect(panel).to_contain_text("已取消")
        panel=select(2)
        btn(panel,"登录并同步").click()
        expect(panel).to_contain_text("auth.invalid")
        panel=select(3)
        state["trae"]="success"
        btn(panel,"登录并同步").click()
        expect(panel).to_contain_text("auth.invalid")
        state["antigravity"]="success"
        expect(btn(panel,"同步模型")).to_be_enabled()
        snap("signed")
        assert ["trae","sync"] not in row["writes"]
        panel=select(4)
        btn(panel,"导入登录").click()
        expect(btn(panel,"退出登录")).to_be_enabled()
        btn(panel,"退出登录").click()
        assert not any(k=="logout" for _,k in row["writes"])
        p.once("dialog",lambda d:d.accept())
        btn(panel,"退出登录").click()
        expect(btn(panel,"导入登录")).to_be_enabled()
        assert row["writes"]==[["ta3","login/start"],["workbuddy","login/start"],["workbuddy","login/cancel"],
          ["trae","login/start"],["antigravity","login/start"],["antigravity","sync"],["kiro","login/start"],
          ["kiro","sync"],["kiro","logout"]],row["writes"]
        assert len(p.context.pages)==1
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

