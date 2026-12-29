"""plan-20261216-split-ink：分隔条持续获得焦点期间变宽/收窄，显式导航请求与已存偏好。"""
from pathlib import Path
import runpy
import json
import sys

db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
before="--before" in sys.argv
if before:sys.argv.remove("--before")
history=[db["msg"](1,"text","给正文留空间。","user"),db["msg"](2,"text","仍可回到左栏。")]
read="""()=>{
  const q=sel=>document.querySelector(sel);
  const size=sel=>Math.round(q(sel).getBoundingClientRect().width);
  const grip=q('.resize-handle-right');
  const field=q('.app-center textarea');
  return {width:innerWidth,left:size('.app-pane-left'),hidden:q('.app-pane-left').inert,
    center:size('.app-center'),right:size('.app-pane-right'),nav:!!q('.wb-drawer'),sheet:!!q('.wb-inspector-drawer'),
    full:!!q('.app-pane-right.fullscreen'),focus:document.activeElement?.className,focusGrip:grip===document.activeElement,
    hiddenFocus:!!document.activeElement?.closest('[inert]'),now:Number(grip?.getAttribute('aria-valuenow')||0),
    cap:Number(grip?.getAttribute('aria-valuemax')||0),draft:field?.value,
    expected:q('.app-right').clientWidth-444,over:document.documentElement.scrollWidth-innerWidth};
}"""
with db["cards"](history) as c:
    p=c.page
    rows={}
    p.locator(".chat-panel .message-flow").first.wait_for()
    toggle=p.locator(".wc-slot-panel button")
    side=p.locator(".nav-cluster .sb-nav-arrow[aria-expanded]")
    if toggle.get_attribute("aria-expanded")!="true": toggle.click()
    grip=p.get_by_role("separator",name="工具面板宽度")
    grip.focus()
    def capture(key,w=None):
        if w:p.set_viewport_size(dict(width=w,height=800))
        p.wait_for_timeout(360)
        d=rows[key]=p.evaluate(read)
        print(key,d["left"],d["center"],d["right"],"max",d["cap"],"expected",d["expected"],
            "focus",d["focus"],"drawer",d["nav"],"sheet",d["sheet"],flush=True)
        (c.out/"resize-focus.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
        assert d["over"]<=1 and not d["hiddenFocus"]
        return d
    for w in (1360,1136,964,960,724,1024,1440):
        d=capture("grip-"+str(w),w)
        if not before:
            assert d["focusGrip"] and d["now"]==d["right"] and d["cap"]==d["expected"],d
    toggle.click()
    if side.get_attribute("aria-expanded")=="true":side.click()
    assert capture("manual-hidden")["hidden"]
    for w in (640,718,723,724,800,960):
        capture("start-"+str(w),w)
        toggle.click()
        capture("tool-"+str(w))
        side.click()
        d=capture("left-"+str(w))
        if not before:assert not d["hidden"] and d["left"]>=240,d
        if d["nav"]:p.keyboard.press("Escape")
        elif not d["hidden"]:side.click()
        if toggle.get_attribute("aria-expanded")=="true":toggle.click()
        assert capture("reset-"+str(w),1440)["hidden"]
    side.click()
    toggle.click()
    p.locator(".wc-slot-fs button").click()
    assert capture("fullscreen",920)["full"]
    side.click()
    d=capture("leave-full")
    if not before:assert not d["hidden"] and not d["full"]
