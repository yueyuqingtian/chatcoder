"""工具侧栏全屏后的真实入口：小窗尾部、正常拖动及取消、固定、失焦。仅读内存 API。"""
import json
from pathlib import Path
import sys

from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("需要开启断言")
before="--before" in sys.argv
if before:sys.argv.remove("--before")


def xy(handle):
    box=handle.bounding_box()
    assert box
    return [round(box["x"],1),round(box["y"],1)]


def drag(p,handle,delta,mode,measured=None):
    box=handle.bounding_box()
    assert box
    start=xy(measured if measured is not None else handle)
    x,y=box["x"]+13,box["y"]+box["height"]/2
    p.mouse.move(x,y)
    p.mouse.down()
    p.mouse.move(x+delta[0],y+delta[1],steps=6)
    moved=xy(measured if measured is not None else handle)
    assert max(abs(a-b) for a,b in zip(start,moved))>=15,(start,moved)
    if mode=="Escape":p.keyboard.press("Escape")
    elif mode=="blur":p.evaluate("window.dispatchEvent(new Event('blur'))")
    elif mode=="pointercancel":
        handle.dispatch_event("pointercancel",dict(pointerId=1,pointerType="mouse",bubbles=True))
    elif mode=="lost":
        handle.evaluate("el=>el.releasePointerCapture(1)")
        p.mouse.move(x+delta[0]+1,y+delta[1]+1)
    elif mode=="timeout":
        p.keyboard.press("Escape")
        p.wait_for_timeout(180)
    elif mode!="commit":raise AssertionError(mode)
    p.mouse.up()
    p.wait_for_timeout(240)
    return start,moved


def run(legacy,mode):
    with open_panel("terminal",lambda *_:None,ordinary=True,legacy=legacy,width=1340,height=830) as c:
        p=c.page
        p.locator(".wc-slot-fs button").first.click()
        pill=p.locator(".mini-chat-pill")
        win=p.locator(".mini-chat")
        head=win.locator(".mini-chat-head")
        box=win.locator(".mini-chat-input")
        pin=win.get_by_role("button",name="常驻显示")
        expect(pill).to_be_visible()
        p.wait_for_timeout(240)
        def storage():
            return p.evaluate("""()=>['chatcoder.miniChat.pillAnchor','chatcoder.miniChat.anchor','chatcoder.miniChat']
                .map(key=>localStorage.getItem(key))""")
        if mode=="pill":
            initial=storage()
            parent=xy(pill)
            drag(p,pill,(-64,164),"timeout")
            result={"mode":mode,"legacy":legacy,"initial":initial,"final":storage(),"open":win.is_visible(),
                    "origin":parent,"position":xy(pill) if pill.is_visible() else None}
            print(result,flush=True)
            if not before:
                assert not result["open"] and result["origin"]==result["position"] and storage()==initial
                expect(p.locator(".rp-chat-dock .mini-chat-pill")).to_have_count(1)
            return result
        pill.press("Enter")
        expect(box).to_be_focused()
        box.fill("小窗草稿，不应发出")
        p.wait_for_timeout(310)
        rows=win.locator(".mini-chat-flow > div")
        expect(rows).to_have_count(40)
        expect(rows.first).to_have_text("整理清单 31")
        expect(rows.last).to_contain_text("轮次 50 已保存。")
        assert win.locator(".mini-chat-body").evaluate("el=>el.scrollHeight-el.scrollTop-el.clientHeight<3")
        start=storage()
        origin,moved=drag(p,head,(-165,-80),mode,win)
        result={"mode":mode,"legacy":legacy,"initial":start,"final":storage(),"open":win.is_visible(),
                "origin":origin,"position":xy(win) if win.is_visible() else None}
        print(result,flush=True)
        if mode=="commit":
            assert result["open"] and result["position"]==moved and result["final"][1]
        elif not before:
            assert result["open"] and result["position"]==origin and storage()==start
        else:
            return result
        expect(box).to_have_value("小窗草稿，不应发出")
        expect(win).not_to_have_class("is-dragging")
        pin.click()
        expect(pin).to_have_attribute("aria-pressed","true")
        p.mouse.click(16,170)
        expect(win).to_be_visible()
        win.get_by_role("button",name="收起对话小窗").press("Enter")
        expect(pill).to_be_focused()
        pill.press("Space")
        expect(box).to_have_value("小窗草稿，不应发出")
        expect(rows).to_have_count(40)
        expect(rows.first).to_have_text("整理清单 31")
        assert all(m=="GET" for m,_,_ in c.requests)
        return result


if __name__=="__main__":
    results=[run(False,mode) for mode in ("commit","pointercancel","Escape","blur","lost","pill")]
    results+= [run(True,"pointercancel"),run(True,"commit")]
    (Path(sys.argv[2])/"mini-history.json").write_text(json.dumps(results,indent=2),encoding="utf8")
