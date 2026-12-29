"""plan-20261216-letterpress：普通入口紧凑工具栏，确保在缩放/语言改变时仍可编辑。
不点击发送，不执行文件选择或外联，--before 仅用于记录历史症状。
"""
from entry_matrix import expect,run,settle,shot


PROBE="""bar=>{
 const box=bar.getBoundingClientRect(),whole=bar.closest('.composer-main').getBoundingClientRect();
 const key=e=>[...e.classList].filter(k=>k.startsWith('cc-'))[0]||e.getAttribute('aria-label')||e.className;
 const visible=e=>e.getClientRects().length&&e.getBoundingClientRect().width>0&&getComputedStyle(e).visibility!=='hidden';
 const buttons=[...bar.querySelectorAll('button')].filter(visible);
 const ring=bar.querySelector('.composer-usage');
 const controls=ring&&visible(ring)&&!buttons.some(b=>ring.contains(b))?[...buttons,ring]:buttons;
 const hits=controls.map(e=>{
   const r=e.getBoundingClientRect(),el=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
   return {name:key(e),x:r.x,y:r.y,w:r.width,h:r.height,end:r.right,hit:e.contains(el)||e.disabled||e===ring};
 }).sort((a,b)=>a.x-b.x);
 const misses=hits.filter(v=>!v.hit||v.x<whole.x-.5||v.end>whole.right+.5).map(v=>v.name);
 const gaps=[];
 for(let i=1;i<hits.length;i++){
   const a=hits[i-1],b=hits[i];
   if(Math.abs(a.y-b.y)>Math.max(a.h,b.h))continue;
   gaps.push([a.name,b.name,Math.round((b.x-a.end)*10)/10]);
 }
 const model=bar.querySelector('.cc-model-name');
 return {bar:Math.round(box.width),font:getComputedStyle(bar).fontSize,fit:bar.dataset.fit||'',
    model:model?.clientWidth,gaps,misses,overflow:document.documentElement.scrollWidth-innerWidth,
    min:Math.min(...gaps.map(r=>r[2])),keys:hits.map(b=>b.name),height:box.height};
}"""


def exercise(c,language,size):
    p=c.page
    assert not c.qa
    p.evaluate("""([language,globalFontSize])=>localStorage.setItem('chatcoder.ui-prefs',
      JSON.stringify({language,globalFontSize,leftPanelWidth:240}))""",[language,size])
    p.reload()
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    bar=p.locator(".app-center .chat-panel-composer .cc-toolbar").first
    editor=p.locator(".app-center .chat-panel textarea.composer-input").first
    draft="Quick check · 保留草稿与当前插入点"
    editor.fill(draft)
    editor.press("Home")
    editor.press("ArrowRight")
    anchor=editor.evaluate("e=>e.selectionStart")
    node=editor.element_handle()
    failures=[]
    for w in (1360,990,915,780,718,717,684,664,648,640,634,630,620,610,600,590,577,560,540,524,506,490,470,452,420,390,360,340,320):
        p.set_viewport_size(dict(width=w,height=680))
        settle(p,285)
        row=c.result[str(w)]=bar.evaluate(PROBE)
        expect(editor).to_have_value(draft)
        assert editor.evaluate("(e,old)=>e===old",node)
        row["kept"]=editor.evaluate("(e,n)=>document.activeElement===e&&e.selectionStart===n",anchor)
        assert "cc-send" in row["keys"] and "cc-plus" in row["keys"]
        if (row["misses"] or row["overflow"]>1 or row["min"]<-.9 or
            not row["kept"] or row["model"] is None or row["model"]<30):
            failures.append((w,row))
        if w in (1360,718,630,590,540,390,320) or (failures and failures[-1][0]==w and len(failures)<=3):
            shot(c,str(w))
    print(language,size,len(c.result),"failed widths",[row[0] for row in failures],flush=True)
    if not c.before:
        assert not failures,failures[:3]


if __name__=="__main__":
    run({"wide-type":(lambda c:exercise(c,"en",18),None),
         "compact":(lambda c:exercise(c,"zh",14),None)})
