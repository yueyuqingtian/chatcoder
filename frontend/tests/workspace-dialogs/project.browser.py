"""真实首次选择与目录回退，不打开本机选择器，不写入项目。"""
from workspace_fixture import workspace,button,check,expect,parse_qs,urlsplit

with workspace() as state:
    page=state.page
    picks=[]
    reads=[]
    page.route("http://local.ui/api/utils/pick-directory",lambda r:picks.append(r))
    def listing(r):
        name=parse_qs(urlsplit(r.request.url).query).get("path",[""])[0]
        reads.append(name)
        data=dict(path=name,parent="" if name else None,places=[],crumbs=[],entries=[],truncated=False)
        if not name:data.update(entries=[dict(name="临时卷",path="D:/sample")])
        else:
            data["crumbs"]=[dict(name="临时卷",path="D:/sample")]
            if name=="D:/sample":
                data["entries"]=[dict(name=f"项目 {i:04}",path=f"{name}/项目 {i:04}") for i in range(1000)]
            else:
                data["parent"]="D:/sample"
        r.fulfill(json=data)
    page.route("http://local.ui/api/utils/browse-dirs?*",listing)
    add=button(page,"添加项目")
    dialog=page.locator(".pd-dialog")
    drop=dialog.locator(".pd-drop")
    add.click()
    expect(dialog.locator(".wb-project-fields .pd-name-input")).to_be_visible()
    await_pick=lambda:page.wait_for_timeout(180)
    drop.click()
    await_pick()
    assert len(picks)==1
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    add.click()
    expect(drop).to_be_enabled()
    picks.pop().fulfill(json={"path":"D:/sample/过期项目"})
    page.wait_for_timeout(200)
    expect(drop).to_be_visible()
    expect(button(dialog,"创建")).to_be_disabled()
    drop.click()
    await_pick()
    picks.pop().fulfill(json={"path":None,"unsupported":True})
    browser=dialog.get_by_role("group",name="选择文件夹")
    button(browser,"临时卷").click()
    rows=browser.locator("[data-dir-index]")
    expect(rows).to_have_count(32)
    rows.first.press("End")
    expect(rows.last).to_have_text("项目 0999")
    expect(rows.last).to_be_focused()
    search=browser.get_by_role("textbox",name="筛选当前目录")
    search.fill("0578")
    expect(rows).to_have_count(1)
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(280)
    check(dialog)
    page.screenshot(path=str(state.out/"folders-640.png"))
    rows.first.press("Enter")
    expect(browser).to_contain_text("这里没有子文件夹")
    button(browser,"选择此文件夹").click()
    name=dialog.get_by_role("textbox",name="项目名称")
    expect(name).to_have_value("项目 0578")
    name.fill("自定义文本")
    name.evaluate("e=>e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,bubbles:true}))")
    expect(name).to_have_value("自定义文本")
    icons=dialog.get_by_role("radiogroup",name="项目图标")
    colors=dialog.get_by_role("radiogroup",name="图标颜色")
    for group in (icons,colors):
        group.get_by_role("radio",checked=True).press("End")
        expect(group.get_by_role("radio").last).to_have_attribute("aria-checked","true")
        expect(group.get_by_role("radio").last).to_be_focused()
    switch=dialog.get_by_role("switch",name="建立项目索引")
    switch.press("Space")
    expect(switch).to_have_attribute("aria-checked","false")
    button(dialog,"移除文件夹").click()
    expect(name).to_have_value("自定义文本")
    expect(button(dialog,"创建")).to_be_disabled()
    check(dialog)
    page.screenshot(path=str(state.out/"project-640.png"))
    assert reads==["","D:/sample","D:/sample/项目 0578"],reads
    print("old picker ignored, 1000 folders/32 mounted, End, search, IME and appearance passed")
