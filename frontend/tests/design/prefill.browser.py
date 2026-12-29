"""启动台 / 新增菜单 → 让 AI 创建。检查输入框真的露出、收焦，而且不代为发送。"""
from entry_matrix import button,expect,rect,resize,run,settle,shot


def prefill(c):
    p=c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    area=p.locator(".app-center .chat-panel textarea.composer-input").first
    expect(area).to_be_visible()
    original=area.element_handle()
    pane=p.locator(".app-pane-right:not(.collapsed)")
    opener=p.locator(".wc-slot-panel button").first
    install="帮我创建一个微应用："
    cases=[
        (1360,850,"tile",""),
        (640,640,"tile",""),
        (390,640,"menu","保留已经输入的草稿"),
        (320,600,"tile",""),
        (1280,820,"full",""),
        (320,600,"reduced",""),
    ]
    for w,h,mode,draft in cases:
        key=str(w)+"-"+mode
        if mode=="reduced":p.emulate_media(reduced_motion="reduce")
        if not rect(area)["blocked"]:
            area.fill(draft)
        else:
            opener.click()
            settle(p,620)
            area.fill(draft)
        if draft:area.evaluate("e=>e.setSelectionRange(2,4,'backward')")
        resize(p,w,h)
        if not pane.is_visible():opener.click()
        settle(p,620)
        if mode=="full" and pane.evaluate("e=>!e.classList.contains('fullscreen')"):
            p.locator(".wc-slot-fs button").first.click()
            settle(p,550)
        if mode=="menu":
            button(pane,"新增标签").click()
            create=p.locator(".rp-menu-add").get_by_role("menuitem",name="让 AI 创建")
        else:
            tile=pane.locator(".rp-launch-tile.is-app")
            tile.scroll_into_view_if_needed()
            tile.press("Enter")
            create=button(pane,"让 AI 创建")
        expect(create).to_be_visible()
        settle(p,640)
        info=c.result[key]={"button":rect(create)}
        if w==320:shot(c,key+"-expanded")
        if not c.before:assert not info["button"]["cut"] and not info["button"]["blocked"],info
        if mode=="menu":create.press("Enter")
        else:create.click()
        expect(area).to_have_value(draft or install)
        settle(p,680)
        info.update(area.evaluate("""e=>({active:e===document.activeElement,
             selection:[e.selectionStart,e.selectionEnd],
             inert:!!e.closest('[inert]'),mounted:!!e.getClientRects().length,
             layer:e.closest('.app-shell')?.querySelector('.app-pane-right')?.className})"""))
        info.update(hit=rect(area),draftRetained=bool(draft),sameInput=area.evaluate("(e,old)=>e===old",original))
        shot(c,key)
        print(key,c.legacy,info["active"],info["inert"],info["hit"]["blocked"],info["button"]["cut"],flush=True)
        assert info["sameInput"] and info["mounted"]
        if c.before:continue
        assert info["active"] and not info["inert"] and not info["hit"]["blocked"] and not info["hit"]["cut"],info
        expected=[2,4] if draft else [len(install)]*2
        assert info["selection"]==expected,info
        p.keyboard.insert_text("日历")
        expect(area).to_have_value(draft[:2]+"日历"+draft[4:] if draft else install+"日历")
        info["typedAtCaret"]=True
        if w>=1280:
            expect(pane).to_be_visible()
            assert "fullscreen" not in info["layer"]
        else:
            expect(pane).to_be_hidden()
    assert all(m=="GET" for m,_,_ in c.requests)
    if not c.before:
        # 宽度恢复时已打开的工具仍然可用；没有把临时让位写成用户关闭。
        resize(p,1360,850)
        expect(pane.locator(".rp-launch-tile.is-app")).to_be_visible()
        expect(area).to_have_value(install+"日历")
        expect(area).to_be_focused()
        shot(c,"restored")


if __name__=="__main__":
    run({"prefill":(prefill,None)})
