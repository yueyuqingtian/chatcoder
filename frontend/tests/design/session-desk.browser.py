"""plan-20261216-letterpress：正式入口合成会话，菜单不执行写操作，键盘只预览和取消。"""
from entry_matrix import button, expect, rect, resize, run, settle, shot

DRAFT = "请先看这个文件，再检查上次停留的位置。"
MS = """e=>{const s=getComputedStyle(e);
const t=value=>value.split(',').map(x=>parseFloat(x)*(x.includes('ms')?1:1000));
return Math.max(...t(s.transitionDuration),...t(s.animationDuration))}"""


def open_session(c):
    p = c.page
    assert not c.qa
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    settle(p)
    return p


def assert_live(ctrl):
    item = rect(ctrl)
    assert not item["cut"] and not item["blocked"], (ctrl,item)
    return item


def assert_focus(ctrl):
    expect(ctrl).to_be_focused()
    assert ctrl.evaluate("e=>e.matches(':focus-visible') && getComputedStyle(e).outlineStyle!=='none'")
    return assert_live(ctrl)


def title(c):
    p = open_session(c)
    more = p.locator(".titlebar-more-btn").first
    menu = p.locator(".titlebar-pop")
    folder = p.locator(".titlebar-folder-combo").first
    rename = p.locator(".titlebar-rename")
    name = p.locator(".titlebar-workspace-title")
    area = p.locator(".app-center .chat-panel textarea.composer-input").first
    toolbar = p.locator(".app-center .chat-panel-composer .cc-toolbar").first
    plus = toolbar.locator(".cc-plus")
    send = toolbar.locator(".cc-send")
    area.fill(DRAFT)
    original = area.element_handle()
    old = name.inner_text()
    verify = not c.before and not c.legacy
    for width,height in [(1360,850),(640,720),(390,690),(320,650)]:
        resize(p,width,height)
        p.mouse.move(1,1)
        settle(p,200)
        key = str(width)
        result = c.result[key] = dict(title=rect(name),more=rect(more),folder=rect(folder),input=rect(area),
                                      send=rect(send),plus=rect(plus),header=more.evaluate(MS))
        shot(c,key+"-draft")
        more.click()
        expect(menu).to_be_visible()
        settle(p,200)
        shot(c,key+"-session")
        p.keyboard.press("Escape")
        expect(menu).not_to_be_visible()
        if verify:
            for ctrl in (more,folder,area,send,plus):
                assert_live(ctrl)
            assert area.evaluate("(e,o)=>e===o",original)
            expect(area).to_have_value(DRAFT)
            expect(name).to_have_text(old)
            assert name.evaluate("e=>e.clientWidth>=parseFloat(getComputedStyle(e).fontSize)*2")
            more.press("ArrowDown")
            options = menu.locator("button[role=menuitem]:enabled")
            assert_focus(options.first)
            p.keyboard.press("End")
            assert_focus(options.last)
            p.keyboard.press("Escape")
            result["menuRestore"]=assert_focus(more)
            folder.press("ArrowUp")
            assert_focus(options.last)
            p.keyboard.press("Home")
            assert_focus(options.first)
            p.keyboard.press("Escape")
            result["externalRestore"]=assert_focus(folder)
            more.press("Enter")
            menu.get_by_role("menuitem",name="重命名",exact=True).click()
            expect(rename).to_be_focused()
            rename.fill("编辑但不保存")
            rename.dispatch_event("keydown",dict(key="Enter",code="Enter",isComposing=True,keyCode=229,bubbles=True))
            expect(rename).to_be_focused()
            rename.press("Escape")
            expect(rename).to_have_count(0)
            expect(name).to_have_text(old)
            expect(more).to_be_focused()
            result["ime"]=True
            area.focus()
            area.dispatch_event("keydown",dict(key="Enter",code="Enter",isComposing=True,keyCode=229,bubbles=True))
            expect(area).to_have_value(DRAFT)
            plus.focus()
            p.keyboard.press("Tab")
            p.keyboard.press("Shift+Tab")
            result["plusFocus"]=assert_focus(plus)
            assert p.evaluate("document.documentElement.scrollWidth<=innerWidth+1")
        print("header",width,result["header"],flush=True)
    if verify:
        p.emulate_media(reduced_motion="reduce")
        settle(p,180)
        c.result["reduce"] = more.evaluate(MS)
        assert c.result["320"]["header"]>c.result["reduce"] and c.result["reduce"]<=1
        p.emulate_media(forced_colors="active")
        more.press("ArrowDown")
        p.keyboard.press("Escape")
        assert_focus(more)
        shot(c,"contrast")
    assert all(method=="GET" for method,_,_ in c.requests)


def directory(c):
    p = open_session(c)
    verify = not c.before and not c.legacy
    opener = p.locator(".wc-slot-panel button").first
    pane = p.locator(".app-pane-right:not(.collapsed)")
    if opener.get_attribute("aria-expanded")!="true":
        opener.click()
    launch = pane.locator(".rp-launch-tile")
    expect(launch).to_have_count(8)
    add = button(pane,"新增标签")
    full = p.locator(".wc-slot-fs button").first
    for width,height,label in [(1360,850,"dock"),(1360,850,"wide"),(640,730,"tablet"),(320,670,"small"),(390,500,"short")]:
        resize(p,width,height)
        if not pane.is_visible():
            opener.click()
        if label=="wide":
            full.click()
        settle(p,550)
        p.mouse.move(1,1)
        item = c.result[label] = launch.evaluate_all("""es=>es.map(e=>{
          const box=e.getBoundingClientRect(),desc=e.querySelector('.rp-launch-desc');
          return {x:box.x,y:box.y,w:box.width,h:box.height,desc:!!desc?.getClientRects().length,
            spill:e.scrollWidth-e.clientWidth,name:e.getAttribute('aria-label')};
        })""")
        shot(c,label)
        if verify:
            assert len({r["name"] for r in item})==8
            assert all(r["spill"]<=1 and r["h"]>=32 and r["x"]>=0 and r["x"]+r["w"]<=width+.5 for r in item),item
            assert sum(int(r["desc"]) for r in item)==(7 if label!="short" else 0),item
            if label=="wide":
                assert item[0]["y"]==item[1]["y"] and item[1]["x"]>item[0]["x"]
            if label=="dock":
                assert item[1]["y"]>item[0]["y"]
            launch.first.focus()
            p.keyboard.press("Tab")
            assert_focus(launch.nth(1))
            p.keyboard.press("Shift+Tab")
            assert_focus(launch.first)
            launch.last.scroll_into_view_if_needed()
            assert_live(launch.last)
            launch.first.scroll_into_view_if_needed()
        print("tools",label,sum(int(r["desc"]) for r in item),flush=True)
    if verify:
        resize(p,1360,850)
        p.emulate_media(reduced_motion="no-preference")
        settle(p,350)
        c.result["normal"] = launch.first.evaluate(MS)
        p.emulate_media(reduced_motion="reduce")
        settle(p,200)
        c.result["reduce"] = launch.first.evaluate(MS)
        assert c.result["normal"]>c.result["reduce"] and c.result["reduce"]<=1
        launch.first.focus()
        p.keyboard.press("Tab")
        p.keyboard.press("Shift+Tab")
        p.keyboard.press("Enter")
        expect(pane.locator('.rp-tab[data-panel-key="task-summary"]')).to_have_attribute("aria-selected","true")
        add.press("Enter")
        items=p.locator(".rp-menu-add [role=menuitem]")
        expect(items.first).to_be_visible()
        p.keyboard.press("Escape")
        expect(items.first).not_to_be_visible()
        expect(add).to_be_focused()
        c.result["restored"]=True
    assert all(method=="GET" for method,_,_ in c.requests)


if __name__=="__main__":
    run({"desk":(title,None),"directory":(directory,None)})
