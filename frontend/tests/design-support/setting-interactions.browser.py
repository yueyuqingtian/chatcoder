"""模型/智能体/执行策略：从可见入口验收，在内存目录中只读。禁用真实服务、WebSocket、外链。"""
import argparse,json,runpy
from pathlib import Path
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
S=runpy.run_path(str(HERE/"setting-scenes.browser.py"))
COMMON=S["COMMON"]
FX=("wb-team-panel","wb-policy-open","wb-model-settle","wb-model-select","wb-rule-outcome")
OBSERVE="""window.__settingFx=[];
addEventListener('animationstart',e=>{
  if(/^(wb-(team|policy|model|rule)-)/.test(e.animationName))window.__settingFx.push(e.animationName);
},true)"""
READ="""()=>{const root=document.querySelector('.app-main .ui-page');
 const bad=Array.from(root.querySelectorAll(
  '.wb-team-assign,.wb-team-grid,.wb-team-person,.wb-rule-filter,.wb-rule-option,.wb-rule-text,.wb-model-detail,.wb-model-list,.wb-suppliers,.wb-setting-actions'
 )).filter(e=>e.offsetHeight && e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth-e.clientWidth]);
 return {overflow:document.documentElement.scrollWidth-innerWidth,main:root.scrollWidth-root.clientWidth,
   bad,theme:document.documentElement.dataset.theme,fx:window.__settingFx.slice(),motion:document.documentElement.dataset.motion,
   title:root.querySelector('h1')?.innerText};
}"""


def exercise(a,b,reduce):
    tag="reduced" if reduce else "light"
    page=b.new_page(viewport=dict(width=1390,height=820),service_workers="block",
                 color_scheme="dark" if reduce else "light",reduced_motion="reduce" if reduce else "no-preference")
    calls=[]
    catalog=S["prepare"](page,a.dist,calls)
    prefs=dict(language="zh",globalFontSize=18 if reduce else 14)
    page.add_init_script(OBSERVE+";localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(prefs))+");")
    page.goto("https://local.ui/index.html",timeout=90000)
    page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    q=page.locator
    record={}
    def snap(name):
        page.wait_for_timeout(230)
        info=record[name]=page.evaluate(READ)
        print(tag,name,info["title"],info["bad"][:2],flush=True)
        page.screenshot(path=str(a.out/(tag+"-"+name+".png")))
        assert info["theme"]==("dark" if reduce else "light")
        assert info["overflow"]<=1 and info["main"]<=1 and not info["bad"],info
    def enter(name):
        page.set_viewport_size(dict(width=1390,height=820))
        nav=q(f'.wb-settings button[data-page="{name}"]')
        nav.click()
        expect(nav).to_have_attribute("aria-current","page")
        page.mouse.move(1,1)
    try:
        enter("models")
        root=q(".wb-models")
        toggle=root.locator(".wb-model-mode")
        search=root.get_by_label("筛选模型",exact=True)
        source=root.locator(".wb-model-connection")
        root.locator("[data-model]").first.wait_for()
        api=source.locator("input").first
        original=api.element_handle()
        toggle.press("Enter")
        expect(source).not_to_be_visible()
        expect(root.locator(".wb-model-body")).to_be_focused()
        search.fill("翻译")
        expect(root.locator("[data-model]")).to_have_count(1)
        snap("focus-model")
        toggle.press("Enter")
        expect(source).to_be_visible()
        assert original.evaluate("el=>el.isConnected")
        expect(search).to_have_value("翻译")
        snap("keep-query")
        page.set_viewport_size(dict(width=320,height=660))
        toggle.click()
        root.locator('[data-provider="2"] button').first.click()
        expect(source).to_be_visible()
        expect(search).to_have_count(0)
        expect(root.locator("[data-model]")).to_have_count(3)
        snap("next-provider")
        enter("subagents")
        grid=q(".wb-team-grid")
        person=grid.locator('[data-member="3"]')
        person.click()
        grid.locator('[data-detail="3"]').wait_for()
        line=q(".wb-team-assign .wb-team-row").evaluate_all("els=>els.map(e=>e.getBoundingClientRect().top)")
        assert len(line)==3 and max(line)-min(line)<2,line
        snap("dispatch")
        page.set_viewport_size(dict(width=390,height=740))
        back=grid.get_by_role("button",name="返回成员",exact=True)
        back.press("Enter")
        expect(person).to_be_focused()
        snap("member-list")
        second=grid.locator('[data-member="4"]')
        second.press("Enter")
        grid.locator('[data-detail="4"]').wait_for()
        expect(back).to_be_focused()
        snap("member-detail")
        back.click()
        expect(second).to_be_focused()
        enter("policy")
        rules=q(".wb-policy-rules")
        filters=rules.locator(".wb-rule-filter")
        check=rules.locator("[data-rule] .n-checkbox")
        expect(check).to_have_count(4)
        check.first.click()
        expect(rules.locator("[data-selected]")).to_have_count(1)
        filters.locator('[data-outcome="ask"]').press("Enter")
        expect(rules.locator("[data-selected]")).to_have_count(0)
        rules.get_by_label("筛选执行规则",exact=True).fill("会话")
        expect(check).to_have_count(1)
        snap("query")
        filters.locator('[data-outcome="deny"]').click()
        expect(check).to_have_count(0)
        page.set_viewport_size(dict(width=320,height=660))
        snap("rule-empty")
        rules.get_by_role("button",name="清除筛选",exact=True).click()
        expect(check).to_have_count(4)
        expect(filters.locator('[data-outcome="all"]')).to_have_attribute("aria-pressed","true")
        snap("rule-reset")
        effects=set(record["rule-reset"]["fx"])
        assert not effects if reduce else set(FX)<=effects,effects
        assert not catalog.errors and not catalog.blocked and not catalog.writes
        return dict(reads=len(calls),effects=sorted(effects),record=record)
    except Exception:
        print(catalog.errors,catalog.blocked,record.get("rule-reset"),flush=True)
        page.screenshot(path=str(a.out/(tag+"-failure.png")))
        raise
    finally:page.close()


def stamp(a):
    data=S["stamp"](a)
    for f in (Path(__file__),HERE/"setting-scenes.browser.py"):
        data["inputs"][f.name]=COMMON["digest"](f)
    return data


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--qa",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):cli.error("请保留断言并使用独立目录")
    a.out.mkdir(exist_ok=False,parents=True)
    before=stamp(a)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        runs=[exercise(a,b,reduce) for reduce in [False,True]]
        b.close()
    assert before==stamp(a)
    shots={f.name:COMMON["digest"](f) for f in sorted(a.out.glob("*.png"))}
    assert len(shots)==18
    (a.out/"interactions.json").write_text(json.dumps(dict(**before,runs=runs,shots=shots),
        indent=2,ensure_ascii=False),encoding="utf8")
