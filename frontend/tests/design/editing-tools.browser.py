"""工具面板与正文编辑正在交换空间时，保留主输入、偏好和手动显式开关。"""
from pathlib import Path
import json,runpy,sys
before="--before" in sys.argv
if before:sys.argv.remove("--before")
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
draft="主输入框在这里保留，我还没有提交。"
history=[db["msg"](1,"text","查看右侧之后继续写。","user"),db["msg"](2,"text","好。")]
probe="""e=>{
 const q=s=>document.querySelector(s),panel=q('.app-pane-right');
 return {draft:e.value,same:window.firstEditor===e,active:e===document.activeElement,start:e.selectionStart,end:e.selectionEnd,
   inert:!!e.closest('[inert]'),sheet:panel.classList.contains('wb-inspector-drawer'),right:panel.offsetWidth,
   expanded:q('.wc-slot-panel button')?.getAttribute('aria-expanded'),toolFocus:panel.contains(document.activeElement),
   over:document.documentElement.scrollWidth-innerWidth};
}"""
with db["cards"](history) as c:
    p=c.page
    field=p.locator(".chat-panel textarea.composer-input").first
    toggle=p.locator(".wc-slot-panel button").first
    if toggle.get_attribute("aria-expanded")!="true":toggle.click()
    field.fill(draft)
    field.evaluate("e=>{window.firstEditor=e;e.setSelectionRange(3,6)}")
    report={}
    def capture(k,width=None):
        if width:p.set_viewport_size(dict(width=width,height=780))
        p.wait_for_timeout(340)
        d=report[k]=field.evaluate(probe)
        print(k,d,flush=True)
        p.screenshot(path=str(c.out/(k+".png")))
        (c.out/"editing-tools.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        assert d["draft"]==draft and d["same"] and d["over"]<=1
        return d
    start=capture("docked",1360)
    for w in (724,723,718,640,390,320,960,1360):
        d=capture("resized-"+str(w),w)
        if not before:
            assert d["active"] and not d["inert"] and not d["sheet"]
            assert [d["start"],d["end"]]==[3,6]
            assert d["expanded"]==("true" if w>=724 else "false")
            assert (d["right"]>=280 if w>=724 else d["right"]==0)
    if not before:
        assert d["right"]==start["right"]
        capture("park",640)
        toggle.click()
        manual=capture("manual")
        assert manual["sheet"] and manual["inert"] and manual["toolFocus"]
        p.keyboard.press("Escape")
        closed=capture("closed")
        assert not closed["inert"] and not closed["sheet"] and closed["expanded"]=="false"
        restore=capture("stay-closed",1360)
        assert restore["right"]==0 and restore["expanded"]=="false"
        toggle.click()
        field.focus()
        capture("again",640)
        p.keyboard.press("Control+j")
        terminal=capture("shortcut")
        assert terminal["sheet"] and terminal["expanded"]=="true"
