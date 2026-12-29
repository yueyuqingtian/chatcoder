"""用量比较表、调用记录在极窄窗口仍应读完每一列；姓名、用量和时间均为合成。"""
from pathlib import Path
import json,runpy,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
base=Path(__file__).parents[1]
db=runpy.run_path(str(base/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(base/"usage.browser.py"))
model="ReaderContext-2026.12-LongTag-1.5 · 青屿校对"
def extra(path,args):
    if path=="/api/usage/records":
        page=int(args["page"][0])
        data=usage["records"](page)
        data.update(pages=143,total=2850)
        if page==1:
            data["items"][0].update(model=model,account="合成阅读工作台",prompt=1234567890,cached=12345678)
        return data
    if path.startswith("/api/usage/"):
        stats=usage["stats"](7)
        stats["by_model"][0].update(display_name=model,prompt=1234567890,cached=12345678)
        return stats

probe="""v=>{
 const clip=v.querySelector('.ua-clip'),pager=v.querySelector('.n-pagination'),table=clip.querySelector('table');
 const rect=e=>e.getBoundingClientRect();
 const first=table.querySelector('tbody tr:not(.ua-day)');
 const cells=[...first.querySelectorAll('td')];
 const rects=cells.map(rect);
 const hidden=rects.filter(b=>b.left<rect(clip).left-1||b.right>rect(clip).right+1);
 const labels=cells.map(e=>getComputedStyle(e,'::before').content);
 const cut=[...v.querySelectorAll('.ua-clip td,.ua-clip th button,.ua-clip td span')].filter(e=>
   e.clientWidth>0&&e.scrollWidth>e.clientWidth+1).length;
 const nav=pager?Math.round(Math.max(0,rect(pager).right-rect(v).right,rect(v).left-rect(pager).left,pager.scrollWidth-pager.clientWidth)):0;
 const used=rect(table).width;
 return {width:v.clientWidth,root:v.scrollWidth-v.clientWidth,clip:clip.scrollWidth-clip.clientWidth,
   hidden:hidden.length,cut,nav,labels,head:Math.round(rect(first).height),
   fields:cells.length,columns:table.querySelectorAll('thead th').length,first:first.innerText.slice(0,126),
   next:Math.round(used),rowCount:table.querySelectorAll('tbody tr:not(.ua-day)').length};
}"""
hist=[db["msg"](1,"text","检查数据。","user"),db["msg"](2,"text","这是演示。")]
with db["cards"](hist,extra) as ctx:
    p=ctx.page
    report={}
    for lang in ("en","zh"):
        p.set_viewport_size(dict(width=1360,height=860))
        p.evaluate("""language=>localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language}))""",lang)
        p.reload(timeout=90000)
        p.locator(".sb-session-title").first.click()
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings button[data-page="usage"]').click()
        view=p.locator(".wb-usage")
        for kind in ("stats","calls"):
            if kind=="calls":
                view.locator(".ua-actions").get_by_role("button",name="Calls" if lang=="en" else "调用记录",exact=True).click()
                view.locator(".ua-day").first.wait_for()
            row=view.locator("tbody tr:not(.ua-day)").first
            row.wait_for()
            for w in (1360,1160,1024,860,720,640,480,390,320):
                p.set_viewport_size(dict(width=w,height=860))
                p.wait_for_timeout(220)
                row.evaluate("e=>e.scrollIntoView({block:'center'})")
                entry=report[lang+"-"+kind+"-"+str(w)]=view.evaluate(probe)
                if not before and w in (1360,860,320):
                    # 网格只是布局；在 Chromium 可访问性树中仍应是一张有名表和完整列头。
                    table=view.get_by_role("table")
                    assert table.count()==1 and table.get_attribute("aria-label"),entry
                    tree=table.aria_snapshot()
                    (ctx.out/(lang+"-"+kind+"-"+str(w)+"-roles.txt")).write_text(tree,encoding="utf8")
                    head=table.locator("thead").get_by_role("columnheader")
                    assert head.count()==entry["fields"]==row.get_by_role("cell").count(),(w,kind,tree[:640])
                    assert tree.startswith("- table ") and tree.count("- columnheader ")>=entry["fields"]
                print(lang,kind,w,entry["width"],entry["root"],entry["clip"],entry["hidden"],entry["cut"],entry["nav"],flush=True)
                if w in (320,390,860):
                    p.screenshot(path=str(ctx.out/(lang+"-"+kind+"-"+str(w)+".png")))
                (ctx.out/"rows.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
            if kind=="stats":
                view.get_by_role("button",name="Total ↓" if lang=="en" else "总量 ↓",exact=True).click()
                assert "琥珀模型 10" in row.inner_text()
            elif not before:
                view.locator(".n-pagination-item").filter(has_text="2").first.click()
                view.get_by_text("合成调用 20",exact=True).wait_for()
            p.set_viewport_size(dict(width=1360,height=860))
    if not before:
        for key,item in report.items():
            assert item["columns"]==item["fields"]==(6 if "stats" in key else 8),(key,item)
            assert item["rowCount"]==(10 if "stats" in key else 20) and model in item["first"]
            assert item["root"]<=1 and item["clip"]<=1 and item["hidden"]==0 and item["cut"]==0 and item["nav"]<=1,(key,item)
            if item["width"]<400:assert all(i not in ("none","normal") for i in item["labels"][2:]),(key,item)
