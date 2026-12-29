"""两个同包标签切换主流增量路线。网络和数据皆在内存模拟。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import hashlib,json,re,runpy
from playwright.sync_api import sync_playwright

sample=runpy.run_path(str(Path(__file__).with_name("article.browser.py")))["SAMPLE"]
fixture="https://local.ui/performance.html?live=1"
read="""async()=>{
    await document.fonts.ready;
    await new Promise(f=>requestAnimationFrame(()=>requestAnimationFrame(f)));
    const el=document.querySelector('[data-bucket="main"] .md-body');
    const project=e=>[e.tagName,e.className,e.textContent,[...e.children].map(project)];
    return {height:el.getBoundingClientRect().height,view:project(el),copy:el.innerText,
            native:el.dataset.liveArticle==="native",nodes:el.querySelectorAll('*').length};
}"""
def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    pending,errors,checks=[],[],[]
    hold=True
    dynamic=[]
    def install(page,reference):
        def route(req):
            url=urlsplit(req.request.url)
            file=(dist/unquote(url.path.lstrip("/"))).resolve()
            if url.hostname!="local.ui" or not file.is_file() or not file.is_relative_to(dist):
                errors.append("非本地资源")
                return req.abort()
            if not reference and file.suffix==".js":
                if file.name.startswith("RichMarkdown-"):
                    dynamic.append(file.name)
                if hold and file.name.startswith("articlePlans-"):
                    pending.append((req,file))
                    return
            req.fulfill(path=file)
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
        page.on("pageerror",lambda e:errors.append(str(e)[:160]))
        page.set_default_timeout(8000)
        page.goto(fixture+("&legacy=1" if reference else ""),timeout=90000)
        page.wait_for_function("typeof window.issueFrame==='function'")
    def show(page,source):
        page.evaluate("v=>issueFrame({body:v})",source)
    def ready(page,source):
        n=len(source.encode("utf-16-le"))//2
        page.wait_for_function("""n=>{
          const el=document.querySelector('[data-bucket="main"] .md-body');
          return el?.dataset.renderedLength==String(n)&&!el.dataset.richState;
        }""",arg=n)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1200,"height":850},service_workers="block")
        install(page,False)
        assert not pending and not dynamic
        show(page,"**第一次**")
        page.locator('[data-rich-state="loading"]').first.wait_for()
        for _ in range(30):
            if pending:break
            page.wait_for_timeout(50)
        assert len(pending)==1 and not dynamic,(len(pending),dynamic)
        # 解析器尚未到达，先切会话再把旧请求交回。旧 DOM 不得复活。
        page.evaluate("()=>issueFrame({active:false})")
        page.locator(".streaming-tail").first.wait_for(state="detached")
        show(page,"下一会话")
        hold=False
        req,file=pending.pop()
        req.fulfill(path=file)
        ready(page,"下一会话")
        assert page.locator(".md-body").text_content()=="下一会话"
        second=browser.new_page(viewport={"width":1200,"height":850},service_workers="block")
        install(second,True)
        for width in (640,1200):
            for surface in (page,second):
                surface.set_viewport_size({"width":width,"height":850})
            for idx,value in enumerate(sample):
                for surface in (page,second):
                    show(surface,value)
                for surface in (page,second):
                    ready(surface,value)
                given,expected=page.evaluate(read),second.evaluate(read)
                assert given["native"] and not expected["native"],(idx,width,given["native"],expected["native"])
                assert given["view"]==expected["view"] and given["copy"]==expected["copy"],(idx,width)
                delta=abs(given["height"]-expected["height"])
                assert delta<1,(idx,width,delta)
                checks.append({"width":width,"idx":idx,"delta":delta,"nodes":given["nodes"],
                    "sha":hashlib.sha256(given["copy"].encode()).hexdigest()})
        assert not dynamic,dynamic
        text="## 固定标题\n\n开头"
        show(page,text)
        ready(page,text)
        page.evaluate("()=>window.keptTitle=document.querySelector('.md-h2')")
        for i in range(50):
            text+="追加内容"
            show(page,text)
        ready(page,text)
        assert page.evaluate("()=>!!window.keptTitle&&window.keptTitle===document.querySelector('.md-h2')")
        q=chr(96)*3
        for source,selector in [
            (q+"py\nprint(1)\n"+q+"\n","pre"),
            ("| 甲 | 乙 |\n| --- | --- |\n| 一 | 二 |\n","table"),
            ("[文档](https://example.invalid)","a"),
            ("1. [x] 完成\n2. [ ] 复查","input"),
        ]:
            show(page,source)
            ready(page,source)
            page.locator('[data-bucket="main"] .md-body '+selector).first.wait_for(state="attached")
            assert not page.locator('[data-live-article="native"]').count()
        assert len(dynamic)==1,dynamic
        show(page,"**恢复普通排版**")
        ready(page,"**恢复普通排版**")
        assert page.locator('[data-live-article="native"] .md-strong').text_content()=="恢复普通排版"
        browser.close()
    result={"checks":checks,"special":4,"sealed":True,"lateDiscarded":True,"rich":len(dynamic),"errors":errors}
    (out/"live-article.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    print("真实尾流",len(checks),"组解析 DOM 和复制等价，延迟解析、复杂资源和稳定区切换正常",errors,flush=True)
    assert not errors

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
