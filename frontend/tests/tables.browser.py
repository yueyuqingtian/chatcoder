"""真实入口合成独立长表格、富单元格和断点换宽；不读取系统剪贴板、不保存到用户目录。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
from playwright.sync_api import sync_playwright,expect
import json,re,runpy,time
fixture=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
count=1002
def run(dist,out,before,fast=False):
    rows=["| 编号 | 核对记录 | 标记 |","| :--- | :---: | ---: |"]
    for index in range(count):
        cell="这是较长的一份核对要求，需要自动换行。" * 7 if index%17==0 else '检查 "两项",随访' if index==45 else "检查事项"
        rows.append(f"| 记录{index} | {cell} | 已完成 |")
    fixture["catalog"][30][1][-1]["content"]["text"]="\n".join(rows)
    fixture["catalog"][29][1][-1]["content"]["text"]="|编号|记录|\n|---|---|\n|01|**保留**|\n|02|[示例](https://example.invalid)|"
    out.mkdir(exist_ok=True,parents=True)
    errors,assets=[],set()
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            errors.append(u.path[:60])
            return r.abort()
        if u.path.startswith("/api/"):return r.fulfill(json=fixture["fixture"](u.path))
        path=(dist/unquote(u.path.lstrip("/"))).resolve()
        if path.is_file() and path.is_relative_to(dist):
            if path.suffix==".js":assets.add(path)
            return r.fulfill(path=path)
        return r.abort()
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1440,"height":920},service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:150]))
        page.add_init_script("""Object.defineProperty(navigator,'clipboard',{value:{writeText:async s=>{window.staging=s}}});
        window.tableMax=0;new MutationObserver(()=>{window.tableMax=Math.max(window.tableMax,
        document.querySelectorAll('.chat-panel .md-table tbody tr').length)}).observe(document,{childList:true,subtree:true});""")
        page.set_default_timeout(20000)
        page.goto("https://local.ui/index.html",timeout=90000)
        titles=page.locator(".sb-session-title")
        titles.first.wait_for()
        initial=set(assets)
        block=page.locator(".chat-panel .md-table-block").last
        start=time.perf_counter()
        titles.filter(has_text="工作记录 30").first.click()
        block.wait_for(state="attached")
        loaded=round(1000*(time.perf_counter()-start))
        page.wait_for_timeout(700)
        rendered=page.evaluate("window.tableMax")
        opened=page.locator(".md-table-dialog")
        expand=block.get_by_role("button",name="展开查看表格")
        expand.click()
        opened.locator("table").wait_for()
        bar=opened.locator(".md-table-scroll")
        body=bar.locator("tbody tr")
        page.wait_for_timeout(250)
        record={"rows":count,"inlinePeakRows":rendered,"modalRows":body.count(),"clickToTableMs":loaded,
                "assets":sorted(f.name for f in assets-initial),"views":[],"errors":errors}
        if fast:
            assert not any("articlePlans" in name or "RichMarkdown" in name for name in record["assets"]),record
        if not before:
            assert block.locator("[data-grid-mode]").count()==1
            assert max(rendered,body.count())<=82 and not any("RichMarkdown" in k for k in record["assets"]),record
            for width in [1440,640,718]:
                page.set_viewport_size({"width":width,"height":760})
                for at in [0,.42,.82,1]:
                    bar.evaluate("(e,t)=>e.scrollTop=(e.scrollHeight-e.clientHeight)*t",at)
                    page.wait_for_timeout(240)
                    geometry=bar.evaluate("""el=>{const area=el.getBoundingClientRect(),top=el.querySelector('thead th').getBoundingClientRect().bottom;
                    const rows=[...el.querySelectorAll('tbody tr[aria-rowindex]')],a=rows[0],b=rows.at(-1);
                    return {mounted:rows.length,first:a.getAttribute('aria-rowindex'),last:b.getAttribute('aria-rowindex'),
                    top:Math.round(a.getBoundingClientRect().top-top),bottom:Math.round(area.bottom-b.getBoundingClientRect().bottom),
                    spill:document.documentElement.scrollWidth-innerWidth};}""")
                    record["views"].append(dict(width=width,ratio=at,**geometry))
                    assert geometry["mounted"]<=80 and geometry["top"]<=2 and geometry["bottom"]<=18 and geometry["spill"]<=1,geometry
                    if at==1:expect(bar).to_contain_text("记录1001")
                    if at==0:expect(bar).to_contain_text("记录0")
            opened.get_by_role("button",name="复制为 Markdown").click()
            page.wait_for_function("window.staging?.includes('记录1001')")
            copied=page.evaluate("window.staging")
            assert copied.splitlines()==rows
            with page.expect_download() as event:
                opened.get_by_role("button",name="下载 CSV").click()
            csv=event.value.path().read_bytes().decode("utf-8-sig")
            assert '记录45,"检查 ""两项"",随访",已完成' in csv and csv.endswith("记录1001,检查事项,已完成")
            record["copied"]=len(copied.splitlines())
            record["csv"]=len(csv.splitlines())
            page.keyboard.press("Escape")
            opened.wait_for(state="detached")
            expect(expand).to_be_focused()
            page.set_viewport_size({"width":1440,"height":920})
            titles.filter(has_text="工作记录 29").first.click()
            expect(block.locator("strong")).to_have_text("保留")
            expect(block.locator("a")).to_have_text("示例")
        browser.close()
        assert not errors,errors
        print(record)
        (out/"tables.json").write_text(json.dumps(record,indent=2),encoding="utf8")
if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--before",action="store_true")
    parser.add_argument("--fast",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out,args.before,args.fast)
