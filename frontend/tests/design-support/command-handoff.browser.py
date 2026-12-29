"""无项目首屏 → 设置 → 命令回到编辑器。普通门禁与 QA 预查分开记录。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
from playwright.sync_api import expect,sync_playwright
import json
import re
import runpy


if not __debug__:raise SystemExit("不得关闭断言")
HERE=Path(__file__).resolve().parent
COMMON=runpy.run_path(str(HERE/"ordinary-gate.py"))
BASE=runpy.run_path(str(HERE.parent/"workbench.browser.py"))
NOTE="保留我的两行草稿：\n检查拓展的配置。"


def run(browser,a,legacy):
    p=browser.new_page(viewport=dict(width=1100,height=740),reduced_motion="reduce",service_workers="block")
    p.set_default_timeout(7000)
    err=[];tag="legacy" if legacy else "vue"
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="local.ui" or r.request.method!="GET" or u.path.endswith("/files/search"):
            err.append("unexpected request");return r.abort()
        if u.path.startswith("/api/"):return r.fulfill(json=BASE["api"](u.path,False))
        item=(a.dist/unquote(u.path.lstrip("/"))).resolve()
        if item.is_relative_to(a.dist) and item.is_file():return r.fulfill(path=item)
        err.append("unresolved local resource");return r.abort()
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:err.append(str(e)[:140]))
    p.add_init_script("""window.deliveries=[];
      addEventListener('chatcoder:composer-prefill',e=>queueMicrotask(()=>{
        if(e.detail?.origin==='command-center' && e.defaultPrevented) deliveries.push(e.detail.text)
      }),{passive:true})""")
    p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    editor=p.locator(".es-composer textarea").first
    field=p.locator(".cmd-center input[role=combobox]")
    tabs=p.locator(".cmd-center-tabs button")
    options=p.locator(".cmd-center-list [role=option]")

    def search(text,key="Enter"):
        p.keyboard.press("Control+k")
        expect(field).to_be_focused()
        field.fill(text)
        expect(options).to_have_count(1)
        field.press(key)
        expect(field).to_have_count(0)

    def inspect():
        expect(editor).to_be_focused()
        expect(editor).to_have_value("/plan "+NOTE)
        assert editor.evaluate("e=>e.selectionStart===e.selectionEnd && e.selectionEnd===e.value.length")
    try:
        editor.fill(NOTE)
        search("版本")
        expect(p.locator(".app-main .ui-page-title").last).to_have_text("关于")
        expect(editor).to_have_count(0)
        search("/plan")
        inspect()
        search("/plan")
        inspect()
        search("/chat","Escape")
        inspect()
        p.keyboard.press("Control+k")
        tabs.nth(3).click()
        field.fill("notes")
        expect(p.locator(".cmd-center-empty")).to_contain_text("请先在左侧选择项目")
        expect(options).to_have_count(0)
        field.press("Escape")
        inspect()
        events=p.evaluate("window.deliveries")
        assert events==["/plan ","/plan "] and not err,(events,err)
        p.screenshot(path=str(a.out/(tag+"-draft.png")))
        return dict(shell=tag,applied=len(events),retained=True)
    except Exception:
        print(tag,err,p.evaluate("window.deliveries"),flush=True)
        p.screenshot(path=str(a.out/(tag+"-failure.png")))
        raise
    finally:p.close()


def stamp(a):
    files=(HERE/"ordinary-gate.py",Path(__file__).resolve(),HERE.parent/"workbench.browser.py")
    if a.qa:
        assert (a.dist/"performance.html").is_file()
        build=dict(qaOnly=True,index=COMMON["digest"](a.dist/"index.html"))
    else:build=COMMON["manifest"](a.dist)
    return dict(build=build,inputs={f.name:COMMON["digest"](f) for f in files})


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--qa",action="store_true",help="仅开发预查，不得作为普通产物交付")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    start=stamp(a)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[run(browser,a,legacy) for legacy in (False,True)]
        browser.close()
    assert stamp(a)==start
    shots={f.name:COMMON["digest"](f) for f in sorted(a.out.glob("*.png"))}
    assert len(shots)==2
    print(results,flush=True)
    (a.out/("preflight-only.json" if a.qa else "handoff.json")).write_text(
        json.dumps(dict(**start,results=results,shots=shots),indent=2),encoding="utf8")
