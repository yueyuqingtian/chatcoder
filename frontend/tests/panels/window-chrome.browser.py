"""普通壳与旧壳：窗口导航只接合成会话，无桌面 IPC、文件读取或真实操作。"""
import sys,json
from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("请启用断言")
legacy="--legacy" in sys.argv
if legacy:sys.argv.remove("--legacy")
if "--ordinary" in sys.argv:sys.argv.remove("--ordinary")
def api(*_):return None

with open_panel("terminal",api,legacy=legacy,ordinary=True) as c:
    p=c.page
    shell=p.locator(".app-shell")
    mode=p.locator(".nav-cluster > .btn")
    menu=p.locator(".mode-switch-menu")
    def draft():return p.locator(".chat-panel textarea.composer-input").first
    text="未发送的草稿a"
    draft().fill(text)
    for attr in ["data-window-controls","data-window-navigation"]:
        expect(p.locator("["+attr+"=vue]")).to_have_count(0 if legacy else 1)
    expect(p.locator(".win-cluster > button:disabled")).to_have_count(3)
    expect(p.locator(".win-cluster button[aria-label]")).to_have_count(5)
    panel=p.locator(".wc-slot-panel button")
    full=p.locator(".wc-slot-fs button")
    expect(panel).to_have_attribute("aria-expanded","true")
    full.click()
    expect(full).to_have_attribute("aria-pressed","true")
    full.click()
    expect(full).to_have_attribute("aria-pressed","false")
    panel.click()
    expect(panel).to_have_attribute("aria-expanded","false")
    expect(full).to_have_attribute("tabindex","-1")
    expect(draft()).to_have_value(text)
    panel.click()
    expect(panel).to_have_attribute("aria-expanded","true")
    mode.focus()
    p.keyboard.press("Enter")
    expect(menu).to_be_visible()
    expect(mode).to_have_attribute("aria-expanded","true")
    expect(shell).to_have_attribute("data-mode-menu","open")
    p.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    expect(mode).to_be_focused()
    if not legacy:
        for key,edge in [("ArrowUp",1),("ArrowDown",0)]:
            mode.press(key)
            entries=menu.get_by_role("menuitemradio")
            expect(entries).to_have_count(2)
            expect(entries.nth(edge)).to_be_focused()
            entries.nth(edge).evaluate("""el=>el.dispatchEvent(new KeyboardEvent(
              'keydown',{key:'Escape',bubbles:true,cancelable:true,isComposing:true}))""")
            expect(menu).to_be_visible()
            p.keyboard.press("End")
            expect(entries.nth(1)).to_be_focused()
            p.keyboard.press("ArrowDown")
            expect(entries.nth(0)).to_be_focused()
            p.keyboard.press("ArrowUp")
            expect(entries.nth(1)).to_be_focused()
            p.keyboard.press("Home")
            expect(entries.nth(0)).to_be_focused()
            p.keyboard.press("Escape")
            expect(mode).to_be_focused()
        mode.click()
        p.keyboard.press("Tab")
        expect(menu).to_be_hidden()
        expect(p.locator(".nav-cluster .sb-nav-arrow").first).to_be_focused()
    expect(draft()).to_have_value(text)
    boxes=[]
    for width in [1560,640,390,320]:
        p.set_viewport_size({"width":width,"height":700})
        p.wait_for_timeout(280)
        mode.click()
        expect(menu).to_be_visible()
        p.wait_for_timeout(180)
        bounds=menu.bounding_box()
        assert bounds["x"]>=-1 and bounds["x"]+bounds["width"]<=width+1,bounds
        assert menu.evaluate("el=>el.scrollWidth-el.clientWidth")<=1
        boxes.append([width,bounds])
        p.screenshot(path=str(c.out/f"mode-{width}.png"))
        p.keyboard.press("Escape")
        expect(menu).to_be_hidden()
        expect(mode).to_be_focused()
    expect(draft()).to_have_value(text)
    print(json.dumps(dict(legacy=legacy,boxes=boxes,draft=True,full=True,buttons=5)))
