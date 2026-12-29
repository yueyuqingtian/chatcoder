"""plan-20261216-letterpress：真实混合背景下的小号状态文字，数据全为合成只读。"""
from pathlib import Path
import runpy
from entry_matrix import expect,resize,run,settle

reading=runpy.run_path(str(Path(__file__).with_name("panel-reading.browser.py")))
contrast=runpy.run_path(str(Path(__file__).with_name("worlds.browser.py")))["contrast"]
statuses=["running","waiting_human","paused","succeeded","failed","cancelled"]
titles=["整理需求","核对预算","合并建议","提取清单","查找数据","准备会议"]
rows=[dict(reading["flow"]["sample"],id=501+i,status=status,title=titles[i])
      for i,status in enumerate(statuses)]
PROBE="""nodes=>nodes.map(el=>{
    const ctx=document.createElement("canvas").getContext("2d",{willReadFrequently:true})
    function blend(color) {
        ctx.fillStyle=color;ctx.fillRect(0,0,1,1);
        return '#'+Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3).map(v=>v.toString(16).padStart(2,"0")).join("")
    }
    const chain=[];
    for(let n=el;n;n=n.parentElement)chain.unshift(getComputedStyle(n).backgroundColor);
    blend("white");
    const bg=chain.map(blend).at(-1);
    const style=getComputedStyle(el)
    return {tone:el.closest('[data-status]')?.dataset.status,title:el.textContent,bg,
        ink:blend(style.color),size:parseFloat(style.fontSize),color:style.getPropertyValue('--n-text-color')}
})"""


def api(c,method,path,args,req):
    if method=="GET" and path=="/api/sessions/30/workflows":
        return rows
    return reading["data"](c,method,path,args,req)


def check(c):
    assert not c.qa and not c.legacy
    p=c.page
    for theme in ("light","dark"):
        p.emulate_media(color_scheme=theme,reduced_motion="reduce")
        if theme=="dark":
            p.set_viewport_size({"width":1360,"height":850})
            p.reload(timeout=60000)
            expect(p.locator(".sb-session-title").first).to_be_visible()
            settle(p)
        p.wait_for_function("v=>document.documentElement.dataset.theme===v",arg=theme)
        right,opener=reading["start"](c,"workflow")
        group=right.locator(".wb-flow-switch")
        group.locator("button").first.press("End")
        labels=right.locator(".wf-run .n-tag__content")
        expect(labels).to_have_count(len(rows))
        resize(p,390,810)
        if not right.is_visible():
            opener.click()
            settle(p,470)
        p.mouse.move(1,1)
        settle(p,200)
        collection=labels.evaluate_all(PROBE)
        for v in collection:
            v["ratio"]=round(contrast(v["bg"],v["ink"]),2)
        c.result[theme]=collection
        print(theme,[(v["tone"],v["ratio"]) for v in collection],flush=True)
        right.screenshot(path=str(c.out/(theme+".png")))
        right.locator(".rp-tabs .rp-tab-close").first.click()
        expect(right.locator(".rp-launch")).to_be_visible()
    assert all(m=="GET" for m,_,_ in c.requests)
    if not c.before:
        for group in c.result.values():
            assert {x["tone"] for x in group}==set(statuses)
            assert min(x["ratio"] for x in group)>=4.5,group


if __name__=="__main__":
    run({"labels":(check,api)})
