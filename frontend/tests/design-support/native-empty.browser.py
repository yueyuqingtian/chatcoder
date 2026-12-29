"""只使用纯入口+隔离请求，不装实际插件，不发送任务。按键、鼠标、截图与实际焦点。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import sync_playwright,expect
import runpy,re,json

HERE=Path(__file__).resolve().parent
N=runpy.run_path(str(HERE.parent/"design/native-pages.browser.py"))
S=N["SET"]
M=S["M"]
T=runpy.run_path(str(HERE/"home-activity.browser.py"))
D=runpy.run_path(str(HERE/"native-desk.browser.py"))

def run(browser,a,width,rec):
    p=browser.new_page(viewport=dict(width=width,height=810 if width>640 else 590),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    db={"/api/projects":[],"/api/sessions":[],"/api/models":[],"/api/providers":[]}
    if a.provider_off:db["/api/models"]=[dict(M["model"](1,1,"已停用"),is_active=True,provider_active=False)]
    f=D["dial"](p,a,db,rec)
    def snap(key):
        p.wait_for_timeout(220)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        rec["steps"][key]=p.evaluate("""()=>({focus:document.activeElement?.tagName,overflow:[...document.querySelectorAll('.wb-home,.desk-pick-modal,.wb-steps,.n-modal,.ui-page,.es-composer')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])})""")
        assert not rec["steps"][key]["overflow"],rec["steps"][key]
    try:
        steps=p.locator(".wb-start .wb-steps button")
        expect(steps).to_have_count(3)
        expect(steps.nth(1 if a.before else 0)).to_have_attribute("aria-current","step")
        expect(steps.nth(0)).to_have_attribute("data-ready","true" if a.before else "false")
        expect(steps.nth(1)).to_have_attribute("data-ready","false")
        snap("start")
        steps.first.focus()
        p.keyboard.press("ArrowRight")
        expect(steps.nth(1)).to_be_focused()
        p.keyboard.press("Enter")
        modal=p.locator(".desk-pick-modal")
        expect(modal).to_be_visible()
        modal.locator("input").first.fill("D:/synthetic/empty")
        snap("add")
        p.keyboard.press("Escape")
        expect(modal).to_have_count(0)
        steps.nth(2).press("Enter")
        box=p.locator(".es-composer textarea")
        expect(box).to_be_focused()
        box.fill("只保留草稿")
        steps.nth(0).press("Enter")
        expect(p.locator('[data-page="models"][aria-current="page"]')).to_have_count(1)
        provider=p.locator(".ui-page-head").get_by_role("button",name="添加供应商",exact=True)
        expect(provider).to_be_enabled()
        provider.click()
        expect(p.locator(".n-modal")).to_be_visible()
        snap("provider")
        p.keyboard.press("Escape")
        expect(p.locator(".n-modal")).to_have_count(0)
        expect(provider).to_be_visible()
        p.keyboard.press("Escape")
        expect(box).to_have_value("只保留草稿")
        p.locator(".wb-start .wb-caption button").click()
        expect(steps).to_have_count(0)
        p.locator(".wb-actions button[aria-expanded=false]").click()
        expect(steps).to_have_count(3)
        snap("restored")
    except Exception as exc:
        rec["errors"].append(str(exc)[:450])
        p.screenshot(path=str(a.out/f"{width}-error.png"))
    finally:
        rec["errors"].extend(f.errors+f.blocked+f.writes)
        p.close()
    rec["passed"]=not rec["errors"]

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,640,390,320])
    cli.set_defaults(count=2000)
    cli.add_argument("--dark",action="store_true")
    cli.set_defaults(en=False)
    cli.add_argument("--timeout",type=int,default=3800)
    cli.add_argument("--provider-off",action="store_true")
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    if a.before:assert a.provider_off
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    report=dict(build=N["bind"](a.dist),script=N["digest"](Path(__file__)),count=a.count,dark=a.dark,before=a.before,providerOff=a.provider_off,en=a.en,passed=False,rows={})
    try:
        with sync_playwright() as playwright:
            b=playwright.chromium.launch(headless=True)
            for w in a.widths:
                row=report["rows"][w]=dict(passed=False,reads=[],errors=[],steps={})
                run(b,a,w,row)
                print(w,list(row["steps"]),row["errors"],flush=True)
            b.close()
        assert report["build"]==N["bind"](a.dist) and report["script"]==N["digest"](Path(__file__))
        assert all(r["passed"] for r in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")


