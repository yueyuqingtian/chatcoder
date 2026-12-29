"""固定 Chromium 普通包 A/B：两侧分隔条连续真实鼠标拖动，分开检查取消和聚焦。"""
import json
import math
import runpy
import sys
from pathlib import Path

from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("需要开启断言")
stage=Path(sys.argv[1]).resolve(strict=True)
assert stage.name=="dist" and not (stage/"performance.html").exists()
gate=runpy.run_path(str(Path(__file__).resolve().parents[2]/"scripts"/"check-workbench.py"))
def fingerprint():
    return gate["fingerprint"](stage,False,json.loads((stage.parent/"artifact.json").read_text(encoding="utf-8-sig")))
stable=fingerprint()
steps=96
measure="""()=>{
 const runs=[];
 let live=null;
 function tick(t){
   if(!live)return;
   live.frames.push(t);
   live.widths.push(live.pane.style.width);
   live.raf=requestAnimationFrame(tick);
 }
 window.addEventListener("chatcoder:panel-drag-start",()=>{
   const pane=document.querySelector(".app-pane-"+window.dragPane);
   live={frames:[],widths:[],moves:0,pane,t0:performance.now()};
   live.raf=requestAnimationFrame(tick);
 });
 window.addEventListener("pointermove",e=>{if(live&&e.isTrusted)live.moves++},true);
 window.addEventListener("chatcoder:panel-drag-end",()=>{
   if(!live)return;
   const {raf,pane,...data}=live; live=null;
   cancelAnimationFrame(raf);
   data.elapsed=performance.now()-data.t0;
   runs.push(data);
 });
 window.dragRuns=runs;
}"""

def distribution(ms):
    times=sorted(ms)
    assert len(times)>6
    return dict(frames=len(times),p95=round(times[math.ceil(len(times)*.95)-1],2),
                max=round(times[-1],2),over50=sum(x>50.001 for x in times))

def point(el):
    box=el.bounding_box()
    return box["x"]+box["width"]/2,box["y"]+box["height"]/2

def run(legacy,round):
    with open_panel("terminal",lambda *_:None,ordinary=True,legacy=legacy,width=1560,height=920) as c:
        p=c.page
        p.evaluate(measure)
        draft=p.locator(".chat-panel textarea.composer-input").first
        draft.fill("同包拖动原文·不能丢")
        p.wait_for_timeout(550)
        result=dict(legacy=legacy,run=round,sides={})
        expect(p.locator("[data-divider=vue]")).to_have_count(0 if legacy else 2)
        for side,direction in (("left",1),("right",-1)):
            pane=p.locator(".app-pane-"+side)
            grip=p.locator(".resize-handle-"+side)
            grip.focus()
            tabbable=grip.evaluate("el=>document.activeElement===el")
            if not legacy:assert tabbable
            draft.focus()
            expect(draft).to_be_focused()
            p.wait_for_timeout(230)
            initial=round_px(pane)
            x,y=point(grip)
            p.evaluate("side=>{window.dragPane=side}",side)
            p.mouse.move(x,y)
            p.mouse.down()
            p.mouse.move(x+96*direction,y,steps=steps)
            p.mouse.up()
            p.wait_for_timeout(350)
            sample=p.evaluate("dragRuns[dragRuns.length-1]")
            width=round_px(pane)
            focus=draft.evaluate("el=>document.activeElement===el")
            diffs=[b-a for a,b in zip(sample["frames"],sample["frames"][1:])]
            stats=distribution(diffs)
            summary=dict(start=initial,end=width,expected=initial+96,focused=focus,tabbable=tabbable,
                         moves=sample["moves"],positions=len(set(sample["widths"])),**stats)
            print(round,legacy,side,summary,flush=True)
            assert width==initial+96 and focus and summary["moves"]>=steps-1
            assert summary["positions"]>=12
            if not legacy:expect(grip).to_have_attribute("aria-valuenow",str(width))
            expect(draft).to_have_value("同包拖动原文·不能丢")
            result["sides"][side]=dict(**summary,raw=sample)
        for side,direction in (("right",-1),("left",1)):
            pane=p.locator(".app-pane-"+side)
            grip=p.locator(".resize-handle-"+side)
            draft.focus()
            draft.press("Home")
            draft.press("Shift+ArrowRight")
            x,y=point(grip)
            width=round_px(pane)
            p.evaluate("side=>{window.dragPane=side}",side)
            p.mouse.move(x,y)
            p.mouse.down()
            p.mouse.move(x-52*direction,y,steps=15)
            p.wait_for_timeout(60)
            dragged=round_px(pane)
            assert dragged==width-52
            p.keyboard.press("Escape")
            p.mouse.up()
            p.wait_for_timeout(350)
            focus=draft.evaluate("el=>[el===document.activeElement,el.selectionStart,el.selectionEnd]")
            after=round_px(pane)
            clean=p.locator(".panel-drag-shield, [data-pane-pinned], body.panel-dragging").count()==0
            print(round,legacy,side,"cancel",width,dragged,after,focus,clean,flush=True)
            result["sides"][side].update(restore=after==width,afterEsc=after,inputFocus=focus,clean=clean)
            expect(draft).to_have_value("同包拖动原文·不能丢")
            assert clean
        assert all(m=="GET" for m,_,_ in c.requests)
        return result

def round_px(pane):
    return round(pane.bounding_box()["width"])

if __name__=="__main__":
    rows=[]
    destination=Path(sys.argv[2])/"divider-frames.json"
    for i,legacy in enumerate([True,False,False,True]):
        rows.append(run(legacy,i))
        destination.write_text(json.dumps({"inputs":stable,"runs":rows},indent=2),encoding="utf8")
    assert stable==fingerprint()
    assert all(a["sides"][k]["start"]==rows[0]["sides"][k]["start"] for a in rows for k in ("left","right"))
    for legacy in (True,False):
        for side in ("left","right"):
            diffs=[]
            for r in rows:
                if r["legacy"]!=legacy:continue
                frames=r["sides"][side]["raw"]["frames"]
                diffs.extend(y-x for x,y in zip(frames,frames[1:]))
            print("old" if legacy else "new",side,distribution(diffs),flush=True)
    assert all(side["restore"] and side["inputFocus"]==[True,0,1] for r in rows if not r["legacy"] for side in r["sides"].values())
