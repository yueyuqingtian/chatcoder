"""30 次真实菜单会话切换；合成消息带有变更回执。检查第一个可读尾窗及附加预挂行。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

if not __debug__:
    raise SystemExit("不允许关闭断言")
ap=ArgumentParser()
ap.add_argument("dist",type=Path)
ap.add_argument("out",type=Path)
ap.add_argument("--before",action="store_true")
ap.add_argument("--qa",action="store_true")
ap.add_argument("--height",type=int,default=920,choices=(920,1050,1110))
ap.add_argument("--rounds",type=int,default=3,choices=range(1,7))
a=ap.parse_args()
fixture=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))["fixture"]
dist=a.dist.resolve()
assert (dist/"index.html").is_file() and (dist/"performance.html").is_file()==a.qa
a.out.mkdir(exist_ok=True,parents=True)
errors=[]
def route(r):
    url=urlsplit(r.request.url)
    path=url.path
    if url.hostname!="local.ui" or r.request.method!="GET":
        errors.append(url.path)
        return r.abort()
    if path.startswith("/api/"):
        result=fixture(path)
        if re.fullmatch(r"/api/turns/sessions/\d+",path):
            result=[{**item,"has_write_records":False} for item in result]
            result[-1]["has_write_records"]=True
            result[-2]["has_write_records"]=None
            result[-3]["inherited"]=True
            result[-4].pop("has_write_records")
        if re.fullmatch("/api/turns/[0-9]+050/changes",path):
            result=[{"path":"docs/sample.md","action":"modified","additions":2,"deletions":1,"reviewed":False}]
        return r.fulfill(json=result)
    item=(dist/unquote(path.lstrip("/"))).resolve()
    if not item.is_relative_to(dist) or not item.is_file():
        errors.append(path)
        return r.abort()
    r.fulfill(path=item)


def trial(browser):
    p=browser.new_page(viewport={"width":1560,"height":a.height},service_workers="block")
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:120]))
    p.goto("https://local.ui/index.html",timeout=90000)
    p.set_default_timeout(10000)
    p.locator(".wb-shell").wait_for()
    titles=p.locator(".sb-session-title")
    p.locator(".sb-project-name").first.wait_for()
    if not titles.count():
        p.locator(".sb-project-name").first.click()
    for _ in range(2):
        if titles.count()>=30:break
        p.locator(".sb-more-btn").first.click()
    assert titles.count()==30
    p.evaluate("""()=>{
        const stats={frames:0,maxMounted:0,mismatch:0,visible:0,samples:[]};
        let frame;
        const probe=()=>{
          frame=requestAnimationFrame(probe);
          const flow=document.querySelector('.chat-panel .message-flow:not(.is-positioning)');
          if(!flow || !flow.clientHeight)return;
          const rows=flow.querySelectorAll('.message-flow-virtual-inner > .message-flow-virtual-item');
          if(rows.length<2)return;
          stats.frames++;
          stats.maxMounted=Math.max(stats.maxMounted,rows.length);
          const viewport=flow.getBoundingClientRect();
          let previous=rows[0].getBoundingClientRect();
          for(let i=1;i<rows.length;i++){
            const current=rows[i].getBoundingClientRect();
            const delta=previous.bottom-current.top;
            if(delta>2){
              const visible=current.top<viewport.bottom && previous.bottom>viewport.top;
              stats.mismatch++;if(visible)stats.visible++;
              if(stats.samples.length<6)stats.samples.push({
                room:document.querySelector('.titlebar-workspace-title')?.textContent,
                index:rows[i-1].dataset.index, top:previous.top-viewport.top,
                next:current.top-viewport.top, delta, visible});
            }
            previous=current;
          }
        };
        frame=requestAnimationFrame(probe);
        window.finish=()=>{cancelAnimationFrame(frame);return stats};
    }""")
    for sid in range(1,31):
        titles.filter(has_text=f"工作记录 {sid:02}").first.click()
        p.wait_for_function("""label=>document.querySelector(
          '.chat-panel .message-flow:not(.is-positioning)')?.innerText.includes(label)""",
          arg=f"摘要 {sid:02} 轮次 50")
    report=p.evaluate("finish()")
    p.close()
    assert report["frames"]>=30,report
    print(report,flush=True)
    return report


with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    runs=[trial(browser) for _ in range(a.rounds)]
    browser.close()
(a.out/"tail-overlap.json").write_text(json.dumps(dict(before=a.before,qa=a.qa,height=a.height,runs=runs,errors=errors),
    ensure_ascii=False,indent=2),encoding="utf8")
assert not errors,errors
assert all(not r["visible"] for r in runs),runs
if not a.before:
    assert all(not r["mismatch"] for r in runs),runs
