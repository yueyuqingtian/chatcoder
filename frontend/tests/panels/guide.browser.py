"""右栏只读合成场景：仅使用空终端占位，绝不接触主机。"""
import json,sys
from panel_fixture import open_panel,button
from playwright.sync_api import expect

if not __debug__:raise SystemExit("请启用断言")
def take(flag):
    if flag not in sys.argv:return False
    sys.argv.remove(flag)
    return True

ordinary=take("--ordinary")
legacy=take("--legacy")
def api(*_):return None

with open_panel("terminal",api,legacy=legacy,ordinary=ordinary) as c:
    p,pane=c.page,c.panel
    def close_tab():
        pane.locator('.rp-tabs [role="tab"][aria-selected=true] .rp-tab-close').click()
        expect(pane.locator(".rp-launch")).to_be_visible()
    close_tab()
    trigger=button(pane,"管理快捷入口")
    if legacy:
        expect(trigger).to_have_count(0)
        expect(pane.locator(".rp-launch-tile")).to_have_count(9)
        print("legacy: no guide action, 9 launch entries")
    else:
        grid=pane.locator(".wb-launch-grid")
        def tool(key):return grid.locator('[data-panel-key="'+key+'"]')
        def keys():return grid.locator("[data-panel-key]").evaluate_all("els=>els.map(el=>el.dataset.panelKey)")
        guide=pane.locator('[data-slot="sidebar.right.tab.guide.actions"]')
        def manage():
            trigger.press("Enter")
            expect(guide.locator(":scope > [data-slot-item]")).to_have_count(1)
            expect(guide.locator(".wb-guide-pin").first).to_be_focused()
            expect(guide.locator(".wb-guide-pin")).to_have_count(7)
            expect(guide.get_by_role("button",name="固定 文件")).to_have_count(0)
        def toggle(key):
            pin=button(guide,"固定 "+key)
            previous=pin.get_attribute("aria-pressed")
            pin.press("Enter")
            expect(pin).to_have_attribute("aria-pressed","false" if previous=="true" else "true")
        before=keys()
        assert len(before)==9,before
        manage()
        p.keyboard.press("End")
        expect(guide.locator(".wb-guide-pin").last).to_be_focused()
        p.keyboard.press("Home")
        expect(guide.locator(".wb-guide-pin").first).to_be_focused()
        target=tool("terminal")
        oldname=guide.locator(".wb-guide-open").nth(before.index("terminal")).inner_text().strip()
        toggle(oldname)
        p.keyboard.press("Escape")
        expect(trigger).to_be_focused()
        expect(target).to_have_count(0)
        expect(tool("files")).to_be_visible()
        # 隐藏快捷入口不影响加号目录；新标签和返回后仍保留偏好。
        c.show("terminal")
        close_tab()
        expect(target).to_have_count(0)
        manage()
        button(guide,"打开 "+oldname).press("Enter")
        expect(pane.locator('.rp-tabs [data-panel-key="terminal"]')).to_be_visible()
        close_tab()
        expect(target).to_have_count(0)
        manage()
        toggle(oldname)
        button(pane,"完成管理").press("Enter")
        expect(target).to_be_focused()
        target.press("Alt+ArrowUp")
        expect(target).to_be_focused()
        moved=keys()
        assert moved.index("terminal")==before.index("terminal")-1 and moved.index("files")==before.index("files")
        for w,h in [(1560,920),(640,680),(390,690),(320,568)]:
            p.set_viewport_size({"width":w,"height":h})
            p.emulate_media(reduced_motion="reduce")
            p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
            p.wait_for_timeout(350)
            if not pane.is_visible():p.locator(".wc-slot-panel button").first.click()
            manage()
            assert guide.evaluate("el=>el.scrollWidth-el.clientWidth")<=1
            pane.screenshot(path=str(c.out/f"guide-{w}.png"))
            p.keyboard.press("Escape")
            expect(trigger).to_be_focused()
        manage()
        button(pane,"恢复默认").click()
        button(pane,"完成管理").click()
        assert before==keys()
        assert all(method=="GET" for method,_,_ in c.requests)
        result=dict(original=before,moved=moved,restored=keys(),writes=0,legacy=False)
        (c.out/"guide.json").write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
        print(result)
