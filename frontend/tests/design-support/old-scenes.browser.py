"""同一个普通包，真实旧入口 ?legacy=1，同日期、同合成 GET、同视窗；不做 CSS 覆盖。"""
import argparse,json,re,runpy
from pathlib import Path
from datetime import datetime,timezone
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
A=runpy.run_path(str(HERE/"setting-scenes.browser.py"))
B=runpy.run_path(str(HERE/"operations-scenes.browser.py"))
G=A["COMMON"]
NAMES={"models":"模型管理|模型设置","policy":"执行策略","subagents":"智能体","workflows":"工作流",
    "scheduled":"自动化","collaboration":"协作模式","rules":"AI 规则","hooks":"钩子","extensions":"拓展",
    "index":"索引库","worktrees":"工作树"}


def run(b,a,ops):
    p=b.new_page(viewport=dict(width=1390,height=820),service_workers="block",color_scheme="light",
                 timezone_id="Asia/Shanghai" if ops else None)
    log=[]
    cat=A["prepare"](p,a.dist,log)
    if ops:
        p.clock.install(time=datetime(2026,12,17,1,tzinfo=timezone.utc))
        def source(r):
            u=urlsplit(r.request.url)
            if u.hostname=="local.ui" and r.request.method=="GET" and u.path in B["BASE"]:
                log.append(u.path)
                return r.fulfill(json=B["BASE"][u.path])
            return r.fallback()
        p.route(re.compile("^https?://"),source)
    cfg=dict(language="zh",globalFontSize=14)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(cfg))+");")
    p.goto("https://local.ui/index.html?legacy=1",timeout=90000)
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav=p.locator(".settings-sidebar .sb-list button.sb-nav-item")
    expect(nav).to_have_count(21)
    labels=nav.all_inner_texts()
    scenes={}
    try:
        for key in a.pages:
            if bool(key in B["ROOTS"])!=ops:continue
            p.set_viewport_size(dict(width=1390,height=820))
            index=next(i for i,t in enumerate(labels) if re.fullmatch(NAMES[key],t.strip()))
            nav.nth(index).click()
            expect(nav.nth(index)).to_have_attribute("aria-current","page")
            p.locator(".app-main .ui-page").last.wait_for()
            p.mouse.move(1,1)
            p.wait_for_timeout(570)
            for width in (1390,850,390,320):
                p.set_viewport_size(dict(width=width,height=820 if width>390 else 740))
                p.wait_for_timeout(330)
                tag=f"{key}-{width}"
                scenes[tag]=info=p.evaluate(B["SCAN"] if ops else A["AUDIT"])
                print(tag,info.get("title") or info.get("page"),info.get("buttons") or info.get("controls"),
                       info.get("main") or info.get("scroll") or 0,flush=True)
                p.screenshot(path=str(a.out/(tag+".png")))
            assert not cat.errors and not cat.writes and not cat.blocked
        return scenes
    except Exception:
        print(labels,cat.errors,cat.blocked,log[-5:],flush=True)
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--pages",choices=sorted(NAMES),nargs="+",default=["models","subagents","policy",*B["ROOTS"]])
    a=ap.parse_args()
    a.dist=a.dist.resolve(strict=True)
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):ap.error("需保留断言及使用独立输出")
    a.out.mkdir(exist_ok=False,parents=True)
    a.qa=False
    before=B["stamp"](a)
    reads={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for ops in sorted({k in B["ROOTS"] for k in a.pages}):
            reads.update(run(b,a,ops))
        b.close()
    assert B["stamp"](a)==before
    shots={p.name:G["digest"](p) for p in a.out.glob("*.png")}
    assert len(shots)==len(a.pages)*4
    before["inputs"][Path(__file__).name]=G["digest"](Path(__file__))
    (a.out/"scenes.json").write_text(json.dumps(dict(**before,legacy=True,readings=reads,shots=shots),
        indent=2,ensure_ascii=False),encoding="utf8")
