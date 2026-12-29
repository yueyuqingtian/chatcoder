"""设置目录：普通包可见行数、匹配高亮、键盘高频使用、IME 和减动效。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy
from playwright.sync_api import expect,sync_playwright

source=runpy.run_path(str(Path(__file__).with_name("preferences-walk.browser.py")))
digest,shot=source["digest"],source["shot"]
DENSITY="""list=>{
 const el=list.getBoundingClientRect();
 const rows=[...list.querySelectorAll("button[data-page]")].map(n=>n.getBoundingClientRect());
 return {total:rows.length,visible:rows.filter(r=>r.top>=el.top-1&&r.bottom<=el.bottom+1).length,
         min:Math.min(...rows.map(r=>r.height)),scroll:list.scrollHeight-list.clientHeight,
         top:list.scrollTop};
}"""
MOTION="""el=>Math.max(...getComputedStyle(el).animationDuration.split(',').map(s=>parseFloat(s)*(s.includes('ms')?1:1000)))"""


def run(args):
    dist=args.dist.resolve(strict=True)
    out=args.out
    assert __debug__ and not (dist/"performance.html").exists()
    out.mkdir(parents=True,exist_ok=False)
    report={"index":digest(dist/"index.html"),"script":digest(Path(__file__)),"before":args.before,"errors":[]}
    calls=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
                              reduced_motion="no-preference",color_scheme="light")
        page.set_default_timeout(7500)
        page.route(re.compile(r"^https?://"),lambda r:source["settings_route"](r,dist,calls,report["errors"]))
        page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
        page.on("pageerror",lambda e:report["errors"].append(str(e)[:170]))
        try:
            page.goto("https://local.ui/index.html",timeout=90000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            directory=page.locator(".wb-settings")
            listing=directory.locator(".sb-list")
            search=directory.locator(".wb-settings-search input")
            choices=listing.locator("button[data-page]")
            expect(choices).to_have_count(21)
            page.locator(".gen-groups").first.wait_for()
            page.wait_for_timeout(400)
            report["normal"]=listing.evaluate(DENSITY)
            shot(page,out,"directory")
            search.fill("使用统计")
            expect(choices).to_have_count(1)
            shot(page,out,"keyword")
            if not args.before:
                expect(choices.locator("mark")).to_have_text("使用统计")
                receipt=directory.locator(".wb-search-receipt")
                expect(receipt.locator('[role="status"]')).to_have_text("找到 1 项")
                normal=receipt.evaluate(MOTION)
                page.emulate_media(reduced_motion="reduce")
                page.wait_for_timeout(100)
                reduced=receipt.evaluate(MOTION)
                assert normal>1 and reduced<=1.1
                report["motion"]=[normal,reduced]
            for event in ({"key":"Enter","keyCode":229},{"key":"Escape","isComposing":True}):
                search.dispatch_event("keydown",event)
                expect(search).to_have_value("使用统计")
                if not args.before:expect(choices).not_to_have_attribute("aria-current","page")
                else:
                    report["imeNavigated"]=choices.first.get_attribute("aria-current")=="page"
                    break
            search.press("ArrowDown")
            expect(choices).to_be_focused()
            choices.first.press("Enter")
            expect(choices).to_have_attribute("aria-current","page")
            page.locator(".ua-trend").first.wait_for()
            choices.first.press("Escape")
            expect(search).to_be_focused()
            expect(choices).to_have_count(21)
            page.set_viewport_size(dict(width=960,height=640))
            search.press("ArrowDown")
            choices.first.press("End")
            expect(choices.last).to_be_focused()
            page.wait_for_timeout(160)
            report["compact"]=listing.evaluate(DENSITY)
            expect(choices.last).to_be_in_viewport(ratio=.9)
            shot(page,out,"directory-compact")
            search.fill("无此设置 [] .*+")
            expect(choices).to_have_count(0)
            directory.locator(".wb-settings-miss").wait_for()
            search.fill("模型")
            if not args.before:
                assert listing.evaluate(DENSITY)["top"]<=1
                expect(choices.first).to_be_in_viewport(ratio=.9)
                assert report["normal"]["visible"]>=19 and report["compact"]["min"]>=27.5
            search.press("Escape")
            expect(search).to_be_focused()
            expect(choices).to_have_count(21)
            assert not report["errors"] and report["index"]==digest(dist/"index.html")
            assert report["script"]==digest(Path(__file__))
            report["passed"]=True
            print(report)
        except Exception:
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()
            report["shots"]={f.name:digest(f) for f in sorted(out.glob("*.png"))}
            (out/"directory.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    run(cli.parse_args())
