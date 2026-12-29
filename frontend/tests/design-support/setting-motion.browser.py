"""11 个真实设置菜单：同一页两次只切换操作系统的减弱动效，明暗和视宽保持一致。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import runpy,json,re
from playwright.sync_api import expect, sync_playwright

HERE=Path(__file__).resolve().parent
CASE=runpy.run_path(str(HERE/"section-guide.browser.py"))
MOTION=runpy.run_path(str(HERE.parent/"design/motion-probe.py"))
SET,OPS,REG,G=(CASE[k] for k in ["SET","OPS","REG","G"])
TARGETS={
    "models":(".wb-model-body[data-mode=manage]","wb-model-settle"),
    "subagents":(".wb-team-grid article[data-detail='3']","wb-team-panel"),
    "policy":(".wb-policy > :is(.wb-policy-rules,.wb-permissions)","wb-policy-open"),
    "workflows":(".wb-flow-settings > section h3:focus","flow-jump-heading"),
    "collaboration":(".wb-collaboration .wb-collab-section","cc-collab-entry"),
    "scheduled":(".wb-schedule .wa-status-button[aria-pressed=true] small","wa-filter-change"),
    "rules":(".wb-rules .wr-area:focus-within h3","wr-reveal"),
    "hooks":(".wb-hooks details[open] pre","hook-unfold"),
    "index":(".wb-index .wi-lookup:focus-within h3","wi-find"),
    "worktrees":(".wb-worktrees :is(h3,strong):focus","wt-land"),
    "extensions":(".wb-installed .wb-installed-item:focus-visible .wb-installed-icon","shelf-locate"),
}
JUMPS={"rules":"编辑全局","index":"查符号","worktrees":"定位未提交","extensions":"查看清单"}


def action(page,key):
    if key=="models":
        page.locator(".wb-models .wb-model-mode").press("Enter")
    if key=="subagents":
        page.locator('.wb-team-grid [data-member="3"]').click()
    if key=="workflows":
        page.locator('.flow-directory [data-jump="limits"]').press("Enter")
    if key=="scheduled":
        page.locator('.wb-schedule [data-filter="attention"]').press("Enter")
    if key=="hooks":
        page.locator(".wb-hooks summary").first.press("Enter")
    if key in JUMPS:
        page.locator(".app-main").get_by_role("button",name=JUMPS[key],exact=key!="worktrees").first.press("Enter")


def run(browser,a,keys,database,level):
    p=browser.new_page(viewport=dict(width=a.width,height=820),timezone_id="Asia/Shanghai",service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if level=="reduce" else "no-preference")
    p.set_default_timeout(9000)
    fixture=SET["prepare"](p,a.dist,[])
    def read(r):
        u=urlsplit(r.request.url)
        if u.hostname=="local.ui" and r.request.method=="GET" and u.path in database:
            return r.fulfill(json=database[u.path])
        return r.fallback()
    p.route(re.compile(r"^https?://"),read)
    prefs=dict(language="zh",globalFontSize=18 if a.dark else 14)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(prefs))+")")
    MOTION["install"](p,level)
    p.goto("https://local.ui/index.html",timeout=75000)
    records={}
    try:
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        expect(p.locator(".wb-settings button[data-page]")).to_have_count(21)
        for key in keys:
            p.set_viewport_size(dict(width=1390,height=820))
            nav=p.locator(f'.wb-settings button[data-page="{key}"]')
            MOTION["reset"](p)
            nav.click()
            expect(nav).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            if key=="subagents":p.locator(".wb-team-grid [data-member='3']").wait_for()
            else:p.locator(CASE["ROOT"][key]).first.wait_for()
            p.mouse.move(2,2)
            p.set_viewport_size(dict(width=a.width,height=740 if a.width==320 else 820))
            action(p,key)
            sample=p.locator(TARGETS[key][0]).first
            expect(sample).to_be_visible()
            p.wait_for_timeout(620)
            info=MOTION["hit"](p,key,sample,level)
            records[key]=info
            p.screenshot(path=str(a.out/f"{key}-{level}.png"))
            print(key,level,TARGETS[key][1],info["longestMs"],len(info["running"]),flush=True)
        assert not fixture.errors and not fixture.blocked and not fixture.writes
        return records
    except Exception:
        p.screenshot(path=str(a.out/f"failure-{level}.png"))
        raise
    finally:
        p.close()

def verify(rows):
    issues=[]
    for name,data in rows["full"].items():
        quiet=rows["reduce"][name]
        animation=TARGETS[name][1]
        finished=[e for e in data["events"] if e["name"]==animation and e["event"]=="animationend"]
        if not finished or not all(0<e["elapsed"]<=500 for e in finished):issues.append((name,"normal",finished))
        if data["running"] or quiet["running"]:issues.append((name,"running",data["running"],quiet["running"]))
        if quiet["longestMs"]>.02:issues.append((name,"longest",quiet["longestMs"]))
        if max(quiet["sample"]["animation"]+quiet["sample"]["transition"])>.02:
            issues.append((name,"sample",quiet["sample"]))
    return issues


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--pages",choices=TARGETS,nargs="+",default=list(TARGETS))
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--width",type=int,choices=[320,1390],default=1390)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("需要普通构建和新输出目录")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    scripts=(Path(__file__),HERE.parent/"design/motion-probe.py",
        HERE/"section-guide.browser.py",HERE/"setting-scenes.browser.py",HERE/"operations-scenes.browser.py",
        HERE/"registry-scenes.browser.py",HERE/"ordinary-gate.py")
    def digest():return {f.name:G["digest"](f) for f in scripts}
    hashes=digest()
    rows={}
    complete=False
    issues=[]
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for level in ("full","reduce"):
                result=rows[level]={}
                for names,data in ((SET["KEYS"][:3],{}),(OPS["ROOTS"],OPS["BASE"]),(REG["ROOT"],REG["CATALOG"])):
                    group=[k for k in names if k in a.pages]
                    if group:result.update(run(b,a,group,data,level))
            b.close()
        assert all(set(records)==set(a.pages) for records in rows.values())
        assert build==G["manifest"](a.dist) and hashes==digest()
        issues=verify(rows)
        complete=True
    finally:
        (a.out/"events.json").write_text(json.dumps(dict(build=build,scripts=hashes,complete=complete,results=rows,issues=issues,passed=complete and not issues,
            dark=a.dark,width=a.width,shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),
            ensure_ascii=False,indent=2),encoding="utf8")
    assert not issues,issues
