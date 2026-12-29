"""模型管理入口的合成登记回执；不接触真实数据库、登录或账户。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[1]
I=runpy.run_path(str(ROOT/"frontend/tests/design-support/native-inventory.browser.py"))
btn=I["btn"]
URL="https://local-provider.invalid/v1"
TITLE="离线回执演练"
HEADERS={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
         "access-control-allow-methods":"GET,POST,PATCH,OPTIONS"}
def object_at(key,name,endpoint=URL):
    return dict(id=key,name=name,base_url=endpoint,api_format="openai",is_active=True,has_api_key=False,
      model_count=0,created_at=None,proxy_mode="inherit",proxy_url=None)
OLD=object_at(10,"已登记的合成供应商")
NEW=object_at(11,TITLE)
def exercise(b,a,scenario,out):
    width=390 if a.dark else 1390
    p=b.new_page(viewport=dict(width=1390,height=840),service_workers="block",offline=True,
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce")
    row=dict(errors=[],blocked=[],writes=[],snapshots=[],postRead=0,verified=False)
    errors=[]
    state=dict(catalog=[OLD],withheld=False)
    def route(r):
        url=urlsplit(r.request.url)
        method=r.request.method
        if url.netloc!="127.0.0.1:19991" or not url.path.startswith("/api/providers"):return r.fallback()
        def done(value,status=200):return r.fulfill(json=value,status=status,headers=HEADERS)
        if method=="OPTIONS":return r.fulfill(status=204,headers=HEADERS)
        if method=="GET":
            if url.path=="/api/providers":
                if row["writes"]:row["postRead"]+=1
                return done([OLD] if state["withheld"] else state["catalog"])
            if url.path.endswith("/models") or url.path.endswith("/credentials"):return done([])
        if method=="POST" and url.path=="/api/providers":
            d=r.request.post_data_json
            row["writes"].append([method,url.path])
            assert all(d.get(k)==v for k,v in dict(name=TITLE,base_url=URL,api_format="openai").items())
            assert "api_key" not in d
            if scenario=="invalid":
                return done(dict(error=dict(code="validation_error",message="synthetic")),422)
            if scenario=="lost":
                state["catalog"]=[OLD,NEW]
                return r.abort("connectionreset")
            if scenario=="wrong":
                return done(OLD)
            if scenario=="withheld":
                state["withheld"]=True
            state["catalog"]=[OLD,NEW]
            return done(NEW)
        if method=="PATCH" and url.path=="/api/providers/10" and scenario=="edit":
            row["writes"].append([method,url.path])
            assert r.request.post_data_json.get("base_url")==URL
            return done(NEW)
        row["blocked"].append([method,url.path])
        r.abort()
    try:
        I["init"](p,a,row)
        p.on("pageerror",lambda e:errors.append(str(e)[:170]))
        p.route(re.compile("^https?://"),route)
        nav=p.locator('.wb-settings button[data-page="models"]')
        nav.press("Enter")
        expect(nav).to_have_attribute("aria-current","page")
        p.set_viewport_size(dict(width=width,height=720 if a.dark else 840))
        expect(p.locator(".wb-suppliers button").filter(has_text=OLD["name"]).first).to_be_visible()
        if scenario=="edit":
            link=p.locator(".wb-model-detail .wb-model-mode")
            if link.get_attribute("aria-expanded")=="false":link.click()
            p.get_by_role("button",name="编辑连接",exact=True).click()
        else:
            p.locator("#native-page-actions").get_by_role("button",name="添加供应商",exact=True).click()
        box=p.locator(".n-modal .desk-form").first
        name=box.locator('input[aria-label="供应商名称"]')
        name.fill(TITLE)
        box.get_by_role("textbox",name="API 地址").fill(URL)
        save=btn(box,"保存")
        save.press("Enter")
        if scenario=="ok":
            expect(box).not_to_be_visible()
            expect(p.locator(".wb-suppliers button").filter(has_text=TITLE).first).to_be_visible()
        elif scenario=="invalid":
            expect(box.locator("[role=alert]")).to_be_visible()
            expect(save).to_be_enabled()
            expect(box.get_by_role("textbox",name="供应商名称")).to_have_value(TITLE)
        else:
            expect(box).to_be_visible(timeout=4500)
            status=box.locator("[role=alert]")
            expect(status).to_contain_text("未确认")
            verify=btn(box,"核对供应商列表")
            expect(verify).to_be_enabled()
            expect(save).to_be_disabled()
            expect(name).to_have_value(TITLE)
            p.keyboard.press("Enter")
            p.wait_for_timeout(130)
            assert len(row["writes"])==1,row
            count=row["postRead"]
            state["withheld"]=False
            verify.press("Enter")
            if scenario=="withheld":
                expect(box).not_to_be_visible()
                expect(p.locator(".wb-suppliers button").filter(has_text=TITLE).first).to_be_visible()
            else:
                expect(status).to_contain_text("不能确认")
                expect(save).to_be_disabled()
                expect(name).to_have_value(TITLE)
                expect(verify).to_be_focused()
            assert row["postRead"]>count,(count,row)
        row["verified"]=len(row["writes"])==1 and not errors and not row["blocked"]
        row["pageerr"]=errors
        p.screenshot(path=str(out/f"{width}-{scenario}.png"))
    except Exception as e:
        row["problem"]=str(e)[:490]
        p.screenshot(path=str(out/f"{width}-{scenario}-failed.png"))
    finally:
        p.close()
    return row

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--cases",nargs="+",default=["ok","invalid","lost","wrong","withheld","edit"])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    a.bound=False
    a.timeout=3800
    stats={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for scenario in a.cases:
            stats[scenario]=exercise(b,a,scenario,a.out)
            print(scenario,stats[scenario]["verified"],stats[scenario].get("problem",""),flush=True)
        b.close()
    (a.out/"result.json").write_text(json.dumps(stats,ensure_ascii=False,indent=2),encoding="utf8")
    assert all(x["verified"] for x in stats.values()),stats