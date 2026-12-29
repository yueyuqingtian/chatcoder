"""本机模型登记与无凭据边界；所有输入和服务端响应均为合成；离线模拟，不接触本地真实会话。"""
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
    cap=dict(isolated=True,protocols=[],git=False,checkModels=True,textUploads=False)
    mock=I["T"]["MOCK"]
    I["T"]["MOCK"]=mock+";window.chatcoderAPI.getNativeCapabilities=async()=>("+json.dumps(cap)+");"
    providers=[dict(id=10,name="本地样例",api_format="openai",base_url="http://127.0.0.1:31111",has_api_key=False,
        is_active=True,credential_count=0,active_credential_count=0,auth_status=None)]
    probes=[]
    def route(r):
        u=urlsplit(r.request.url)
        k=u.path[4:] if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/") else ""
        if not k.startswith("/providers"):return r.fallback()
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
                 "access-control-allow-methods":"GET,POST,OPTIONS"}
        def ok(v):return r.fulfill(json=v,headers=headers)
        if r.request.method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if r.request.method=="GET":
            if k=="/providers":return ok(providers)
            if k.endswith("/models"):return ok([])
            if k.endswith("/credentials"):
                probes.append(k)
                return ok([])
        if r.request.method=="POST" and k=="/providers":
            data=r.request.post_data_json
            if data==dict(name="离线测试",base_url="http://127.0.0.1:31111",api_format="ollama"):
                row["writes"].append(k)
                providers.append(dict(providers[0],**data,id=11))
                return ok(providers[-1])
        row["blocked"].append([r.request.method,k])
        r.abort()
    def snap(k):
        p.wait_for_timeout(140)
        p.screenshot(path=str(a.out/f"{width}-{k}.png"))
        row["layout"][k]=p.evaluate("""()=>[...document.querySelectorAll('.wb-model-detail,.n-modal,.desk-form,.desk-log,.wb-model-provider-fields')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])""")
        assert not row["layout"][k]
    try:
        I["init"](p,a,row)
        I["T"]["MOCK"]=mock
        p.route(re.compile("^https?://"),route)
        nav=p.locator('.wb-settings button[data-page="models"]')
        nav.press("Enter")
        expect(nav).to_have_attribute("aria-current","page")
        p.set_viewport_size(dict(width=width,height=730))
        p.locator(".wb-suppliers button[aria-label^='本地样例，']").first.click()
        detail=p.locator(".wb-model-detail")
        key=btn(detail,"添加 Key")
        expect(key).to_have_count(1)
        mode=p.locator(".wb-model-detail .wb-model-mode")
        expect(mode).to_be_visible()
        if mode.get_attribute("aria-expanded")=="false":mode.click()
        expect(mode).to_have_attribute("aria-expanded","true")
        expect(key).to_be_visible()
        if a.before:expect(key).to_be_enabled()
        else:expect(key).to_be_disabled()
        snap("catalog")
        p.locator(".ui-page-head").get_by_role("button",name="添加供应商",exact=True).click()
        modal=p.locator(".n-modal")
        field=modal.locator('input[aria-label="API Key"]')
        if a.before:expect(field).to_be_enabled()
        else:
            expect(field).to_be_disabled()
            expect(field).to_have_attribute("aria-describedby","desk-no-key")
        modal.locator('input[aria-label="供应商名称"]').fill("离线测试")
        modal.locator('input[aria-label="API 地址"]').fill("http://127.0.0.1:31111")
        snap("form")
        if a.before:
            assert probes and not row["writes"]
            btn(modal,"取消").click()
        else:
            modal.locator(".wb-model-provider-fields .n-base-selection").click()
            for name in ("Ollama","Gemini","OpenAI Responses","anthropic"):
                expect(modal.get_by_text(name,exact=True)).to_have_count(1)
            modal.get_by_text("Ollama",exact=True).click()
            btn(modal,"保存").press("Enter")
            expect(modal).to_have_count(0)
            expect(p.locator(".wb-suppliers button[aria-label^='离线测试，']")).to_have_count(1)
            assert not probes and row["writes"]==["/providers"]
            snap("saved")
        row["credentialProbes"]=probes
    except Exception as e:
        I["T"]["MOCK"]=mock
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

