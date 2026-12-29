"""以真实入口切换两条合成历史，比较普通富文本与可交互格式的按需脚本体积。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

data=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
def run(browser,dist,out,strict):
    assets=[]
    errors=[]
    for sid in [30,29]:
        sample="已按 **顺序** 核对 \x60文件.txt\x60，保留 *4* 段。\n\n- 正文\n- 窗口"
        if sid==29:sample+="\n\n$E=mc^2$\n\n|条目|状态|\n|---|---|\n|核对|通过|"
        data['catalog'][sid][1][-1]['content']['text']=sample
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            errors.append(u.path[:80])
            return r.abort()
        if u.path.startswith("/api/"):return r.fulfill(json=data["fixture"](u.path))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            if item.suffix in [".css",".js"]:assets.append(item)
            return r.fulfill(path=item)
        return r.abort()
    page=browser.new_page(viewport={"width":1366,"height":860},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:100]))
    page.set_default_timeout(14000)
    def total(items):return sum(f.stat().st_size for f in set(items))
    try:
        page.goto("https://local.ui/index.html",timeout=90000)
        titles=page.locator(".sb-session-title")
        area=page.locator(".chat-panel")
        titles.first.wait_for()
        page.wait_for_timeout(300)
        initial=set(assets)
        titles.filter(has_text="工作记录 30").first.click()
        expect(area.locator('[data-text-renderer="vue-rich"] .md-strong').last).to_have_text("顺序")
        expect(area.locator("li.md-li").last).to_have_text("窗口")
        page.wait_for_timeout(400)
        simple=set(assets)
        titles.filter(has_text="工作记录 29").first.click()
        expect(area.locator(".katex").first).to_be_visible()
        expect(area.locator("table").first).to_contain_text("通过")
        page.wait_for_timeout(400)
        complex_=set(assets)
        assert not errors,errors
        report=dict(start=total(initial),simpleExtra=total(simple-initial),
                    advancedExtra=total(complex_-simple),simpleAssets=sorted(f.name for f in simple-initial),
                    advancedAssets=sorted(f.name for f in complex_-simple),errors=errors)
        print(report,flush=True)
        (out/"rich-cost.json").write_text(json.dumps(report,indent=2),encoding="utf8")
        if strict:
            assert report["advancedExtra"]>300000
            assert not any("katex" in name.lower() for name in report["simpleAssets"])
    except Exception:
        print("errors",errors,"text",page.locator(".app-main").inner_text()[-120:],flush=True)
        raise
    finally:page.close()
if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--strict",action="store_true")
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        run(b,args.dist.resolve(),args.out,args.strict)
        b.close()
