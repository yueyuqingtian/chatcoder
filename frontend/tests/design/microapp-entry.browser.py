"""从右栏和 / 菜单选择「去拓展里安装」必须直接抵达微应用导入，而不是无此操作的已安装列表。"""
from entry_matrix import button,expect,rect,resize,run,settle,shot,sidebar


def issue(c,route,width):
    p=c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    area=p.locator(".app-center .chat-panel textarea.composer-input").first
    expect(area).to_be_visible()
    draft="按工作日记录。"
    area.fill(draft)
    resize(p,width,640 if width<1000 else 850)
    if route=="slash":
        area.fill(draft+" /")
        go=button(p.locator(".command-menu"),"去拓展里安装")
    else:
        pane=p.locator(".app-pane-right:not(.collapsed)")
        if not pane.is_visible():p.locator(".wc-slot-panel button").first.click()
        expect(pane.locator(".rp-launch-tile").first).to_be_visible()
        if route=="tile":
            pane.locator(".rp-launch-tile.is-app").click()
            go=button(pane,"去拓展里安装")
        else:
            button(pane,"新增标签").click()
            go=p.locator(".rp-menu-add").get_by_role("menuitem",name="去拓展里安装")
    expect(go).to_be_visible()
    if route=="menu":go.press("Enter")
    else:go.click()
    importer=button(p.locator(".mkt-topbar"),"导入微应用包")
    add=button(p,"添加").first
    if c.before:
        expect(add).to_be_visible()
        add.click()
        expect(p.get_by_text("安装插件（目录 / Git）",exact=True).first).to_be_visible()
        c.result["installedList"]=p.get_by_text("插件目录演示",exact=True).count()>0
        c.result["install"]=p.get_by_text("导入微应用包",exact=True).count()
        print("destination",c.legacy,route,c.result,flush=True)
        shot(c,"before")
        return
    expect(importer).to_be_visible(timeout=12000)
    expect(p.get_by_text("「导入微应用包」",exact=False).first).to_be_visible()
    settle(p,600)
    c.result["import"]=rect(importer)
    assert not c.result["import"]["cut"] and not c.result["import"]["blocked"],c.result
    shot(c,"market")
    with p.expect_file_chooser(timeout=5000) as picker:importer.click()
    file=picker.value
    c.result["accept"]=file.element.get_attribute("accept")
    assert {".ccapp",".zip"}.issubset(c.result["accept"].split(","))
    file.set_files([])
    settle(p)
    expect(importer).to_be_visible()
    resize(p,1360,850)
    sidebar(p)
    p.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
    expect(area).to_be_visible(timeout=10000)
    settle(p,450)
    assert area.input_value().startswith(draft),area.input_value()
    c.result["draftRetained"]=True
    assert all(m=="GET" for m,_,_ in c.requests)
    c.result["writes"]=0
    print("microapp importer cancelled",route,width,c.legacy,flush=True)


if __name__=="__main__":
    run({"tile":(lambda c:issue(c,"tile",640),None),
         "menu":(lambda c:issue(c,"menu",1360),None),
         "slash":(lambda c:issue(c,"slash",390),None)})
