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


# 默认仍进 QA 面板，只有显式 --ordinary 才验证普通 index.html。
ordinary = sys.argv[3:] == ["--ordinary"]
if ordinary:
    sys.argv.pop()
with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    side=chat.locator("textarea.composer-input")
    main=page.locator(".chat-panel textarea.composer-input").first
    held=[]
    posts=[]
    def submit(route):
        assert route.request.method=="POST"
        posts.append(route.request.post_data_json)
        held.append(route)
    page.route("https://local.ui/api/turns",submit)
    def send(field,text):
        field.fill(text)
        field.press("Enter")
        for _ in range(60):
            if held and posts[-1]["content"]==text:
                return
            page.wait_for_timeout(25)
    def release():
        route=held.pop(0)
        sid=route.request.post_data_json["session_id"]
        route.fulfill(json=dict(id=sid*1000+51,session_id=sid,status="running",started_at=base["stamp"]))
    def switch(n):
        page.locator(".sb-session-title").filter(has_text=f"工作记录 {n}").first.click()
        expect(page.locator(".chat-panel")).to_contain_text(f"摘要 {n} 轮次 50 已保存。")
    chat.get_by_role("tab").first.click()
    expect(chat).to_contain_text("侧聊回答 101")
    send(side,"侧聊发出的")
    assert len(held)==1
    side.fill("侧聊继续写的")
    release()
    page.wait_for_timeout(450)
    out={"side":side.input_value()}
    send(main,"主聊发出的")
    assert len(held)==1
    main.fill("主聊继续写的")
    release()
    page.wait_for_timeout(450)
    out["main"]=main.input_value()
    switch(29)
    send(main,"A 在途")
    assert len(held)==1
    switch(28)
    send(main,"B 独立发送")
    out.update(sids=[r["session_id"] for r in posts],beforeA=len(held))
    while held:
        release()
    page.wait_for_timeout(700)
    out["b"]=main.input_value()
    print(out,flush=True)
    (cfg.out/"send-scope.json").write_text(json.dumps(out,ensure_ascii=False),encoding="utf8")
    assert out["main"]=="主聊继续写的" and out["side"]=="侧聊继续写的"
    assert out["sids"]==[101,30,29,28] and out["beforeA"]==2
