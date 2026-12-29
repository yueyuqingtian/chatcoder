"""真实工作台空结果 → 清除筛选 → 继续键入。全过程离线，覆盖键盘与鼠标。
不能用 locator.fill() 验最后一次继续键入：它会主动替客户端聚焦。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import runpy,json,re
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
CASE=runpy.run_path(str(HERE/"section-guide.browser.py"))
SET,OPS,REG,G=(CASE[k] for k in ["SET","OPS","REG","G"])
LABELS={
    "policy":"筛选执行规则","scheduled":"筛选自动化任务","hooks":"筛选钩子",
    "worktrees":"查找项目","extensions":"搜索已安装项",
}
CHECK="""e=>{
  const r=e.getBoundingClientRect(),el=document.activeElement;
  return {focus:e===el,role:el.tagName+':'+el.className,label:el.getAttribute('aria-label'),
          hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
          overflow:document.documentElement.scrollWidth-innerWidth};
}"""


def recover(p,a,key):
    field=p.locator(".app-main").get_by_role("textbox",name=LABELS[key],exact=True)
    clear=p.locator(".app-main").get_by_role("button",name="清除筛选",exact=True)
    expect(field).to_be_enabled()
    results={}
    for mode in ("keyboard","mouse"):
        tag=key+"-"+mode
        field.fill("无结果的查询"+"长名称"*45)
        expect(clear).to_be_visible()
        expect(field).to_be_focused()
        count=0
        if mode=="keyboard":
            for _ in range(18):
                p.keyboard.press("Tab")
                count+=1
                if clear.evaluate("e=>document.activeElement===e"):break
            expect(clear).to_be_focused()
            p.wait_for_timeout(250)
            p.screenshot(path=str(a.out/(tag+"-before.png")))
            p.keyboard.press("Enter")
        else:clear.click()
        expect(clear).to_have_count(0)
        expect(field).to_have_value("")
        p.wait_for_timeout(440)
        row=field.evaluate(CHECK)
        row["tabs"]=count
        p.screenshot(path=str(a.out/(tag+"-after.png")))
        if row["focus"]:
            p.keyboard.insert_text("复核")
            expect(field).to_have_value("复核")
            p.keyboard.press("Control+a")
            p.keyboard.press("Backspace")
            expect(field).to_have_value("")
        results[mode]=row
        print(tag,count,row["role"],row["focus"],row["hit"],flush=True)
    return results


def run(b,a,keys,database,rows):
    p=b.new_page(viewport=dict(width=1390,height=820),timezone_id="Asia/Shanghai",service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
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
            p.locator(CASE["ROOT"][key]).first.wait_for()
            if key=="policy":p.locator(".wb-policy-rules [data-rule]").first.wait_for()
            p.mouse.move(2,2)
            p.set_viewport_size(dict(width=a.width,height=740 if a.width<640 else 820))
            p.wait_for_timeout(510)
            rows[key]=recover(p,a,key)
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
    cli.add_argument("--pages",choices=LABELS,nargs="+",default=list(LABELS))
    cli.add_argument("--width",type=int,choices=[320,390,640,1390],default=320)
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
                keys=[key for key in names if key in a.pages]
                if keys:run(b,a,keys,data,rows)
            b.close()
        assert build==G["manifest"](a.dist) and set(rows)==set(a.pages)
        complete=True
    finally:
        broken=[k+"-"+mode for k,v in rows.items() for mode,r in v.items() if not r["focus"] or not r["hit"] or r["overflow"]>1]
        (a.out/"focus.json").write_text(json.dumps(dict(build=build,complete=complete,dark=a.dark,width=a.width,
            rows=rows,broken=broken,compare=a.compare,script=G["digest"](Path(__file__)),
            shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),ensure_ascii=False,indent=2),encoding="utf8")
    if a.compare=="before":assert "policy-keyboard" in broken and "scheduled-keyboard" in broken
    if a.compare=="after":assert not broken,broken
