"""协作流程关键控件：宽窄、长标题、明暗、强制对比、真实键盘、边距与首帧。"""
from argparse import ArgumentParser
from pathlib import Path
import json,runpy
from playwright.sync_api import sync_playwright
fixture=runpy.run_path(str(Path(__file__).with_name("room.browser.py")))
state=runpy.run_path(str(Path(__file__).with_name("state.browser.py")))
open_room,stress=fixture["open_room"],fixture["sample_room"]
viewport=fixture["viewport"]
PROBE=state["PROBE"]
AUDIT=state["AUDIT"]


def focus_by_key(page,target):
    # 先用相邻真实 Tab，不能通过直接 focus() 宣称键盘可达。
    for i in range(55):
        page.keyboard.press("Tab")
        if target.evaluate("e=>document.activeElement===e&&e.matches(':focus-visible')"):
            return i+1
    raise AssertionError("Tab 未抵达目标")


def capture(page,root,target,forced):
    page.mouse.move(5,6)
    page.wait_for_timeout(250)
    idle=target.evaluate(PROBE)
    target.hover()
    page.wait_for_timeout(250)
    hover=target.evaluate(PROBE)
    page.mouse.move(5,6)
    distance=focus_by_key(page,target)
    page.wait_for_timeout(210)
    focus=target.evaluate(PROBE)
    assert idle["geometry"]==hover["geometry"]==focus["geometry"],[idle,hover,focus]
    assert focus["focus"] and focus["inWindow"] and focus["hit"],focus
    assert hover["hover"] and not idle["hover"]
    assert all(min(x["ink"] or [0])>=0 for x in [idle,hover,focus])
    if not forced:assert min(x["contrast"] for x in [idle,hover,focus])>=4.5,[idle,hover,focus]
    audit=root.evaluate(AUDIT)
    assert not audit["root"],audit
    return dict(idle=idle,hover=hover,focus=focus,tabCount=distance,clipped=audit["clipped"])


def menu(b,dist,out,suffix,dark,forced,legacy):
    sample=stress()
    sample["title"]="迁移协作 · "+"ReaderMigration_AlphaBeta"*4+" · 最末"
    sample["members"][0]["name"]="LongUnbrokenModelIdentifier"*5+"End"
    page,errors,calls=open_room(b,dist,[sample],dark,640,660,legacy=legacy)
    if forced:page.emulate_media(forced_colors="active",reduced_motion="reduce")
    bar=page.locator(".co-head").first
    target=page.locator(".co-head-members")
    target.wait_for()
    page.locator(".co-empty").wait_for()
    row=capture(page,bar,target,forced)
    page.keyboard.press("Enter")
    pop=page.locator(".co-member-menu")
    pop.wait_for()
    assert pop.locator(".co-menu-caption b").inner_text()==sample["title"]
    profile=pop.locator(".co-head-member-info").first
    assert profile.locator("small").inner_text().startswith(sample["members"][0]["name"])
    assert profile.evaluate("e=>e.scrollWidth<=e.clientWidth+1&&parseFloat(getComputedStyle(e).paddingTop)>=4")
    assert pop.evaluate("""e=>e.scrollWidth<=e.clientWidth+1&&e.getBoundingClientRect().bottom<=innerHeight+1""")
    page.keyboard.press("End")
    page.wait_for_timeout(300)
    assert pop.evaluate("""e=>{let a=document.activeElement,r=a.getBoundingClientRect();
           return e.contains(a)&&a.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}""")
    page.screenshot(path=str(out/("menu-"+suffix+".png")))
    page.keyboard.press("Escape")
    pop.wait_for(state="hidden")
    assert target.evaluate("e=>document.activeElement===e")
    assert not errors and not any(i["method"]!="GET" for i in calls),errors
    page.close()
    return row


def setup(b,dist,out,w,h,suffix,dark,forced,legacy):
    page,errors,calls=open_room(b,dist,[],dark,w,h,legacy=legacy)
    if forced:page.emulate_media(forced_colors="active",reduced_motion="reduce")
    root=page.locator(".co-launch")
    root.get_by_text("建议组合，可调整",exact=True).wait_for()
    target=root.get_by_role("button",name="并行对照",exact=True)
    row=capture(page,root,target,forced)
    page.keyboard.press("Space")
    page.wait_for_timeout(290)
    row["selected"]=target.evaluate(PROBE)
    assert target.get_attribute("aria-pressed")=="true" and row["selected"]["focus"]
    assert row["hover"]["geometry"]==row["selected"]["geometry"]
    if not forced:
        assert row["selected"]["contrast"]>=4.5
        assert row["selected"]["bg"]!=row["focus"]["bg"]
    else: assert target.evaluate("e=>getComputedStyle(e).textDecorationLine.includes('underline')")
    page.screenshot(path=str(out/("setup-"+str(w)+"-"+suffix+".png")))
    assert not errors and not any(i["method"]!="GET" for i in calls),errors
    page.close()
    return row


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    a=parser.parse_args()
    a.out.mkdir(exist_ok=True,parents=True)
    rows={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for suffix,dark,forced,legacy in [("light",False,False,False),("dark",True,False,False),
                                        ("contrast",False,True,False),("legacy",True,False,True)]:
            cases=viewport if suffix in ("light","dark") else viewport[-1:]
            for w,h in cases:
                item=setup(b,a.dist,a.out,w,h,suffix,dark,forced,legacy)
                rows[f"setup-{w}-{suffix}"]=item
                print(suffix,w,"clips",len(item["clipped"]),"contrast",item["selected"]["contrast"],flush=True)
            rows["menu-"+suffix]=menu(b,a.dist,a.out,suffix,dark,forced,legacy)
        b.close()
    (a.out/"states.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
