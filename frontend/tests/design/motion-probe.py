"""普通前端离线合成入口，页面 CSS 事件与静态样本分开取证。
调用者先对独立 page 执行 install(page,level)（goto 前），再 reset(page) 后使用真实按键或指针，
稳定后 hit(page,key,sample,level)。level = full | reduce 指系统偏好，不覆写应用状态。
只在测试页面登记监听，不读取文字，不写产品源码，不触发交互，不把事件数当作帧率。
"""
LISTEN="""(()=>{
 if(window!==window.top || window.__designMotion) return;
 const events=new Map();
 let total=0,discarded=0,start=performance.now();
 const compact=v=>Math.round(v*100)/100;
 function record(e){
   const node=e.target;
   if(!(node instanceof Element)) return;
   const inPage=node.closest('.app-main .ui-page')||
     (node.matches('.settings-tex-host > .ui-page-transition')?node:null);
   if(!inPage) return;
   const name=e.animationName||e.propertyName||'';
   const el=(node.classList[0]||node.tagName).slice(0,52);
   const host=node.closest('[data-native-settings]')?.dataset.nativeSettings||
     inPage.closest('[data-active-setting]')?.dataset.activeSetting||'';
   const id=[host,el,e.pseudoElement,e.type,name].join('|');
   total++;
   if(!events.has(id)){
     if(events.size>=128){discarded++;return;}
     events.set(id,{host,el,pseudo:e.pseudoElement,event:e.type,name,count:0,
       elapsed:0,first:compact(performance.now()-start)});
   }
   const item=events.get(id);
   item.count++;
   item.elapsed=Math.max(item.elapsed,compact((e.elapsedTime||0)*1000));
 }
 for(const type of ['animationstart','animationend','animationcancel',
       'transitionstart','transitionend','transitioncancel']){
   document.addEventListener(type,record,true);
 }
 const reduce=()=>matchMedia('(prefers-reduced-motion: reduce)').matches;
 Object.defineProperty(window,'__designMotion',{value:{
   reset(){events.clear();total=0;discarded=0;start=performance.now();},
   read(){return {reduce:reduce(),mode:document.documentElement.dataset.motion||null,
     total,discarded,events:[...events.values()],time:compact(performance.now()-start)};}
 }});
})()"""

STYLE="""node=>{
 const css=getComputedStyle(node);
 const timing=v=>v.split(',').map(t=>Math.round(parseFloat(t)*(t.includes('ms')?1:1000)*100)/100);
 return {transition:timing(css.transitionDuration),animation:timing(css.animationDuration),
  delay:[...timing(css.animationDelay),...timing(css.transitionDelay)],
  name:css.animationName,property:css.transitionProperty,
  inPage:!!node.closest('.app-main .ui-page'),connected:node.isConnected};
}"""


def install(page,level):
    if level not in ("full","reduce"):
        raise ValueError(level)
    page.emulate_media(reduced_motion="reduce" if level=="reduce" else "no-preference")
    page.add_init_script(LISTEN)


def reset(page):
    page.evaluate("window.__designMotion.reset()")


def hit(page,key,sample,level):
    if level not in ("full","reduce"):
        raise ValueError(level)
    style=None if sample is None else sample.evaluate(STYLE)
    value=page.evaluate("""()=>{
       const data=window.__designMotion.read();
       const active=document.getAnimations().filter(a=>
           (a.effect?.target?.closest('.app-main .ui-page')||
            a.effect?.target?.matches('.settings-tex-host > .ui-page-transition'))&&a.playState==='running');
       data.running=active.map(a=>{const t=a.effect.getComputedTiming();
          return {name:a.animationName||a.transitionProperty||'other',
             duration:t.duration,infinite:!Number.isFinite(t.iterations)};});
       return data;
    }""")
    assert value["reduce"]==(level=="reduce"),(key,value["reduce"])
    assert value["discarded"]==0,(key,"too many event groups")
    if style is not None:
        assert style["connected"] and style["inPage"],(key,style)
    ends=[e["elapsed"] for e in value["events"] if e["event"].endswith("end")]
    return {**value,"key":key,"level":level,"sample":style,"longestMs":max(ends,default=0)}
