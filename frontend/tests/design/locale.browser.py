"""从真实的独立用量插件打开日期浮层；语言影响读屏与 Naive 本地化，不能导致主题重读。"""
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

sample="""()=>{
  const root=document.documentElement;
  const panel=document.querySelector('.n-date-panel');
  const target=panel.getBoundingClientRect();
  return {lang:root.lang,app:root.dataset.lang,labels:panel.innerText.slice(0,110),
    actions:[...panel.querySelectorAll('button')].map(b=>b.innerText).filter(Boolean),
    picker:document.querySelector('.wb-usage .n-date-picker').innerText,
    over:Math.max(0,target.right-innerWidth,-target.left)};
}"""
with db["cards"]([db["msg"](1,"text","检查用量。","user"),db["msg"](2,"text","等待选择日期。")],extra) as c:
    p=c.page
    report={}
    for key in ("zh","en"):
        if key=="en":
            p.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}))""")
            p.reload(timeout=90000)
            p.locator(".sb-session-title").first.click()
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings button[data-page="usage"]').click()
        view=p.locator(".wb-usage")
        view.locator(".ua-metric").first.wait_for()
        english=key=="en"
        if not before:
            assert view.locator(".ua-metric").count()==6
            view.get_by_text("Daily tokens" if english else "每日 Token 趋势",exact=True).wait_for()
            view.get_by_text("Model breakdown" if english else "模型分布",exact=True).wait_for()
            view.get_by_text("Token activity" if english else "Token 活动热力图",exact=True).wait_for()
            view.get_by_role("button",name="Weekly" if english else "每周",exact=True).click()
            assert view.locator(".ua-heat i").count()==53
            view.get_by_role("button",name="Total ↓" if english else "总量 ↓",exact=True).click()
            assert "琥珀模型 10" in view.locator("tbody tr").first.inner_text()
            for width in (1360,640,390,320):
                p.set_viewport_size(dict(width=width,height=860))
                p.wait_for_timeout(280)
                view.scroll_into_view_if_needed()
                p.screenshot(path=str(c.out/(key+str(width)+"-metrics.png")))
                row=view.evaluate("""v=>{
                  const hits=[...v.querySelectorAll('.ua-metric')].filter(e=>{
                    const spark=e.querySelector('svg'),label=e.querySelector('span');
                    if(!spark?.getClientRects().length||!label)return false;
                    const a=spark.getBoundingClientRect(),s=document.createRange();
                    s.selectNodeContents(label);
                    return [...s.getClientRects()].some(b=>a.right>b.left&&a.left<b.right&&a.top<b.bottom&&a.bottom>b.top);
                  });
                  return {over:v.scrollWidth-v.clientWidth,hit:hits.map(e=>e.querySelector('span').innerText)};
                }""")
                print(key,width,row,flush=True)
                if row["over"]>1 or row["hit"]:report[key+str(width)]=row
            p.set_viewport_size(dict(width=1360,height=870))
            view.locator(".ua-actions").get_by_role("button",name="Calls" if english else "调用记录",exact=True).click()
            view.get_by_text("合成调用 0",exact=True).wait_for()
            view.locator(".n-pagination").get_by_text("2",exact=True).click()
            view.get_by_text("合成调用 24",exact=True).wait_for()
            p.screenshot(path=str(c.out/(key+"-records.png")))
            view.get_by_role("button",name="Overview" if english else "概览",exact=True).click()
            view.locator(".ua-metric").first.wait_for()
        view.locator(".ua-period").click()
        p.locator(".n-base-select-option:visible").last.click()
        picker=view.locator(".n-date-picker")
        picker.locator("input").first.click()
        p.locator(".n-date-panel").first.wait_for()
        p.wait_for_timeout(240)
        r=report[key]=p.evaluate(sample)
        p.screenshot(path=str(c.out/(key+".png")))
        print(key,r,flush=True)
        (c.out/"locale.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        if not before:
            english=key=="en"
            assert r["app"]==key and r["lang"]==("en" if english else "zh-CN")
            assert ("Confirm" if english else "确认") in r["actions"]
            assert ("Start Date" if english else "开始日期") in r["picker"]
            assert r["over"]<=1
        p.keyboard.press("Escape")
    if not before:assert set(report)=={"zh","en"},report
