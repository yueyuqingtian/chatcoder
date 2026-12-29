"""合成静态版式。所有请求由内存拦截，发送只演练挂起回执，不启动模型或外部内容。"""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"message-cards"))
from card_fixture import cards,btn,msg,turn,expect
from card_fixture import sessions
variants={"kind":"comparison","layout":"tabs","title":"版面比选",
    "selection":{"enabled":True,"mode":"multiple","allow_note":True},
    "variants":[{"id":"a","label":"步道","html":"<p>林间步道</p>"},
                {"id":"b","label":"河畔","html":"<p>林间河畔</p>"},
                {"id":"c","label":"湖心","html":"<p>湖心亭</p>"}]}
history=[msg(1,"text","比选示意排版","user"),
    msg(2,"tool_call","",tool="present_ui",args=variants,call_key="same-call"),
    msg(3,"tool_result","",tool="present_ui",call_key="same-call",ok=True,ui_payload=variants),
    msg(4,"text","选项如上。")]
other=[dict(m,id=m["id"]-10000,session_id=29,turn_id=29001) for m in history]
stamp=sessions["stamp"]
def extra(path,q):
    if path=="/api/sessions" and q.get("archived_only")!=["true"]:
        return [dict(sessions["sessions"][-1],created_at=stamp),sessions["sessions"][-2]]
    if path=="/api/turns/sessions/29":
        return [dict(turn(),session_id=29,id=29001)]
    if path=="/api/turns/sessions/29/messages/page":
        return dict(items=other,context=[],has_before=False,has_after=False,before_id=other[0]["id"],
            after_id=other[-1]["id"],revision=1,boundary_turn_ids=[])
    if path=="/api/turns/sessions/29/messages":return other

with cards(history,extra) as c:
    page=c.page
    held=[]
    def capture(r):
        assert r.request.method=="POST" and r.request.post_data_json["session_id"]==30
        held.append(r)
    page.route("http://local.ui/api/turns",capture)
    def switch(num):
        page.locator(".sb-session-title").filter(has_text="工作记录 "+str(num)).first.click()
        page.wait_for_timeout(150)
        if page.locator(".iui-canvas").count()==0:
            page.locator(".turn-worktime-label").first.click()
        expect(page.locator(".iui-canvas")).to_be_visible()
    switch(30)
    view=page.locator(".iui-canvas")
    tabs=view.locator("[data-extra=variants] [role=tab]")
    expect(tabs).to_have_count(3)
    note=view.get_by_role("textbox",name="补充调整意见")
    submit=btn(view,"选定并继续")
    expect(submit).to_be_disabled()
    tabs.first.press("End")
    expect(tabs.last).to_be_focused()
    expect(submit).to_be_disabled()
    tabs.last.press("Enter")
    expect(tabs.last).to_have_attribute("aria-selected","true")
    expect(submit).to_be_enabled()
    expect(view.locator(".iui-picked-badge")).to_contain_text("湖心")
    note.fill("保留留白。")
    btn(view,"查看源码").click()
    expect(btn(view,"收起源码")).to_have_attribute("aria-expanded","true")
    btn(view,"收起源码").click()
    view.get_by_role("tab",name="并排").click()
    grid=view.locator("[data-extra=grid-pick]")
    expect(grid).to_have_count(3)
    btn(grid.nth(1),"河畔").click()
    expect(btn(grid.nth(1),"河畔")).to_have_attribute("aria-pressed","true")
    btn(grid.nth(1),"大窗查看 河畔").click()
    large=page.locator(".iui-modal-dialog")
    expect(large.locator("[data-extra=variants]")).to_be_visible()
    expect(large.locator("iframe")).to_have_count(1)
    page.keyboard.press("Escape")
    expect(large).not_to_be_visible()
    view.get_by_role("tab",name="单览").click()
    expect(view.locator(".iui-picked-badge")).to_contain_text("河畔、湖心")
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(220)
    view.scroll_into_view_if_needed()
    assert view.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    page.screenshot(path=str(c.out/"variants-640.png"))
    assert not held
    page.set_viewport_size({"width":1360,"height":900})
    submit.click()
    for _ in range(100):
        if held:break
        page.wait_for_timeout(20)
    assert len(held)==1
    switch(29)
    expect(note).to_have_value("")
    expect(submit).to_be_disabled()
    held[0].fulfill(json=dict(turn(2),status="running",completed_at=None))
    page.wait_for_timeout(240)
    expect(view.locator(".iui-done-strip")).to_have_count(0)
    expect(note).to_have_value("")
    stamp="2026-11-22T01:30:01Z"
    page.reload()
    switch(30)
    expect(note).to_have_value("")
    expect(submit).to_be_disabled()
    assert len(held)==1
    print("isolated HTML labels, tabs/grid/modal, no auto-submit, late reply and recycled ID passed")
