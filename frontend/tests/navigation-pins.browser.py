"""左右栏静态契约的前台行为。只写一次性浏览器自己的显示偏好，不访问真实文件、插件或账号。"""
from pathlib import Path
import sys,json
sys.path.insert(0,str(Path(__file__).resolve().parent/"workspace-dialogs"))
from workspace_fixture import workspace,expect

if not __debug__:raise SystemExit("必须启用断言")
if "--ordinary" in sys.argv:sys.argv.remove("--ordinary")
hits="""els=>els.map(e=>{
    const r=e.getBoundingClientRect(),at=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
    return {label:e.getAttribute('aria-label')||e.textContent.trim(),x:r.x,y:r.y,right:r.right,
      bottom:r.bottom,hit:e.contains(at),overflow:e.scrollWidth-e.clientWidth};
})"""
with workspace(projects=True) as c:
    p=c.page
    source=p.locator(".wb-primary")
    more=source.locator(".wb-nav-more")
    picker=p.locator(".wb-nav-options")
    pin=picker.locator(".wb-nav-pin")
    actions=picker.locator(".wb-nav-open")
    text=p.locator(".es-composer textarea").first
    row=lambda key:source.locator('[data-nav="'+key+'"]')
    key="chatcoder.nav-pins.v1"
    text.fill("缩窄后继续这条草稿")
    expect(source.locator("[data-nav]")).to_have_count(4)
    more.press("ArrowDown")
    expect(actions.first).to_be_focused()
    p.keyboard.press("ArrowRight")
    expect(pin.first).to_be_focused()
    p.keyboard.press("ArrowDown")
    expect(pin.last).to_be_focused()
    p.keyboard.press("Enter")
    expect(row("scheduled")).to_have_count(0)
    expect(pin.last).to_have_attribute("aria-pressed","false")
    expect(pin.last).to_be_focused()
    expect(row("skills")).to_be_visible()
    p.keyboard.press("Home")
    expect(actions.first).to_be_focused()
    actions.first.dispatch_event("keydown",dict(key="Escape",isComposing=True,keyCode=229,bubbles=True))
    expect(picker).to_be_visible()
    p.keyboard.press("Escape")
    expect(more).to_be_focused()
    expect(text).to_have_value("缩窄后继续这条草稿")
    p.reload()
    expect(more).to_be_visible()
    expect(row("scheduled")).to_have_count(0)
    more.press("ArrowUp")
    expect(picker.locator(".wb-nav-done")).to_be_focused()
    actions.last.click()
    expect(picker).to_have_count(0)
    expect(p.locator(".automation-grid").first).to_be_visible()
    expect(row("scheduled")).to_have_count(0)
    more.click()
    expect(actions.last).to_have_attribute("aria-current","page")
    expect(pin.last).to_have_attribute("aria-pressed","false")
    pin.last.click()
    expect(row("scheduled")).to_have_attribute("aria-current","page")
    picker.locator(".wb-nav-done").click()
    expect(more).to_be_focused()
    row("chat").click()
    expect(text).to_be_visible()
    stats={}
    for w,h in [(1380,820),(718,710),(640,660),(390,650),(320,560)]:
        p.set_viewport_size(dict(width=w,height=h))
        p.evaluate("""()=>{document.documentElement.dataset.theme="dark";
            document.documentElement.style.setProperty("--ui-font-size","18px")}""")
        p.wait_for_timeout(450)
        if p.locator(".app-pane-left[inert]").count():
            p.locator(".nav-cluster .sb-nav-arrow").first.click()
            p.wait_for_timeout(390)
        expect(more).to_be_visible()
        base=source.locator("button[data-nav],button.wb-nav-more").evaluate_all(hits)
        more.press("Enter")
        expect(actions.first).to_be_focused()
        p.wait_for_timeout(150)
        choices=picker.locator("button").evaluate_all(hits)
        stats[str(w)]=dict(nav=base,choices=choices)
        p.screenshot(path=str(c.out/(f"navigation-{w}.png")))
        print(w,len(base),len(choices),[o for o in base+choices if not o['hit'] or o['overflow']>1],flush=True)
        assert len(base)==5 and len(choices)==5
        assert all(o["hit"] and 0<=o["x"] and o["right"]<=w+1 and o["bottom"]<=h+1 and o["overflow"]<=1
                   for o in base+choices),stats[str(w)]
        p.keyboard.press("Escape")
        expect(more).to_be_focused()
        expect(picker).to_have_count(0)
    p.set_viewport_size(dict(width=1280,height=850))
    p.evaluate("k=>localStorage.setItem(k,JSON.stringify(['chat','skills','scheduled','search','bad']))",key)
    p.reload()
    expect(more).to_be_visible()
    expect(source.locator("[data-nav]")).to_have_count(2)
    expect(row("skills")).to_be_visible()
    expect(row("chat")).to_be_visible()
    more.click()
    actions.first.click()
    expect(p.locator(".cmd-center-input")).to_be_visible()
    p.keyboard.press("Escape")
    expect(row("search")).to_have_count(0)
    p.goto("http://local.ui/index.html?legacy=1")
    expect(p.locator(".sb-nav .sb-nav-item")).to_have_count(4)
    expect(more).to_have_count(0)
    (c.out/"navigation.json").write_text(json.dumps(stats,ensure_ascii=False,indent=2),encoding="utf8")
    print("pins, independent active route, restore, five widths, old shell passed")
