"""plan-20261216-split-ink：阅读索引宿主的主题、字体与锚点；仅读取合成会话。"""
import json
from pathlib import Path
import runpy
import sys

db=runpy.run_path(str(Path(__file__).parents[1] / "message-cards" / "card_fixture.py"))
before="--before" in sys.argv
if before: sys.argv.remove("--before")
history=[]
for i in range(1,61):
    history.extend([db["msg"](i*2-1,"text","请整理第 "+str(i)+" 页的批注。","user",i),
                    db["msg"](i*2,"text","第 "+str(i)+" 页的批注包含来自编辑和复核者的建议。",value=i)])

# 仅计真实阅读容器的渲染样式读取，排除测试探针本身。
attach="""()=>{
  const read=window.getComputedStyle;
  const view=document.querySelector('.reader-scroll');
  let reads=0;
  window.getComputedStyle=function(node){
    if(node===view) reads++;
    return read.apply(this,arguments)
  };
  window.readerReads=()=>reads;
  window.sampleReader=()=>{
    const height=view.querySelector('.reader-row').offsetHeight;
    const index=Math.floor(view.scrollTop/height);
    const line=view.querySelector('[data-index="'+index+'"]');
    const root=read(document.documentElement);
    const button=read(document.querySelector('.reader-return'));
    return {reads,height,index,offset:view.scrollTop%height,row:line?.dataset.round,
      rows:view.querySelectorAll('.reader-row').length,
      gap:view.scrollHeight-view.scrollTop-view.clientHeight,width:view.clientWidth,
      scrollWidth:view.scrollWidth,font:read(view).fontSize,primary:root.getPropertyValue('--world-solid').trim(),
      color:button.color,hover:button.getPropertyValue('--n-text-color-hover').trim(),
      radius:button.getPropertyValue('--n-border-radius').trim(),
      ripple:button.getPropertyValue('--n-ripple-color').trim()};
  }
}"""

with db["cards"](history,turns=[db["turn"](i) for i in range(1,61)]) as c:
    p=c.page
    p.locator(".chat-panel .message-flow").first.wait_for()
    p.locator(".titlebar-more-btn").click()
    p.get_by_text("切换阅读索引",exact=True).click()
    view=p.locator(".reader-scroll")
    view.wait_for()
    p.wait_for_timeout(430)
    view.evaluate("e=>{e.scrollTop=e.querySelector('.reader-row').offsetHeight*21+17}")
    p.locator(".reader-latest").wait_for()
    p.evaluate(attach)
    data={}
    def take(key,photo=False):
        p.wait_for_timeout(220)
        d=data[key]=p.evaluate("sampleReader()")
        print(key,d,flush=True)
        (c.out/"reader-theme.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf8")
        assert d["rows"]<=32 and d.get("row") and d["scrollWidth"]<=d["width"]+1
        if photo:p.screenshot(path=str(c.out/(key+".png")))
        return d

    first=take("first")
    p.evaluate("""async()=>{
      for(let i=0;i<24;i++) {
        document.documentElement.style.setProperty('--theme-depth',String(15+i*3)+'%');
        await new Promise(done=>requestAnimationFrame(done));
      }
    }""")
    depth=take("depth")
    p.evaluate("Object.assign(document.documentElement.dataset,{world:'tide',theme:'dark'})")
    dark=take("dark",True)
    p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
    large=take("large",True)
    p.set_viewport_size(dict(width=640,height=620))
    half=take("half",True)
    for step in (depth,dark,large,half):
        assert step["row"]==first["row"] and abs(step["offset"]-first["offset"])<=1
    assert large["height"]>first["height"] and large["font"]=="18px"
    p.locator(".reader-latest").click()
    assert take("end")["gap"]<=1
    p.evaluate("document.documentElement.style.setProperty('--ui-font-size','13px')")
    end=take("smaller")
    assert end["gap"]<=1 and end["height"]<large["height"]
    p.locator(".reader-return").click()
    p.locator(".reader-scroll").wait_for(state="detached")
    p.locator(".chat-panel .message-flow").first.wait_for()
    post=p.evaluate("""async()=>{
      const value=readerReads();
      document.documentElement.style.setProperty('--ui-font-size','15px');
      await new Promise(done=>requestAnimationFrame(done));
      return readerReads()-value;
    }""")
    assert post==0
    if not before:
        assert depth["reads"]==first["reads"] and dark["reads"]==first["reads"]
        assert dark["color"]!=first["color"] and dark["primary"]!=first["primary"]
        assert dark["radius"]==first["radius"]=="8px"
