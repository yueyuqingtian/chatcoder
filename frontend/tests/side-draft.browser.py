"""受控侧聊 A/B 发起合成附件；同一真实工作台，检查切换、回执与主编辑框隔离。"""
from panels.panel_fixture import open_panel,base
from playwright.sync_api import expect
import re,json,sys

ordinary="--ordinary" in sys.argv
if ordinary:sys.argv.remove("--ordinary")

sides=[dict(base["sessions"][0],id=i,title="侧稿"+str(i),side_parent_id=30) for i in (101,102)]
def api(method,path,args,req):
    if method!="GET":
        return
    if path.endswith("/side-sessions"):
        return sides
    match=re.fullmatch(r"/api/turns/sessions/(10[12])(/messages)?",path)
    if match:
        sid=int(match[1])
        turns,msgs=base["history"](sid)
        msgs[1]["content"]["text"]="侧会话 "+str(sid)
        return msgs[:2] if match[2] else turns[:1]
    for side in sides:
        if path=="/api/sessions/"+str(side["id"]):
            return side
    if re.fullmatch(r"/api/turns/sessions/10[12]/.*",path):
        return base["fixture"](re.sub(r"/sessions/10[12]/","/sessions/1/",path))

with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    taps=chat.get_by_role("tab")
    area=chat.locator(".sd-composer")
    field=area.locator("textarea.composer-input")
    held=[]
    page.route("https://local.ui/api/upload",lambda route:held.append(route))
    def switch(index):
        taps.nth(index).click()
        expect(chat.locator(".sd-body")).to_contain_text("侧会话 "+str(index+101))
    def add_file(name):
        area.locator("input[type=file]").first.set_input_files({"name":name,"mimeType":"text/plain","buffer":b"demo"})
        expect(area.get_by_role("status").filter(has_text="附件上传中")).to_be_visible()
        for _ in range(40):
            if held:
                break
            page.wait_for_timeout(25)
        assert held
    def deliver(name):
        held.pop(0).fulfill(json=dict(file_id=name,filename=name,path="draft/"+name,url="/api/uploads/probe",
                                     size=4,mime_type="text/plain",type="text"))
    switch(0)
    field.fill("A 原文")
    add_file("A1.txt")
    switch(1)
    previous=field.input_value()
    blocked=bool(area.locator(".composer-attach-uploading").count())
    field.fill("B 留稿")
    deliver("A1.txt")
    page.wait_for_timeout(170)
    page.evaluate("""()=>window.dispatchEvent(new CustomEvent("chatcoder:composer-microapp",{
         detail:{appId:"main-only",label:"仅主窗口"}
    }))""")
    expect(page.locator(".chat-panel .composer-ref-name").filter(has_text="仅主窗口")).to_have_count(1)
    results={"previousText":previous,"staleBusy":blocked,"foreignFiles":area.locator(".attach-chip-name").all_text_contents(),
      "mainToSide":area.locator(".composer-ref-name").all_text_contents()}
    print(results,flush=True)
    (cfg.out/"side-draft.json").write_text(json.dumps(results,ensure_ascii=False),encoding="utf8")
    assert results=={"previousText":"","staleBusy":False,"foreignFiles":[],"mainToSide":[]}
    switch(0)
    expect(field).to_have_value("A 原文")
    expect(area.locator(".attach-chip-name")).to_have_text("A1.txt")
    add_file("A2.txt")
    switch(1)
    expect(field).to_have_value("B 留稿")
    switch(0)
    expect(area.locator(".composer-attach-uploading")).to_have_count(1)
    deliver("A2.txt")
    expect(area.locator(".attach-chip-name")).to_have_text(["A1.txt","A2.txt"])
    switch(1)
    expect(field).to_have_value("B 留稿")
    expect(area.locator(".attach-chip-name")).to_have_count(0)
    page.wait_for_timeout(1000)
    state=page.evaluate("""()=>JSON.parse(localStorage.getItem('chatcoder.composer-drafts'))""")
    assert [f["filename"] for f in state["101"]["attachments"]]==["A1.txt","A2.txt"]
    assert state["102"]["text"]=="B 留稿" and not state["102"]["attachments"]
    results.update(switchedBack=True,duringUpload=True,persisted=True)
    (cfg.out/"side-draft.json").write_text(json.dumps(results,ensure_ascii=False),encoding="utf8")
    print(results,flush=True)
