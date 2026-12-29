"""Isolated ChatCoder visual proof, no real sockets or providers."""
from argparse import ArgumentParser
from types import SimpleNamespace
from pathlib import Path
import runpy,json,hashlib,sys,os
from playwright.sync_api import sync_playwright,expect
ap=ArgumentParser()
ap.add_argument("dist",type=Path)
ap.add_argument("out",type=Path)
ap.add_argument("--frames",action="store_true",help="Record an extra 23 real Chromium viewport sizes; report but do not hide transient flow clipping.")
a=ap.parse_args();a.dist=a.dist.resolve(strict=True);a.out.mkdir(exist_ok=False,parents=True)
T=runpy.run_path("frontend/tests/design/native-tools.browser.py")
proof={"build":T["bind"](a.dist),"cases":{}}
def safe_content(path,q):
    if path=="/projects":
        return [dict(id=1,name="灯塔工作区",path="D:/isolated-demo/light-house",icon="folder",archived=False)]
    if path=="/sessions":
        return [dict(id=i,title=title,project_id=1,status="active",model_id=None,
            created_at="2026-12-17T08:00:00Z",last_activity_at="2026-12-17T08:00:00Z") for i,title in [(1,"让阅读器记住上次停留的位置"),(2,"Reading position / Draft with long secondary name")]]
    if path.endswith("/messages/page"):
        sid=int(path.split("/")[3])
        messages=[dict(id=i,session_id=sid,turn_id=i//2+1,sender_type="user" if i%2 else "agent",
            sender_id=None,thread_id=None,msg_type="text",created_at="2026-12-17T08:00:00Z",
            content={"text":f"校对第 {i:02} 页："+("先核对目录，再查看改动详情。" if i<40 else "这是最后一个段落，应在编辑框上方可见。")})
            for i in range(1,41)]
        return dict(items=messages,context=[],before_id=None,has_before=False,has_after=False,
                    revision=1,boundary_turn_ids=[])
    if path=="/settings/global":
        return dict(collab_default_mode="parallel",global_font_size=18)
    if path in ("/collaboration/agents","/providers","/models"):
        return []
    return original(path,q)
original=T["install"].__globals__["content"]
T["install"].__globals__["content"]=safe_content
metrics="""()=>{
 const q=x=>document.querySelector(x),find=x=>Array.from(document.querySelectorAll(x)).at(-1);
 const y=e=>e?.getBoundingClientRect();
 const box=e=>{let r=y(e);return r?[r.x,r.y,r.width,r.height,r.bottom].map(v=>Math.round(100*v)/100):null};
 const css=(el,x)=>el?getComputedStyle(el).getPropertyValue(x).trim():null;
 const sub=(e,s)=>e?.querySelector(s), doc=document.documentElement;
 const form=q('.native-composer'),field=q('.native-composer textarea'),flow=q('.ntr-flow');
 const shell=q('.wb-shell'), send=q('.composer-send'), active=q('.desk-row[data-session-id].is-current');
 const label=sub(active,'.desk-title')||active||q('.desk-task .desk-title');
 const overlay=[...document.querySelectorAll('.ni-frame:not([hidden])')].some(x=>x.getBoundingClientRect().width>0);
 const tail=find('[data-message-id]'), glyph=tail?.querySelector('p')||tail;
 const tailTop=y(glyph)?.top, tailBot=y(glyph)?.bottom;
 let r=y(send);
 let middle= r && r.x+r.width/2;
 let hit=!!r&&send.contains(document.elementFromPoint(middle,r.y+r.height/2));
 let flowGap=y(form)&&y(flow)?y(form).top-y(flow).bottom:null;
 return {font:css(label,'font-weight'),ink:css(label,'color'),active:!!active,outline:css(sub(active,'button'),'outline-width'),
 theme:doc.dataset.theme,world:doc.dataset.world,foreground:css(shell,'--world-ink'),
 background:css(document.body,'background-color'),form:box(form),field:box(field),flow:box(flow),
 tail:box(glyph),tailId:tail?.dataset.messageId,canvas:box(q('.native-chat')||q('.es-home')),
 rootX:Math.max(doc.scrollWidth-innerWidth,document.body.scrollWidth-innerWidth),formBottom: y(form)?innerHeight-y(form).bottom:null,
 tailOver:tailBot!=null&&y(form)?tailBot-y(form).top:null,tailRange: tailBot!=null&&y(flow)?[tailTop-y(flow).top,tailBot-y(flow).bottom]:null,
 overlay,flowGap,selection:field?[field.selectionStart,field.selectionEnd]:null,focus:field===document.activeElement,
 editable:field?.value.length??0,send:box(send),sendHit:hit};
}"""
def snapshot(ctx,name,p,data):
    row=p.evaluate(metrics)
    data["samples"][name]=row
    p.screenshot(path=str(a.out/(ctx+"-"+name+".png")),animations="disabled")
    print(ctx,name,{k:row[k] for k in ["font","world","theme","formBottom","rootX","tailOver","tailRange","flowGap","focus","sendHit"]},flush=True)
    return row
draft="\n".join(f"第 {i:02} 行：这份草稿只用于检查，不能发出。" for i in range(48))
with sync_playwright() as pw:
    b=pw.chromium.launch(headless=True)
    try:
      for world,theme in ([("graphite","dark")] if a.frames else [("graphite","dark"),("graphite","light"),("forest","dark")]):
        ctx=world+"-"+theme
        p=b.new_page(viewport=dict(width=1360,height=820),locale="zh-CN",color_scheme=theme,reduced_motion="reduce",
                     service_workers="block")
        p.set_default_timeout(5100)
        data=proof["cases"][ctx]=dict(reads=[],errors=[],blocked=[],samples={})
        T["install"](p,a,data)
        p.add_init_script(f"localStorage.setItem('chatcoder.theme',{json.dumps(theme)});localStorage.setItem('chatcoder.world',{json.dumps(world)});localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({{globalFontSize:18}}));")
        try:
          p.goto("http://local.ui/index.html",timeout=60000)
          home=p.locator(".native-composer textarea").first
          expect(home).to_be_visible()
          home.fill("不提交任何测试内容")
          snapshot(ctx,"home",p,data)
          row=p.locator('.desk-row[data-session-id="1"] .desk-open').first
          row.click()
          flow=p.locator(".ntr-flow").first
          expect(flow).to_be_visible()
          expect(p.locator('[data-message-id="40"]')).to_be_attached(timeout=7000)
          field=p.locator(".native-composer textarea").first
          field.fill(draft)
          field.evaluate("e=>e.setSelectionRange(10,14)")
          p.evaluate("window.proofInput=document.querySelector('.native-composer textarea')")
          for w,h in [(1360,820),(960,640),(640,500),(390,844),(320,360),(1360,820)]:
              p.set_viewport_size(dict(width=w,height=h))
              p.wait_for_timeout(260)
              flow.evaluate("el=>el.scrollTop=el.scrollHeight")
              p.wait_for_timeout(180)
              key=f"chat-{w}-{h}"+("-return" if f"chat-{w}-{h}" in data["samples"] else "")
              r=snapshot(ctx,key,p,data)
              r["sameInput"]=p.evaluate("window.proofInput===document.querySelector('.native-composer textarea')")
              r["sameDraft"]=field.input_value()==draft
              if r["tailOver"] is not None:
                  r["tailNotBehind"]=r["tailOver"]<=1 and bool(r["tailRange"] and r["tailRange"][0]>=-1 and r["tailRange"][1]<=1)
              if not r.get("tailNotBehind"):
                  data["blocker"]="tail clipped behind composer or flow canvas"
          if a.frames:
            # Dispatch viewport changes on a real browser, but do not simulate native chrome or force scrolling between steps.
            flows=[]
            for w,h in [(1360,820),(1150,750),(960,640),(880,600),(760,560),(720,500),(640,500),
                        (540,465),(430,430),(390,390),(360,370),(320,360),(360,370),(390,390),
                        (430,430),(540,465),(640,500),(720,500),(760,560),(880,600),(960,640),(1150,750),(1360,820)]:
                p.set_viewport_size(dict(width=w,height=h))
                series=p.evaluate("""async ({expr})=>{
                  const f=(new Function('return '+expr))(),result=[];
                  for(let frame=0;frame<4;frame++){
                    await new Promise(requestAnimationFrame);
                    const d=f(), flow=document.querySelector('.ntr-flow');
                    d.distance=flow?flow.scrollHeight-flow.scrollTop-flow.clientHeight:null;
                    result.push(d);
                  }
                  return result;
                }""",dict(expr=metrics))
                flows.append(dict(w=w,h=h,series=series))
            data["resizeSequence"]=flows
            print("viewport-frame",dict(points=len(flows),frames=sum(len(row['series']) for row in flows),covered=sum(
                 1 for r in [f for row in flows for f in row['series']] if r["tailOver"] and r["tailOver"]>1),maxGap=max(f['flowGap'] for b in flows for f in b['series']),
                 maxBottom=max(f['formBottom'] for b in flows for f in b['series']),
                 losesFocus=sum(not f['focus'] for b in flows for f in b['series'])),flush=True)
          p.locator(".wc-slot-panel button").click()
          p.locator(".rp-launch [data-panel-key='files']").press("Enter")
          expect(p.locator(".ni-frame:not([hidden])")).to_have_count(1)
          flow.evaluate("e=>e.scrollTop=e.scrollHeight")
          snapshot(ctx,"dock",p,data)
          p.locator(".wc-slot-panel button").click()
        except Exception as e:
          data["exception"]=str(e)[:700]
          print(ctx,data["exception"],flush=True)
        finally:
          (a.out/"report.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
          p.close()
    finally:
      b.close()

assert all(not c.get("exception") and not c.get("blocker") and not c["errors"] and not c["blocked"]
           and len(c["samples"])==8 for c in proof["cases"].values()), f"Inspect {a.out/'report.json'}"
for c in proof["cases"].values():
    for k,r in c["samples"].items():
        assert r["sendHit"] and r["rootX"]<=1 and r["formBottom"]==25,r
        if k.startswith("chat"):
            assert r["sameInput"] and r["sameDraft"] and r["focus"] and r["selection"]==[10,14],r
            if k in ("chat-1360-820","chat-1360-820-return"):
                assert r["active"] and r["font"]=="400",r
    if a.frames:
        assert all(r["formBottom"]==25 and r["flowGap"]>=9 and r["focus"]
                    for row in c["resizeSequence"] for r in row["series"])
