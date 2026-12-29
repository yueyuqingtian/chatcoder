"""已有六个世界：分包、软渲染、命中、隐藏与退出、无 WebGL 重试。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy,time
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
worlds={"graphite":"灵感记忆","forest":"萤火捕手","campfire":"篝火烤棉花糖",
        "breeze":"风筝高飞","tide":"打水漂","sakura":"接落樱"}

instrument=r"""()=>{
  window.draws=0;
  window.contexts=0;
  const get=HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext=function(name,...args){
    if(String(name).startsWith("webgl"))contexts++;
    return get.call(this,name,...args);
  };
  const gl=globalThis.WebGL2RenderingContext?.prototype;
  if(gl)for(const type of ["drawElements","drawArrays","drawElementsInstanced","drawArraysInstanced"]){
    const render=gl[type];
    gl[type]=function(...args){if(this.canvas?.classList?.contains("pg-canvas"))draws++;return render.apply(this,args);};
  }
}"""

def exercise(browser,dist,out,world,unsupported=False,high=False):
    page=browser.new_page(viewport={"width":936,"height":690},service_workers="block",reduced_motion="reduce")
    errors,unexpected=[],[]
    def route(req):
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            unexpected.append(url.hostname)
            return req.abort()
        if url.path.startswith("/api/"):return req.fulfill(json=api(url.path,False))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:150]))
    page.set_default_timeout(25000)
    page.add_init_script("("+instrument+")();localStorage.setItem('chatcoder.world','"+world+"');"+
        "localStorage.setItem('chatcoder.playground.best."+world+"','12');")
    if unsupported:
        page.add_init_script("""const real=HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext=function(name,...args){
          return String(name).startsWith("webgl")?null:real.call(this,name,...args);
        };""")
    page.goto("http://local.ui/index.html",timeout=90000)
    page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav=page.locator(".wb-settings")
    target=nav.locator('button[data-page="playground"]')
    target.wait_for()
    assert not page.evaluate("performance.getEntriesByType('resource').some(e=>e.name.includes('stageRuntime-'))")
    before=page.evaluate("contexts")
    target.click()
    row=page.locator('.pg-card[data-renderer="vue"][data-scene="'+world+'"]')
    row.wait_for()
    gate=row.locator(".pg-start")
    gate.wait_for()
    assert gate.locator("h3").inner_text()==worlds[world]
    assert gate.locator("b").inner_text()=="12"
    assert not row.locator("canvas").count()
    page.wait_for_timeout(360)
    assert not page.evaluate("performance.getEntriesByType('resource').some(e=>e.name.includes('stageRuntime-'))")
    assert page.evaluate("contexts")==before
    if unsupported: page.screenshot(path=str(out/"stage-entry.png"))
    start=time.perf_counter()
    nav.locator('button[data-page="extensions"]').click()
    row.wait_for(state="detached")
    elapsed=round((time.perf_counter()-start)*1000)
    assert elapsed<3000,elapsed
    target.click()
    gate.wait_for()
    assert page.evaluate("contexts")==before
    action=gate.get_by_role("button",name="高清开始" if high else "轻量开始")
    action.focus()
    action.press("Enter")
    page.wait_for_function("document.querySelector('.pg-card').dataset.status!=='pending'")
    state=row.get_attribute("data-status")
    quality=row.get_attribute("data-quality")
    assert quality==("high" if high else "light")
    if unsupported:
        assert state=="webgl",state
        row.get_by_text("重试",exact=True).click()
        page.wait_for_timeout(500)
        assert not row.locator("canvas").count()
        assert row.get_attribute("data-status")=="webgl"
    else:
        assert state=="ready",(world,state,errors,row.inner_text()[:150])
        cv=row.locator(".pg-canvas")
        assert cv.count()==1
        page.wait_for_function("draws>0")
        assert row.locator(".pg-game").inner_text()==worlds[world]
        assert row.locator(".pg-best b").inner_text()=="12"
        cv.click(position={"x":80,"y":90})
        assert row.locator(".pg-hint").get_attribute("data-show") is None
        page.screenshot(path=str(out/("stage-"+world+"-"+quality+".png")))
        if world=="graphite":
            row.evaluate("x=>x.style.transform='translateX(-220vw)'")
            page.wait_for_timeout(650)
            prior=page.evaluate("draws")
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(520)
            assert page.evaluate("draws")==prior
            row.evaluate("x=>x.style.transform=''")
            page.wait_for_function("n=>draws>n",arg=prior)
    nav.locator('button[data-page="appearance"]').click()
    row.wait_for(state="detached")
    prior=page.evaluate("draws")
    page.wait_for_timeout(490)
    assert page.evaluate("draws")==prior
    assert not errors and not unexpected,(errors,unexpected)
    page.close()
    return {"world":world,"status":state,"quality":quality,"idleContexts":0,"exitMs":elapsed,"drawCalls":prior,"stopped":True,
        "resumed":not unsupported and world=="graphite","errors":errors,"unexpected":unexpected}


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--short",action="store_true")
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        result=[exercise(browser,args.dist.resolve(),args.out,"graphite",True)]
        for world in worlds:
            result.append(exercise(browser,args.dist.resolve(),args.out,world))
            print(result[-1],flush=True)
            if args.short:break
        result.append(exercise(browser,args.dist.resolve(),args.out,"graphite",high=True))
        print(result[-1],flush=True)
        browser.close()
    (args.out/"playground.json").write_text(json.dumps(result,indent=2),encoding="utf8")
