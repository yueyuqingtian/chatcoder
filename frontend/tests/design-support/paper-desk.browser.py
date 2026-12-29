"""复审 11 页的页头和关键按钮：常态、悬停、键盘、点击转页。与设计一共用只读检查器。
不更改应用 CSS、动效、配置或控件，不提交设置。真实任务另见按页操作脚本。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json,runpy,re
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
CASE=runpy.run_path(str(HERE/"section-guide.browser.py"))
SET,OPS,REG,G=(CASE[k] for k in ["SET","OPS","REG","G"])
PROBE=runpy.run_path(str(HERE.parent/"design/paper-probe.py"))
BUTTON={
    "models":".wb-model-mode","policy":".wb-policy-rules .wb-setting-actions button",
    "subagents":".wb-team-routing .wb-team-actions button",
    "workflows":".flow-directory [data-jump=limits]",
    "collaboration":".wb-collaboration > .wb-setting-actions [role=group] button",
    "scheduled":".wb-schedule [data-filter=attention]",
    "extensions":".wb-installed > [role=group] button",
    "rules":".wb-rules .wr-project button",
    "hooks":".wb-hooks .scope-rail button",
    "worktrees":".wb-worktrees .wt-toolbar button",
    "index":".wb-index .scope-rail button",
}


def run(b,a,keys,database,rows,issues):
    p=b.new_page(viewport=dict(width=1390,height=820),timezone_id="Asia/Shanghai",service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    p.set_default_timeout(7200)
    fixture=SET["prepare"](p,a.dist,[])
    def read(r):
        u=urlsplit(r.request.url)
        if u.hostname=="local.ui" and r.request.method=="GET" and u.path in database:
            return r.fulfill(json=database[u.path])
        return r.fallback()
    p.route(re.compile(r"^https?://"),read)
    prefs=dict(language="zh",globalFontSize=18 if a.dark else 14)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(prefs))+")")
    p.goto("https://local.ui/index.html",timeout=75000)
    try:
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        expect(p.locator(".wb-settings button[data-page]")).to_have_count(21)
        root=p.locator(".app-main .ui-page")
        old=None
        for key in keys+["about"]:
            p.set_viewport_size(dict(width=1390,height=820))
            nav=p.locator(f'.wb-settings button[data-page="{key}"]')
            nav.wait_for()
            if old:PROBE["leave"](p,root)
            nav.click()
            expect(nav).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            if key!="about":p.locator(CASE["ROOT"][key]).first.wait_for()
            p.wait_for_timeout(430)
            expect(root).to_have_count(1)
            if old:
                outcome=rows[old]["exit"]=PROBE["finish"](p,old)
                if outcome["active"]!=key or not outcome["gone"] or outcome["remaining"]!=1:
                    issues.append((old,"exit",outcome))
            if key=="about":break
            old=key
            states=rows[key]={"screens":{}}
            control=root.locator(BUTTON[key]).first
            expect(control).to_be_enabled()
            for w in a.widths:
                mark=f"{key}-{w}"
                p.mouse.move(1,1)
                p.set_viewport_size(dict(width=w,height=740 if w<=390 else 820))
                p.wait_for_timeout(330)
                info=PROBE["audit"](p,root,key)
                hit=PROBE["inspect"](p,control)
                states["screens"][str(w)]=dict(info=info,action=hit,label=control.inner_text()[:40])
                p.screenshot(path=str(a.out/(mark+".png")))
                if info["overflow"]>1 or abs(info["align"])>1:issues.append((mark,"body",info["overflow"],info["align"]))
                if not hit["hover"]["hover"] or not hit["hover"]["hit"]:issues.append((mark,"hover"))
                if not all(hit["keyboard"][k] for k in ("visible","hit","focus")):issues.append((mark,"keyboard"))
                print(mark,info["align"],info["rhythm"],info["small"],hit["keyboard"]["focus"],flush=True)
        assert not fixture.errors and not fixture.blocked and not fixture.writes
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--pages",choices=BUTTON,nargs="+",default=list(BUTTON))
    cli.add_argument("--widths",type=int,nargs="+",choices=[320,390,640,1390],default=[1390,640,390,320])
    cli.add_argument("--strict",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("仅接受普通构建和独立新目录")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    rows={}
    issues=[]
    complete=False
    scripts=[Path(__file__),HERE.parent/"design/paper-probe.py",HERE/"section-guide.browser.py",
        HERE/"setting-scenes.browser.py",HERE/"operations-scenes.browser.py",HERE/"registry-scenes.browser.py"]
    def snapshot():return {f.name:G["digest"](f) for f in scripts}
    initial=snapshot()
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for names,data in ((SET["KEYS"][:3],{}),(OPS["ROOTS"],OPS["BASE"]),(REG["ROOT"],REG["CATALOG"])):
                keys=[key for key in names if key in a.pages]
                if keys:run(b,a,keys,data,rows,issues)
            b.close()
        assert build==G["manifest"](a.dist) and set(rows)==set(a.pages) and initial==snapshot()
        complete=True
    finally:
        (a.out/"paper.json").write_text(json.dumps(dict(build=build,complete=complete,dark=a.dark,widths=a.widths,
            rows=rows,issues=issues,strict=a.strict,scripts=initial,
            shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),ensure_ascii=False,indent=2),encoding="utf8")
    if a.strict:assert not issues,issues
