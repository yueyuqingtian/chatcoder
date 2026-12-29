"""合成侧聊中的操作归属：在浏览器内替换剪贴板与网络，零真实粘贴与发送。"""
import sys
from panels.panel_fixture import open_panel,base
from playwright.sync_api import expect
import re,json

side=dict(base["sessions"][0],id=101,title="独立侧边会话",side_parent_id=30)
writes=[]
def api(method,path,args,req):
    if method=="POST" and path=="/api/turns":
        writes.append(req.post_data_json)
        return {"id":101002,"session_id":101,"status":"running","started_at":base["stamp"]}
    if method!="GET":
        return
    if path.endswith("/side-sessions"):
        return [side]
    if path=="/api/sessions/101":
        return side
    match=re.fullmatch(r"/api/turns/sessions/101(/messages)?",path)
    if match:
        turns,msgs=base["history"](101)
        msgs[0]["content"]={"text":"测试侧聊问题"}
        msgs[1]["content"]={"text":"测试侧聊结果"}
        return msgs[:2] if match[1] else turns[:1]
    if path.startswith("/api/turns/sessions/101/"):
        return base["fixture"](path.replace("sessions/101/","sessions/1/"))

# 默认仍进 QA 面板，只有显式 --ordinary 才验证普通 index.html。
ordinary = sys.argv[3:] == ["--ordinary"]
if ordinary:
    sys.argv.pop()
with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    page.evaluate("""()=>{
      window.copied=[];
      Object.defineProperty(navigator,"clipboard",{value:{writeText:text=>{copied.push(text);return Promise.resolve()}}});
    }""")
    chat=cfg.panel.locator(".wb-side .sd-body")
    expect(chat).to_contain_text("测试侧聊结果")
    me=chat.locator(".msg-actions.scope-user")
    reply=chat.locator(".msg-actions.scope-ai")
    expect(me).to_have_count(1)
    expect(reply).to_have_count(1)
    is_vue=bool(chat.locator('[data-actions="vue"]').count())
    if is_vue:
        expect(chat.locator('[data-timer="vue"]')).to_contain_text("用时 10 秒")
    for scope in (me,reply):
        copy=scope.get_by_role("button",name="复制",exact=True)
        copy.press("Enter")
        expect(copy).to_have_class(re.compile("active"))
    copied=page.evaluate("copied")
    assert copied==["测试侧聊问题","测试侧聊结果"],copied
    for action in ["赞","踩","踩"]:
        reply.get_by_role("button",name=action,exact=True).press("Space")
    for action in ["赞","踩"]:
        expect(reply.get_by_role("button",name=action,exact=True)).to_have_attribute("aria-pressed","false")
    assert not writes
    reply.get_by_role("button",name="重新生成此回复",exact=True).press("Enter")
    for _ in range(80):
        if writes:
            break
        page.wait_for_timeout(25)
    result={"vue":is_vue,"owner":[d.get("session_id") for d in writes],"copies":copied}
    print(result,flush=True)
    (cfg.out/"message-actions.json").write_text(json.dumps(result,ensure_ascii=False),encoding="utf8")
    assert len(writes)==1 and writes[0]["session_id"]==101 and writes[0]["content"]=="测试侧聊问题"
    assert is_vue
