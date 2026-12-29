"""Vue 主入口：末 50 轮元数据之外按需补查，拒绝串会话、重复、过期与派生状态；不接真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote,parse_qs
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,case):
    width,remote=1260,True
    turns,history=base["history"](30)
    for i in range(51,55):
        turns.append(dict(turns[-1],id=30000+i))
        history.extend(dict(history[j],id=300000+i*2-1+j,turn_id=30000+i,
                          content={"text":f"整理清单 {i:02}" if not j else f"摘要 30 轮次 {i:02} 已保存。"}) for j in (0,1))
    for i,t in enumerate(turns):
        t["user_message_id"]=history[2*i]["id"]
        t["inherited"]=False
    sent,held,metadata=[],[],[]
    first,last=history[0]["id"],history[-1]["id"]
    history[-6].update(msg_type="tool_result",sender_type="agent",
                       content={"tool":"fs_read","output":"工具命中 abc","call_key":"a"})
    errors,blocked,reads,windows=[],[],[],[]
    pending,following,preview=[],[],[]
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        q=parse_qs(url.query)
        path=url.path
        if url.hostname=="local.ui" and req.method=="POST" and path=="/api/turns":
            data=req.post_data_json
            sent.append(dict(sid=data["session_id"],text=data["content"],attachments=data.get("attachments")))
            held.append(r)
            return
        if url.hostname!="local.ui" or req.method!="GET":
            blocked.append([req.method,path])
            return r.abort()
        if path=="/api/turns/30001/rollback_preview":
            preview.append(path)
            data=dict(turn_id=30001,affected=dict(messages=108,tasks=54),files=[
                dict(path="notes/archive.md",action="restore",conflict=True,reason="已有更新")
            ])
            if case=="undo-wrong":data["turn_id"]=30002
            if case=="undo-switch":
                pending.append((r,data))
                return
            return r.fulfill(json=data)
        if path=="/api/turns/sessions/30":
            if "turn_ids" not in q:
                return r.fulfill(json=turns[-50:][::-1])
            ids=[int(v) for v in q["turn_ids"][0].split(",")]
            assert q["with_change_hint"]==["true"]
            metadata.append(ids)
            result=[t.copy() for t in turns if t["id"] in ids]
            if case=="unknown":result=result[1:]
            elif case=="foreign":result[0]["session_id"]=29
            elif case=="wrong":result[0]["user_message_id"]=300003
            elif case=="inherited":result[0]["inherited"]=True
            elif case=="unspecified":result[0].pop("inherited",None)
            elif case=="duplicate":result.append(dict(result[0]))
            elif case=="running":result[0]["status"]="running"
            elif case=="switch":
                pending.append((r,result))
                return
            elif case=="oldbackend":result=turns[-50:]
            return r.fulfill(json=result[::-1])
        if path=="/api/turns/sessions/30/messages/search":
            term=q["q"][0]
            reads.append(term)
            found=[m for m in history if term in (m["content"].get("text") or m["content"].get("output",""))]
            rows=[dict(id=m["id"],turn_id=m["turn_id"],snippet="") for m in reversed(found)]
            return r.fulfill(json=dict(items=rows,has_more=False,before_id=rows[-1]["id"] if rows else None))
        if path=="/api/turns/sessions/30/messages/page":
            rows=history[:]
            if remote:
                requested=int(q.get("around_id",["0"])[0])
                windows.append(requested)
                rows=history[:20] if first<=requested<first+20 else history[20:40] if first+20<=requested<first+40 else history[-20:]
                if requested==first+31:
                    rows=[dict(history[31],session_id=29)]
                if "after_id" in q:
                    cursor=int(q["after_id"][0])
                    following.append(cursor)
                    rows=[m for m in history if m["id"]>cursor][:20]
            return r.fulfill(json=dict(items=rows,context=[],boundary_turn_ids=[],revision=1,
                before_id=rows[0]["id"],after_id=rows[-1]["id"],has_before=rows[0]["id"]!=first,
                has_after=rows[-1]["id"]!=last))
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        file=(dist/unquote(path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return r.fulfill(path=file)
        return r.abort()
    page=browser.new_page(viewport={"width":width,"height":720},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    page.set_default_timeout(5500)
    try:
        page.goto("https://local.ui/index.html")
        if page.locator(".app-pane-left[inert]").count():
            page.get_by_role("button",name=re.compile("展开侧栏")).first.click()
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        editor=page.locator(".native-composer textarea")
        expect(page.locator(".ntr-flow")).to_contain_text("摘要 30 轮次 54 已保存。")
        assert not metadata
        editor.fill("保留草稿")
        editor.press("Control+f")
        field=page.locator(".ntr-search input")
        expect(field).to_be_focused()
        field.fill("整理清单 01")
        field.press("Enter")
        original=page.locator("[data-message-id='300001']")
        expect(original).to_be_visible()
        field.press("Escape")
        button=page.locator("[data-row-key='t:30001']").get_by_role("button",name="重新生成此回复")
        undo=page.locator("[data-row-key='t:30001']").get_by_role("button",name=re.compile("撤销该轮"))
        if not args.before:
            for _ in range(60):
                if metadata:break
                page.wait_for_timeout(20)
            assert metadata==[[30001,30002,30003,30004]],metadata
        if not args.before and case=="switch":
            page.locator(".desk-task .desk-open").filter(has_text="工作记录 29").first.click()
            expect(page.locator(".ntr-flow")).to_contain_text("摘要 29 轮次 50 已保存。")
            pending[0][0].fulfill(json=pending[0][1])
            editor.fill("保留草稿")
        if case.startswith("undo-"):
            expect(undo).to_be_enabled()
            undo.focus()
            undo.press("Enter")
            dialog=page.locator(".native-undo")
            for _ in range(60):
                if preview:break
                page.wait_for_timeout(20)
            assert preview==["/api/turns/30001/rollback_preview"],preview
            if case=="undo-cancel":
                expect(dialog).to_be_visible()
                expect(dialog).to_contain_text("将撤销 108 条消息，取消 54 项任务")
                expect(dialog).to_contain_text("检测到 1 个冲突文件")
                expect(dialog.get_by_role("button",name="保留冲突文件并回滚")).to_be_enabled()
                dialog.get_by_role("button",name="取消",exact=True).click()
            if case=="undo-switch":
                page.locator(".desk-task .desk-open").filter(has_text="工作记录 29").first.click()
                expect(page.locator(".ntr-flow")).to_contain_text("摘要 29 轮次 50 已保存。")
                pending[0][0].fulfill(json=pending[0][1])
                editor.fill("保留草稿")
            page.wait_for_timeout(330)
            expect(dialog).to_have_count(0)
            if case!="undo-switch":expect(original).to_be_in_viewport()
            assert not sent
        elif case=="valid" and not args.before:
            expect(button).to_be_enabled()
            expect(undo).to_be_enabled()
            button.evaluate("e=>{e.click();e.click()}")
            for _ in range(80):
                if held:break
                page.wait_for_timeout(20)
            assert sent==[dict(sid=30,text="整理清单 01",attachments=None)],sent
            held[0].fulfill(json=dict(id=30055,session_id=30,status="running",started_at=base["stamp"]))
            expect(page.locator("[data-message-id='300108']")).to_be_in_viewport()
        else:
            page.wait_for_timeout(360)
            expect(button).to_have_count(0)
            expect(undo).to_have_count(0)
            assert not sent
            if case!="switch":expect(original).to_be_in_viewport()
        assert not blocked and not errors
        expect(editor).to_have_value("保留草稿")
        assert len(metadata)==int(not args.before)
        row=dict(case=case,metadata=metadata,preview=preview,sent=sent,draft=True,errors=errors,blocked=blocked)
        print(row,flush=True)
        return row
    except Exception:
        print(case,errors,blocked,sent,windows,metadata)
        page.screenshot(path=out/f"context-{case}-failure.png")
        raise
    finally:page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--before",action="store_true")
    args=p.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    modes=["valid"] if args.before else ["valid","unknown","foreign","wrong","inherited","unspecified","duplicate","running","switch","oldbackend",
        "undo-cancel","undo-wrong","undo-switch"]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            rows=[run(browser,args.dist.resolve(),args.out,c) for c in modes]
            (args.out/"native-turn-context.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
        finally:browser.close()
