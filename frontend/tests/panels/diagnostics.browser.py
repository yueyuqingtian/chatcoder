"""诊断展示面板的离线容量门禁。只返回合成元数据；不允许连接、调试、执行或删除操作。"""
from playwright.sync_api import expect
from panel_fixture import open_panel, button
import sys,json

def flag(arg):
    if arg not in sys.argv:return False
    sys.argv.remove(arg)
    return True
legacy=flag("--legacy")
ordinary=flag("--ordinary")
before=flag("--before")
native=not legacy and not before
idea=[dict(id=str(i),file="alpha/"+"component/"*7+"Demo%03d.java"%i,line=i+11) for i in range(53)]
jobs=[dict(job_id=i,command="演示记录 %04d"%i) for i in range(157)]
reads=[]
def api(method,path,args,req):
    if method!="POST":return None
    if path=="/api/debug/idea/session":return dict(sessions=[],idea_running=False)
    if path=="/api/debug/arthas/config":return {}
    if path=="/api/debug/arthas/status":return dict(attached=False,jobs=jobs)
    if path=="/api/debug/idea/breakpoints":return dict(available=True,breakpoints=idea)
    if path=="/api/debug/breakpoints":
        return dict(breakpoints=[dict(id=str(i),file="demo%d.txt"%i,line=i+1) for i in range(155)])
    if path=="/api/debug/idea/method-at-line":
        reads.append(req.post_data_json.get("line"))
        return dict(ok=False)

mode="legacy" if legacy else "native" if native else "before"
with open_panel("debug",api,ordinary=ordinary,legacy=legacy) as c:
    panel=c.panel.locator(".dbgp")
    expect(panel).to_be_visible()
    selector=panel.get_by_role("group",name="调试视图")
    points=button(selector,"断点")
    if legacy:
        # 原始壳按原始顺序铺开完整列表，没有新版的分区导航。
        expect(selector).to_have_count(0)
        expect(panel.locator(".dbgp-bp")).to_have_count(363)
        expect(panel.locator(".dbgp-job")).to_have_count(157)
    else:
        expect(points).to_contain_text("363")
        expect(button(selector,"观测")).to_contain_text("157")
    assert bool(panel.get_attribute("data-diagnostics"))==native
    cards=panel.locator(":scope > .dbgp-card:visible")
    expect(cards).to_have_count(3)
    if not native:
        c.page.wait_for_function("""() => document.querySelectorAll('.dbgp-card .dbgp-tag.is-warn').length===53""")
    notes={
        "mode":mode,"initialJobs":panel.locator(".dbgp-job").count(),
        "initialPoints":panel.locator(".dbgp-bp").count(),"methodMetadataRequests":len(reads),
        "bodyWidth":panel.evaluate("el=>el.clientWidth"),
    }
    if native:
        assert notes["initialJobs"]==12 and notes["initialPoints"]==24,notes
        assert notes["methodMetadataRequests"]<=12,notes
    else:
        assert notes["initialJobs"]==157 and notes["initialPoints"]==363,notes
    if not legacy:
        button(selector,"全部").press("End")
        expect(points).to_have_attribute("aria-pressed","true")
        expect(cards).to_have_count(1)
    points_section=cards.nth(2) if legacy else cards.first
    expect(points_section.locator(".dbgp-bp-file").first).to_have_text("Demo000.java")
    if native:
        next_button=points_section.get_by_role("button",name="下一页").first
        next_button.press("Enter")
        expect(points_section.locator(".dbgp-bp-file").first).to_have_text("Demo012.java")
        expect(points_section.locator(".dbgp-tag.is-warn")).to_have_count(12)
        button(selector,"观测").click()
        expect(cards).to_have_count(1)
        expect(panel.locator(".dbgp-bp")).to_have_count(0)
        expect(panel.locator(".dbgp-job-cmd").first).to_have_text("演示记录 0000")
        button(selector,"断点").click()
        expect(points_section.locator(".dbgp-bp-file").first).to_have_text("Demo012.java")
        points_section.get_by_role("button",name="上一页").first.press("Enter")
        expect(points_section.locator(".dbgp-bp-file").first).to_have_text("Demo000.java")
        c.page.wait_for_timeout(220)
        assert len(reads)==24==len(set(reads)),(len(reads),reads[:30])
        notes["mountedInactiveJobs"]=panel.locator(".dbgp-job").count()
        notes["rereadsAfterPageToggle"]=len(reads)-24
        assert notes["mountedInactiveJobs"]==0
    if not legacy:button(selector,"全部").click()
    expect(cards).to_have_count(3)
    notes["overflow"]=panel.evaluate("el=>Math.max(0,el.scrollWidth-el.clientWidth)")
    if native: assert notes["overflow"]<=1,notes
    panel.screenshot(path=str(c.out/("diag-"+mode+".png")))
    print(notes,flush=True)
(c.out/("diag-"+mode+".json")).write_text(json.dumps(notes,indent=2,ensure_ascii=False),encoding="utf8")
