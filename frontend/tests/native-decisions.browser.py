"""纯 Vue 正常入口。只回放合成会话的决策、同轮计划转换、局部撤销与回执；不连接任何真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))


def run(browser,dist,out,case,width):
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    turns,history = base["catalog"][30] = base["history"](30)
    turn=turns[-1]
    turn.update(status="running",completed_at=None,user_message_id=history[-2]["id"])
    answer=history.pop()
    is_plan = case.startswith("plan")
    active = dict(session_id=30,turn_id=30050,agent_id=1)
    question={"approval_id":"q1","detail":{"summary":"调整视图","kind":"question","session_id":30,
        "questions":[{"question":"偏好风格","allow_custom":False,"options":["明亮","暗色"]},
                     {"question":"常用操作","multiple":True,"options":["复制","新窗口"]},
                     {"question":"项目代号"}]}}
    pending=[dict(question, session_id=30)] if case=="restore" else []
    errors,sockets,writes,replies,checks=[],[],[],[],{}

    def route(r):
        url=urlsplit(r.request.url)
        if url.hostname!="local.ui":
            errors.append("outside")
            return r.abort()
        if r.request.method!="GET":
            if is_plan and url.path=="/api/turns/30050/plan/confirm" and r.request.method=="POST":
                body=r.request.post_data_json
                writes.append(body)
                accepted=body.get("accepted")
                turn.update(status="running" if accepted else "cancelled",
                            plan_status="confirmed" if accepted else "cancelled")
                return r.fulfill(json={"ok":True,"mode":turn["plan_status"],"permission_mode":None})
            errors.append("unexpected "+url.path)
            return r.abort()
        if url.path=="/api/approvals/pending":
            return r.fulfill(json={"total":len(pending),"items":pending})
        if url.path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](url.path))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()

    def connect(ws):
        if urlsplit(ws.url).path!="/ws/sessions/30":
            return
        def incoming(raw):
            info=json.loads(raw)
            if info["event"]=="sync.request":
                sockets.append(ws)
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
            elif info["event"]=="approval.response":
                replies.append(info["payload"])
            else:
                errors.append("unexpected socket "+info["event"])
        ws.on_message(incoming)

    def dispatch(name,payload):
        sockets[-1].send(json.dumps(dict(seq=0,event=name,payload=payload)))

    page=browser.new_page(viewport={"width":max(width,1200),"height":820 if width>500 else 580},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),connect)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    page.set_default_timeout(7500)
    try:
        page.goto("https://local.ui/index.html",timeout=90000)
        page.locator(".wb-shell[data-native-shell=vue] .desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        panel=page.locator(".native-chat.chat-panel")
        flow=panel.locator(".ntr-flow")
        draft=panel.locator(".native-composer textarea").first
        expect(flow).to_contain_text("整理清单 50")
        for _ in range(100):
            if sockets: break
            page.wait_for_timeout(20)
        assert sockets
        if width<1200:
            page.set_viewport_size({"width":width,"height":580})
        draft.fill("独立草稿")
        card=panel.locator(".ntr-decision")
        if is_plan:
            dispatch("token.delta",dict(active,delta="保持阅读位置"))
            expect(flow).to_contain_text("保持阅读位置")
            answer["content"]={"text":"保持阅读位置"}
            proposed=dict(answer,id=300101,msg_type="plan",sender_type="system",
                          content={"text":"请确认方案","plan_status":"proposed","plan_doc_path":"plan/sample.md"})
            turn.update(status="awaiting_confirmation",plan_status="proposed")
            history.extend([answer,proposed])
            dispatch("message.created",{"msg":answer})
            dispatch("message.created",{"msg":proposed})
            dispatch("turn.updated",dict(active,status="awaiting_confirmation"))
            dispatch("session.completed",active)
            expect(card).to_be_visible()
            expect(panel.locator(".native-composer .composer-stop")).to_have_count(0)
            page.wait_for_timeout(230)
            checks["unique"]=flow.inner_text().count("保持阅读位置")==1
            checks["overflow"]=card.evaluate("n=>n.scrollWidth<=n.clientWidth+1")
            page.screenshot(path=out/f"{case}-{width}.png")
            accepted=case=="plan"
            button=card.get_by_role("button",name="确认方案" if accepted else "取消方案",exact=True)
            await_click="b=>{b.click();b.click()}"
            button.evaluate(await_click)
            page.wait_for_timeout(300)
            checks["explicit"]=writes==[{"accepted":accepted}]
            dispatch("turn.updated",dict(active,status="running" if accepted else "cancelled"))
            expect(card).to_have_count(0)
            if accepted:
                dispatch("token.delta",dict(active,delta="执行已开始"))
                expect(flow).to_contain_text("执行已开始")
            checks["resume"]=panel.locator(".native-composer .composer-stop").count()==int(accepted)
        elif case in ("tool", "tool_empty"):
            # Use inert synthetic metadata only. Deny must remain available when the
            # visible description is unavailable; a completed receipt must not resurface.
            missing = case=="tool_empty"
            detail={"kind":"tool_call","session_id":30,"summary":"审阅模拟操作","tool":"demo"}
            if not missing: detail["description"]="示例参数 <b>普通文本</b>"
            req={"approval_id":"demo-tool","detail":detail}
            dispatch("approval.request",req)
            expect(card).to_be_visible()
            allow=card.get_by_role("button",name="仅允许这一次")
            deny=card.get_by_role("button",name="拒绝")
            checks["decision"]=allow.is_disabled()==missing and deny.is_enabled()
            if not missing:
                expect(card.locator("pre")).to_have_text(detail["description"])
                checks["escaped"]=card.locator("pre b").count()==0
            (deny if missing else allow).evaluate("b=>{b.click();b.click()}")
            page.wait_for_timeout(180)
            checks["oneResponse"]=len(replies)==1 and replies[0].get("approved")== (not missing) and replies[0].get("approval_id")=="demo-tool"
            checks["waiting"]=deny.is_disabled()
            dispatch("ack",{"ref":"demo-tool","resolved":True})
            dispatch("approval.request",req)
            expect(card).to_have_count(0)
            checks["cleared"]=True
        else:
            if case!="restore":
                dispatch("approval.request",dict(question,approval_id="outside",detail=dict(question["detail"],session_id=29)))
                dispatch("approval.request",dict(question,approval_id="old",replay=True))
                dispatch("approval.request",question)
                dispatch("approval.request",question)
            expect(card).to_be_visible()
            button=card.get_by_role("button",name="提交回答",exact=True)
            checks["required"]=button.is_disabled()
            if args.sticky:
                checks["visibleSubmit"]=button.evaluate("""b=>{
                    const r=b.getBoundingClientRect(),s=b.closest('.ntr-decision').getBoundingClientRect();
                    return r.top>=s.top && r.bottom<=s.bottom && b.contains(document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2));
                }""")
            for name in ["暗色","复制","新窗口"]:
                card.get_by_role("button",name=name,exact=True).click()
            card.get_by_role("textbox",name="项目代号").fill(" 样例 ")
            dispatch("approval.response",{"approval_id":"elsewhere","approved":True})
            expect(button).to_be_enabled()
            checks["overflow"]=card.evaluate("n=>n.scrollWidth<=n.clientWidth+1")
            page.screenshot(path=out/f"{case}-{width}.png")
            button.evaluate("b=>{b.click();b.click()}")
            page.wait_for_timeout(180)
            checks["unique"]=len(replies)==1 and replies[0]["approval_id"]=="q1"
            checks["answers"]=replies and replies[0].get("answer")=={"0":"暗色","1":["复制","新窗口"],"2":"样例"}
            if case!="restore":
                dispatch("ack",{"ref":"q1","resolved":False,"error":"请核对回答"})
                expect(card).to_contain_text("请核对回答")
                expect(button).to_be_enabled()
                button.click()
                page.wait_for_timeout(140)
                checks["explicitRetry"]=len(replies)==2 and replies[0]==replies[1]
            dispatch("ack",{"ref":"q1","resolved":True})
            dispatch("approval.response",{"approval_id":"q1","approved":True})
            dispatch("approval.request",question)
            page.wait_for_timeout(160)
            checks["cleared"]=card.count()==0
        checks["draft"]=draft.input_value()=="独立草稿"
        result=dict(case=case,width=width,writes=writes,replies=replies,checks=checks,errors=errors)
        print(result,flush=True)
        (out/f"native-{case}-{width}.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        assert not errors and all(checks.values()),result
    except BaseException:
        print("FAILED",case,width,writes,replies,checks,errors,page.locator("body").inner_text()[-320:],flush=True)
        page.screenshot(path=out/f"failed-{case}-{width}.png")
        raise
    finally:
        page.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--sticky",action="store_true")
    parser.add_argument("--width",type=int,default=1260)
    parser.add_argument("--case",choices=["plan","plan_cancel","question","restore","tool","tool_empty"])
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            for case in ([args.case] if args.case else ["plan","plan_cancel","question","restore","tool","tool_empty"]):
                run(browser,args.dist.resolve(),args.out,case,args.width)
        finally:
            browser.close()
