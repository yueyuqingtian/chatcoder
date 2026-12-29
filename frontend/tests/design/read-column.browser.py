"""plan-20261216-split-ink：正文、输入栏和模型选择器按真实容器收窄。合成会话，未发送。"""
from pathlib import Path
import json,runpy,sys
before="--before" in sys.argv
if before:sys.argv.remove("--before")
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
draft="这一句还在编辑，缩放不应该改写或提交。"
history=[db["msg"](1,"text","长标题与模型选择器、输入区域要各有自己的位置，窄窗口也能操作。","user"),
         db["msg"](2,"text","第一段文字。　将这一组内容校对完后再决定下一步。")]
def extra(path,args):
    if path=="/api/providers":
        return [dict(id=1,name="示例组",api_format="openai",sort_order=1,is_active=True)]
    if path=="/api/models":
        return [dict(id=i,name="示例模型 "+str(i)+" 外刊校对与长文本辅助",provider_id=1,provider_name="示例组",
            provider_active=True,provider_sort_order=1,provider="openai",api_format="openai",is_active=True,
            is_multimodal=True,context_window=128000,reasoning_efforts=["low","medium","high"],
            source_type="manual",has_api_key=False) for i in range(1,20)]
probe="""()=>{
  const q=s=>document.querySelector('.app-center .chat-panel '+s);
  const rect=node=>{const b=node.getBoundingClientRect();return [b.x,b.right,b.width,b.height].map(Math.round)};
  const box=s=>rect(q(s)),center=rect(document.querySelector('.app-center .chat-panel'));
  const bar=q('.cc-toolbar'),input=q('textarea.composer-input');
  const keys=Array.from(bar.querySelectorAll('button')).filter(el=>el.offsetWidth&&getComputedStyle(el).visibility==='visible');
  const misses=[],buttons=keys.map(el=>{
    const r=el.getBoundingClientRect(),c=el.className;
    const hit=el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    if((!hit&&!el.disabled)||r.right>center[1]+1||r.x<center[0]-1)misses.push(el.getAttribute('aria-label')||c);
    return [c,rect(el),hit,el.disabled];
  });
  const text=box('.turn-agent-text'),bubble=box('.turn-user-bubble'),editor=box('.composer-main');
  const field=box('textarea.composer-input');
  return {center,text,bubble,editor,field,misses,buttons,fit:bar.dataset.fit,columns:box('.mf-list'),
    over:bar.scrollWidth-bar.clientWidth,chatOver:q('.message-flow').scrollWidth-q('.message-flow').clientWidth,
    align:[Math.abs(text[0]-editor[0]),Math.abs(bubble[1]-editor[1])],
    gap:[editor[0]-center[0],center[1]-editor[1]],textValue:input.value,
    active:document.activeElement===input,model:q('.cc-model-chip')?.innerText,toolbar:rect(bar)};
}"""
with db["cards"](history,extra) as c:
    p=c.page
    p.locator(".chat-panel .turn-user-bubble").first.wait_for()
    field=p.locator(".chat-panel textarea.composer-input").first
    field.fill(draft)
    toggle=p.locator(".wc-slot-panel button").first
    rows={}
    for size in (14,18,11):
        p.evaluate("n=>document.documentElement.style.setProperty('--ui-font-size',n+'px')",size)
        for dock in (False,True):
            p.set_viewport_size(dict(width=1360,height=800))
            if (toggle.get_attribute("aria-expanded")=="true")!=dock:toggle.click()
            field.focus()
            for w in ((1360,1024,964,960,800,724) if dock else (1360,960,718,640,480,390,360,320)):
                key=("docked" if dock else "plain")+"-"+str(size)+"-"+str(w)
                p.set_viewport_size(dict(width=w,height=780))
                p.wait_for_timeout(310)
                d=rows[key]=p.evaluate(probe)
                print(key,d["center"][2],d["editor"][2],"gap",d["gap"],"align",d["align"],
                      "over",d["over"],"miss",d["misses"],flush=True)
                if w in (320,390,724,960):
                    p.screenshot(path=str(c.out/(key+".png")))
                (c.out/"columns.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
                if not before:
                    assert not d["misses"] and d["over"]<=1 and d["chatOver"]<=1,key
                    assert min(d["gap"])>=8 and max(d["align"])<=2,key
                    assert d["textValue"]==draft and d["active"],key
                    assert d["editor"][2]>=min(230,d["center"][2]-72),key
            if not before and not dock:
                p.locator(".chat-panel .cc-model-chip").first.click()
                pop=p.locator(".cc-model-pop")
                pop.wait_for()
                p.wait_for_timeout(160)
                r=pop.bounding_box()
                print("model popup",r,flush=True)
                p.screenshot(path=str(c.out/("model-"+str(size)+".png")))
                assert r["x"]>=-1 and r["x"]+r["width"]<=321 and r["y"]>=-1
                p.keyboard.press("Escape")
                pop.wait_for(state="hidden")
                assert field.input_value()==draft
