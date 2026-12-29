"""供应商标识 8 色、停用、长名称与拖动句柄。合成数据；焦点测试不调用变更。"""
from argparse import ArgumentParser
from pathlib import Path
import runpy,json
from playwright.sync_api import sync_playwright,expect
root=Path(__file__).resolve().parent
db=runpy.run_path(str(root.parent/"models"/"fixture.py"))
contrast=runpy.run_path(str(root/"worlds.browser.py"))["contrast"]
probe=runpy.run_path(str(root/"state.browser.py"))["PROBE"]
scan=r"""els=>{
 const c=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
 function rgb(col){
   c.clearRect(0,0,1,1);c.fillStyle=col;c.fillRect(0,0,1,1);
   return '#'+Array.from(c.getImageData(0,0,1,1).data).slice(0,3).map(v=>v.toString(16).padStart(2,'0')).join('');
 }
 return els.map(e=>{
   const css=getComputedStyle(e);
   const gradient=css.backgroundImage.match(/oklch\([^)]+\)/g);
   const colors=gradient??[css.backgroundColor];
   return {tone:css.getPropertyValue('--pa-h'),ink:rgb(css.color),alpha:css.opacity,
     colors:colors.map(rgb),muted:e.classList.contains("is-muted")};
 });
}"""


def run(dist,out,baseline):
    out.mkdir(exist_ok=True,parents=True)
    results={}
    shifted=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for mode in ("dark","light"):
            p=browser.new_page(viewport={"width":1380,"height":900},color_scheme=mode,
                service_workers="block",reduced_motion="reduce")
            catalog=db["Catalog"](dist)
            for i in range(8):
                catalog.providers.append(db["provider"](20+i,"北岸-"+str(i)))
                catalog.rows[20+i]=[]
            catalog.install(p)
            p.goto("http://local.ui/index.html",timeout=90000)
            p.get_by_role("button",name="连接模型",exact=True).click()
            hosts=p.locator(".wb-suppliers")
            rows=hosts.locator("[data-provider]")
            expect(rows).to_have_count(11)
            info=rows.locator(".prov-avatar").evaluate_all(scan)
            assert len({v["tone"] for v in info if not v["muted"]})==8
            ratios=[min(contrast(c,x["ink"]) for c in x["colors"]) for x in info]
            print(mode,"contrast",ratios,flush=True)
            results[mode]={"ratios":ratios,"colors":info}
            if not baseline:
                assert min(ratios)>=4.5 and all(x["alpha"]=="1" for x in info)
            for w,h in [(1380,900),(860,780),(640,660)]:
                p.set_viewport_size({"width":w,"height":h})
                if w==640:p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
                p.wait_for_timeout(370)
                for name,target in [("selected",rows.first.locator("button").first),
                                   ("long",rows.nth(2).locator("button").first),
                                   ("grip",rows.nth(2).locator("[data-handle]"))]:
                    target.scroll_into_view_if_needed()
                    p.mouse.move(5,10)
                    state=[target.evaluate(probe)]
                    target.hover()
                    state.append(target.evaluate(probe))
                    if name=="long" and not baseline:
                        hint=p.locator(".n-tooltip,.n-popover").filter(has_text="国际化与无空格").first
                        target.locator(".wb-supplier-caption").hover()
                        expect(hint).to_be_visible()
                        expect(hint).to_contain_text("catalog-"*7)
                        p.mouse.move(5,10)
                        expect(hint).to_be_hidden()
                        assert target.evaluate("e=>e.getBoundingClientRect().right-e.querySelector('.models-dot').getBoundingClientRect().right>=5")
                    p.mouse.move(5,10)
                    p.keyboard.press("Tab")
                    target.focus()
                    state.append(target.evaluate(probe))
                    assert state[-1]["hit"] and state[-1]["focus"] and "solid" in state[-1]["outline"],(w,name,state)
                    if len(set(str(a["geometry"]) for a in state))!=1:
                        shifted.append((mode,w,name,[a["geometry"] for a in state]))
                        print("changed",shifted[-1],flush=True)
                    if name=="long" and not baseline:
                        hint=p.locator(".n-tooltip,.n-popover").filter(has_text="国际化与无空格").first
                        expect(hint).to_be_visible()
                        expect(hint).to_contain_text("catalog-"*7)
                        p.screenshot(path=str(out/(mode+"-"+str(w)+"-hint.png")))
                        p.keyboard.press("Escape")
                        expect(hint).to_be_hidden()
                        expect(target).to_be_focused()
                    results[mode][name+str(w)]=state
                p.screenshot(path=str(out/(mode+"-"+str(w)+".png")))
            assert not catalog.writes and not catalog.errors and not catalog.blocked
            p.close()
        browser.close()
    (out/"model-state.json").write_text(json.dumps(results,indent=2,ensure_ascii=False),encoding="utf8")
    if not baseline:assert not shifted,shifted


if __name__=="__main__":
    a=ArgumentParser()
    a.add_argument("dist",type=Path)
    a.add_argument("out",type=Path)
    a.add_argument("--baseline",action="store_true")
    opts=a.parse_args()
    run(opts.dist.resolve(),opts.out.resolve(),opts.baseline)
