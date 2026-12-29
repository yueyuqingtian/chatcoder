"""房间分工与子任务路线对照。只读合成数据，禁止真实工作区、写请求与外联。"""
from argparse import ArgumentParser
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import runpy, json

BASE=Path(__file__).resolve().parent
G=runpy.run_path(str(BASE/"ordinary-gate.py"))
R=runpy.run_path(str(BASE.parent/"room-roles.browser.py"))
F=R["fixture"]
ROOTS=".co-assign-card,.co-assign-row,.co-assign-owners,.co-assign-head,.co-assign-controls,.co-delegates,.co-delegate-caption,.co-delegate-detail,.co-process-toggle"


def capture(p,name,w):
    p.set_viewport_size(dict(width=w,height=height(w)))
    p.wait_for_timeout(280)
    key=name+"-"+str(w)
    layout=p.evaluate("""sels=>({
        viewport:document.documentElement.scrollWidth-innerWidth,
        overflow:[...document.querySelectorAll(sels)].filter(e=>e.clientWidth&&e.scrollWidth-e.clientWidth>1)
          .map(e=>[e.className,e.scrollWidth-e.clientWidth]).slice(0,8),
        focus: document.activeElement.getAttribute('aria-label')||document.activeElement.tagName,
        owners:document.querySelectorAll(".co-assign-owners button").length,
        tabStops: [...document.querySelectorAll(".co-assign-owners button")].filter(n=>n.tabIndex>=0).length,
        open:document.querySelectorAll(".co-delegates .co-process-toggle[aria-expanded=true]").length,
    })""",ROOTS)
    print(key,layout["overflow"][:2],layout["tabStops"],layout["open"],flush=True)
    p.screenshot(path=str(a.out/(key+".png")))
    rows[key]=layout
    if not a.before and not a.legacy:
        assert not layout["overflow"] and layout["viewport"]<=1,(key,layout)


def height(w):
    return 810 if w>=850 else 740


def team(b):
    items=F["roles"]+R["many"]()
    p,errors,calls=F["open_room"](b,a.dist,[],a.dark,860,810,role_list=items,legacy=a.legacy)
    try:
        launch=p.locator(".co-launch")
        launch.get_by_text("建议组合，可调整",exact=True).wait_for()
        R["button"](launch,"规划编排").click()
        R["button"](launch,"角色与分工").click()
        first=launch.locator(".co-assign-owners").first
        first.wait_for()
        first.scroll_into_view_if_needed()
        capture(p,"roles",860)
        if a.legacy:
            capture(p,"roles",390)
            capture(p,"roles",320)
            return
        finder=launch.get_by_label("搜索角色",exact=True)
        finder.fill("编校 200")
        group=launch.get_by_role("group",name="编校 200 负责人",exact=True)
        options=group.locator("button")
        if not a.before:
            assert rows["roles-860"]["tabStops"]==24
            options.first.press("End")
            expect(options.last).to_be_focused()
            expect(options.last).to_have_attribute("aria-pressed","false")
            p.keyboard.press("Space")
            expect(options.last).to_have_attribute("aria-pressed","true")
            options.last.press("ArrowLeft")
            expect(options.nth(options.count()-2)).to_be_focused()
            assert options.last.get_attribute("aria-pressed")=="true"
            assert options.last.get_attribute("tabindex")=="-1"
            p.keyboard.press("Tab")
            assert group.evaluate("e=>!e.contains(document.activeElement)")
            assert options.last.get_attribute("tabindex")=="0"
            group.locator('button[aria-pressed=true]').focus()
        else:options.last.click()
        for w in [860,640,390,320]:
            p.set_viewport_size(dict(width=w,height=height(w)))
            group.scroll_into_view_if_needed()
            capture(p,"assigned",w)
        finder.fill("")
        expect(launch.locator(".co-assign-row")).to_have_count(24)
        finder.fill("编校 200")
        expect(options.last).to_have_attribute("aria-pressed","true")
    except Exception:
        p.screenshot(path=str(a.out/"team-failure.png"))
        raise
    finally:
        p.close()
        assert not errors and not [x for x in calls if x["method"]!="GET"],errors


def children(b):
    room=R["progress"]["record"]("relay")
    room["rounds"][0]["jobs"][1].update(
        context_id="layout",messages=[dict(id="n1",sender="a",recipient="layout",text="已经整理位置。")],
        subagents=[
            dict(id="a",state="running",title="阅读进度",description="核对保存位置"),
            dict(id="b",parent_id="a",state="idle",title="切换章节",stop_reason="error",error="缺少章节。"),
            dict(id="c",parent_id="a",state="idle",title="重新打开",stop_reason="error",error="尚未记录书签。"),
        ])
    p,errors,calls=F["open_room"](b,a.dist,[room],a.dark,860,810,legacy=a.legacy)
    try:
        root=p.locator(".co-delegates").first
        root.wait_for()
        root.scroll_into_view_if_needed()
        capture(p,"agents",860)
        for key,caption in [("b","切换章节"),("c","重新打开")]:
            child=R["button"](root,caption+"，失败")
            if a.legacy or a.before:child.click()
            else:
                root.get_by_role("button",name="定位失败").press("Enter")
                expect(child).to_be_focused()
            expect(child).to_have_attribute("aria-expanded","true")
        for w in [860,640,390,320]:
            p.set_viewport_size(dict(width=w,height=height(w)))
            if a.jump and not (a.before or a.legacy):
                # 视口变化后重新用键盘走一圈，不用测试框架替当前焦点补滚。
                p.wait_for_timeout(250)
                targets=[]
                for caption in ("切换章节","重新打开"):
                    launcher=root.get_by_role("button",name="定位失败")
                    launcher.focus()
                    p.keyboard.press("Enter")
                    child=R["button"](root,caption+"，失败")
                    expect(child).to_be_focused()
                    p.wait_for_timeout(320)
                    t=child.evaluate("""e=>{
                        const r=e.getBoundingClientRect(),cx=r.left+r.width/2;
                        const hit=[r.top+3,r.top+r.height/2,r.bottom-3].map(y=>e.contains(document.elementFromPoint(cx,y)));
                        return {y:r.y,h:r.height,hit};
                    }""")
                    if not all(t["hit"]):
                        p.screenshot(path=str(a.out/("miss-"+str(w)+"-"+str(len(targets))+".png")))
                    targets.append(t)
                rows["jump-"+str(w)]=targets
            else:
                child.scroll_into_view_if_needed()
            capture(p,"expanded",w)
            if a.jump and not (a.before or a.legacy):
                assert all(all(t["hit"]) for t in targets),(w,targets)
        assert root.locator('button[aria-expanded=true]').count()==2
    except Exception:
        p.screenshot(path=str(a.out/"children-failure.png"))
        raise
    finally:
        p.close()
        assert not errors and all(x["method"]=="GET" for x in calls),errors


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--jump",action="store_true",help="测键盘循环定位，禁止测试框架替目标按钮滚动")
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--legacy",action="store_true")
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):cli.error("保留断言，使用全新目录")
    a.out.mkdir(parents=True,exist_ok=False)
    initial=G["manifest"](a.dist)
    rows={}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        team(browser)
        children(browser)
        browser.close()
    assert G["manifest"](a.dist)==initial
    (a.out/"roles.json").write_text(json.dumps(dict(build=initial,rows=rows,legacy=a.legacy,before=a.before,dark=a.dark,
        source=G["digest"](Path(__file__)),images={p.name:G["digest"](p) for p in a.out.glob("*.png")}),
        ensure_ascii=False,indent=2),encoding="utf8")
