"""标题和确认框的会话归属。仅仿真重命名；不发送归档、删除、真实文件或服务请求。"""
import json,re,sys
from panel_fixture import base,open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("请启用断言")
legacy="--legacy" in sys.argv
before="--before" in sys.argv
for flag in ["--ordinary","--legacy","--before"]:
    if flag in sys.argv:sys.argv.remove(flag)
writes=[]
def api(method,path,args,req):
    matched=re.fullmatch(r"/api/sessions/(\d+)/rename",path)
    if method=="POST" and matched:
        key=int(matched.group(1))
        writes.append([key,args["title"]])
        return {**base["sessions"][key-1],"title":args["title"]}

with open_panel("terminal",api,ordinary=True,legacy=legacy) as c:
    p=c.page
    button=p.locator(".titlebar-more-btn")
    menu=p.locator(".titlebar-pop")
    name=p.locator(".titlebar-workspace-title")
    editor=p.locator("input.titlebar-rename")
    dialog=p.locator('[role="dialog"]').filter(has=p.locator(".ui-dialog-message"))
    def action(label):
        button.press("ArrowDown")
        expect(menu).to_be_visible()
        if not before:
            expect(menu.locator("[data-title-actions=vue]")).to_have_count(0 if legacy else 1)
        menu.get_by_role("menuitem",name=label,exact=True).click()
        expect(menu).to_be_hidden()
    def switch(other):
        # 触发宿主等价导航而非点击遮罩；检验在焦点未正常离开当前字段时的跨会话卸载。
        locator=p.locator(".sb-session-title").filter(has_text=f"工作记录 {other:02}")
        locator.first.evaluate("el=>el.click()")
        p.wait_for_timeout(450)
    expect(name).to_be_visible()
    original=name.inner_text().strip()
    owner=int(original[-2:])
    other=29 if owner!=29 else 28
    if not before:
        expect(p.locator("[data-title-renderer=vue]")).to_have_count(0 if legacy else 1)
    action("重命名")
    expect(editor).to_be_focused()
    editor.fill("不要把这个草稿带到另一会话")
    switch(other)
    transferred=editor.count()>0
    if transferred:editor.press("Escape")
    expect(name).to_have_text(f"工作记录 {other:02}")
    action("删除")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text(f"工作记录 {other:02}")
    switch(owner)
    stale=dialog.count()>0
    if stale:p.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(name).to_have_text(original)
    assert not writes,writes
    result=dict(owner=owner,other=other,transferred=transferred,stale=stale,legacy=legacy)
    print(json.dumps(result),flush=True)
    if not before:
        assert not stale and not transferred
        action("删除")
        expect(dialog).to_be_visible()
        p.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(button).to_be_focused()
        action("重命名")
        expect(editor).to_be_focused()
        editor.fill("    ")
        editor.press("Enter")
        expect(name).to_have_text(original)
        assert not writes
        action("重命名")
        editor.fill("   本地验收   ")
        editor.dispatch_event("keydown",dict(key="Enter",isComposing=True,keyCode=229,bubbles=True))
        expect(editor).to_be_focused()
        assert not writes
        editor.press("Enter")
        expect(name).to_have_text("本地验收")
        expect(button).to_be_focused()
        assert writes==[[owner,"本地验收"]],writes
    result.update(simulatedRenameCount=len(writes))
    print(json.dumps(result))
    (c.out/"title-owner.json").write_text(json.dumps(result,indent=2),encoding="utf8")
