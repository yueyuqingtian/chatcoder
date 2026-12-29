"""窗口调整：原生鼠标、触控/笔合成事件、Esc、输入法和拖动中断无残留。"""
import json,sys
from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("请启用断言")
if "--ordinary" in sys.argv:sys.argv.remove("--ordinary")

with open_panel("terminal",lambda *_:None,ordinary=True) as c:
    p=c.page
    p.evaluate("""()=>{
      window.events={starts:0,ends:0};
      addEventListener("chatcoder:panel-drag-start",()=>events.starts++);
      addEventListener("chatcoder:panel-drag-end",()=>events.ends++);
    }""")
    result={}
    expect(p.locator('[data-divider="vue"]')).to_have_count(2)
    draft=p.locator(".chat-panel textarea.composer-input").first
    draft.fill("留给下一次")
    for side,dir in [("left",1),("right",-1)]:
        grip=p.locator(".resize-handle-"+side)
        pane=p.locator(".app-pane-"+side)
        expect(grip).to_be_visible()
        grip.focus()
        p.wait_for_timeout(220)
        initial=int(grip.get_attribute("aria-valuenow"))
        def size():return round(pane.bounding_box()["width"])
        def stable(value):
            p.wait_for_timeout(260)
            expect(grip).to_have_attribute("aria-valuenow",str(value))
            assert size()==value,(side,size(),value)
            assert p.locator(".panel-drag-shield, [data-pane-pinned], body.panel-dragging").count()==0
            assert p.evaluate("events.starts===events.ends")
            expect(draft).to_have_value("留给下一次")
        def at():
            b=grip.bounding_box()
            return b["x"]+b["width"]/2,b["y"]+b["height"]/2
        x,y=at()
        p.mouse.move(x,y)
        p.mouse.down(button="right")
        p.mouse.up(button="right")
        stable(initial)
        before=p.evaluate("events.starts")
        p.mouse.move(x,y)
        p.mouse.down()
        p.mouse.move(x+64*dir,y,steps=7)
        p.wait_for_timeout(90)
        assert size()==initial+64
        assert p.locator("body.panel-dragging").count()==1
        grip.evaluate("""el=>el.dispatchEvent(new KeyboardEvent(
          'keydown',{key:'Escape',bubbles:true,cancelable:true,isComposing:true}))""")
        assert p.locator("body.panel-dragging").count()==1
        p.keyboard.press("Escape")
        p.mouse.move(x+72*dir,y)
        p.mouse.up()
        stable(initial)
        assert p.evaluate("events.starts")==before+1
        for offset,kind,commit in [(0,"touch",False),(1,"pen",True)]:
            x,y=at()
            def signal(event,distance=0,id=17):
                grip.dispatch_event(event,dict(pointerId=id,pointerType=kind,isPrimary=True,
                    clientX=x+distance*dir,clientY=y,buttons=1,button=0,bubbles=True,cancelable=True))
            signal("pointerdown")
            signal("pointermove",52)
            signal("pointermove",88,18)
            p.wait_for_timeout(100)
            assert size()==initial+52
            signal("pointerup" if commit else "pointercancel")
            stable(initial+52 if commit else initial)
        grip.focus()
        grip.evaluate("""el=>el.dispatchEvent(new KeyboardEvent(
          'keydown',{key:'Home',bubbles:true,cancelable:true,isComposing:true}))""")
        stable(initial+52)
        x,y=at()
        p.mouse.move(x,y)
        p.mouse.down()
        p.mouse.move(x-44*dir,y,steps=5)
        p.evaluate("window.dispatchEvent(new Event('blur'))")
        p.mouse.up()
        stable(initial+8)
        result[side]=dict(start=initial,finish=size(),events=p.evaluate("events"))
    print(json.dumps(result))
    (c.out/"pointer.json").write_text(json.dumps(result,indent=2),encoding="utf8")
