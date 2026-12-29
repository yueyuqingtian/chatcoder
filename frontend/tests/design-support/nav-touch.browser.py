"""从侧栏取消固定再打开搜索。英文 18px 暗色只来自本轮隔离配置，不覆盖应用 CSS。"""
import runpy,json,sys
from pathlib import Path
from playwright.sync_api import expect

HERE=Path(__file__).resolve().parent
FIX=runpy.run_path(str(HERE.parent/"workspace-dialogs/workspace_fixture.py"))
if not __debug__:raise SystemExit("需要开启断言")
CHECK="""els=>els.map(e=>{
  const r=e.getBoundingClientRect(),c=e.querySelector(".n-button__content")||e;
  const normal=c.querySelector(".sb-nav-label")||c;
  const hit=e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
  return {label:e.getAttribute("aria-label")||e.innerText,hit,x:r.x,y:r.y,w:r.width,h:r.height,
    off:Math.max(-r.x,-r.y,r.right-innerWidth,r.bottom-innerHeight),
    cut:Math.max(0,normal.scrollWidth-normal.clientWidth,c.scrollWidth-c.clientWidth,e.scrollWidth-e.clientWidth)};
})"""


G=runpy.run_path(str(HERE/"ordinary-gate.py"))
if len(sys.argv)!=3:raise SystemExit("需要普通构建目录及新结果目录")
dist=Path(sys.argv[1]).resolve(strict=True)
out=Path(sys.argv[2]).resolve()
if out.exists() or out.is_relative_to(dist) or (dist/"performance.html").exists():
    raise SystemExit("仅接受普通构建与独立的新目录")
inputs=(Path(__file__),HERE/"ordinary-gate.py",HERE.parent/"workspace-dialogs/workspace_fixture.py",
        HERE.parent/"workbench.browser.py")
def signatures():return {p.name:G["digest"](p) for p in inputs}
build=G["manifest"](dist)
scripts=signatures()
with FIX["workspace"](projects=True) as c:
    p=c.page
    p.emulate_media(color_scheme="dark",reduced_motion="reduce")
    p.evaluate("""()=>{
      localStorage.setItem('chatcoder.theme','dark');
      localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'en',globalFontSize:18,leftPanelWidth:240}));
    }""")
    p.reload()
    more=p.locator(".wb-primary .wb-nav-more")
    bar=p.locator(".wb-primary")
    menu=p.locator(".wb-nav-options")
    drawer=p.locator(".nav-cluster .sb-nav-arrow[aria-expanded]").first
    options=menu.locator(".wb-nav-open")
    pins=menu.locator(".wb-nav-pin")
    draft=p.locator(".es-composer textarea").first
    draft.fill("保留这份提纲")
    expect(p.locator("html")).to_have_attribute("data-lang","en")
    expect(p.locator("html")).to_have_attribute("data-theme","dark")
    records={}
    issues=[]
    for w,h in [(1360,840),(718,720),(390,648),(320,554)]:
        p.set_viewport_size(dict(width=w,height=h))
        p.wait_for_timeout(420)
        if p.locator(".app-pane-left[inert]").count():
            drawer.click()
            p.wait_for_timeout(260)
        expect(more).to_be_visible()
        state=records[str(w)]={}
        state["idle"]=bar.locator("button[data-nav],button.wb-nav-more").evaluate_all(CHECK)
        more.press("Enter")
        expect(options.first).to_be_focused()
        p.wait_for_timeout(240)
        state["menu"]=menu.locator("button").evaluate_all(CHECK)
        p.screenshot(path=str(c.out/f"{w}-open.png"))
        for key in ("idle","menu"):
            rows=state[key]
            bad=[v for v in rows if not v["hit"] or min(v["w"],v["h"])<24 or v["off"]>1 or v["cut"]>1]
            print(w,key,len(rows),bad,flush=True)
            if bad:issues.append((w,key,bad))
            assert len(rows)==5
        p.keyboard.press("ArrowRight")
        expect(pins.first).to_be_focused()
        p.keyboard.press("Enter")
        expect(pins.first).to_have_attribute("aria-pressed","false")
        expect(pins.first).to_be_focused()
        p.keyboard.press("ArrowDown")
        p.keyboard.press("Space")
        expect(pins.last).to_have_attribute("aria-pressed","false")
        expect(bar.locator("[data-nav]")).to_have_count(2)
        expect(bar.locator("[data-nav=skills]")).to_be_visible()
        p.keyboard.press("Escape")
        expect(more).to_be_focused()
        expect(menu).to_have_count(0)
        p.wait_for_timeout(210)
        state["short"]=bar.locator("button[data-nav],button.wb-nav-more").evaluate_all(CHECK)
        p.screenshot(path=str(c.out/f"{w}-short.png"))
        if not all(v["hit"] and v["off"]<=1 for v in state["short"]):issues.append((w,"short",state["short"]))
        more.press("ArrowUp")
        expect(menu.locator(".wb-nav-done")).to_be_focused()
        p.keyboard.press("Home")
        expect(options.first).to_be_focused()
        p.keyboard.press("Enter")
        field=p.locator(".cmd-center input[role=combobox]")
        expect(field).to_be_focused()
        expect(menu).to_have_count(0)
        field.press("Escape")
        expect(field).to_have_count(0)
        expect(draft).to_have_value("保留这份提纲")
        if p.locator(".app-pane-left[inert]").count():
            drawer.click()
            p.wait_for_timeout(250)
        more.click()
        expect(pins.last).to_have_attribute("aria-pressed","false")
        pins.first.press("Enter")
        pins.last.press("Enter")
        expect(bar.locator("button[data-nav]")).to_have_count(4)
        p.keyboard.press("Escape")
        expect(more).to_be_focused()
        state["restored"]=True
        state["draft"]=True
        (c.out/"pins.json").write_text(json.dumps(records,ensure_ascii=False,indent=2),encoding="utf8")
    assert not issues,issues
assert G["manifest"](dist)==build and signatures()==scripts
(out/"navigation.json").write_text(json.dumps(dict(build=build,scripts=scripts,
    shots={f.name:G["digest"](f) for f in sorted(out.glob("*.png"))},pins=G["digest"](out/"pins.json")),
    ensure_ascii=False,indent=2),encoding="utf8")
