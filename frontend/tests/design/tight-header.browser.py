"""plan-20261216-split-ink：极窄嵌入视图顶部控件不可互相重叠，窗口栏、会话和工具分别命中。"""
from pathlib import Path
import runpy
import json
import sys

db=runpy.run_path(str(Path(__file__).parents[1] / "message-cards" / "card_fixture.py"))
english="--english" in sys.argv
if english:sys.argv.remove("--english")
legacy="--legacy" in sys.argv
if legacy:sys.argv.remove("--legacy")
preview="--preview" in sys.argv
if preview:sys.argv.remove("--preview")
before="--before" in sys.argv
if before:sys.argv.remove("--before")
history=[db["msg"](1,"text","把右边的工具收起来后，仍能打开工作区吗？","user"),db["msg"](2,"text","请从标题旁的按钮打开。")]
check="""()=>{
  const matches=selector=>[...document.querySelectorAll(selector)].filter(e=>{
    const s=getComputedStyle(e);
    return !e.closest('[inert]')&&e.getClientRects().length&&s.visibility==='visible'&&Number(s.opacity)>0
  });
  const keys=matches('.nav-cluster button,.win-cluster button,.titlebar button,.rp-head .rp-hbtn,.rp-head [role=tab]');
  const rect=el=>{
    const b=el.getBoundingClientRect();
    const hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
    return {x:Math.round(b.left),y:Math.round(b.top),w:Math.round(b.width),h:Math.round(b.height),
      label:el.getAttribute('aria-label')||el.className,hit:el.contains(hit),disabled:el.matches(':disabled')}
  };
  const buttons=keys.map(rect);
  const misses=buttons.filter(b=>b.x<0||b.y<0||b.x+b.w>innerWidth+1||b.w<24||b.h<24||(!b.disabled&&!b.hit));
  const collisions=[];
  for(const [i,a] of buttons.entries()){
    for(const b of buttons.slice(i+1)){
      if(Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x)>1&&Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y)>1)
        collisions.push([a.label,b.label]);
    }
  }
  const mode=matches('.nav-cluster > .btn strong')[0];
  const navBottom=matches('.nav-cluster')[0]?.getBoundingClientRect().bottom;
  const paint=['.wb-scrim',matches('.wb-drawer').length?'.wb-drawer':'.wb-inspector-drawer']
    .map(key=>matches(key)[0]?.getBoundingClientRect().top);
  return {buttons,misses,collisions,mode:mode?.innerText,modeEdge:mode?.getBoundingClientRect().x,navBottom,paint,
    title:matches('.titlebar-workspace-title')[0]?.getBoundingClientRect().width,
    overflow:document.documentElement.scrollWidth-innerWidth};
}"""
with db["cards"](history) as c:
    p=c.page
    if english:
        p.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}))""")
    if english or legacy:
        if legacy:
            p.goto("http://local.ui/index.html?legacy=1",timeout=90000)
            p.locator(".app-shell:not(.wb-shell)").wait_for()
        else:p.reload(timeout=90000)
        p.locator(".sb-session-title").first.click()
    if preview:
        p.add_style_tag(path=str(Path(__file__).parents[2]/"src"/"workbench.css"))
    p.locator(".chat-panel .message-flow").first.wait_for()
    toggle=p.locator(".wc-slot-panel button")
    full=p.locator(".wc-slot-fs button")
    if toggle.get_attribute("aria-expanded")=="true":toggle.click()
    result={}
    def capture(mode,w):
        key=mode+"-"+str(w)
        p.set_viewport_size(dict(width=w,height=740))
        p.wait_for_timeout(260)
        d=result[key]=p.evaluate(check)
        print(key,"title",d.get("title"),"miss",[b["label"] for b in d["misses"]],"overlap",d["collisions"],flush=True)
        if w in (320,390,575) or d["misses"] or d["collisions"]:p.screenshot(path=str(c.out/(key+".png")))
        (c.out/"tight-header.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    widths=(640,639,603,575,526,479,440,437,420,400,399,390,360,344,343,320)
    if legacy:
        for w in (760,720,718,700,680,660,640):
            capture("legacy-sidebar",w)
        side=p.locator(".nav-cluster .sb-nav-arrow[aria-expanded]").first
        if side.get_attribute("aria-expanded")=="true":side.click()
        assert side.get_attribute("aria-expanded")=="false"
    for mode in (("chat",) if legacy else ("chat","sheet","full")):
        for w in widths:
            capture(mode,w)
        if legacy:break
        if mode=="chat":toggle.click()
        elif mode=="sheet":full.click()
        elif mode=="full":full.click()
    if not before:
        assert all(not s["misses"] and not s["collisions"] and s["overflow"]<=1 for s in result.values())
        assert all(s["title"]>=65 for k,s in result.items() if k.startswith("chat-"))
        assert all(s.get("mode")==("Chat" if english else "常规") for s in result.values())
        assert all(s["modeEdge"]>=12 for s in result.values())
        if legacy:
            p.locator(".titlebar-more-btn").click()
            p.keyboard.press("Escape")
            assert all(s.get("title",0)>=65 for s in result.values())
        for k,s in result.items():
            if k.startswith("sheet-") and k!="sheet-640":
                assert all(top>=s["navBottom"]-1 for top in s["paint"]),(k,s["paint"],s["navBottom"])
    if not before and not legacy:
        p.locator(".rp-head .rp-hbtn").first.click()
        p.keyboard.press("Escape")
        p.wait_for_timeout(240)
        assert toggle.get_attribute("aria-expanded")=="true","Escape 关闭内层菜单，不能连带关闭整个工具抽屉"
        p.keyboard.press("Escape")
        p.wait_for_timeout(240)
        assert toggle.get_attribute("aria-expanded")=="false"
        p.locator(".titlebar-more-btn").click()
        p.get_by_text("Toggle reading index" if english else "切换阅读索引",exact=True).wait_for()
        p.keyboard.press("Escape")
        p.keyboard.press("Control+b")
        p.locator(".wb-drawer").wait_for()
        for w in widths:
            capture("nav",w)
            s=result["nav-"+str(w)]
            assert not s["misses"] and not s["collisions"] and s["overflow"]<=1,s
            if w<640:
                assert all(top>=s["navBottom"]-1 for top in s["paint"]),(w,s["paint"],s["navBottom"])
                assert not p.locator(".wb-drawer .sb-head").first.is_visible()
            assert p.locator(".wb-drawer .sb-session-title").first.is_visible()
        p.keyboard.press("Escape")
        p.locator(".wb-drawer").wait_for(state="hidden")
        assert not p.locator(".app-center").evaluate("el=>el.inert")
