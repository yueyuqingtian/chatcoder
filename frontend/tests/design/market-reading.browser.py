"""plan-20261216-letterpress：仅合成目录，模拟键盘进入和退出详情，绝不安装。"""
from entry_matrix import expect,market,rect,resize,run,settle,shot

DURATION="""e=>Math.max(...getComputedStyle(e).transitionDuration.split(',').map(
    d=>parseFloat(d)*(d.trim().endsWith('ms')?1:1000)))"""


def keyboard(c):
    assert not c.qa
    p=c.page
    market(c)
    first=p.locator(".mkt-card").first
    target=first.locator(".mkt-card-name")
    modal=p.get_by_role("dialog")
    for width,height in ((1360,850),(640,640),(320,620)):
        resize(p,width,height)
        target.scroll_into_view_if_needed()
        target.focus()
        where=rect(target)
        assert not where["cut"] and not where["blocked"],where
        target.press("Enter")
        expect(modal).to_be_visible()
        expect(modal).to_contain_text("样本 0000")
        settle(p)
        p.keyboard.press("Tab")
        trapped=modal.evaluate("e=>e.contains(document.activeElement)")
        scroll=modal.evaluate("e=>e.scrollWidth-e.clientWidth")
        shot(c,"detail-"+str(width))
        p.keyboard.press("Escape")
        expect(modal).to_have_count(0)
        settle(p)
        restored=target.evaluate("e=>e===document.activeElement")
        c.result[str(width)]=dict(trapped=trapped,restored=restored,spill=scroll)
        if not c.before:
            assert trapped and restored and scroll<=1,c.result
    normal=first.evaluate(DURATION)
    p.emulate_media(reduced_motion="reduce")
    settle(p)
    reduced=first.evaluate(DURATION)
    c.result["motion"]=[normal,reduced]
    if not c.before:
        assert normal>reduced and reduced<=1,(normal,reduced)
    p.emulate_media(forced_colors="active")
    target.press("Tab")
    p.keyboard.press("Shift+Tab")
    expect(target).to_be_focused()
    ring=target.evaluate("""e=>{
      // Naive 工具栏直接给按钮焦点框；市场标题用整行点击的 ::after 绘制焦点框。
      const s=getComputedStyle(e,"::after")
      return {focus:e.matches(":focus-visible"),style:s.outlineStyle,width:parseFloat(s.outlineWidth),
        height:parseFloat(s.height),offset:parseFloat(s.outlineOffset),shown:s.content!=="none"}
    }""")
    c.result["ring"]=ring
    shot(c,"focus-320")
    if not c.before:
        assert ring["focus"] and ring["shown"] and ring["style"]=="solid",ring
        assert ring["width"]>=2 and ring["offset"]<=-2 and ring["height"]>=24,ring
    assert all(m=="GET" for m,_,_ in c.requests)


if __name__=="__main__":
    run({"keyboard":(keyboard,None)})
