"""plan-20261216-split-ink：同一合成会话，保留用户偏好，验证缩放、开关与焦点。"""
import json
from pathlib import Path
import runpy
import sys

db=runpy.run_path(str(Path(__file__).parents[1] / "message-cards" / "card_fixture.py"))
before="--before" in sys.argv
if before: sys.argv.remove("--before")
history=[db["msg"](1,"text","核对左边的文档和右边的工具。","user"),db["msg"](2,"text","两边都要能读，也要能点。")]
probe="""()=>{
  const get=s=>document.querySelector(s);
  const box=s=>{const el=get(s);if(!el)return null;
    const b=el.getBoundingClientRect(),pt=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
    return {x:Math.round(b.x),width:Math.round(b.width),height:Math.round(b.height),
      hit:el.contains(pt),inert:!!el.closest('[inert]'),visible:getComputedStyle(el).visibility==='visible'}};
  return {screen:innerWidth,left:box('.app-pane-left'),center:box('.app-center'),right:box('.app-pane-right'),
    drawer:!!get('.wb-drawer'),sheet:!!get('.wb-inspector-drawer'),full:!!get('.app-pane-right.fullscreen'),
    expanded:get('.wc-slot-panel button')?.getAttribute('aria-expanded')==='true',
    leftGrip:box('.resize-handle-left'),rightGrip:box('.resize-handle-right'),
    focus:document.activeElement?.className,role:document.activeElement?.getAttribute('role'),
    inspectorFocus:!!get('.app-pane-right')?.contains(document.activeElement),
    triggerFocus:document.activeElement===get('.wc-slot-panel button'),
    hiddenFocus:!!document.activeElement?.closest('[inert]'),over:document.documentElement.scrollWidth-innerWidth,
    overflow:get('.app-right').scrollWidth-get('.app-right').clientWidth};
}"""
with db["cards"](history) as c:
    p=c.page
    toggle=p.locator(".wc-slot-panel button")
    fullscreen=p.locator(".wc-slot-fs button")
    states={}
    def shot(key,width=None):
        if width:p.set_viewport_size(dict(width=width,height=700))
        p.wait_for_timeout(340)
        data=states[key]=p.evaluate(probe)
        print(key,data["left"]["width"],data["center"]["width"],data["right"]["width"],
              "sheet",data["sheet"],"full",data["full"],"focus",data["focus"],flush=True)
        p.screenshot(path=str(c.out/(key+".png")))
        (c.out/"layout.json").write_text(json.dumps(states,indent=2,ensure_ascii=False),encoding="utf8")
        assert data["over"]<=1
        if not before:assert not data["hiddenFocus"] and data["overflow"]<=1,(key,data)
        return data

    if toggle.get_attribute("aria-expanded")=="true":toggle.click()
    wide=shot("wide",1440)
    toggle.click()
    docked=shot("docked")
    for width in [1280,1024,964,963,960,800,724,723,718,640,390,960,1440]:
        k="resize-"+str(width)
        d=shot(k+"-back" if k in states else k,width)
        if before:continue
        assert d["expanded"] and not d["full"] and d["right"]["hit"],d
        assert d["sheet"]==(width<724)
        if width>=724:
            assert d["right"]["width"]>=280 and d["center"]["width"]>=420 and d["center"]["hit"],d
            assert d["left"]["inert"]==(width<964)
        else:
            assert d["center"]["inert"] and d["inspectorFocus"] and d["right"]["width"]<=width-32,d
    if not before:
        assert d["left"]["width"]==wide["left"]["width"] and d["right"]["width"]==docked["right"]["width"]
    toggle.click()
    mid=shot("half",960)
    toggle.click()
    d=shot("half-open")
    if not before:
        assert d["expanded"] and not d["full"] and d["left"]["inert"] and d["right"]["hit"]
        p.keyboard.press("Control+b")
        side=shot("half-nav")
        assert side["drawer"] and side["left"]["hit"] and side["right"]["inert"] and side["center"]["inert"]
        p.keyboard.press("Escape")
        side=shot("half-esc")
        assert not side["drawer"] and side["expanded"] and side["center"]["hit"]
        fullscreen.click()
        assert shot("manual-full")["full"]
        assert shot("manual-wide",1360)["full"]
        fullscreen.click()
        assert not shot("manual-back")["full"]
        toggle.click()
        shot("small",640)
        toggle.focus()
        p.keyboard.press("Enter")
        sheet=shot("small-open")
        assert sheet["sheet"] and sheet["inspectorFocus"] and not sheet["center"]["hit"]
        p.keyboard.press("Escape")
        closed=shot("small-esc")
        assert not closed["expanded"] and closed["triggerFocus"] and closed["center"]["hit"],closed
        toggle.click()
        p.mouse.click(28,350)
        assert not shot("small-click")["expanded"]
        p.keyboard.press("Control+b")
        assert shot("small-nav")["drawer"]
        p.keyboard.press("Escape")
        assert shot("small-back")["center"]["hit"]
        assert shot("wide-back",1440)["left"]["width"]==wide["left"]["width"]
