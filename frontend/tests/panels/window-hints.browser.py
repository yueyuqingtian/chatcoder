"""普通包键盘和指针均应看见图标说明；切换动作/禁用/退出后不得留下旧提示。"""
from panel_fixture import open_panel
from playwright.sync_api import expect
import json,sys
if not __debug__:raise SystemExit("请启用断言")
if "--ordinary" in sys.argv:sys.argv.remove("--ordinary")
with open_panel("terminal",lambda *_:None,ordinary=True) as c:
    p=c.page
    tip=p.locator(".wb-window-hint[role=tooltip]")
    mode=p.locator(".wb-mode-switch")
    nav=p.locator(".nav-cluster .sb-nav-arrow").first
    panel=p.locator(".wc-slot-panel button")
    full=p.locator(".wc-slot-fs button")
    def inspect(target):
        expect(tip).to_be_visible()
        expect(tip).to_have_text(target.get_attribute("aria-label"))
        assert tip.evaluate("e=>{const r=e.getBoundingClientRect();return r.left>=-1&&r.right<=innerWidth+1}"),target
    mode.focus()
    p.keyboard.press("Tab")
    expect(nav).to_be_focused()
    inspect(nav)
    nav.dispatch_event("keydown",dict(key="Escape",isComposing=True,keyCode=229,bubbles=True))
    expect(tip).to_be_visible()
    p.keyboard.press("Escape")
    expect(tip).to_have_count(0)
    expect(nav).to_be_focused()
    p.keyboard.press("Tab")
    p.mouse.move(80,500)
    full.hover()
    inspect(full)
    full.click()
    expect(tip).to_have_count(0)
    expect(full).to_have_attribute("aria-pressed","true")
    full.click()
    expect(full).to_have_attribute("aria-pressed","false")
    p.mouse.move(600,340)
    panel.hover()
    inspect(panel)
    panel.click()
    expect(panel).to_have_attribute("aria-expanded","false")
    expect(tip).to_have_count(0)
    expect(full).to_have_attribute("tabindex","-1")
    disabled=p.locator(".win-cluster > button:disabled")
    expect(disabled).to_have_count(3)
    for btn in disabled.all():
        btn.hover()
        p.wait_for_timeout(520)
        expect(tip).to_have_count(0)
    data=dict(keyboard=True,ime=True,escape=True,pointer=True,disabled=3,legacy=False)
    print(data)
    (c.out/"window-hints.json").write_text(json.dumps(data,indent=2),encoding="utf8")
