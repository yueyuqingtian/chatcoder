"""真实侧会话：再生成上一轮不能夹带下一条未发送的主对话引用。所有请求由测试截获。"""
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
        msgs[0]["content"]={"text":"测试侧聊问题", "refs":[{"kind":"file","value":"manual.txt","label":"manual.txt"}]}
        msgs[1]["content"]={"text":"测试侧聊结果"}
        return msgs[:2] if match[1] else turns[:1]
    if path.startswith("/api/turns/sessions/101/"):
        return base["fixture"](path.replace("sessions/101/","sessions/1/"))

before=sys.argv[3:]==["--before"]
if before:
    sys.argv.pop()

with open_panel("side",api,ordinary=True) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    expect(chat.locator(".sd-body")).to_contain_text("测试侧聊结果")
    draft=chat.locator("textarea.composer-input").first
    draft.fill("还没发送的草稿")
    chat.get_by_role("button",name="引用主对话上下文",exact=True).click()
    picker=chat.locator(".sd-picker")
    expect(picker.locator(".sd-pick")).to_have_count(20)
    picker.locator(".sd-pick").first.click()
    picker.get_by_role("button",name="引用到提问",exact=True).click()
    context=chat.locator(".sd-context")
    expect(context).to_contain_text("已引用主对话 1 轮")
    retry=chat.locator(".msg-actions.scope-ai").get_by_role("button",name="重新生成此回复",exact=True)
    retry.press("Enter")
    for _ in range(80):
        if writes:
            break
        page.wait_for_timeout(25)
    page.wait_for_timeout(400)
    result={"owner":[d.get("session_id") for d in writes],
            "onlyOriginal":len(writes)==1 and writes[0]["content"]=="测试侧聊问题",
            "draft":draft.input_value()=="还没发送的草稿", "context":context.count(),
            "exactRef":len(writes)==1 and writes[0].get("refs")==[{"kind":"file","value":"manual.txt","label":"manual.txt"}]}
    print(result,flush=True)
    (cfg.out/"live-regenerate-side.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    assert result["owner"]==[101] and result["draft"],result
    if not before:
        assert result["context"]==1 and result["onlyOriginal"] and result["exactRef"],result
