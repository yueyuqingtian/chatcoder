"""工具箱必须可点；小窗覆盖、键盘、钉住、拖出、改尺寸回归。只用离线面板夹具。"""
from pathlib import Path
import sys,json
from playwright.sync_api import expect

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"panels"))
from panel_fixture import open_panel
ordinary="--ordinary" in sys.argv
if ordinary:sys.argv.remove("--ordinary")
baseline="--baseline" in sys.argv
if baseline:sys.argv.remove("--baseline")
hits="""nodes=>nodes.map(e=>{
 const b=e.getBoundingClientRect();
 const owner=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
 return [e.dataset.panelKey||e.className,e.contains(owner),owner?.className||''];
})"""


def drag(page,handle,dx,dy):
    box=handle.bounding_box()
    x=box["x"]+14
    y=box["y"]+box["height"]/2
    page.mouse.move(x,y)
    page.mouse.down()
    page.mouse.move(x+dx,y+dy,steps=8)
    page.mouse.up()
    page.wait_for_timeout(230)


with open_panel("terminal",lambda *_:None,ordinary=ordinary) as c:
    p,panel=c.page,c.panel
    panel.locator(".rp-tab-close").first.click()
    tiles=panel.locator(".wb-launch-grid .rp-launch-tile")
    expect(tiles).to_have_count(9)
    result={}
    for w,h in [(1560,920),(718,760),(640,680)]:
        p.set_viewport_size({"width":w,"height":h})
        p.emulate_media(color_scheme="dark",reduced_motion="reduce")
        p.evaluate("""()=>{document.documentElement.dataset.theme='dark';
              document.documentElement.style.setProperty('--ui-font-size','18px')}""")
        p.wait_for_timeout(440)
        if not panel.is_visible():p.locator(".wc-slot-panel button").first.click()
        p.mouse.move(10,150)
        p.wait_for_timeout(480)
        stats=tiles.evaluate_all(hits)
        result[str(w)]=stats
        count=sum(x[1] for x in stats)
        print("visible tile centres",w,count,len(stats),flush=True)
        p.screenshot(path=str(c.out/("entry-"+str(w)+".png")))
        if not baseline:assert count==len(stats)==9,stats
    (c.out/"all-hits.json").write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
    if not baseline:
        # plan-20261216-split-ink：临时工具抽屉不再修改全屏偏好。小窗是全屏专属，
        # 先核实收窄时的抽屉和全屏入口，再通过真实按钮进入小窗，不能依赖自动全屏。
        expect(p.locator(".wb-inspector-drawer")).to_be_visible()
        expect(p.locator(".app-center")).to_have_attribute("inert","")
        fullscreen=p.locator(".wc-slot-fs button")
        expect(fullscreen).to_be_visible()
        assert fullscreen.evaluate_all(hits)[0][1]
        fullscreen.click()
        expect(p.locator(".app-pane-right.fullscreen")).to_be_visible()
        expect(p.locator(".wb-inspector-drawer")).to_have_count(0)
        dock=panel.locator(".rp-chat-dock .mini-chat-pill")
        win=p.locator(".mini-chat")
        box=win.locator(".mini-chat-input")
        expect(dock).to_be_visible()
        assert dock.evaluate_all(hits)[0][1]
        assert not p.evaluate("localStorage.getItem('chatcoder.miniChat')")
        dock.press("Enter")
        expect(box).to_be_focused()
        box.fill("记住这一句，尚未发送")
        box.dispatch_event("keydown",dict(key="Escape",isComposing=True,keyCode=229))
        expect(box).to_be_visible()
        p.keyboard.press("Escape")
        expect(dock).to_be_focused()
        dock.press("Space")
        expect(box).to_have_value("记住这一句，尚未发送")
        pin=win.get_by_role("button",name="常驻显示")
        pin.click()
        p.mouse.click(20,148)
        expect(pin).to_have_attribute("aria-pressed","true")
        assert p.evaluate("localStorage.getItem('chatcoder.miniChat')")=="pinned"
        p.set_viewport_size({"width":920,"height":850})
        p.wait_for_timeout(450)
        if win.is_visible():
            drag(p,win.locator(".mini-chat-head"),-320,-180)
            p.set_viewport_size({"width":640,"height":665})
            p.wait_for_timeout(500)
            rect=win.bounding_box()
            print("resized pinned",rect,flush=True)
            assert rect["x"]>=0 and rect["y"]>=0 and rect["x"]+rect["width"]<=640 and rect["y"]+rect["height"]<=665
        else:
            p.set_viewport_size({"width":640,"height":665})
            p.wait_for_timeout(450)
            if not panel.is_visible():p.locator(".wc-slot-panel button").first.click()
        expect(win).to_be_visible()
        win.get_by_role("button",name="收起对话小窗").press("Enter")
        expect(dock).to_be_focused()
        drag(p,dock,-60,178)
        expect(dock).to_have_count(0)
        free=p.locator(".mini-chat-pill")
        expect(free).to_be_visible()
        free.press("Enter")
        expect(win).to_be_visible()
        p.keyboard.press("Escape")
        expect(free).to_be_focused()
        assert p.evaluate("!!localStorage.getItem('chatcoder.miniChat.pillAnchor')")
        assert all(m=="GET" for m,_,_ in c.requests)
        print("entry, IME, Escape focus, retained draft, pin, keyboard, drag passed",flush=True)
