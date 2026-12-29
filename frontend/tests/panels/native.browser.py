"""浏览器空白标签和无桌面宿主路径。所有调用仅停留在 Playwright 合成页面和内存服务。"""
from playwright.sync_api import expect
from panel_fixture import button,open_panel

def api(method,path,args,req):
    if method=="GET" and path=="/api/microapps":
        return {"apps":[{"appId":"reading","version":"1.0.0","name":"合成阅读","entry":"index.html","source":"local"}],"count":1}
    return None

import sys
ordinary = "--ordinary" in sys.argv
if ordinary:
    sys.argv.remove("--ordinary")
with open_panel("browser",api,ordinary=ordinary) as c:
    page,panel=c.page,c.panel
    bar=panel.locator(".wb-browse-tabs")
    tabs=bar.get_by_role("tab")
    expect(tabs).to_have_count(1)
    expect(button(bar,"恢复最近关闭的标签页")).to_be_disabled()
    expect(button(panel,"截图标注")).to_be_disabled()
    expect(button(panel,"下载")).to_be_disabled()
    expect(button(panel,"前进")).to_be_disabled()
    expect(button(panel,"后退")).to_be_disabled()
    button(bar,"新建标签页").click()
    button(bar,"新建标签页").click()
    expect(tabs).to_have_count(3)
    expect(page.get_by_role("combobox",name="网址",exact=True)).to_be_focused()
    expect(tabs.last).to_have_attribute("aria-selected","true")
    tabs.last.press("Home")
    expect(tabs.first).to_have_attribute("aria-selected","true")
    expect(tabs.first).to_be_focused()
    tabs.first.press("ArrowRight")
    expect(tabs.nth(1)).to_have_attribute("aria-selected","true")
    tabs.nth(1).press("Shift+F10")
    menu=page.get_by_role("menu").filter(has_text="固定标签")
    items=menu.get_by_role("menuitem")
    expect(items.first).to_be_focused()
    page.keyboard.press("ArrowDown")
    expect(items.nth(1)).to_be_focused()
    page.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    expect(tabs.nth(1)).to_be_focused()
    expect(tabs).to_have_count(3)
    tabs.nth(1).press("Shift+F10")
    page.get_by_text("固定标签",exact=True).click()
    expect(tabs.first.locator(".bp-tab-pin")).to_have_count(1)
    tabs.first.click(button="middle")
    expect(tabs).to_have_count(3)
    tabs.last.click(button="middle")
    expect(tabs).to_have_count(2)
    tabs.first.dblclick()
    expect(tabs.first.locator(".bp-tab-pin")).to_have_count(0)
    tabs.first.get_by_role("button").click()
    expect(tabs).to_have_count(1)
    panel.screenshot(path=str(c.out/"browser.png"))
    print("browser tabs: create, keyboard selection, context, pin, middle, double-click and close passed",flush=True)
    c.show("terminal")
    terminal=panel.locator('[data-panel-key=terminal][role=tabpanel] .wb-native-empty')
    expect(terminal).to_contain_text("终端需要桌面版环境")
    assert terminal.bounding_box()["height"]>150
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(410)
    toggle=page.locator(".wc-slot-panel button").first
    if toggle.get_attribute("aria-expanded")!="true":
        toggle.click()
    expect(panel).to_be_visible()
    outer=panel.locator(".rp-tabs").get_by_role("tab")
    outer.last.press("Home")
    expect(outer.first).to_have_attribute("aria-selected","true")
    page.wait_for_timeout(380)
    expect(outer.first).to_be_focused()
    page.keyboard.press("End")
    expect(outer.last).to_have_attribute("aria-selected","true")
    expect(outer.last).to_be_focused()
    page.set_viewport_size({"width":1360,"height":860})
    expect(panel).to_be_visible()
    panel.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
    page.locator(".rp-menu-add").get_by_text("合成阅读",exact=True).click()
    micro=panel.locator('[data-panel-key=microapp][role=tabpanel] .wb-native-empty')
    expect(micro).to_be_visible()
    assert micro.bounding_box()["height"]>150
    assert not page.locator("webview").count()
    panel.screenshot(path=str(c.out/"micro.png"))
    assert all(m=="GET" for m,_,_ in c.requests)
    print("offline shell and microapp fallback heights, no guest or external action passed",flush=True)
