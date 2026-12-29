"""plan-20261216-letterpress：普通入口窗口区域。只按菜单与空设置目录，不触发系统窗口动作。"""
from pathlib import Path
import runpy
import re
from entry_matrix import expect,rect,resize,run,settle,shot

walk=runpy.run_path(str(Path(__file__).with_name("preferences-walk.browser.py")))
DURATION="""e=>Math.max(...getComputedStyle(e).transitionDuration.split(',').map(
    d=>parseFloat(d)*(d.trim().endsWith('ms')?1:1000)))"""


def on_screen(el):
    info=rect(el)
    assert not info["cut"] and not info["blocked"],info
    return info


def chrome(c):
    assert not c.qa
    p=c.page
    trigger=p.locator(".nav-cluster button[aria-haspopup=menu]").first
    menu=p.locator(".mode-switch-menu")
    choice=menu.get_by_role("menuitemradio")
    draft=p.locator(".chat-panel textarea:visible").first
    if draft.count() and draft.is_editable():
        draft.fill("页面改进 · 暂存")
    for w,h,font in [(1360,850,14),(640,600,14),(390,690,18),(320,480,18)]:
        resize(p,w,h)
        p.evaluate("size=>document.documentElement.style.setProperty('--ui-font-size',size+'px')",font)
        settle(p,240)
        before=on_screen(trigger)
        trigger.press("Enter")
        expect(choice).to_have_count(2)
        expect(choice.first).to_have_attribute("aria-checked","true")
        settle(p,180)
        items=[on_screen(i) for i in choice.all()]
        choice.first.press("End")
        expect(choice.last).to_be_focused()
        expect(choice.first).to_have_attribute("aria-checked","true")
        after=menu.evaluate("""e=>{
          const wrapper=e.closest('.n-popover--raw');
          return {spill:e.scrollWidth-e.clientWidth,transparent:getComputedStyle(e).backgroundColor,
             outer:wrapper?getComputedStyle(wrapper).boxShadow:null,
             selected:getComputedStyle(document.activeElement).outlineStyle,
             height:e.getBoundingClientRect().height};
        }""")
        if not (c.before or c.legacy):
            assert after["spill"]<=1 and p.locator("[data-window-navigation=vue]").count()==1
            assert after["outer"] in (None,"none") and after["selected"]=="solid",after
            p.keyboard.press("ArrowDown")
            expect(choice.first).to_be_focused()
            choice.first.dispatch_event("keydown",{"key":"Escape","isComposing":True})
            expect(choice.first).to_be_focused()
            p.keyboard.press("End")
        settle(p,100)
        shot(c,"mode-"+str(w))
        p.keyboard.press("Escape")
        expect(menu).not_to_be_visible()
        expect(trigger).to_be_focused()
        settle(p,240)
        post=on_screen(trigger)
        c.result[str(w)]=dict(trigger=before,menu=after,items=items,returnTo=post)
        assert post==before,(post,before)
    arrow=trigger.locator("svg").last
    normal=arrow.evaluate(DURATION)
    p.emulate_media(reduced_motion="reduce")
    settle(p,180)
    reduced=arrow.evaluate(DURATION)
    c.result["motion"]=[normal,reduced]
    p.emulate_media(forced_colors="active")
    trigger.press("Enter")
    expect(choice.first).to_be_visible()
    choice.first.press("End")
    expect(choice.last).to_be_focused()
    c.result["focus"]=choice.last.evaluate("e=>getComputedStyle(e).outlineStyle")
    shot(c,"focus-320")
    p.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    if not c.before:
        assert c.result["focus"]=="solid",c.result["focus"]
        assert normal>reduced and reduced<=1,(normal,reduced)
        trigger.press("ArrowUp")
        expect(choice.last).to_be_focused()
        choice.last.press("Home")
        choice.first.press("Enter")
        expect(trigger).to_be_focused()
        if draft.count() and draft.is_editable():
            expect(draft).to_have_value("页面改进 · 暂存")
    assert all(m=="GET" for m,_,_ in c.requests)


def nav(c):
    assert not c.qa
    p=c.page
    calls=[]
    p.route(re.compile(r"^https?://"),lambda route:walk["settings_route"](route,c.dist,calls,c.errors))
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    directory=p.locator(".settings-sidebar")
    search=directory.locator("input").first
    rows=directory.locator(".sb-list .sb-nav-item")
    expect(rows).to_have_count(21)
    toggle=p.locator(".nav-cluster .sb-nav-arrow[aria-expanded]").first
    if c.before and c.legacy and not search.count():
        c.result["searchPresent"]=False
        for w,h in [(1360,850),(640,660),(320,530)]:
            resize(p,w,h)
            if toggle.get_attribute("aria-expanded")!="true":
                toggle.click()
                settle(p,460)
            expect(rows).to_have_count(21)
            shot(c,"nofilter-"+str(w))
            c.result[str(w)]=dict(first=on_screen(rows.first))
        assert all(m=="GET" for m,_,_ in c.requests)
        return
    expect(search).to_be_visible()
    for w,h in [(1360,850),(640,660),(320,530)]:
        resize(p,w,h)
        if toggle.get_attribute("aria-expanded")!="true":
            toggle.click()
            settle(p,460)
        p.mouse.move(1,1)
        search.fill("使用统计")
        expect(rows).to_have_count(1)
        settle(p,300)
        shot(c,"filter-"+str(w))
        c.result[str(w)]=dict(search=on_screen(search),choice=on_screen(rows.first))
        if c.before:
            search.fill("")
        else:
            search.dispatch_event("keydown",{"key":"Enter","keyCode":229})
            expect(search).to_have_value("使用统计")
            search.press("ArrowDown")
            expect(rows.first).to_be_focused()
            rows.first.press("Escape")
            expect(search).to_be_focused()
            expect(rows).to_have_count(21)
            search.press("ArrowUp")
            expect(rows.last).to_be_focused()
            settle(p,240)
            c.result[str(w)]["tail"]=on_screen(rows.last)
            shot(c,"tail-"+str(w))
            rows.last.press("Home")
            expect(rows.first).to_be_focused()
            settle(p,240)
            c.result[str(w)]["head"]=on_screen(rows.first)
            search.fill("样例ABx-不存在")
            expect(rows).to_have_count(0)
            receipt=directory.get_by_role("status")
            expect(receipt).to_have_count(1)
            expect(receipt).to_have_text("未找到相关设置")
            expect(directory.locator(".wb-search-receipt kbd")).to_have_count(1)
            search.press("Enter")
            expect(search).to_be_focused()
            search.press("Escape")
            expect(search).to_have_value("")
            expect(rows).to_have_count(21)
            c.result[str(w)]["emptyStatus"]=True
    if not c.before:
        p.keyboard.press("Escape")
        expect(toggle).to_have_attribute("aria-expanded","false")
        expect(toggle).to_be_focused()
        p.keyboard.press("Enter")
        expect(search).to_be_focused()
        search.fill("使用统计")
        search.press("Enter")
        expect(toggle).to_have_attribute("aria-expanded","false")
        expect(p.locator(".ua-trend")).to_be_visible()
        p.get_by_role("button",name="退出设置",exact=True).click()
        expect(p.locator(".ua-trend")).not_to_be_visible()
        c.result["resumed"]=True
    assert all(m=="GET" for m,_,_ in c.requests)


if __name__=="__main__":
    run({"mode":(chrome,None),"navigation":(nav,None)})
