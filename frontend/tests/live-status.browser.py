"""主、侧、子线程等待与计时交接，固定本地 QA 入口。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright,expect
import json,re

ap=ArgumentParser()
ap.add_argument("dist",type=Path)
ap.add_argument("out",type=Path)
ap.add_argument("--before",action="store_true")
ap.add_argument("--english",action="store_true")
args=ap.parse_args()
dist=args.dist.resolve()
assert (dist/"performance.html").is_file()
errors=[]
report=dict(before=args.before,english=args.english)
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    p=browser.new_page(service_workers="block",viewport={"width":390,"height":820})
    def route(r):
        url=urlsplit(r.request.url)
        path=(dist/unquote(url.path.lstrip("/"))).resolve()
        if url.hostname!="local.ui" or r.request.method!="GET" or not path.is_relative_to(dist) or not path.is_file():
            errors.append("非测试资源")
            return r.abort()
        return r.fulfill(path=path)
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    if args.english:
        p.add_init_script("""localStorage.setItem("chatcoder.ui-prefs",JSON.stringify({language:"en"}))""")
    p.goto("https://local.ui/performance.html?live=1",timeout=90000)
    p.wait_for_function("typeof window.issueFrame==='function'")
    p.set_default_timeout(7200)
    lines=p.locator(".streaming-tail .bottom-loader-line .thinking-block-status")
    figures=p.locator(".streaming-tail .dada-loader-figure")
    main=p.locator("[data-bucket=main]")
    timer=main.locator(".loader-worktime")
    start=p.evaluate("Date.now()-93000")
    def update(**data):
        p.evaluate("spec=>window.issueFrame(spec)",dict(started=start,**data))
    expect(lines).to_have_count(3)
    expect(figures).to_have_count(3)
    update(body="主窗口",child="线程",side="侧聊")
    expect(p.locator(".streaming-tail .md-p")).to_have_count(3)
    expect(lines).to_have_count(6 if args.before else 3)
    expect(figures).to_have_count(6 if args.before else 3)
    report.update(lines=lines.count(),figures=figures.count())
    if not args.before:
        expect(p.locator("[data-live-status=vue]")).to_have_count(3)
        expect(main.get_by_role("status")).to_have_text("Working…" if args.english else "处理中…")
        expect(timer).to_have_count(1)
        expect(timer).to_contain_text("Working 1m " if args.english else "已工作 1 分")
        expect(timer).to_have_attribute("aria-live","off")
        p.evaluate("""()=>{
          const el=document.querySelector('[data-bucket=main] .loader-worktime');
          window.oldTime=el.textContent;window.oldStamp=el.firstChild;
        }""")
        p.wait_for_function("oldTime!==oldStamp.nodeValue")
        assert p.evaluate("oldStamp.isConnected")
        update(body="主窗口",persisted="主窗口",status="正在重新核对")
        expect(main.locator(".md-p")).to_have_count(0)
        expect(main.get_by_role("status")).to_have_text("正在重新核对")
        expect(figures).to_have_count(3)
        expect(timer).to_have_count(1)
        update(hidden=True)
        p.wait_for_timeout(200)
        stamp=timer.inner_text()
        p.wait_for_timeout(1220)
        assert timer.inner_text()==stamp
        update()
        expect(timer).not_to_have_text(stamp)
        expect(main.get_by_role("status")).to_have_text("Waiting for a response…" if args.english else "等待响应…")
        report.update(paused=True,resumed=True,stable=True)
    update(active=False)
    expect(lines).to_have_count(0)
    expect(figures).to_have_count(0)
    expect(timer).to_have_count(0)
    browser.close()
assert not errors,errors
args.out.mkdir(parents=True,exist_ok=True)
name="live-status-en" if args.english else "live-status"
(args.out/(name+".json")).write_text(json.dumps(report,indent=2),encoding="utf8")
print(report,flush=True)
