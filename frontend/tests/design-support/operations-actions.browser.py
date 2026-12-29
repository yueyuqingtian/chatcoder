"""工作流、协作接入与自动化的只读键盘交互。合成图，其余网络与所有修改均阻止。"""
import argparse,runpy,json
from pathlib import Path
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
B=runpy.run_path(str(HERE/"operations-scenes.browser.py"))
COMMON=B["COMMON"]
MOTION="""window.__ops=[];
addEventListener("animationstart",e=>{
 if(/^(wa-filter-change|flow-jump-heading|cc-collab-entry)$/.test(e.animationName))window.__ops.push(e.animationName);
},true)"""


def run(a,b,reduce):
    a.dark=reduce;a.reduce=reduce;a.font=18 if reduce else 14
    key="dark" if reduce else "light"
    p,cat,hits=B["prepare"](b,a)
    p.evaluate(MOTION)
    evidence={}
    q=p.locator
    def snap(name):
        p.wait_for_timeout(250)
        evidence[name]=info=p.evaluate(B["SCAN"])
        print(key,name,info["bad"][:2],info["errors"][:1],flush=True)
        p.screenshot(path=str(a.out/(key+"-"+name+".png")))
        assert info["viewport"]<=1 and info["main"]<=1 and not info["errors"] and not info["bad"]
    def show(tab):
        p.set_viewport_size(dict(width=1390,height=820))
        nav=q(f'.wb-settings button[data-page="{tab}"]')
        nav.click()
        expect(nav).to_have_attribute("aria-current","page")
        q(B["ROOTS"][tab]).wait_for()
    try:
        show("workflows")
        nav=q(".flow-directory")
        expect(nav.locator("button")).to_have_count(5)
        for zone in ("limits","writes","templates","budget","running"):
            nav.locator(f'[data-jump="{zone}"]').press("Enter")
            heading=q('.wb-flow-templates h3' if zone=="templates" else f'[data-flow-zone="{zone}"] h3').first
            expect(heading).to_be_focused()
            p.wait_for_function("()=>document.activeElement?.getBoundingClientRect().top>0 && document.activeElement?.getBoundingClientRect().bottom<innerHeight")
            p.wait_for_timeout(60 if reduce else 500)
            if zone=="templates" or zone=="limits":snap(zone)
        show("collaboration")
        root=q(".wb-collaboration")
        expect(root.locator(".cc-starting-option")).to_have_count(3)
        toggle=root.locator(".cc-custom-toggle")
        toggle.press("Enter")
        expect(toggle).to_have_attribute("aria-expanded","true")
        expect(root.locator(".cc-custom-cli input")).to_have_count(2)
        snap("sources")
        p.set_viewport_size(dict(width=320,height=740))
        toggle.press("Space")
        expect(toggle).to_have_attribute("aria-expanded","false")
        expect(toggle).to_be_focused()
        root.locator('[data-choice="parallel"]').focus()
        snap("options")
        show("scheduled")
        root=q(".wb-schedule")
        expect(root.locator(".wa-task")).to_have_count(24)
        root.locator(".n-pagination-item--button").last.click()
        top=root.locator(".wa-task").first
        expect(top).to_have_attribute("data-task","25")
        expect(top).to_be_focused()
        snap("page")
        root.locator('[data-filter="attention"]').press("Enter")
        expect(root.locator(".wa-task")).to_have_count(1)
        snap("attention")
        root.get_by_label("筛选自动化任务",exact=True).fill("日报")
        expect(root.locator(".wa-task")).to_have_count(0)
        p.set_viewport_size(dict(width=320,height=740))
        root.get_by_role("button",name="清除筛选",exact=True).click()
        root.get_by_label("筛选自动化任务",exact=True).fill("日报 1199")
        expect(root.locator(".wa-task")).to_have_count(1)
        expect(top).to_have_attribute("data-task","1199")
        snap("find")
        effects=p.evaluate("Array.from(new Set(window.__ops))")
        print(key,"motions",effects,flush=True)
        assert (not effects if reduce else len(effects)==3)
        assert not cat.blocked and not cat.errors and not cat.writes
        return dict(reads=len(hits),effects=effects,steps=evidence)
    except Exception:
        print(cat.blocked,cat.errors,hits[-8:],flush=True)
        p.screenshot(path=str(a.out/(key+"-failure.png")))
        raise
    finally:p.close()


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.qa=False
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):cli.error("保留断言，使用独立目录")
    a.out.mkdir(exist_ok=False,parents=True)
    initial=B["stamp"](a)
    B["BASE"]["/api/scheduled-tasks"]=[*B["TASKS"],*[dict(B["TASKS"][0],id=i,name=f"日报 {i:04d}")
        for i in range(6,1201)]]
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        runs=[run(a,b,x) for x in (False,True)]
        b.close()
    assert B["stamp"](a)==initial
    shots={p.name:COMMON["digest"](p) for p in a.out.glob("*.png")}
    initial["inputs"][Path(__file__).name]=COMMON["digest"](Path(__file__))
    assert len(shots)==14
    (a.out/"actions.json").write_text(json.dumps(dict(**initial,runs=runs,shots=shots),ensure_ascii=False,
        indent=2),encoding="utf8")
