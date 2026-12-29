"""真实入口与合成清单；不打开微应用、外置进程、服务或实际终端。"""
import json
import sys
from playwright.sync_api import expect
from panel_fixture import open_panel,button

if not __debug__:
    raise SystemExit("请启用断言")
def flag(key):
    if key in sys.argv:
        sys.argv.remove(key)
        return True
    return False
before=flag("--before")
legacy=flag("--legacy")
ordinary=flag("--ordinary")
native=not before and not legacy
apps=[dict(appId=f"reader{i:02d}",version="1.0.0",name=f"合成阅读 {i:02d}",entry="index.html",source="local")
      for i in range(37)]
def api(method,path,args,req):
    if method=="GET" and path=="/api/microapps":
        return {"apps":apps,"count":len(apps)}
    return None

with open_panel("terminal",api,ordinary=ordinary,legacy=legacy) as c:
    p,pane=c.page,c.panel
    add=button(pane,"新增标签")
    menu=pane.locator(".rp-menu-add")
    tabs=pane.locator(".rp-tabs").get_by_role("tab")
    active=pane.locator(".rp-tabs [role=tab][aria-selected=true]")
    def close():
        p.keyboard.press("Escape")
        expect(menu).not_to_be_visible()
        expect(pane).to_be_visible()
    expect(tabs).to_have_count(1)
    expect(menu).not_to_be_visible()
    add.press("Enter")
    items=menu.get_by_role("menuitem")
    rows=items.filter(has_text="合成阅读")
    expect(rows).to_have_count(12 if native else 37)
    totals=dict(legacy=legacy,native=native,ordinary=ordinary,totalApps=37,appMounts=rows.count(),
                firstFocus=items.first.evaluate("el=>document.activeElement===el"))
    if native:
        expect(items.first).to_be_focused()
        p.keyboard.press("ArrowDown")
        expect(items.nth(1)).to_be_focused()
        items.nth(1).evaluate("""el=>el.dispatchEvent(new KeyboardEvent("keydown",{
            key:"End",code:"End",isComposing:true,bubbles:true,cancelable:true}))""")
        expect(items.nth(1)).to_be_focused()
        p.keyboard.press("End")
        expect(items.last).to_be_focused()
        p.keyboard.press("ArrowDown")
        expect(items.first).to_be_focused()
        p.keyboard.press("ArrowUp")
        expect(items.last).to_be_focused()
        p.keyboard.press("Home")
        expect(items.first).to_be_focused()
        for i in [12,24,36]:
            menu.get_by_role("menuitem",name="下一页",exact=True).press("Enter")
            expect(rows.first).to_have_text(f"合成阅读 {i:02d}v1.0.0")
            expect(rows.first).to_be_focused()
        expect(rows).to_have_count(1)
        menu.get_by_role("menuitem",name="上一页").press("Enter")
        expect(rows).to_have_count(12)
    close()
    if native:
        expect(add).to_be_focused()
        add.press("ArrowDown")
        expect(items.first).to_be_focused()
        p.keyboard.press("Tab")
        expect(menu).not_to_be_visible()
        assert p.evaluate("document.activeElement!==document.body")
        add.press("ArrowUp")
        expect(items.last).to_be_focused()
        close()
        add.press("Enter")
        menu.locator('[data-panel-key="terminal"]').press("Enter")
        expect(tabs).to_have_count(2)
        expect(active).to_be_focused()
        active.evaluate("""el=>el.dispatchEvent(new KeyboardEvent("keydown",{
            key:"Delete",isComposing:true,bubbles:true,cancelable:true}))""")
        expect(tabs).to_have_count(2)
        active.press("Delete")
        expect(tabs).to_have_count(1)
        expect(active).to_be_focused()
        add.press("Enter")
        expect(menu).to_contain_text("最近关闭")
        p.keyboard.press("End")
        p.keyboard.press("Enter")
        expect(tabs).to_have_count(2)
        expect(active).to_be_focused()
        for _ in range(5):c.show("terminal")
        expect(tabs).to_have_count(7)
        all_tabs=button(pane,"全部标签")
        all_tabs.press("Enter")
        choose=pane.get_by_role("menu",name="全部标签")
        options=choose.get_by_role("menuitem")
        expect(options).to_have_count(7)
        expect(options.last).to_be_focused()
        p.keyboard.press("Home")
        p.keyboard.press("Enter")
        expect(tabs.first).to_be_focused()
        expect(tabs.first).to_have_attribute("aria-selected","true")
        totals["tabs"]=7
        sizes=[]
        for width,height in [(1560,920),(640,680),(390,690),(320,565)]:
            p.set_viewport_size({"width":width,"height":height})
            p.emulate_media(reduced_motion="reduce")
            p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
            p.wait_for_timeout(450)
            if not pane.is_visible():
                p.locator(".wc-slot-panel button").first.click()
            expect(add).to_be_visible()
            add.press("Enter")
            expect(items.first).to_be_focused()
            p.wait_for_timeout(240)
            size=menu.evaluate("""el=>{const r=el.getBoundingClientRect();return {
              width:r.width,overflow:el.scrollWidth-el.clientWidth,
              outside:Math.max(-r.x,r.right-innerWidth,-r.y,r.bottom-innerHeight,0)
            }}""")
            assert size["overflow"]<=1 and size["outside"]<=1,(width,size)
            sizes.append(dict(viewport=width,**size))
            menu.screenshot(path=str(c.out/f"menu-{width}.png"))
            close()
            expect(add).to_be_focused()
        totals["sizes"]=sizes
    assert all(method=="GET" for method,_,_ in c.requests)
    (c.out/"navigation.json").write_text(json.dumps(totals,indent=2,ensure_ascii=False),encoding="utf8")
    print(totals)
