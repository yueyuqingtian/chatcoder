"""plan-20261216-letterpress：识别标题与工具之间整段闲置但会话名已截断的边界。
只读合成项目，设置仅存于该页上下文。观察旧版传 --before，原 persisted-width 保留不变。
"""
from entry_matrix import expect, run, settle, shot


MEASURE="""e=>{
 const rect=n=>n.getBoundingClientRect();
 const host=e.closest('.titlebar');
 const title=rect(e), project=host.querySelector('.titlebar-workspace-project');
 const space=rect(host.querySelector('.titlebar-mid'));
 const projectRect=project?rect(project):null;
 const zoom=getComputedStyle(e).fontSize;
 const keys=[...document.querySelectorAll('.titlebar button,.win-cluster button,.nav-cluster button')]
   .filter(n=>!n.closest('[hidden],[inert]')&&n.offsetWidth&&getComputedStyle(n).visibility!=='hidden');
 const boxes=keys.map(k=>rect(k));
 const off=keys.filter((k,i)=>{
   const r=boxes[i];
   return r.width<23.9||r.height<23.9||r.left<-.5||r.right>innerWidth+.5||
     (!k.disabled&&!k.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)));
 });
 const crossed=[];
 for(const [i,a] of boxes.entries())for(const [j,b] of boxes.entries()){
   if(j<=i)continue;
   if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&
      Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1)crossed.push([i,j]);
 }
 return {font:parseFloat(zoom),w:Math.round(title.width),project:Math.round(projectRect?.width||0),
   full:e.scrollWidth<=e.clientWidth+1,space:Math.round(space.width),controls:keys.length,
   missed:off.map(k=>k.className),crossed,overflow:document.documentElement.scrollWidth-innerWidth,
   left:JSON.parse(localStorage.getItem('chatcoder.ui-prefs')).leftPanelWidth};
}"""


def check(c):
    assert not c.qa
    p=c.page
    p.evaluate("""()=>localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({
        globalFontSize:18,language:'en',leftPanelWidth:240}))""")
    p.reload()
    p.locator('.sb-session-title').first.click()
    p.locator('.chat-panel .message-flow:not(.is-positioning)').first.wait_for()
    title=p.locator('.titlebar-workspace-title').first
    expect(title).to_be_visible()
    initial=title.inner_text()
    issues=[]
    for width in (1360,865,760,719,718,717,684,662,641,640,639,630,622,616,615,614,606,598,590,580,579,390,320):
        p.set_viewport_size(dict(width=width,height=800))
        settle(p,305)
        row=c.result[str(width)]=title.evaluate(MEASURE)
        expect(title).to_have_text(initial)
        if width in (1360,717,640,630,615,590,390,320):
            shot(c,str(width))
        if (row["w"]<65 or row["missed"] or row["crossed"] or row["left"]!=240
            or row["controls"]<5 or row["overflow"]>1 or row["font"]<17
            or (not row["full"] and row["space"]>170)):
            issues.append((width,row))
    if not c.before:
        assert not issues,issues


if __name__=="__main__":
    run({"budget":(check,None)})
