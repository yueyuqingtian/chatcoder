"""plan-20261216-split-ink：公共工作台入口的键盘、鼠标拖拽、动态偏好与窄屏焦点。"""
from pathlib import Path
import json
import runpy

db=runpy.run_path(str(Path(__file__).parents[1] / "message-cards" / "card_fixture.py"))
history=[db["msg"](1,"text","展示笔记。","user"),db["msg"](2,"text","正文仍在阅读区。")]
read="""side=>{
  const sel=s=>document.querySelector(s);
  const grip=sel('.resize-handle-'+side), pane=sel('.app-pane-'+side), center=sel('.app-center');
  const r=grip?.getBoundingClientRect();
  return {width:Math.round(pane.getBoundingClientRect().width),
    now:Number(grip?.getAttribute('aria-valuenow')),
    min:Number(grip?.getAttribute('aria-valuemin')),max:Number(grip?.getAttribute('aria-valuemax')),
    focused:grip===document.activeElement,ring:grip&&getComputedStyle(grip,'::before').opacity,
    hit:r&&grip.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
    center:Math.round(center.getBoundingClientRect().width),
    busy:!!document.querySelector('.panel-drag-shield,[data-pane-pinned],body.panel-dragging'),
    over:document.documentElement.scrollWidth-innerWidth,
    transition:getComputedStyle(pane).transitionDuration};
}"""
with db["cards"](history) as c:
    p=c.page
    rows={}
    toggle=p.locator(".wc-slot-panel button")
    if toggle.get_attribute("aria-expanded")!="true":toggle.click()
    for side,label in [("left","导航栏宽度"),("right","工具面板宽度")]:
        grip=p.get_by_role("separator",name=label)
        grip.wait_for()
        p.keyboard.press("Tab")
        grip.focus()
        def sample(tag,focus=True):
            p.wait_for_timeout(170)
            x=rows[side+"-"+tag]=p.evaluate(read,side)
            print(side,tag,x,flush=True)
            (c.out/"grip.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
            assert not x["busy"] and x["over"]<=1 and x["center"]>=420 and x["hit"]
            assert x["min"]<=x["now"]<=x["max"] and x["width"]==x["now"]
            if focus:assert x["focused"] and x["ring"]=="1"
            return x
        start=sample("begin")
        p.screenshot(path=str(c.out/(side+"-keys.png")))
        grow="ArrowRight" if side=="left" else "ArrowLeft"
        shrink="ArrowLeft" if side=="left" else "ArrowRight"
        p.keyboard.press(grow)
        assert sample("arrow")["width"]==start["width"]+16
        p.keyboard.press("Shift+"+grow)
        assert sample("fast")["width"]==start["width"]+64
        p.keyboard.press("Home")
        assert sample("minimum")["width"]==start["min"]
        p.keyboard.press("End")
        assert sample("maximum")["width"]==start["max"]
        p.keyboard.press("Shift+"+shrink)
        assert sample("reverse")["width"]==start["max"]-48
        p.keyboard.press("Home")
        grip.hover()
        box=grip.bounding_box()
        x=box["x"]+box["width"]/2
        y=box["y"]+box["height"]/2
        p.mouse.move(x,y)
        p.mouse.down()
        p.mouse.move(x+(76 if side=="left" else -76),y,steps=12)
        p.mouse.up()
        assert sample("drag",False)["width"]==start["min"]+76
    p.emulate_media(reduced_motion="no-preference")
    for selected,system in [("full",False),("reduced",False),("off",False),("full",True)]:
        p.evaluate("(mode)=>document.documentElement.dataset.motion=mode",selected)
        p.emulate_media(reduced_motion="reduce" if system else "no-preference")
        toggle.click()
        p.wait_for_timeout(380)
        toggle.click()
        transitions=p.evaluate("""()=>document.getAnimations().filter(a=>a.effect.target?.matches(
          '.app-pane-right,.app-pane-left,.app-right,.wb-header>.titlebar')).map(a=>a.transitionProperty||a.animationName)""")
        rows["motion-"+selected+"-"+str(system)]=transitions
        print(selected,system,transitions,flush=True)
        if selected=="full" and not system:assert "width" in transitions or "flex-basis" in transitions
        else:assert not transitions
        p.wait_for_timeout(380)
    (c.out/"grip.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
