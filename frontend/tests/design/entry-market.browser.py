"""市场旧入口与默认入口对照。仅读目录、填写并取消，不安装或访问任何真实站点与本机项目。"""
from entry_matrix import button,expect,market,rect,resize,run,settle,shot


def catalogue(c):
    p=c.page
    market(c)
    top=p.locator(".mkt-topbar")
    search=top.get_by_label("搜索市场",exact=True)
    cards=p.locator(".mkt-card")
    dialog=p.get_by_role("dialog")
    expect(cards).to_have_count(40)
    search.fill("项目文档")
    expect(cards).to_have_count(1)
    expect(cards).to_contain_text("匹配：项目文档")
    search.fill("")
    expect(cards).to_have_count(40)
    c.result["queryResults"]=[40,1,40]
    for i,kind in enumerate(["builtin","local","remote"]):
        label=f"样本 {i:04}"
        cards.nth(i).locator(".mkt-card-name").click()
        expect(dialog).to_contain_text(label)
        expect(dialog).to_contain_text("句读、缩进")
        if i<2:
            expect(button(dialog,"停用" if i else "启用")).to_be_enabled()
            manager=dialog.get_by_text("前往管理",exact=False)
            expect(manager).to_be_visible()
            expect(button(dialog,"卸载")).to_have_count(i)
            if i:
                expect(button(dialog,"卸载")).to_be_enabled()
                button(dialog,"卸载").click()
                p.locator(".ui-dialog-footer").get_by_text("取消",exact=True).last.click()
                expect(dialog).to_have_count(1)
                expect(dialog).to_contain_text(label)
                c.result["removeCancelled"]=True
        else:
            expect(button(dialog,"安装到本机")).to_be_enabled()
        c.result[kind]=dialog.locator("button:visible").all_inner_texts()
        shot(c,kind)
        p.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
    button(top,"已安装").click()
    for label in ["插件目录演示","文档复核","连接样本"]:
        expect(p.get_by_text(label,exact=True).first).to_be_visible(timeout=10000)
    shot(c,"installed")
    button(p,"返回工作区").click()
    expect(cards.first).to_be_visible()
    expect(cards.first).to_contain_text("样本 0000")
    c.result["restored"]="market"
    assert all(m=="GET" for m,_,_ in c.requests)
    print("catalogue detail and manager return",c.legacy,flush=True)


def imports(c):
    p=c.page
    market(c)
    p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
    top=p.locator(".mkt-topbar")
    kinds=top.locator('[aria-label="拓展类型"] button')
    dialog=p.get_by_role("dialog")
    widths=((1360,850),(640,640),(390,640),(320,600))
    for k,open_text,accept in [(0,"安装插件","安装"),(1,"导入技能","导入")]:
        resize(p,1360,850)
        kinds.nth(k).click()
        button(top,open_text).click()
        expect(dialog).to_be_visible()
        action=button(dialog,accept)
        expect(action).to_be_disabled()
        fields=dialog.locator("input:visible")
        expect(fields).to_have_count(2)
        path="D:/sample/notes.md" if k else "D:/sample/site"
        fields.first.fill(path)
        expect(action).to_be_enabled()
        if k:
            button(dialog,"复制到应用目录").click()
            expect(button(dialog,"扫描本机技能目录")).to_be_visible()
        fields.last.fill("https://example.invalid/test")
        expect(fields.first).to_have_value("")
        fields.first.fill(path)
        expect(fields.last).to_have_value("")
        states=c.result[open_text]={}
        for w,h in widths:
            resize(p,w,h)
            expect(fields.first).to_have_value(path)
            expect(action).to_be_enabled()
            for tag,item in [("ok",action),("cancel",button(dialog,"取消"))]:
                item.scroll_into_view_if_needed()
                info=rect(item)
                states.setdefault(str(w),{})[tag]=info
                assert not info["blocked"] and not info["cut"],(open_text,w,tag,info)
            if w<=390:shot(c,("skill" if k else "plugin")+"-"+str(w))
        button(dialog,"取消").click()
        expect(dialog).to_have_count(0)
    resize(p,1360,850)
    kinds.nth(2).click()
    expect(button(top,"添加连接器")).to_be_visible()
    kinds.nth(3).click()
    package=button(top,"导入微应用包")
    for w,h in widths:
        resize(p,w,h)
        info=rect(package)
        assert not info["blocked"] and not info["cut"],(w,info)
        c.result.setdefault("microapp",{})[str(w)]=info
    with p.expect_file_chooser(timeout=4000) as picker:package.click()
    chooser=picker.value
    accept=chooser.element.get_attribute("accept")
    assert {".ccapp",".zip"}.issubset(accept.split(",")),accept
    c.result["chooser"]=accept
    chooser.set_files([])
    settle(p)
    shot(c,"cancelled-package")
    assert all(m=="GET" for m,_,_ in c.requests)
    print("cancelled imports, 4 widths",c.legacy,flush=True)


if __name__=="__main__":
    run({"catalogue":(catalogue,None),"imports":(imports,None)})
