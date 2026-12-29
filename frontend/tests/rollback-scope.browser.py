"""只在合成内存路由中预览/确认，阻断所有外部 HTTP、WS、文件操作。不接真实服务。"""
import sys
from panels.panel_fixture import open_panel,base
from playwright.sync_api import expect
import json,re
from urllib.parse import urlsplit,parse_qs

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
        msgs[0]["content"]={"text":"侧聊提问 "+str(sid)}
        msgs[1]["content"]={"text":"侧聊回答 "+str(sid)}
        return msgs[:2] if match[2] else turns[:1]
    for side in sides:
        if path=="/api/sessions/"+str(side["id"]):
            return side
    if re.fullmatch(r"/api/turns/sessions/10[12]/.*",path):
        return base["fixture"](re.sub(r"/sessions/10[12]/","/sessions/1/",path))

def preview(tid,changed=False):
    info=dict(ok=True,turn_id=tid,files=[],conflicts=[],affected={"tasks":0,"messages":2})
    if changed:
        info["files"]=[dict(path=name,action="restore",conflict=stale,reason="已有外部编辑" if stale else None,
             before="新版",after="旧版") for name,stale in [("notes/a.md",True),("story.md",False)]]
    return info

def receipt(tid):
    return dict(ok=True,turn_id=tid,rolled_back_msgs=2,file_recovery={},user_message="撤回的文本",
        user_attachments=[dict(file_id="mock",filename="原图.txt",path="draft/synthetic",url="/api/uploads/probe",
                                size=4,mime_type="text/plain",type="text")],
        user_refs=[dict(kind="file",value="story.md",label="story.md")])

# 默认仍进 QA 面板，只有显式 --ordinary 才验证普通 index.html。
ordinary = sys.argv[3:] == ["--ordinary"]
if ordinary:
    sys.argv.pop()
with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    taps=chat.get_by_role("tab")
    side=chat.locator(".sd-composer")
    main=page.locator(".chat-panel")
    main_input=main.locator("textarea.composer-input").first
    field=side.locator("textarea.composer-input")
    dialog=page.get_by_role("dialog").filter(has_text="回滚确认")
    checked,posted,trace=[],[],[]
    page.route(re.compile(r"^https://local\.ui/api/turns/\d+/rollback_preview"),lambda r:checked.append(r))
    page.route(re.compile(r"^https://local\.ui/api/turns/\d+/rollback(\?|$)"),lambda r:posted.append(r))
    def take(batch,method,tid):
        for _ in range(100):
            if batch:
                break
            page.wait_for_timeout(25)
        assert batch, (method,tid)
        req=batch.pop(0)
        url=urlsplit(req.request.url)
        suffix="rollback" if method=="POST" else "rollback_preview"
        assert req.request.method==method and url.path==f"/api/turns/{tid}/{suffix}",url.path
        trace.append((method,tid,parse_qs(url.query)))
        return req
    def ask(target,tid):
        target.locator(".msg-actions.scope-user").last.get_by_role("button",name="撤销该轮及之后的对话与改动").press("Enter")
        return take(checked,"GET",tid)
    def accept(tid,action="仅撤回消息"):
        dialog.get_by_role("button",name=action,exact=True).click()
        return take(posted,"POST",tid)
    def cancel():
        dialog.get_by_role("button",name="取消",exact=True).click()
        expect(dialog).to_have_count(0)
    def switch(i):
        taps.nth(i).click()
        expect(chat.locator(".sd-body")).to_contain_text("侧聊回答 "+str(101+i))
    def record():
        (cfg.out/"rollback-scope.json").write_text(json.dumps(out,ensure_ascii=False,indent=2),encoding="utf8")
        print(out,flush=True)

    switch(0)
    main_input.fill("主会话留稿")
    field.fill("侧聊尚未发送")
    stale=ask(chat,101001)
    switch(1)
    stale.fulfill(json=preview(101001))
    page.wait_for_timeout(400)
    leaked=dialog.count()
    if leaked:
        cancel()
    field.fill("第二份留稿")
    switch(0)
    ask(chat,101001).fulfill(json=preview(101001))
    expect(dialog).to_be_visible()
    accept(101001).fulfill(json=receipt(101001))
    page.wait_for_timeout(700)
    out={"staleDialog":leaked,"main":main_input.input_value(),"side":field.input_value(),
         "mainRefs":main.locator(".composer-ref-name").all_text_contents(),
         "sideRefs":side.locator(".composer-ref-name").all_text_contents(),
         "mainFiles":main.locator(".attach-chip-name").all_text_contents(),
         "sideFiles":side.locator(".attach-chip-name").all_text_contents(),"trace":trace}
    record()
    assert not leaked and out["main"]=="主会话留稿" and out["side"]=="侧聊尚未发送\n撤回的文本"
    assert not out["mainFiles"] and not out["mainRefs"] and out["sideRefs"]==["story.md"] and out["sideFiles"]==["原图.txt"]
    assert not posted and not checked

    # 两个 DOM 同时可见的会话：竞争读，丢弃过期结果，不把旧预览换掉新确认。
    old=ask(chat,101001)
    latest=ask(main,30050)
    latest.fulfill(json=preview(30050,True))
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text("1 个文件将保留当前内容")
    old.fulfill(json=preview(101001))
    page.wait_for_timeout(250)
    expect(dialog).to_have_count(1)
    expect(dialog).to_contain_text("1 个文件将保留当前内容")
    cancel()
    assert not posted
    # 迟到写回：主草稿、B 草稿保持不变；A 收到真实回包时只合入自己，合并后不重复引用。
    ask(chat,101001).fulfill(json=preview(101001,True))
    expect(dialog).to_contain_text("侧边会话")
    save=accept(101001,"确认回滚")
    assert trace[-1][-1]=={"allow_partial":["true"]}
    switch(1)
    expect(field).to_have_value("第二份留稿")
    save.fulfill(json={**receipt(101001),"user_message":"迟到的文本","user_attachments":[]})
    page.wait_for_timeout(500)
    expect(field).to_have_value("第二份留稿")
    expect(side.locator(".attach-chip-name")).to_have_count(0)
    expect(main_input).to_have_value("主会话留稿")
    switch(0)
    expect(field).to_have_value("侧聊尚未发送\n撤回的文本\n迟到的文本")
    expect(side.locator(".composer-ref-name")).to_have_count(1)
    # 双击时只允许一次写请求；主草稿未发送的内容不覆盖。
    ask(main,30050).fulfill(json=preview(30050))
    expect(dialog).to_be_visible()
    dialog.get_by_role("button",name="仅撤回消息").evaluate("(b)=>{ b.click(); b.click(); }")
    done=take(posted,"POST",30050)
    done.fulfill(json=receipt(30050))
    expect(main_input).to_have_value("主会话留稿\n撤回的文本")
    expect(field).to_have_value("侧聊尚未发送\n撤回的文本\n迟到的文本")
    page.wait_for_timeout(400)
    assert not posted and not checked
    # 主聊 A→B→A，旧预览不能重新弹窗。
    stale=ask(main,30050)
    for index in [29,30]:
        page.locator(".sb-session-title").filter(has_text=f"工作记录 {index}").first.click()
        expect(main).to_contain_text(f"摘要 {index} 轮次 50 已保存。")
    stale.fulfill(json=preview(30050))
    page.wait_for_timeout(450)
    expect(dialog).to_have_count(0)
    out.update(activeA=main_input.input_value(),lateSide=True,partial=True,competing=True,doubleClick=True,switchedBack=True)
    record()
    assert not posted and not checked
