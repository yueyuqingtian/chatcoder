"""三路尾流的真实增量、线程切换、重写、挂起、恢复、手动展开与落库交接。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json,re
from playwright.sync_api import sync_playwright


def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,checks=[],[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        def route(req):
            url=urlsplit(req.request.url)
            path=(dist/unquote(url.path.lstrip("/"))).resolve()
            if url.hostname!="local.ui" or not path.is_file() or not path.is_relative_to(dist):
                errors.append("非测试资源")
                return req.abort()
            req.fulfill(path=path)
        for compatibility in (False,True):
            page=browser.new_page(viewport={"width":720,"height":790},service_workers="block")
            page.route(re.compile(r"^https?://"),route)
            page.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
            page.on("pageerror",lambda e:errors.append(str(e)[:160]))
            page.goto("https://local.ui/performance.html?live=1"+("&legacy=1" if compatibility else ""),timeout=90000)
            page.set_default_timeout(7500)
            page.wait_for_function("typeof window.issueFrame==='function'")
            primary=page.locator("[data-bucket='main']")
            mind=primary.locator(".thinking-row").first
            def check(label):
                checks.append({"compatibility":compatibility,"state":label})
            def show(**changes):
                page.evaluate("(v)=>window.issueFrame(v)",changes)
            def expect(text,side="",thread=""):
                page.wait_for_function("""expected=>["main","side","thread"].every((key,i)=>{
                  const el=document.querySelector('[data-bucket="'+key+'"]');
                  return (el.querySelector(".md-body")?.textContent??"")===expected[i];
                })""",arg=[text,side,thread])
                assert page.locator(".md-body").count()==sum(bool(item) for item in [text,side,thread])
            page.wait_for_function("document.querySelectorAll('.streaming-tail').length===3")
            assert page.locator("[data-live-renderer=vue]").count()==(1 if compatibility else 3)
            show(body="主窗口",child="单独一页",side="独立窗口")
            expect("主窗口","独立窗口","单独一页")
            check("主、侧、线程独立")
            show(body="主窗口更新",side="侧边在流式更新",child="内容不应出现在别的线程",thread=18)
            expect("主窗口更新","侧边在流式更新","另一路线程")
            check("线程切换与旧桶隔离")
            show(body="主窗口更新",persisted=" 主窗口更新 ",status="重试中")
            expect("")
            primary.get_by_text("重试中",exact=True).first.wait_for()
            check("已落库正文不重复、保留运行反馈")
            show(thinking="收集信息")
            mind.wait_for(state="visible")
            mind.click()
            primary.locator(".thinking-row.expanded").wait_for()
            primary.get_by_text("收集信息",exact=True).first.wait_for()
            show(thinking="收集信息",mindInTimeline=True)
            mind.wait_for(state="hidden")
            check("思考可展开且移入时间线不重复")
            show(body="**已解析**")
            primary.locator(".md-strong").wait_for()
            expect("已解析")
            show(body="简单🍋内容")
            expect("简单🍋内容")
            assert primary.locator(".md-strong").count()==0
            check("兼容富文本与原生段落来回交接")
            show(body="标题\n\n<||DSML||invoke name=\"fs_read\"><||DSML||parameter name=\"path\">demo.txt")
            page.wait_for_function("""() => {
               const m=document.querySelector("[data-bucket='main'] .md-body");
               return m?.textContent.includes("demo.txt")&&!m.textContent.includes("DSML");
            }""")
            assert primary.locator("script").count()==0
            check("结构化信息只展示、未调工具")
            show(active=False,body="挂起")
            page.wait_for_function("!document.querySelector('.streaming-tail')")
            show(active=False,body="恢复一次性更新")
            show(body="恢复一次性更新")
            expect("恢复一次性更新")
            check("隐藏卸载再恢复")
            if not compatibility:
                show(body="恢复一次性更新后继续",moving=True)
                page.wait_for_timeout(90)
                assert primary.locator(".md-body").text_content()=="恢复一次性更新"
                expect("恢复一次性更新后继续")
                show(body="",moving=True)
                expect("")
                show(body="新的",moving=True)
                show(body="新的结果",moving=False)
                expect("新的结果")
                check("运动滞留主动追平、清空不等待")
                overflow=page.evaluate("document.documentElement.scrollWidth-innerWidth")
                assert overflow<=1,overflow
                page.screenshot(path=out/"live.png")
            show(active=False)
            page.wait_for_function("!document.querySelector('.streaming-tail')")
            page.close()
        browser.close()
    result={"checks":checks,"errors":errors}
    (out/"live.json").write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
    print(result)
    assert not errors

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
