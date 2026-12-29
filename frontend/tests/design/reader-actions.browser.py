"""plan-20261216-split-ink：阅读动作不可挡住摘要或状态；回到末尾后键盘仍在阅读区。"""
from pathlib import Path
import json,runpy,sys
english="--english" in sys.argv
if english:sys.argv.remove("--english")
before="--before" in sys.argv
if before:sys.argv.remove("--before")
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
history=[]
for i in range(1,61):
    history.extend([db["msg"](i*2-1,"text","核对第 "+str(i)+" 页的脚注和图注。","user",i),
                    db["msg"](i*2,"text","正文、译文与引文请分别登记。最后的状态也要能看清楚。",value=i)])
def extra(path,query):
    if english and path=="/api/turns/sessions/30/messages/page":
        return dict(items=history,context=[],has_before=True,has_after=False,
                    before_id=history[0]["id"],after_id=history[-1]["id"],revision=1,boundary_turn_ids=[])
measure="""()=>{
  const el=selector=>document.querySelector(selector);
  const box=e=>e.getBoundingClientRect();
  const view=el('.reader-scroll'),bar=el('.reader-actions'),back=el('.reader-return'),jump=el('.reader-latest');
  const body=box(view),barRect=box(bar),backRect=box(back);
  const f=document.activeElement;
  const d={region:[body.width,body.height],height:barRect.height,back:[backRect.x,backRect.y],
    over:bar.scrollWidth-bar.clientWidth,focus:f===view,gap:view.scrollHeight-view.clientHeight-view.scrollTop,
    buttons:[...bar.querySelectorAll('button')].map(e=>{
      const r=box(e);
      return [e.textContent,e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))];
    })};
  if(jump){
    const r=box(jump);
    d.overlap=Math.max(0,Math.min(r.bottom,body.bottom)-Math.max(r.top,body.top));
    d.covered=[...view.querySelectorAll('.reader-state')].filter(e=>{
      const b=box(e);
      return b.bottom>r.top&&b.top<r.bottom&&b.right>r.left&&b.left<r.right;
    }).length;
    d.active=f===jump&&jump.matches(':focus-visible');
  }
  return d;
}"""
with db["cards"](history,extra=extra,turns=[db["turn"](i) for i in range(1,61)]) as c:
    p=c.page
    if english:
        p.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}))""")
        p.reload(timeout=90000)
        p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow").first.wait_for()
    p.locator(".titlebar-more-btn").click()
    p.get_by_text("Toggle reading index" if english else "切换阅读索引",exact=True).click()
    view=p.locator(".reader-scroll")
    view.wait_for()
    jump=p.locator(".reader-latest")
    report={}
    for size in (14,18,11):
        p.evaluate("n=>document.documentElement.style.setProperty('--ui-font-size',n+'px')",size)
        for w in (1360,640,390,320):
            p.set_viewport_size(dict(width=w,height=680))
            p.wait_for_timeout(360)
            key=f"{size}-{w}"
            start=p.evaluate(measure)
            view.evaluate("""el=>{
              const row=el.querySelector('.reader-row'),mark=row.querySelector('.reader-state');
              const h=row.offsetHeight,dy=mark.getBoundingClientRect().top-row.getBoundingClientRect().top;
              el.scrollTop=h*29+dy-el.clientHeight+34
            }""")
            jump.wait_for()
            p.keyboard.press("Tab")
            jump.focus()
            p.wait_for_timeout(160)
            active=p.evaluate(measure)
            if size!=11:p.screenshot(path=str(c.out/(key+".png")))
            p.keyboard.press("Enter")
            jump.wait_for(state="hidden")
            p.wait_for_timeout(220)
            end=p.evaluate(measure)
            report[key]=[start,active,end]
            (c.out/"reader-actions.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
            print(key,"overlap",active.get("overlap"),active.get("covered"),"bar",start["height"],
                  active["height"],"end",end["gap"],"focus",end["focus"],flush=True)
            if not before:
                assert active["overlap"]==0 and not active["covered"] and active["active"],(key,active)
                assert active["height"]==start["height"]==end["height"] and active["back"]==start["back"]
                assert active["over"]<=1 and all(b[1] for b in active["buttons"])
                assert end["focus"] and abs(end["gap"])<=1
                labels=[b[0] for b in active["buttons"]]
                assert labels==(["Load earlier","Latest","Back to chat"] if english else ["回到最新","返回会话"]),labels
    p.locator(".reader-return").click()
    p.locator(".chat-panel .message-flow").first.wait_for()
