"""工作区快捷键不能从输入法或已消费事件接管焦点。仅在隔离页面发送事件。"""
from pathlib import Path
import json,runpy,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
hist=[db["msg"](1,"text","我还在输入，没有切换页面。","user"),db["msg"](2,"text","收到。")]
fire="""(el,args)=>{
 const [key,kind]=args;
 const event=new KeyboardEvent('keydown',{key,keyCode:kind==='legacy229'?229:key.toUpperCase().charCodeAt(0),
    ctrlKey:true,isComposing:kind==='ime',cancelable:true,bubbles:true});
 if(kind==='consumed')el.addEventListener('keydown',e=>e.preventDefault(),{once:true});
 window.newTasks=0;
 if (!window.trackNewTasks) {
   window.trackNewTasks=()=>window.newTasks++;
   window.addEventListener('chatcoder:new-task',window.trackNewTasks);
 }
 window.probedInput=el;
 el.setSelectionRange(1,4);
 el.dispatchEvent(event);
 return {key:event.key,composing:event.isComposing,code:event.keyCode,consumed:event.defaultPrevented};
}"""
inspect="""()=>{
 const q=s=>document.querySelector(s),input=window.probedInput;
 return {newTasks:window.newTasks,active:document.activeElement===input,live:input.isConnected,
   drawer:!!q('.app-pane-left.wb-drawer'),tools:q('.wc-slot-panel button')?.getAttribute('aria-expanded')==='true',
   selection:[input.selectionStart,input.selectionEnd],draft:input.value};
}"""
with db["cards"](hist) as ctx:
    p=ctx.page
    report={}
    for shell in ("vue","legacy"):
        def enter():
            p.set_viewport_size(dict(width=1360,height=780))
            p.goto("http://local.ui/index.html"+("?legacy=1" if shell=="legacy" else ""),timeout=90000)
            p.locator(".sb-session-title").first.click()
            toggle=p.locator(".wc-slot-panel button").first
            if toggle.get_attribute("aria-expanded")=="true":toggle.click()
            editor=p.locator(".chat-panel textarea.composer-input").first
            editor.fill("继续输入中文")
            p.set_viewport_size(dict(width=390,height=780))
            p.wait_for_timeout(280)
            return editor
        editor=enter()
        for kind in ("ime","legacy229","consumed"):
            for key in ("b","j","n"):
                name=shell+"-"+kind+"-"+key
                event=editor.evaluate(fire,[key,kind])
                p.wait_for_timeout(360 if before else 160)
                state=p.evaluate(inspect)
                report[name]={**event,**state}
                print(name,event["consumed"],state["active"],state["drawer"],state["tools"],state["newTasks"],flush=True)
                (ctx.out/"guarded.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
                assert event["composing"]==(kind=="ime") and (event["code"]==229)==(kind=="legacy229")
                if before:
                    if state["drawer"] or state["tools"] or state["newTasks"] or not state["active"]:editor=enter()
                else:
                    assert event["consumed"]==(kind=="consumed") and state["live"] and state["active"],report[name]
                    assert not state["drawer"] and not state["tools"] and state["newTasks"]==0,report[name]
                    assert state["draft"]=="继续输入中文" and state["selection"]==[1,4]
        if not before:
            p.keyboard.press("Control+b")
            p.locator(".wb-drawer").wait_for()
            p.keyboard.press("Escape")
            p.locator(".wb-drawer").wait_for(state="hidden")
            assert editor.evaluate("e=>e===document.activeElement")
            p.keyboard.press("Control+n")
            p.wait_for_timeout(320)
            assert p.evaluate("window.newTasks")==1
