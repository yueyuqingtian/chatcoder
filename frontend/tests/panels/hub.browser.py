"""右栏标签、空态、宽窄屏和大字号。只打开合成项目和无桌面宿主的终端空态。"""
import re
from playwright.sync_api import expect
from panel_fixture import open_panel,button

def api(method,path,args,req):
    return None
import sys
ordinary = "--ordinary" in sys.argv
if ordinary:
    sys.argv.remove("--ordinary")
with open_panel("terminal",api,ordinary=ordinary) as c:
    page,panel=c.page,c.panel
    bar=panel.locator(".rp-tabs")
    tabs=bar.get_by_role("tab")
    launch=panel.locator(".wb-launch-grid")
    expect(tabs).to_have_count(1)
    tabs.first.locator(".rp-tab-close").click()
    expect(launch).to_be_visible()
    expect(launch.locator(".rp-launch-tile")).to_have_count(9)
    for w,h,dark in [(1560,920,False),(718,760,True),(640,680,True)]:
        page.set_viewport_size({"width":w,"height":h})
        page.emulate_media(color_scheme="dark" if dark else "light",reduced_motion="reduce" if dark else "no-preference")
        page.evaluate("""dark=>{
             document.documentElement.dataset.theme=dark?"dark":"light";
             document.documentElement.style.setProperty("--ui-font-size",dark?"18px":"14px");
        }""",dark)
        page.wait_for_timeout(850)
        if not panel.is_visible():
            page.locator(".wc-slot-panel button").first.click()
        expect(launch).to_be_visible()
        boxes=launch.locator(".rp-launch-tile").evaluate_all("""els=>els.map(el=>{
           const label=el.querySelector('.rp-launch-name');
           return [el.scrollWidth-el.clientWidth,label.scrollWidth-label.clientWidth,label.scrollHeight-label.clientHeight];
        })""")
        assert all(max(row)<=1 for row in boxes),(w,boxes)
        panel.screenshot(path=str(c.out/f"hub-{w}.png"))
    apps=button(launch,"微应用")
    apps.click()
    expect(apps).to_have_attribute("aria-expanded","true")
    expect(panel.get_by_role("group",name="已装微应用")).to_be_visible()
    apps.click()
    expect(apps).to_have_attribute("aria-expanded","false")
    launch.locator("[data-panel-key=terminal]").click()
    expect(tabs).to_have_count(1)
    for i in range(6):
        c.show("terminal")
    expect(tabs).to_have_count(7)
    expect(bar).to_have_class(re.compile("is-overflow"))
    expect(tabs.last).to_have_attribute("aria-selected","true")
    tabs.last.press("Home")
    expect(tabs.first).to_be_focused()
    tabs.first.press("ArrowLeft")
    expect(tabs.last).to_be_focused()
    tabs.last.locator(".rp-tab-close").press("Enter")
    expect(tabs).to_have_count(6)
    expect(bar.locator('[role="tab"][aria-selected="true"]')).to_be_focused()
    assert all(m=="GET" for m,_,_ in c.requests)
    print("launcher 3 sizes, dark 18px, app expansion, overflow, wrap and keyboard close passed",flush=True)
