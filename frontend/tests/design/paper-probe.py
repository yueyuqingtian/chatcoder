"""测试页设计读数。无需外网，不读取消息、字段值或本地账号。
audit(page,root,key) 接 .ui-page 或其后代 Locator，返回渲染后的几何和样式。
inspect(page,control) 要求按钮已启用、可到达、未展开；不点按，只读鼠标与 Tab。
leave(page,root) → 调用者切换页面 → finish(page,key)。只记录真实切换，不捏造出场动画。
"""
SCAN="""element=>{
 const page=element.closest('.ui-page');
 if(!page)throw new Error('missing settings page');
 const query=s=>page.querySelector(s);
 const rect=el=>el.getBoundingClientRect();
 const round=x=>Math.round(x*10)/10;
 const area=node=>{
   if(!node)return null;
   const r=rect(node),s=getComputedStyle(node);
   return {x:round(r.x),y:round(r.y),w:round(r.width),h:round(r.height),
     padding:s.padding,gap:s.gap,color:s.color,bg:s.backgroundColor,border:s.borderTop,
     radius:s.borderTopLeftRadius,shadow:s.boxShadow,font:s.fontSize,
     weight:s.fontWeight,line:s.lineHeight,opacity:s.opacity};
 };
 const inner=query('.ui-page-inner'),h=query('.ui-page-head'),title=query('.ui-page-title'),
    sub=query('.ui-page-subtitle'),cards=query('.ui-page-cards'),glyph=query('.ui-page-symbol svg');
 const rows=[...page.querySelectorAll('button,input:not([type=hidden]),[role=switch],[role=tab]')]
   .filter(n=>!n.closest('[inert],[aria-hidden=true]')&&n.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
 const disabled=n=>n.matches(':disabled,[aria-disabled=true]');
 const left=rect(inner).left,right=rect(inner).right;
 const visible=rows.filter(n=>{const r=rect(n);return r.width>=8&&r.height>=8&&r.bottom>0&&r.y<innerHeight});
 const enabled=visible.filter(n=>!disabled(n));
 const small=enabled.filter(n=>Math.min(rect(n).width,rect(n).height)<23.9);
 const sample=visible.find(n=>n.matches('button:enabled'));
 const controls=visible.filter(disabled);
 const iconSizes=new Set();
 for(const node of page.querySelectorAll('button svg,.ui-page-symbol svg,[role=tab] svg')){
    const b=rect(node);
    if(b.width>0&&b.height>0&&b.y>=0&&b.bottom<=innerHeight)iconSizes.add(round(b.width)+'x'+round(b.height));
 }
 const s=getComputedStyle(inner);
 return {width:innerWidth,height:innerHeight,locale:document.documentElement.dataset.lang,
    theme:document.documentElement.dataset.theme,host:page.closest('[data-active-setting]')?.dataset.activeSetting,
    canvas:area(page),body:area(inner),header:area(h),title:area(title),sub:area(sub),
    slot:area(query('.ui-page-symbol')),glyph:area(glyph),icons:[...iconSizes].sort(),
    stroke:glyph?getComputedStyle(glyph).strokeWidth:null,viewBox:glyph?.getAttribute('viewBox'),
    controls:rows.length,visible:visible.length,disabled:controls.length,small:small.length,
    button:area(sample),inactive:area(controls[0]),section:area(query('.ui-page-cards h3')),
    bodyInset:[round(left-rect(page).left),round(rect(page).right-right)],
    align:round(rect(h).left-rect(cards).left),rhythm:round(rect(cards).top-rect(h).bottom),
    overflow:Math.max(0,page.scrollWidth-page.clientWidth,document.documentElement.scrollWidth-innerWidth),
    tokens:Object.fromEntries(['--ui-font-size','--fs-label','--r-lg','--r-md','--print-label','--wb-ink',
       '--print-surface','--print-rule','--print-space','--print-page-gutter','--print-heading-gap',
       '--print-icon-size','--print-hit'].map(k=>[k,s.getPropertyValue(k).trim()]))};
}"""

STATE="""e=>{
 const s=getComputedStyle(e),r=e.getBoundingClientRect();
 const mid=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
 const border=e.querySelector('.n-button__state-border');
 const bs=border&&getComputedStyle(border);
 return {hit:e.contains(mid),focus:document.activeElement===e,visible:e.matches(':focus-visible'),
    hover:e.matches(':hover'),bg:s.backgroundColor,outline:s.outline,color:s.color,
    shadow:s.boxShadow,edge:bs?.borderTop,alpha:bs?.opacity,width:r.width,height:r.height};
}"""


def audit(page,root,key):
    assert root.page==page
    data=root.evaluate(SCAN)
    return {**data,"key":key}


def inspect(page,control):
    control.scroll_into_view_if_needed()
    page.mouse.move(1,1)
    page.wait_for_timeout(230)
    normal=control.evaluate(STATE)
    control.hover()
    page.wait_for_timeout(230)
    hover=control.evaluate(STATE)
    page.mouse.move(1,1)
    control.focus()
    # 显式回退再 Tab，避免把程序 focus() 当作实际键盘到达。非循环容器的首项可能需要调用方另验。
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Tab")
    page.wait_for_timeout(230)
    keyboard=control.evaluate(STATE)
    return {"base":normal,"hover":hover,"keyboard":keyboard}


def leave(page,root):
    assert root.page==page
    root.evaluate("""e=>{
       const node=e.closest('.ui-page'),start=performance.now();
       const parent=node.closest('.settings-tex-host')||document.querySelector('.app-main');
       const state={ms:null,owner:node.closest('[data-active-setting]')?.dataset.activeSetting};
       const observer=new MutationObserver(()=>{
          if(!node.isConnected&&state.ms===null){
             state.ms=Math.round(performance.now()-start);observer.disconnect();
          }
       });
       observer.observe(parent,{childList:true,subtree:true});
       window.__paperExit=()=>{observer.disconnect();
         return {...state,gone:!node.isConnected,active:document.querySelector('.wb-settings button[aria-current=page]')?.dataset.page,
           remaining:document.querySelectorAll('.app-main .ui-page').length};};
    }""")


def finish(page,key):
    data=page.evaluate("""()=>{
       const value=window.__paperExit();
       delete window.__paperExit;
       return value;
    }""")
    return {"key":key,**data}
