"""纯 Vue 首次进入设置和右栏：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]
def exercise(p,a,result,width,guest):
    p.set_default_timeout(7500)
    T["install"](p,a,result)
    steps=result.setdefault("events",{}).setdefault(str(width),[])
    issues=result.setdefault("issues",[])
    p.add_init_script("""
    localStorage.setItem("chatcoder.ui-prefs",JSON.stringify({
      language:"zh",globalFontSize:16,chatLineHeight:1.75,contentMaxWidth:950,sidebarIconSize:18,
      uiFontFamily:"system",glassmorphism:false,codeWordWrap:true
    }));
    localStorage.setItem("chatcoder.world","forest");
    window.qaReadUI=()=>{const d=document.documentElement,s=getComputedStyle(d);
      return [d.dataset.world,d.dataset.codeWrap,...["--ui-font-size","--chat-line-height","--content-max-w","--sidebar-icon"].map(k=>s.getPropertyValue(k))]};
    """)
    p.goto("http://local.ui/index.html",timeout=60000)
    shell=p.locator(".wb-shell[data-native-shell=vue]")
    expect(shell).to_have_count(1)
    left=p.locator(".app-pane-left")
    trigger=p.locator(".nav-cluster button.sb-nav-arrow[aria-expanded]")
    def nav():
        if left.get_attribute("inert") is not None:
            trigger.press("Enter")
        expect(left).not_to_have_attribute("inert","")
        p.wait_for_timeout(200)
    def begin():
        p.evaluate("()=>window.qaStart=performance.now()")
    def capture(name,locator,want_focus=True):
        expect(locator).to_be_visible()
        first=p.evaluate("()=>performance.now()-window.qaStart")
        p.wait_for_timeout(340)
        obs=locator.evaluate("""e=>{
          const a=document.activeElement,active=a.getBoundingClientRect();
          const b=e.getBoundingClientRect();
          const rect=b=>[b.left,b.top,b.width,b.height].map(x=>Math.round(x*10)/10);
          const ancestors=[...document.querySelectorAll('.app-center,.app-right,.app-main,.wb-shell,.app-pane-right')]
           .filter(n=>n===e||n.contains(e)).map(n=>[n.className,n.scrollLeft,rect(n.getBoundingClientRect())]);
          return {active:a.tagName+"."+[...a.classList].slice(0,4).join("."),inert:!!a.closest("[inert],[hidden]"),
            focusWithin:e.contains(a),focus:rect(active),rect:rect(b),clip:Math.max(0,-b.x,b.right-innerWidth),
            scroll:e.scrollWidth-e.clientWidth,ui:qaReadUI(),ancestors,
            loaded:performance.getEntriesByType("resource").filter(r=>r.initiatorType==="script").length};
        }""")
        obs.update(name=name,observeMs=round(first,1))
        steps.append(obs)
        if obs["clip"]>1.2 or any(abs(x[1])>1 for x in obs["ancestors"]):issues.append([width,name,"boundary"])
        if want_focus and (obs["active"]=="BODY." or obs["inert"] or not all(obs["focus"][2:])):
            issues.append([width,name,"focus"])
        if obs["ui"][:3]!=["forest","on","16px"] or obs["ui"][3:]!=["1.75","950px","18px"]:
            issues.append([width,name,"appearance"])
        p.screenshot(path=str(a.out/(str(width)+"-"+name+".png")))
        print(width,name,obs["active"],obs["ui"],obs["rect"],flush=True)
    nav()
    p.locator('[data-session-id="1"] .desk-open').press("Enter")
    field=p.locator(".native-composer .composer-input")
    expect(field).to_be_visible()
    field.fill("待续草稿")
    begin();capture("chat",field)
    nav()
    begin()
    p.locator('.sb-user-settings:not(.sb-archived-toggle)').first.press("Enter")
    expect(p.locator('.wb-settings button[data-page]')).to_have_count(21)
    view=p.locator('.settings-tex-host[data-active-setting=general] .ui-page')
    view.locator("button:visible").first.wait_for()
    capture("settings",view)
    begin()
    hint=p.locator(".wb-window-hint:visible")
    p.wait_for_timeout(150)
    if hint.count():
        steps.append(dict(name="dismiss-hint",text=hint.first.inner_text()))
        p.keyboard.press("Escape")
        expect(hint).to_have_count(0)
        expect(view).to_be_visible()
    p.keyboard.press("Escape")
    expect(field).to_have_value("待续草稿")
    capture("resume",field)
    begin()
    panel=p.locator(".wc-slot-panel button")
    panel.press("Enter")
    directory=p.locator(".rp-launch")
    capture("hub",directory)
    begin()
    directory.locator('[data-panel-key=files]').press("Enter")
    frame=p.locator(".ni-frame:not([hidden])")
    expect(frame).to_contain_text("notes.md")
    capture("files",frame)
    begin()
    if p.locator(".wb-inspector-drawer").count():p.keyboard.press("Escape")
    else:panel.press("Enter")
    expect(field).to_have_value("待续草稿")
    expect(panel).to_have_attribute("aria-expanded","false")
    capture("close",field)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--strict",action="store_true")
    cli.add_argument("--widths",nargs="+",type=int,default=[1390,640,390,320])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    def signature():
        return dict(build=bind(a.dist),driver=digest(Path(__file__)),fixture=digest(Path(T["__file__"])))
    result=dict(passed=False,errors=[],blocked=[],reads=[],source=signature())
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            for w in a.widths:
                p=b.new_page(viewport=dict(width=w,height=840 if w>=1000 else 735),service_workers="block",
                    color_scheme="dark" if w==320 else "light",reduced_motion="reduce" if w==320 else "no-preference")
                exercise(p,a,result,w,w==640)
                assert not result["errors"] and not result["blocked"],(result["errors"],result["blocked"])
                print(w,"ok",flush=True)
                p.close()
            assert signature()==result["source"]
            result["passed"]=not result["issues"]
            if a.strict: assert result["passed"],result["issues"]
        except Exception:
            if not p.is_closed():p.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            b.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
