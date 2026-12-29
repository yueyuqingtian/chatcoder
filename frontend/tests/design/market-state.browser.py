"""市场首字标识、当前选择、悬停、长标题与详情真实可用性。只使用受拦截的合成市场。"""
from argparse import ArgumentParser
import json,re,runpy
from pathlib import Path
from urllib.parse import urlsplit,unquote,parse_qs
from playwright.sync_api import sync_playwright,expect

here=Path(__file__).resolve().parent
api=runpy.run_path(str(here.parent/"market"/"market.browser.py"))
contrast=runpy.run_path(str(here/"worlds.browser.py"))["contrast"]
probe=runpy.run_path(str(here/"state.browser.py"))["PROBE"]
colors="""els=>{
 const c=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
 const paint=(color)=>{c.fillStyle=color;c.fillRect(0,0,1,1);
   return '#'+Array.from(c.getImageData(0,0,1,1).data).slice(0,3).map(v=>v.toString(16).padStart(2,'0')).join('')};
 return Object.fromEntries(els.map(e=>{
   const chain=[];let node=e;
   while(node){chain.unshift(getComputedStyle(node).backgroundColor);node=node.parentElement;}
   paint("white");const list=chain.map(paint);return [e.dataset.tone,[list.at(-1),paint(getComputedStyle(e).color)]];
 }));
}"""


def run(dist,out,baseline):
    out.mkdir(exist_ok=True,parents=True)
    errors=[]
    def route(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append((u.path,req.request.method))
            return req.abort()
        if u.path=="/api/market/browse":
            payload=api["result"]({k:v[-1] for k,v in parse_qs(u.query).items()})
            if len(payload["items"])>3:
                payload["items"][3].update(displayName="很长的名称和作者标签"*18,author="无空格作者"*10,descriptionZh="文案"*150)
            return req.fulfill(json=payload)
        if u.path.startswith("/api/"):return req.fulfill(json=api["base"](u.path,True))
        p=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not p.is_relative_to(dist) or not p.is_file():return req.abort()
        return req.fulfill(path=p)
    result={}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for mode in ["dark","light"]:
            p=browser.new_page(viewport={"width":1440,"height":900},service_workers="block",
                color_scheme=mode,reduced_motion="reduce")
            p.route(re.compile("^https?://"),route)
            p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
            p.on("pageerror",lambda e:errors.append(str(e)[:190]))
            p.set_default_timeout(9000)
            p.goto("http://local.ui/index.html",timeout=90000)
            p.locator('.wb-primary [data-nav="skills"]').click()
            grid=p.locator(".wb-market-grid")
            expect(grid.locator(".mkt-card")).to_have_count(40,timeout=20000)
            for width in (1440,640):
                p.set_viewport_size({"width":width,"height":900 if width>700 else 660})
                if width==640:p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
                p.mouse.move(3,4)
                p.wait_for_timeout(420)
                key=mode+"-"+str(width)
                tones=grid.locator(".market-icon-letter").evaluate_all(colors)
                ratios={k:contrast(*v) for k,v in tones.items()}
                print(key,ratios,flush=True)
                detail=grid.locator(".wb-market-detail").nth(3)
                detail.scroll_into_view_if_needed()
                p.wait_for_timeout(180)
                states=[detail.evaluate(probe)]
                detail.hover()
                states.append(detail.evaluate(probe))
                p.mouse.move(0,0)
                p.keyboard.press("Tab")
                detail.focus()
                p.wait_for_timeout(240)
                states.append(detail.evaluate(probe))
                assert states[-1]["focus"] and states[-1]["hit"]
                assert len(set(str(x["geometry"]) for x in states))==1
                p.screenshot(path=str(out/(key+".png")))
                detail.press("Enter")
                modal=p.locator(".wb-market-modal")
                expect(modal).to_be_visible()
                expect(modal).to_contain_text("很长的名称")
                if not baseline:
                    heading=modal.locator(".wb-market-heading")
                    expect(heading).to_have_attribute("tabindex","0")
                    for _ in range(10):
                        if heading.evaluate("el=>document.activeElement===el"):break
                        p.keyboard.press("Tab")
                    expect(heading).to_be_focused()
                    p.keyboard.press("End")
                    p.wait_for_function("""()=>{const e=document.querySelector('.wb-market-heading');
                        return e && e.scrollTop>0 && e.scrollHeight-e.scrollTop-e.clientHeight<=2}""")
                    footer=modal.locator(".wb-market-actions button").first
                    note=modal.locator(".market-detail-facts")
                    note.evaluate("e=>{const b=e.closest('.n-card-content,.n-card__content');b.scrollTop=b.scrollHeight;}")
                    p.wait_for_timeout(90)
                    n=note.bounding_box()
                    gap=footer.bounding_box()["y"]-n["y"]-n["height"]
                    print("facts to actions",key,gap,flush=True)
                    assert gap>=10 and note.evaluate(probe)["hit"],(key,gap)
                    p.screenshot(path=str(out/(key+"-detail.png")))
                    print("footer",key,footer.bounding_box(),modal.bounding_box(),flush=True)
                    assert footer.evaluate(probe)["hit"]
                p.keyboard.press("Escape")
                expect(modal).to_have_count(0)
                if not baseline:
                    short=grid.locator(".wb-market-detail").first
                    short.press("Enter")
                    expect(modal).to_be_visible()
                    heading=modal.locator(".wb-market-heading")
                    expect(heading).to_contain_text("样本 0000")
                    assert heading.get_attribute("tabindex") is None
                    p.keyboard.press("Escape")
                    expect(modal).to_have_count(0)
                result[key]=dict(colors=tones,contrast=ratios,button=states)
            p.close()
        browser.close()
    (out/"market-state.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    assert not errors,errors
    if not baseline:assert min(n for v in result.values() for n in v["contrast"].values())>=4.5


if __name__=="__main__":
    a=ArgumentParser()
    a.add_argument("dist",type=Path)
    a.add_argument("out",type=Path)
    a.add_argument("--baseline",action="store_true")
    opts=a.parse_args()
    run(opts.dist.resolve(),opts.out,opts.baseline)
