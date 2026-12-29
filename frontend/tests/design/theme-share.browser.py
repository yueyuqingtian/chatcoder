"""plan-20261216-split-ink。仅在隔离静态入口统计 Naive 主题启动与持有成本。"""
import json
from pathlib import Path
import runpy
import sys

db = runpy.run_path(str(Path(__file__).parents[1] / "message-cards" / "card_fixture.py"))
before = "--before" in sys.argv
if before:
    sys.argv.remove("--before")

# 使用公开入口和完整渲染，监视真实根订阅及窗体读色；未修改生产模块。
instrument = """() => {
  const watch = MutationObserver.prototype.observe;
  const stop = MutationObserver.prototype.disconnect;
  const value = CSSStyleDeclaration.prototype.getPropertyValue;
  let issued=0, live=0, peak=0, reads=0;
  const known = new WeakSet();
  MutationObserver.prototype.observe=function(node,options){
    const result=watch.apply(this,arguments);
    if(node===document.documentElement && options?.attributeFilter?.includes("data-world")
       && options.attributeFilter.includes("data-theme") && !known.has(this)) {
      known.add(this); issued++; peak=Math.max(peak, ++live);
    }
    return result;
  };
  MutationObserver.prototype.disconnect=function(){
    if(known.delete(this))live--;
    return stop.apply(this,arguments);
  };
  CSSStyleDeclaration.prototype.getPropertyValue=function(name){
    if(name==="--world-solid")reads++;
    return value.apply(this,arguments);
  };
  window.measureInk=()=>({issued,live,peak,reads,cards:document.querySelectorAll('[data-card-renderer=vue]').length});
}"""

change = """async update=>{
  const root=document.documentElement;
  const start=measureInk();
  for (const attrs of update) Object.assign(root.dataset,attrs);
  await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  const end=measureInk();
  return {...end,delta:end.reads-start.reads,theme:root.dataset.theme,world:root.dataset.world};
}"""

history=[]
for i in range(1,25):
    history += [
        db["msg"](2*i-1, "text", "检查文档章节 "+str(i), "user", i),
        db["msg"](2*i, "error", "当前章节尚未准备好\n请等待索引完成。", value=i),
    ]

with db["cards"](history,turns=[db["turn"](i) for i in range(1,25)]) as c:
    page=c.page
    page.add_init_script("("+instrument+")()")
    page.reload(timeout=90000)
    page.locator(".sb-session-title").first.click()
    page.locator(".turn-item-error[data-card-renderer=vue]").first.wait_for()
    page.wait_for_timeout(320)
    result={"mounted":page.evaluate("measureInk()")}
    assert result["mounted"]["cards"]>1,result
    for key,opts in [
        ("pair",[{"theme":"dark","world":"tide"}]),
        ("repeat",[{"theme":"dark","world":"tide"}]),
        ("unrelated",[{"windowMotion":"1"},{"windowMotion":"0"}]),
        ("english",[{"lang":"en"}]),
        ("chinese",[{"lang":"zh"}]),
        ("coalesced",[{"theme":"light","world":"breeze"},{"world":"sakura"}]),
        ("sameEnd",[{"world":"forest"},{"world":"sakura"}]),
    ]:
        result[key]=page.evaluate(change,opts)
    page.screenshot(path=str(c.out/"cards.png"))
    for i in range(3):
        page.keyboard.press("Control+n")
        page.locator(".wb-home").wait_for()
        page.locator(".sb-session-title").first.click()
        page.locator(".turn-item-error[data-card-renderer=vue]").first.wait_for()
    result["remounted"]=page.evaluate("measureInk()")
    print(json.dumps(result),flush=True)
    (c.out/"theme-share.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    if not before:
        assert result["mounted"]["reads"]==1,result
        assert [result[key]["delta"] for key in ("pair","repeat","unrelated","coalesced","sameEnd")]==[1,0,0,1,0]
        assert result["english"]["delta"]==result["chinese"]["delta"]==0,result
        assert result["remounted"]["reads"]==3,result
        assert result["remounted"]["live"]==result["remounted"]["peak"]==1,result
