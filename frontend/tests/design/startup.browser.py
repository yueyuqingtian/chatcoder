"""plan-20261216-letterpress：同机交错对照，使用本地隔离页面，不使用真实账户。
早期与当前整体构建不只相差 CSS；本脚本用于发现明显回退，不把差异归因于单个功能。
"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import runpy
from statistics import median
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]

MARK = """new MutationObserver((_,observer)=>{
  const field=document.querySelector('.wb-home .es-composer textarea');
  if(!field)return;
  observer.disconnect();
  performance.mark('editor-mounted');
  requestAnimationFrame(()=>{
    const b = field.getBoundingClientRect();
    if(b.width>0 && b.height>0 && !field.disabled && !field.readOnly)
      performance.mark('editor-ready');
  });
}).observe(document,{subtree:true,childList:true})"""

def style_control(dist):
    # 仅限解压、保留区块注释的离线包。拒绝意外切入后续焦点/动效或第二个 CSS 块。
    matches=[]
    for path in dist.rglob("*.css"):
        raw=path.read_bytes()
        left="/* plan-20261216-letterpress：独立于旧客户端".encode()
        if left not in raw:
            continue
        assert raw.count(left)==1
        lo=raw.index(left)
        marker=raw.index(b".cmd-center-overlay",lo)
        tail=raw.index("/* ═══".encode(),marker)
        assert "统一焦点系统".encode() in raw[tail:tail+260]
        assert b".wb-home" in raw[lo:tail] and b"--print-muted" in raw[lo:tail]
        print("A 不含印笺图层，B 保留，移除字节",tail-lo,flush=True)
        matches.append((path.resolve(),raw[:lo]+raw[tail:],raw))
    assert len(matches)==1,"需要一个保留区块注释的主 CSS 文件"
    return matches[0]


def once(browser, dist, kind, control):
    page=browser.new_page(viewport={"width":1440,"height":900},service_workers="block")
    errors=[]
    def route(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui":
            return req.abort()
        if u.path.startswith("/api/"):
            return req.fulfill(json=api(u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        if control and item==control[0]:
            return req.fulfill(body=control[1 if kind=="A" else 2],content_type="text/css")
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:170]))
    page.add_init_script(MARK)
    page.goto("http://local.ui/index.html",wait_until="load",timeout=90000)
    page.wait_for_function("performance.getEntriesByName('editor-ready').length>0")
    page.wait_for_function("performance.getEntriesByName('first-contentful-paint').length>0")
    field=page.locator(".wb-home .es-composer textarea").first
    field.focus()
    page.keyboard.insert_text("检查最新的单元测试")
    assert field.input_value()=="检查最新的单元测试"
    row=page.evaluate("""() => Object.fromEntries(performance.getEntries()
      .filter(x=>['editor-mounted','editor-ready','first-contentful-paint'].includes(x.name))
      .map(x=>[x.name,Math.round(x.startTime)]))""")
    assert not errors,errors
    page.close()
    return {"kind":kind,**row}


def run(base,current,out,isolate):
    assert all((p/"index.html").is_file() for p in (base,current))
    if isolate:
        assert base==current,"同 JS 验证时前两项都传同一包路径"
    control=style_control(current) if isolate else None
    out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        sources={"A":base,"B":current}
        warm=[once(b,sources[k],k,control) for k in "AB"]
        rows=[]
        for k in "ABBABAAB":
            row=once(b,sources[k],k,control)
            rows.append(row)
            print(row,flush=True)
        b.close()
    middle={k:{metric:median(x[metric] for x in rows if x["kind"]==k)
               for metric in ("first-contentful-paint","editor-mounted","editor-ready")} for k in sources}
    (out/"startup.json").write_text(json.dumps(dict(isolate_css=isolate,median=middle,warm=warm,runs=rows),indent=2),encoding="utf8")
    print(middle)

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("baseline",type=Path)
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--isolate-css",action="store_true")
    a=p.parse_args()
    run(a.baseline.resolve(),a.dist.resolve(),a.out.resolve(),a.isolate_css)
