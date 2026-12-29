"""亮暗设置搜索项，实拍占位文字。正常输入框和失焦颜色分离，禁用项不混入。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import runpy,json,re
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
PROBE=runpy.run_path(str(HERE/"field-hints.browser.py"))
CASE=runpy.run_path(str(HERE/"section-guide.browser.py"))
SET,OPS,REG,G=(CASE[k] for k in ["SET","OPS","REG","G"])
LABELS={
    "subagents":"筛选团队成员","policy":"筛选执行规则","scheduled":"筛选自动化任务",
    "hooks":"筛选钩子","index":"检索符号","worktrees":"查找项目",
}


def run(b,a,keys,database,rows):
    p=b.new_page(viewport=dict(width=1390,height=820),timezone_id="Asia/Shanghai",service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    p.set_default_timeout(8500)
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
        for key in keys:
            p.set_viewport_size(dict(width=1390,height=820))
            nav=p.locator(f'.wb-settings button[data-page="{key}"]')
            nav.click()
            expect(nav).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            field=p.locator(".app-main").get_by_role("textbox",name=LABELS[key],exact=True)
            expect(field).to_be_visible()
            expect(field).to_be_enabled()
            p.mouse.move(2,2)
            p.set_viewport_size(dict(width=320,height=740))
            p.wait_for_timeout(550)
            field.scroll_into_view_if_needed()
            p.wait_for_timeout(300)
            tag=key+"-320"
            shot=a.out/(tag+".png")
            row=field.evaluate(PROBE["PROBE"])
            p.screenshot(path=str(shot))
            PROBE["corroborate"](shot,row)
            rows[key]=row
            print(key,row["fg"],row["bg"],round(row["ratio"],3),row["focus"],flush=True)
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
    cli.add_argument("--compare",choices=["before","after"])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("仅接受普通构建和独立新目录")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    rows={}
    complete=False
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for names,data in ((SET["KEYS"][:3],{}),(OPS["ROOTS"],OPS["BASE"]),(REG["ROOT"],REG["CATALOG"])):
                keys=[key for key in names if key in LABELS]
                if keys:run(b,a,keys,data,rows)
            b.close()
        assert build==G["manifest"](a.dist) and set(rows)==set(LABELS)
        complete=True
    finally:
        low=[key for key,row in rows.items() if row["ratio"]<4.5]
        (a.out/"hints.json").write_text(json.dumps(dict(build=build,complete=complete,dark=a.dark,
            rows=rows,below=low,compare=a.compare,script=G["digest"](Path(__file__)),
            probe=G["digest"](HERE/"field-hints.browser.py"),
            shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),ensure_ascii=False,indent=2),encoding="utf8")
    if a.compare=="before":assert set(low)==set(LABELS)
    if a.compare=="after":assert not low,low
