"""命令面板的斜杠回填：命令是否只交给可见的原对话，而不是被全屏、抽屉或侧聊截走。"""
from pathlib import Path
import re,runpy

if not __debug__:raise SystemExit("不得关闭断言")
tests=Path(__file__).resolve().parent.parent
shared=runpy.run_path(str(tests/"design"/"entry_matrix.py"))
expect=shared["expect"]
settle=shared["settle"]


def scenario(c):
    p=c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    area=p.locator(".app-center .chat-panel textarea.composer-input").first
    anchor=area.element_handle()
    toggle=p.locator(".wc-slot-panel button").first
    pane=p.locator(".app-pane-right:not(.collapsed)")
    field=p.locator(".cmd-center input[role=combobox]")
    for width,mode in [(1360,"dock"),(390,"drawer"),(1360,"full")]:
        if shared["rect"](area)["blocked"]:toggle.click();settle(p)
        draft=f"继续检查原稿（{mode}）"
        area.fill(draft)
        shared["resize"](p,width,790)
        if not pane.is_visible():toggle.click()
        if mode=="full" and "fullscreen" not in pane.get_attribute("class"):
            p.locator(".wc-slot-fs button").first.click()
        expect(pane).to_be_visible()
        if mode=="full":expect(pane).to_have_class(re.compile("fullscreen"))
        settle(p,480)
        p.keyboard.press("Control+k")
        expect(field).to_be_focused()
        field.fill("/plan")
        expect(p.locator(".cmd-center-list [role=option]")).to_have_count(1)
        field.press("Enter")
        expect(field).to_have_count(0)
        expect(area).to_have_value("/plan "+draft)
        expect(area).to_be_focused()
        if width==1360:
            expect(pane).to_be_visible()
            assert "fullscreen" not in pane.get_attribute("class")
        else:expect(pane).to_be_hidden()
        settle(p)
        state=c.result[mode]=dict(same=area.evaluate("(e,original)=>e===original",anchor),
              position=area.evaluate("el=>[el.selectionStart,el.selectionEnd]"),
              size=len(area.input_value()),active=area.evaluate("el=>el===document.activeElement"),
              hit=shared["rect"](area))
        shared["shot"](c,mode)
        print(mode,c.legacy,state,flush=True)
        assert state["active"] and state["same"] and not state["hit"]["blocked"] and not state["hit"]["cut"]
        assert state["position"]==[state["size"],state["size"]]
        p.keyboard.insert_text("，补一句")
        expect(area).to_have_value("/plan "+draft+"，补一句")
    assert all(method=="GET" for method,_,_ in c.requests)


if __name__=="__main__":
    shared["run"]({"commands":(scenario,None)})
