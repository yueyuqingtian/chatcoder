"""仅用键盘进入、展开、浏览、取消。用 Chromium AX 与弹层中实际选项检查组合框。
不点击提交，不保存任何设置，API 离线。--assert-ready 仅用于修正后的构建。"""
from argparse import ArgumentParser
from pathlib import Path
import json,runpy
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"access-grid.browser.py"))
R,O,G=T["REG"],T["OPS"],T["G"]
PAGES={
    "extensions":(".wb-installed-filter .n-select","按来源筛选"),
    "rules":(".wr-project .n-select","规则归属项目"),
    "index":(".wi-search .n-select","检索目标索引库"),
    "workflows":(".wb-flow .n-select,.wb-workflows .n-select,.ui-page .n-select","全局并发"),
}
STATE="""owner=>{
  const e=document.activeElement,r=e.getBoundingClientRect();
  const pop=document.getElementById(e.getAttribute("aria-controls"));
  const active=document.getElementById(e.getAttribute("aria-activedescendant"));
  const options=Array.from(document.querySelectorAll(".n-base-select-option"))
    .filter(el=>el.getClientRects().length>0);
  const pending=options.find(el=>el.classList.contains("n-base-select-option--pending"));
  const selected=options.filter(el=>el.classList.contains("n-base-select-option--selected"));
  return {focus:e.className,owner:owner.contains(e),outer:owner.getAttribute("aria-label"),
    hit:owner.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
    expanded:e.getAttribute("aria-expanded"),popup:pop?.getAttribute("role"),count:options.length,
    active:active?.innerText,pending:pending?.innerText,
    correct:!!(active&&pop&&pop.contains(active)&&active===pending),
    roles:options.length>0&&options.every(el=>pop?.contains(el)&&el.getAttribute("role")==="option"),
    selected:selected.map(el=>el.innerText),stated:options.filter(el=>el.getAttribute("aria-selected")==="true").map(el=>el.innerText)};
}"""


def snapshot(cdp,field):
    row=field.evaluate(STATE)
    active=[n for n in cdp.send("Accessibility.getFullAXTree")["nodes"]
        if not n["ignored"] and any(x["name"]=="focused" and x["value"].get("value")
            for x in n.get("properties",[])) and n["role"]["value"] not in ("RootWebArea","WebArea")]
    assert len(active)==1,(len(active),row)
    ax=active[0]
    return dict(**row,role=ax["role"]["value"],name=ax.get("name",{}).get("value"),
        value=ax.get("value",{}).get("value"))


def run(browser,a,key):
    if key=="workflows":
        p,cat,calls=O["prepare"](browser,a)
        nav=p.locator('.wb-settings button[data-page="workflows"]')
        nav.click()
        expect(nav).to_have_attribute("aria-current","page")
        p.locator(O["ROOTS"][key]).first.wait_for()
    else:
        p,nav,cat,calls=R["prepare"](browser,a)
        R["enter"](p,nav,a,key)
    p.set_default_timeout(7400)
    cdp=p.context.new_cdp_session(p)
    cdp.send("Accessibility.enable")
    try:
        selector,label=PAGES[key]
        control=p.locator(selector).first
        expect(control).to_be_visible()
        p.mouse.move(2,2)
        p.set_viewport_size(dict(width=a.width,height=740 if a.width==320 else 820))
        p.wait_for_timeout(540)
        control.scroll_into_view_if_needed()
        stroke=control.evaluate(T["PREVIOUS"])
        assert stroke,(key,"无相邻焦点")
        states={}
        for tag,cmd in [("tab",stroke),("open","Enter"),("next","ArrowDown"),("exit","Escape")]:
            p.keyboard.press(cmd)
            p.wait_for_timeout(360)
            row=states[tag]=snapshot(cdp,control)
            print(key,tag,row["role"],repr(row["name"]),row["count"],row.get("pending"),row["hit"],flush=True)
            p.screenshot(path=str(a.out/f"{key}-{tag}.png"))
            assert row["owner"],(key,tag,row)
        assert states["open"]["count"] and states["next"]["count"] and not states["exit"]["count"]
        assert not cat.errors and not cat.blocked and not cat.writes,(cat.errors,cat.blocked,cat.writes)
        return states
    except Exception:
        p.screenshot(path=str(a.out/(key+"-failure.png")))
        raise
    finally:
        cdp.detach()
        p.close()


def verify(key,rows):
    label=PAGES[key][1]
    for tag,v in rows.items():
        assert v["role"]=="combobox" and v["name"]==label and v["hit"],(key,tag,v)
        if tag in ("tab","exit"):
            assert v["expanded"]=="false" and not v.get("active"),(key,tag,v)
            continue
        assert v["expanded"]=="true" and v.get("popup")=="listbox" and v["roles"],(key,tag,v)
        assert v["selected"]==v["stated"],(key,tag,v)
        if tag=="next":assert v["correct"],(key,tag,v)


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--width",type=int,choices=[320,1390],default=320)
    cli.add_argument("--pages",nargs="+",choices=PAGES,default=list(PAGES))
    cli.add_argument("--assert-ready",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    a.font=18 if a.dark else 14
    a.reduce=a.dark
    a.legacy=False
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("仅接受普通构建和独立结果目录")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    cases={}
    complete=False
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for key in a.pages:cases[key]=run(b,a,key)
            b.close()
        assert build==G["manifest"](a.dist)
        if a.assert_ready:
            for key,rows in cases.items():verify(key,rows)
        complete=True
    finally:
        (a.out/"keys.json").write_text(json.dumps(dict(build=build,complete=complete,strict=a.assert_ready,
            script=G["digest"](Path(__file__)),rows=cases,dark=a.dark,width=a.width,
            shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),ensure_ascii=False,indent=2),encoding="utf8")
