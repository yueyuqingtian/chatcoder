"""从窄窗正常 index.html 进入目录，无宿主 API、真实项目、登录或外部网络。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy

from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]
keys=set(("models general appearance extensions subagents workflows collaboration rules policy "
          "scheduled hooks memory usage diagnostics about index archive worktrees pets desktop playground").split())
zones={
    "appearance":'.wb-appearance .ap-top .ap-choice .n-button[aria-pressed="false"]',
    "extensions":".ui-page-head-actions > button.btn-secondary",
    "scheduled":".wb-schedule .wa-start .n-button--default-type",
    "index":".wb-index > section > header > .n-button--default-type",
}
intent="""a=>{
 const r=a.getBoundingClientRect(),s=getComputedStyle(a),root=getComputedStyle(document.documentElement);
 return {active:document.activeElement===a,visible:a.matches(':focus-visible'),enabled:a.matches(':enabled'),
   ring:s.outlineStyle,size:s.outlineWidth,offset:s.outlineOffset,color:s.outlineColor,
   mark:root.getPropertyValue('--world-ring').trim(),
   box:[r.x,r.y,r.width,r.height],owner:a.closest('.ui-page')?.className,
   hit:a.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
}"""
probe="""() => {
 const a=document.activeElement, box=e=>e&&e.getBoundingClientRect(), pos=b=>b&&[b.x,b.y,b.width,b.height].map(Math.round);
 const s=e=>e&&getComputedStyle(e), b=box(a), hit=e=>{
  const p=box(e);return !!p&&p.width>0&&p.height>0&&e.contains(document.elementFromPoint(p.x+p.width/2,p.y+p.height/2));
 };
 const drawer=document.querySelector('.wb-drawer'), bar=document.querySelector('.wb-settings'),
       main=document.querySelector('.app-main'), shell=document.querySelector('.wb-shell');
 const active=bar?.querySelector('[aria-current=page]'), label=active?.querySelector('.sb-nav-label');
 const styles=e=>e&&{shadow:s(e).boxShadow,bg:s(e).backgroundColor,border:s(e).borderColor,
   outline:s(e).outline,offset:s(e).outlineOffset,opacity:s(e).opacity};
 const focus=a&&{css:styles(a),within:styles(a.closest('.n-input,.n-select')||a.parentElement),
   inner:styles(a.querySelector('.n-button__state-border')||a.closest('.n-input')?.querySelector('.n-input__state-border')),name:a.getAttribute('aria-label')||a.dataset.page||a.dataset.nav||a.innerText?.slice(0,16),
  tag:a.localName,cls:a.getAttribute('class')?.slice(0,90),box:pos(b),page:a.dataset.page,
  hit:hit(a),drawer:!!a.closest('.wb-drawer'),left:!!a.closest('.app-pane-left'),
  main:!!a.closest('.app-main'),visible:a.matches(':focus-visible'),outline:s(a).outline,
  inert:!!a.closest('[inert]'),isInput:a.matches('input,textarea')};
 const m=box(main);
 return {focus,world:document.documentElement.dataset.world,theme:document.documentElement.dataset.theme,
    size:shell?.dataset.size,drawer:pos(box(drawer)),inert:!!main?.closest('[inert]'),
    panel:pos(m),mainOverflow:main.scrollWidth-main.clientWidth,bodyOverflow:document.documentElement.scrollWidth-innerWidth,
    title:main?.innerText.trim().slice(0,36), picked:active?.dataset.page,selectedHit:hit(active),
    activeColor:label&&s(label).color,selectionBg:active&&s(active).backgroundColor,
    editor:document.querySelector('.es-composer textarea')?.value,
    errors:[...main.querySelectorAll('[role=alert]')].map(x=>x.innerText.slice(0,60))};
}"""


def run(args):
    dist,out=args.dist.resolve(),args.out.resolve()
    out.mkdir(parents=True,exist_ok=True)
    assert (dist/"index.html").is_file()
    errors,writes,rows,issues=[],[],{},{}

    def intercept(req):
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            errors.append(["external resource",url.scheme])
            return req.abort()
        if req.request.method!="GET":
            writes.append([req.request.method,url.path])
            return req.abort()
        if url.path.startswith("/api/"):
            return req.fulfill(json=api(url.path,False))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":640,"height":660},service_workers="block",
                              color_scheme=args.theme,reduced_motion="no-preference" if args.motion else "reduce",
                              forced_colors="active" if args.forced else "none")
        page.route(re.compile("^https?://"),intercept)
        page.route_web_socket(re.compile("^wss?://"),lambda _:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        page.set_default_timeout(5100)
        page.add_init_script("localStorage.setItem('chatcoder.world',"+json.dumps(args.world)+")")
        page.goto("http://local.ui/index.html",timeout=90000)
        home=page.locator(".wb-home")
        home.wait_for(timeout=30000)
        drawer=page.locator(".app-pane-left.wb-drawer")
        editor=page.locator(".es-composer textarea").first
        menu=page.locator(".wb-settings")
        search=menu.locator(".wb-settings-search input").first
        pages=menu.locator("button[data-page]")

        def capture(name,snap=False):
            page.wait_for_timeout(200)
            state=rows[name]=page.evaluate(probe)
            f=state["focus"]
            if snap:
                page.screenshot(path=str(out/(name+".png")))
            print(name,state.get("picked"),f["tag"],f.get("name"),f["hit"],f['visible'],state["selectedHit"],flush=True)
            if state["world"]!=args.world or state["theme"]!=args.theme or state["bodyOverflow"]>1 or state["mainOverflow"]>1:
                issues[name]="theme or overflow"
            (out/"drawer.json").write_text(json.dumps(dict(rows=rows,writes=writes,errors=errors,issues=issues),
                                                             ensure_ascii=False,indent=2),encoding="utf8")
            return state

        def key_focus(key):
            loc=page.locator(zones[key]).first
            loc.wait_for()
            before=loc.evaluate(intent)
            page.keyboard.press("Tab")
            page.wait_for_timeout(140)
            cap=capture(key+"-tab",True)
            if not cap["focus"]["hit"] or cap["focus"]["inert"]:
                issues[key+"-tab"]="first Tab missed"
            if not loc.evaluate("a=>a===document.activeElement"):
                page.keyboard.press("Tab")
                page.wait_for_timeout(150)
            current=loc.evaluate(intent)
            rows[key+"-tab"]["target"]={"before":before,"after":current}
            page.screenshot(path=str(out/(key+"-target-key.png")))
            if not all(current[k] for k in ["enabled","hit","active","visible"]):
                issues[key+"-target-key"]="secondary control not reachable"
            if args.ring and (current["ring"]!="solid" or current["size"]!="2px" or current["offset"]!="2px"):
                issues[key+"-ring"]="keyboard cue missing"
            if before["box"]!=current["box"]:
                issues[key+"-geometry"]="moved on focus"

        def open_sidebar():
            page.keyboard.press("Control+b")
            drawer.wait_for()

        page.wait_for_timeout(360)
        draft="阅读说明，先别执行。"
        editor.fill(draft)
        capture("start")
        open_sidebar()
        opened=capture("home-open",True)
        page.keyboard.press("Tab")
        capture("home-first-tab",True)
        page.keyboard.press("Escape")
        drawer.wait_for(state="detached")
        after=capture("home-escape",True)
        assert after["editor"]==draft
        if not opened["focus"]["drawer"] or not opened["focus"]["hit"]:
            issues["home-open"]="no keyboard focus in drawer"
        if not after["focus"].get("isInput"):
            issues["home-escape"]="did not restore input"
        editor.focus()
        editor.evaluate("a=>a.setSelectionRange(2,5)")
        open_sidebar()
        page.keyboard.press("Escape")
        drawer.wait_for(state="detached")
        capture("home-direct-escape")
        if not editor.evaluate("a=>a===document.activeElement&&a.selectionStart===2&&a.selectionEnd===5"):
            issues["home-direct-escape"]="selection or focus lost"
        opener=home.locator(".wb-steps button[aria-current]").first
        opener.focus()
        open_sidebar()
        page.keyboard.press("Control+b")
        drawer.wait_for(state="detached")
        capture("home-toggle")
        if not opener.evaluate("a=>a===document.activeElement"):
            issues["home-toggle"]="did not restore opening button"
        opener.press("Enter")
        menu.wait_for(state="attached")
        capture("models",True)
        open_sidebar()
        if not capture("settings-open",True)["focus"]["drawer"]:
            issues["settings-open"]="no keyboard focus in drawer"
        inventory=pages.evaluate_all("a=>a.map(e=>e.dataset.page)")
        assert set(inventory)==keys,inventory
        search.fill("no_matching_entry")
        menu.get_by_role("status").wait_for()
        search.press("Escape")
        drawer.wait_for()
        cleared=capture("settings-clear")
        assert cleared["focus"]["drawer"] and cleared["focus"]["isInput"] and search.input_value()==""
        search.press("ArrowUp")
        cap=capture("settings-end",True)
        assert cap["focus"]["page"]==inventory[-1]
        page.keyboard.press("Home")
        cap=capture("settings-first",True)
        assert cap["focus"]["page"]==inventory[0]
        page.keyboard.press("Escape")
        drawer.wait_for(state="detached")
        escaped=capture("settings-escape",True)
        if not escaped["focus"]["main"]:
            issues["settings-escape"]="did not return to content"
        if not args.quick:
            for key in (args.pages or inventory):
                open_sidebar()
                page.wait_for_timeout(160)
                search.fill(key)
                choices=pages.evaluate_all("a=>a.map(e=>e.dataset.page)")
                index=choices.index(key)
                search.press("ArrowDown")
                for _ in range(index):
                    page.keyboard.press("ArrowDown")
                f=capture(key+"-target")["focus"]
                assert f["page"]==key and f["hit"]
                page.keyboard.press("Enter")
                drawer.wait_for(state="detached")
                menu.locator('[data-page="'+key+'"][aria-current="page"]').wait_for(state="attached")
                page.wait_for_timeout(270)
                state=capture(key+"-view",True)
                assert not state["inert"] and state["picked"]==key
                if state["focus"]["tag"]=="body":
                    issues[key+"-view"]="unanchored after navigation"
                if key in zones:
                    key_focus(key)
                else:
                    page.keyboard.press("Tab")
                    cap=capture(key+"-tab",True)
                    if not cap["focus"]["hit"] or cap["focus"]["inert"]:
                        issues[key+"-tab"]="first Tab missed"
            page.set_viewport_size({"width":718,"height":760})
            menu.wait_for()
            cap=capture("breakpoint",True)
            assert cap["selectedHit"]
            search.press("ArrowDown")
            if args.recompact:
                source=capture("wide-focused",True)["focus"]
                assert source["left"] and source["hit"] and source.get("page")==inventory[0]
            page.set_viewport_size({"width":640,"height":660})
            compact=capture("recompact",True)
            if args.recompact:
                focus=compact["focus"]
                if not focus["main"] or not focus["hit"] or focus["inert"]:
                    issues["recompact"]="focus lost while sidebar became hidden"
                page.keyboard.press("Tab")
                target=capture("recompact-tab",True)["focus"]
                if not target["hit"] or target["inert"] or target["tag"]=="body":
                    issues["recompact-tab"]="no reachable next Tab"
            open_sidebar()
            menu.locator(".sb-back-item").first.press("Enter")
            home.wait_for()
            drawer.wait_for(state="detached")
            state=capture("back",True)
            if state.get("editor")!=draft:
                issues["back"]="draft changed"
        browser.close()
    report=dict(rows=rows,writes=writes,errors=errors,issues=issues)
    (out/"drawer.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
    print("summary",len(rows),writes,errors,issues)
    assert not errors and not writes
    if args.strict:
        assert not issues,issues


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--world",choices=["graphite","forest","campfire","breeze","tide","sakura"],default="graphite")
    p.add_argument("--theme",choices=["light","dark"],default="dark")
    p.add_argument("--quick",action="store_true")
    p.add_argument("--ring",action="store_true")
    p.add_argument("--forced",action="store_true")
    p.add_argument("--recompact",action="store_true")
    p.add_argument("--motion",action="store_true")
    p.add_argument("--pages",nargs="+",choices=sorted(keys))
    p.add_argument("--strict",action="store_true")
    run(p.parse_args())
