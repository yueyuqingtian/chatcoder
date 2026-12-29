"""同包 ABBA：标准压力文本通过真实订阅进入流式 Markdown（非测试输入框）。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright

shared=runpy.run_path(str(Path(__file__).with_name("article-pressure.browser.py")))
pressure=shared["PRESSURE"]
pressure=(pressure[:pressure.index("  const area=")]+
          "  const put=value=>window.issueFrame({body:value});\n"+
          pressure[pressure.index("  const frame="):])
pressure=pressure.replace('article.dataset.textRenderer==="vue-rich"','article.dataset.liveArticle==="native"')
pressure=pressure.replace('i<40 && mounted()', 'i<160 && mounted()')
pressure=pressure.replace("retained:retained&&!!sticky","retained:sticky?retained:null")

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,runs=[],[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        def route(req):
            url=urlsplit(req.request.url)
            path=(dist/unquote(url.path.lstrip("/"))).resolve()
            if url.hostname!="local.ui" or not path.is_file() or not path.is_relative_to(dist):
                errors.append("非测试资源")
                return req.abort()
            req.fulfill(path=path)
        for ref in (True,False,False,True):
            page=browser.new_page(viewport={"width":1210,"height":890},service_workers="block")
            page.route(re.compile(r"^https?://"),route)
            page.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
            page.on("pageerror",lambda e:errors.append(str(e)[:160]))
            page.goto("https://local.ui/performance.html?live=1"+("&legacy=1" if ref else ""),timeout=90000)
            page.wait_for_function("typeof window.issueFrame==='function'")
            trace=page.context.new_cdp_session(page)
            trace.send("Performance.enable")
            def metrics():
                return {m["name"]:m["value"] for m in trace.send("Performance.getMetrics")["metrics"]}
            before=metrics()
            row=page.evaluate(pressure,ref)
            after=metrics()
            for key in ("LayoutCount","RecalcStyleCount","ScriptDuration","TaskDuration","LayoutDuration","RecalcStyleDuration"):
                row[key]=round((after[key]-before[key])*(1000 if key.endswith("Duration") else 1),3)
            trace.detach()
            runs.append(row)
            print(row,flush=True)
            page.close()
        browser.close()
    (out/"live-rich-pressure.json").write_text(json.dumps({"errors":errors,"runs":runs},indent=2),encoding="utf8")
    assert not errors and all((r["retained"] is True or (r["ref"] and r["retained"] is None)) and r["history"] for r in runs)
    assert all((r["nativeFrames"]==0)==r["ref"] for r in runs)
    assert len(set(r["digest"] for r in runs))==1

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
