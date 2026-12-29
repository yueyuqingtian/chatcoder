"""plan-20261216-split-ink：普通包，实际设置入口、用量记录、分页。"""
from pathlib import Path
import json,runpy,sys
before="--before" in sys.argv
if before:sys.argv.remove("--before")
root=Path(__file__).parents[1]
db=runpy.run_path(str(root/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(root/"usage.browser.py"))

def extra(path,args):
    if path=="/api/usage/records":return usage["records"](int(args["page"][0]))
    if path.startswith("/api/usage/"):return usage["stats"](7)

with db["cards"]([db["msg"](1,"text","准备检查汇总。","user"),db["msg"](2,"text","可以。")],extra) as c:
    p=c.page
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    p.locator('.wb-settings button[data-page="usage"]').click()
    view=p.locator(".wb-usage")
    view.locator(".ua-metric").first.wait_for()
    view.get_by_role("button",name="调用记录",exact=True).click()
    view.get_by_text("合成调用 0",exact=True).wait_for()
    # 在当前合成页面上记录参数，不替换滚动行为。
    view.evaluate("""el=>{
      const origin=el.scrollIntoView;
      window.calls=[];
      el.scrollIntoView=function(opt){window.calls.push(opt.behavior);return origin.call(this,opt)};
    }""")
    result={}
    for mode,system,target in (("full",False,2),("reduced",False,1),("off",False,2),("full",True,1)):
        key=mode+"-system" if system else mode
        p.emulate_media(reduced_motion="reduce" if system else "no-preference")
        p.evaluate("value=>document.documentElement.dataset.motion=value",mode)
        view.locator(".n-pagination").get_by_text(str(target),exact=True).click()
        view.get_by_text("合成调用 "+("24" if target==2 else "0"),exact=True).wait_for()
        result[key]=p.evaluate("window.calls.at(-1)")
    (c.out/"usage-motion.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    print(result)
    if not before:
        assert result=={"full":"smooth","reduced":"instant","off":"instant","full-system":"instant"},result
        assert p.evaluate("window.calls.length")==4
