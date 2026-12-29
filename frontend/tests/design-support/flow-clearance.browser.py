"""普通对话 + 工作流胶囊：实测消息可见范围、工具卡交叠与滚动。仅合成只读夹具。"""
from pathlib import Path
import json
import runpy

suite = runpy.run_path(str(Path(__file__).resolve().with_name("panel-edges.browser.py")))
probe = """()=>{
 const shell=document.querySelector('.chat-panel .tcard-shell.is-capsule');
 const flow=document.querySelector('.chat-panel .message-flow');
 const host=document.querySelector('.chat-panel');
 if(!flow||!shell||!host||!flow.offsetWidth||!shell.offsetWidth)return null;
 const box=r=>[r.x,r.y,r.width,r.height].map(Math.round), rect=e=>e.getBoundingClientRect();
 const details=e=>{const s=getComputedStyle(e);return {node:e.className,rect:box(rect(e)),position:s.position,
   margins:[s.marginTop,s.marginRight],padding:[s.paddingTop,s.paddingRight],
   inset:[s.top,s.right],z:s.zIndex,overflow:s.overflow,container:s.containerType}};
 const ancestry=e=>{const out=[];for(let n=e;n;n=n.parentElement){out.push(details(n)); if(n==host)break}return out;};
 const a=rect(flow), cap=rect(shell), text=[], overlapped=[];
 for(const node of flow.querySelectorAll('.turn-user-text')){
   const range=document.createRange(); range.selectNodeContents(node);
   for(const r of range.getClientRects()){
     if(r.bottom<=a.top||r.top>=a.bottom)continue;
     const item={label:node.textContent.slice(0,18),box:box(r),inFlow:Math.round(r.top-a.top),
       deltaX:Math.round(cap.left-r.right),deltaY:Math.round(r.top-cap.bottom)};
     text.push(item);
     const x1=Math.max(cap.left,a.left,r.left),x2=Math.min(cap.right,a.right,r.right);
     const y1=Math.max(cap.top,a.top,r.top),y2=Math.min(cap.bottom,a.bottom,r.bottom);
     if(x2>x1&&y2>y1&&shell.contains(document.elementFromPoint((x1+x2)/2,(y1+y2)/2))){
       overlapped.push({...item,cross:[Math.round(x2-x1),Math.round(y2-y1)]});
     }
   }
 }
 const s=getComputedStyle(flow);
 const keys=['--content-col-left','--content-col-w','--tcard-inset','--tcard-cap-h','--tcard-cap-max-w'];
 const side=document.querySelector('.app-pane-right:not(.collapsed)');
 return {flow:ancestry(flow),card:ancestry(shell),text,overlapped,panel:side?box(rect(side)):null,
   dx:Math.round(cap.left-rect(host).right),dy:Math.round(a.top-cap.bottom),
   vars:Object.fromEntries(keys.map(k=>[k,s.getPropertyValue(k)])),scrollTop:flow.scrollTop,
   scrollEnd:flow.scrollHeight-flow.clientHeight-flow.scrollTop,overflow:flow.scrollWidth-flow.clientWidth};
}"""
position = """el=>{
 const ar=el.getBoundingClientRect();
 const all=[...el.querySelectorAll('.turn-user-text')].map(x=>x.getBoundingClientRect());
 const target=all.find(r=>r.top>ar.top+50&&r.bottom<ar.bottom);
 if(target) el.scrollTop+=target.top-ar.top-14;
}"""


def main():
    report={}
    with suite["f"]["open_panel"]("workflow",suite["api"],ordinary="--ordinary" in suite["options"]) as c:
        page,out = c.page,c.out
        flow=page.locator(".chat-panel .message-flow").first
        page.emulate_media(reduced_motion="reduce")
        page.locator(".chat-panel .tcard-shell.is-capsule").first.wait_for()

        def capture(key):
            page.wait_for_timeout(410)
            row=page.evaluate(probe)
            if not row:
                print(key,"flow hidden",flush=True)
                return
            report[key]=row
            print(key,row["dy"],[r["cross"] for r in row["overlapped"]],row["text"][:1],flush=True)
            page.screenshot(path=str(out/(key+".png")))
            (out/"clearance.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")

        for w,h in [(1440,780),(1280,780),(1920,900),(2400,900),(860,780),(640,660)]:
            page.set_viewport_size(dict(width=w,height=h))
            page.wait_for_timeout(600)
            # plan-20261216-qa-onboarding：工具抽屉有意保留背景布局，但 inert 区不能读写。
            # 走真实开关关闭浮层，不越过浮层强制操作底部消息流。
            blocked = flow.evaluate("e=>!!e.closest('[inert]')")
            if blocked or not flow.is_visible():
                toggle=page.locator(".wc-slot-panel button").first
                assert toggle.get_attribute("aria-expanded")=="true", (w,blocked)
                toggle.click()
            flow.wait_for()
            page.wait_for_function("""()=>{
                const f=document.querySelector('.chat-panel .message-flow');
                if (!f || f.closest('[inert]')) return false;
                const r=f.getBoundingClientRect();
                return f.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
            }""")
            flow.evaluate("el=>el.scrollTop=el.scrollHeight")
            capture(f"bottom-{w}")
            flow.hover()
            page.mouse.wheel(0,-400)
            page.wait_for_timeout(300)
            flow.evaluate(position)
            capture(f"anchor-{w}")
            flow.evaluate("el=>el.scrollTop=0")
            capture(f"first-{w}")
        assert not any(m!="GET" for m,_,_ in c.requests)
    if suite["strict"]:
        assert len(report)==18
        for name,row in report.items():
            assert not row["overlapped"] and row["overflow"]<=1,name
            if name.startswith("first-"):
                assert row["text"] and row["text"][0]["inFlow"]>=0 and row["scrollTop"]<=1,name


if __name__=="__main__":
    main()
