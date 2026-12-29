"""真实编辑器 + 合成 API；删除子会话后服务复用同一 SQLite 数字 ID，旧附件迟到。"""
from panels.panel_fixture import open_panel,button,base
from playwright.sync_api import expect
import re,json,sys
made="2026-10-24T14:21:18.224350"
sides=[dict(base["sessions"][0],id=i,title="样本"+str(i),side_parent_id=30) for i in (101,102)]
writes=[]
def api(method,path,args,req):
    if method=="POST" and path.endswith("/side-sessions"):
        child=dict(sides[0],id=102,title="同号新会话",created_at=made)
        writes.append("create")
        sides.append(child)
        return child
    if method=="DELETE" and path=="/api/sessions/102":
        writes.append("delete")
        sides.pop()
        return dict(ok=True)
    if method!="GET":return
    if path.endswith("/side-sessions"):return sides
    for side in sides:
        if path=="/api/sessions/"+str(side["id"]):return side
    m=re.fullmatch(r"/api/turns/sessions/(10[12])(/messages)?",path)
    if m:
        sid=int(m[1])
        turns,msgs=base["history"](sid)
        msgs[1]["content"]["text"]="会话 "+str(sid)
        return msgs[:2] if m[2] else turns[:1]
    if re.fullmatch(r"/api/turns/sessions/10[12]/.*",path):
        return base["fixture"](re.sub(r"/sessions/10[12]/","/sessions/1/",path))

# 显式选择普通入口，保留带 performance.html 的原 QA 路径。
ordinary = "--ordinary" in sys.argv
if ordinary: sys.argv.remove("--ordinary")
with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    tabs=chat.get_by_role("tab")
    area=chat.locator(".sd-composer")
    field=area.locator("textarea.composer-input")
    held=[]
    page.route("https://local.ui/api/upload",lambda r:held.append(r))
    def add(name):
        area.locator("input[type=file]").first.set_input_files({"name":name,"mimeType":"text/plain","buffer":b"qa"})
        for _ in range(70):
            if held:return
            page.wait_for_timeout(20)
        raise AssertionError("no upload")
    def deliver(name):
        held.pop(0).fulfill(json=dict(file_id=name,filename=name,path="files/"+name,url="/api/uploads/sample",
                                size=2,mime_type="text/plain",type="text"))
    tabs.last.click()
    body=chat.locator(".sd-body")
    expect(body).to_contain_text("会话 102")
    field.fill("上一代子会话草稿")
    add("old.txt")
    deliver("old.txt")
    chips=area.locator(".attach-chip-name")
    expect(chips).to_have_text("old.txt")
    add("late.txt")
    button(chat,"删除侧边会话").click()
    page.locator(".ui-dialog-footer .btn-danger").click()
    expect(tabs).to_have_count(1)
    expect(body).to_contain_text("会话 101")
    field.fill("保留相邻会话")
    button(chat,"新建侧边会话").click()
    expect(tabs).to_have_count(2)
    expect(body).to_contain_text("会话 102")
    stale={"oldText":field.input_value(),"oldFiles":chips.all_text_contents(),
           "busy":bool(area.locator(".composer-attach-uploading").count())}
    field.fill("新会话正文")
    deliver("late.txt")
    page.wait_for_timeout(950)
    stale.update(afterLate=chips.all_text_contents(),current=field.input_value(),writes=writes)
    tabs.first.click()
    expect(field).to_have_value("保留相邻会话")
    tabs.last.click()
    expect(field).to_have_value("新会话正文")
    stale.update(afterSwitch=chips.all_text_contents())
    print(stale,flush=True)
    (cfg.out/"reused-session.json").write_text(json.dumps(stale,ensure_ascii=False,indent=2),encoding="utf8")
    assert stale==dict(oldText="",oldFiles=[],busy=False,afterLate=[],current="新会话正文",
                       writes=["delete","create"],afterSwitch=[])