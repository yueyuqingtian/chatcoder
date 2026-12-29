"""纯 Vue 主入口的 Chromium 左右分隔条，脚本动作与旧壳 ABBA 同构，无真实 API 或 IPC。"""
from contextlib import contextmanager
from pathlib import Path
from hashlib import sha256
from types import SimpleNamespace
from urllib.parse import parse_qs,unquote,urlsplit
from playwright.sync_api import expect,sync_playwright
from panel_fixture import defaults
import re
import json
import math
import sys
if not __debug__:raise SystemExit("需要开启断言")
stage=Path(sys.argv[1]).resolve(strict=True)
assert stage.name=="dist" and not (stage/"performance.html").exists()
def fingerprint():
    g=json.loads((stage.parent/"native-graph.json").read_text(encoding="utf-8"))
    assert g["react"]==[] and g["kind"] in ("desktop-vue","workbench-preview")
    for row in g["chunks"]:
        assert row["sha"]==sha256((stage/row["file"]).read_bytes()).hexdigest()
    return g["sourceSha256"]

@contextmanager
def open_native():
    dist,out=stage,Path(sys.argv[2])
    out.mkdir(parents=True,exist_ok=True)
    errors,unexpected,requests=[],[],[]
    width,height=1560,920
    def api(*_):return None
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        path,method=u.path,req.method
        if u.hostname!="local.ui":
            unexpected.append(u.hostname)
            return r.abort()
        if not path.startswith("/api/"):
            item=(dist/unquote(path.lstrip("/"))).resolve()
            return r.fulfill(path=item) if method=="GET" and item.is_relative_to(dist) and item.is_file() else r.abort()
        args={k:v[-1] for k,v in parse_qs(u.query).items()}
        requests.append((method,path,args))
        value=api(method,path,args,req)
        if value is not None:
            return r.fulfill(json=value)
        if method!="GET":
            unexpected.append((method,path))
            return r.abort()
        return r.fulfill(json=defaults(path))
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":width,"height":height},service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        page.on("console",lambda m:errors.append(m.text[:180]) if m.type=="error" else None)
        page.set_default_timeout(10000)
        panel=page.locator(".app-pane-right:not(.collapsed)")
        try:
            page.goto("https://local.ui/index.html",timeout=90000)
            page.locator("[data-native-shell=vue] .desk-task .desk-open").first.click()
            page.locator(".native-chat .message-flow").first.wait_for()
            page.locator(".wc-slot-panel button").first.click()
            panel.locator(".rp-launch-tile[data-panel-key=terminal]").click()
            panel.locator("[role=tabpanel]").first.wait_for()
            yield SimpleNamespace(page=page,panel=panel,out=out,requests=requests)
            assert not errors and not unexpected,(errors,unexpected)
        except Exception:
            print("errors",errors[:3],unexpected[:3],requests[-4:],flush=True)
            page.screenshot(path=str(out/"native-drag-fail.png"))
            raise
        finally:
            browser.close()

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
    with open_native() as c:
        p=c.page
        p.evaluate(measure)
        draft=p.locator(".native-chat .native-composer textarea").first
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
    for i,legacy in enumerate([False,False]):
        rows.append(run(legacy,i))
        destination.write_text(json.dumps({"inputs":stable,"runs":rows},indent=2),encoding="utf8")
    assert stable==fingerprint()
    assert all(a["sides"][k]["start"]==rows[0]["sides"][k]["start"] for a in rows for k in ("left","right"))
    for side in ("left","right"):
        diffs=[]
        for r in rows:
            frames=r["sides"][side]["raw"]["frames"]
            diffs.extend(y-x for x,y in zip(frames,frames[1:]))
        print("native",side,distribution(diffs),flush=True)
    assert all(side["restore"] and side["inputFocus"]==[True,0,1] for r in rows for side in r["sides"].values())
