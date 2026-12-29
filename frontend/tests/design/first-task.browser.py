"""plan-20261216-letterpress：首张工作笺到第一轮提交。只有离线页面，模型和消息均为造数。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy

from playwright.sync_api import sync_playwright

fixture=runpy.run_path(str(Path(__file__).resolve().parents[1]/"sessions.browser.py"))
api=fixture["fixture"]
model={"id":7,"name":"Local Demo","provider":"demo","provider_id":5,"provider_name":"离线演示",
       "api_format":"openai","context_window":64000,"is_multimodal":False,"is_active":True,
       "source_type":"custom","provider_active":True,"reasoning_efforts":[],"base_url":None,"has_api_key":False}
provider={"id":5,"name":"离线演示","model_count":1,"api_format":"openai","base_url":None,
          "is_active":True,"created_at":None,"has_api_key":False}


def composing(page,field,reply,created,sent,out,key):
    """Chromium 组合区和候选提交，不是 Windows 原生拼音候选窗。"""
    cdp=page.context.new_cdp_session(page)
    prefix="补充文档："
    tail="与断点适配。"
    field.fill(prefix+tail)
    field.evaluate("""(e,at)=>{
        e.setSelectionRange(at,at)
        window.qaIme={field:e,trace:[]}
        for(const event of ['compositionstart','compositionupdate','compositionend','keydown','keyup']){
            e.addEventListener(event,k=>qaIme.trace.push({event,key:k.key,data:k.data,code:k.keyCode,ime:k.isComposing}))
        }
    }""",len(prefix))
    snap="""e=>({same:qaIme.field===e,active:document.activeElement===e,start:e.selectionStart,end:e.selectionEnd,
       value:e.value})"""
    cdp.send("Input.imeSetComposition",{"text":"pinyin","selectionStart":3,"selectionEnd":5})
    expected=field.evaluate(snap)
    assert expected["active"] and expected["value"]==prefix+"pinyin"+tail,expected
    assert expected["start"]==len(prefix)+3 and expected["end"]==len(prefix)+5
    for w,h in [(718,760),(1140,780),(640,660)]:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(205)
        assert field.evaluate(snap)==expected,(w,field.evaluate(snap),expected)
        if w==718:
            reply()
            page.wait_for_timeout(170)
            assert field.evaluate(snap)==expected
        assert page.get_by_role("button",name="移除附件 notes.txt").count()==1
    page.screenshot(path=str(out/(key+"-composition.png")))
    # 候选确认不发送：浏览器 isComposing + 229 守卫。候选文本由 CDP 模拟，非操作系统原生选词。
    enter={"code":"Enter","key":"Enter","windowsVirtualKeyCode":229,"nativeVirtualKeyCode":229}
    cdp.send("Input.dispatchKeyEvent",dict(enter,type="rawKeyDown"))
    cdp.send("Input.insertText",{"text":"拼音"})
    cdp.send("Input.dispatchKeyEvent",dict(enter,type="keyUp"))
    page.wait_for_timeout(390)
    events=page.evaluate("qaIme.trace")
    print("合成事件",events,flush=True)
    assert any(e["event"]=="compositionstart" for e in events)
    assert any(e["event"]=="compositionend" and e.get("data")=="拼音" for e in events)
    assert any(e["event"]=="keydown" and e.get("key")=="Enter" and (e.get("ime") or e.get("code")==229) for e in events)
    assert len(created)==len(sent)==1,(created,sent)
    ready=field.evaluate(snap)
    target=prefix+"拼音"+tail
    assert ready["value"]==target and ready["active"] and ready["same"],ready
    assert ready["start"]==ready["end"]==len(prefix)+2
    page.wait_for_function("""s=>{
        const d=JSON.parse(localStorage.getItem('chatcoder.composer-drafts')||'{}').home
        return d?.text===s&&d?.attachments?.length===1
    }""",arg=target)
    field.press("Enter")
    page.locator(".chat-panel .message-flow-outer").first.wait_for()
    page.wait_for_timeout(620)
    assert len(created)==len(sent)==2,(created,sent)
    assert sent[1]["session_id"]==2 and sent[1]["content"]==target and sent[1]["model_id"]==7
    assert len(sent[1]["attachments"])==1 and sent[1]["attachments"][0]["filename"]=="notes.txt"
    return {"synthetic":"Chromium CDP","nativeIme":False,"events":events,"viewports":[640,718,1140,640],
            "selectionStable":True,"userSends":2,"candidateSends":0,"attachment":True}


def exercise(browser,dist,out,w,h,fail,legacy,race,quick,creating,ime):
    key=("failed" if fail else "ok")+"-"+str(w)
    page=browser.new_page(viewport={"width":w,"height":h},service_workers="block",
                          reduced_motion="reduce" if fail else "no-preference")
    errors,created,sent,unknown=[],[],[],[]
    deferred=[]
    def deliver(req):
        if fail and len(sent)==1:
            return req.fulfill(json={"detail":"本机合成未提交"},status=422)
        return req.fulfill(json={"id":len(sent),"session_id":sent[-1]["session_id"],"status":"running","started_at":fixture["stamp"]})
    def route(req):
        u=urlsplit(req.request.url)
        method=req.request.method
        if u.hostname!="local.ui":
            errors.append("拒绝："+u.path)
            return req.abort()
        path=u.path
        if path.startswith("/api/"):
            if path=="/api/upload":
                return req.fulfill(json=dict(file_id="draft",filename="notes.txt",path="draft/notes.txt",
                    url="/api/uploads/draft/notes.txt",size=13,mime_type="text/plain",type="text"))
            if path=="/api/models":
                return req.fulfill(json=[model])
            if path=="/api/providers":
                return req.fulfill(json=[provider])
            if path=="/api/sessions":
                if method=="POST":
                    row=dict(fixture["sessions"][len(created)],**req.request.post_data_json)
                    created.append(row)
                    if creating and len(created)==1:
                        deferred.append(req)
                        return
                    return req.fulfill(json=row)
                return req.fulfill(json=created)
            if path in ("/api/sessions/1","/api/sessions/2"):
                return req.fulfill(json=created[int(path[-1])-1])
            if path=="/api/turns" and method=="POST":
                sent.append(req.request.post_data_json)
                if (race or ime) and len(sent)==1:
                    deferred.append(req)
                    return
                return deliver(req)
            if path.startswith(("/api/turns/sessions/1","/api/turns/sessions/2")):
                if path.endswith("/messages/page"):
                    return req.fulfill(json={"items":[],"context":[],"has_before":False,"has_after":False,
                        "before_id":None,"after_id":None,"revision":1,"boundary_turn_ids":[]})
                if path.endswith("/outline"):
                    return req.fulfill(json={"items":[],"revision":1})
                if path.endswith(("/1","/2","/messages")):
                    return req.fulfill(json=[])
            if method!="GET":
                unknown.append(method+" "+path)
                return req.abort()
            return req.fulfill(json=api(path))
        item=(dist/unquote(path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.set_default_timeout(8000)
    page.goto("http://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    home=page.locator(".es-home")
    field=home.locator(".es-composer textarea").first
    if legacy:
        field.focus()
    else:
        step=home.locator(".wb-steps button[aria-current='step']")
        step.get_by_text("描述任务",exact=True).wait_for()
        step.focus()
        page.keyboard.press("Enter")
    page.wait_for_function("document.activeElement.matches('.es-composer textarea')")
    text="检查最近的变更，只列出影响用户的三条。"
    page.keyboard.insert_text(text)
    if not quick:
        page.wait_for_function("""text=>JSON.parse(localStorage.getItem("chatcoder.composer-drafts")||
            "{}").home?.text===text""",arg=text)
    include_file = (w==640 or race) and not quick
    if include_file:
        home.locator('.es-composer input[type="file"]').first.set_input_files(dict(
            name="notes.txt",mimeType="text/plain",buffer=b"example notes"))
        page.get_by_role("button",name="移除附件 notes.txt").wait_for()
        page.wait_for_function("""()=>JSON.parse(localStorage.getItem('chatcoder.composer-drafts')||
            '{}').home?.attachments?.length===1""")
    if not quick:
        page.screenshot(path=str(out/(key+"-home.png")))
    field.press("Enter")
    if creating:
        page.keyboard.press("Enter")
        page.wait_for_timeout(230)
        assert len(created)==len(deferred)==1 and not sent
        later="创建等待中的新草稿。"
        field.fill(later)
        if fail:
            page.get_by_role("button",name="移除附件 notes.txt").click()
            field.fill(text)
            later=text
        page.wait_for_function("""s=>{
            const d=JSON.parse(localStorage.getItem('chatcoder.composer-drafts')||'{}').home
            return d?.text===s[0]&&d?.attachments?.length===s[1]
        }""",arg=[later,0 if fail else 1])
        deferred[0].fulfill(json=created[0])
        page.locator(".chat-panel .message-flow-outer").first.wait_for()
        page.wait_for_timeout(660)
        assert len(created)==len(sent)==1 and sent[0]["content"]==text and len(sent[0]["attachments"])==1
        page.keyboard.press("Control+n")
        field.wait_for()
        assert field.input_value()==later,(field.input_value(),later)
        assert page.get_by_role("button",name="移除附件 notes.txt").count()==int(not fail)
        assert not unknown and not errors
        page.screenshot(path=str(out/(key+"-retained.png")))
        print("延迟创建",key,"保留后续输入和附件状态",flush=True)
        page.close()
        return {"viewport":[w,h],"failedDelivery":fail,"delayedCreate":True,"laterDraftRetained":True}
    if race or ime:
        page.keyboard.press("Enter")
        page.locator(".chat-panel .message-flow-outer").first.wait_for()
        page.wait_for_timeout(250)
        assert len(deferred)==1,(created,sent,unknown)
        page.keyboard.press("Control+n")
        field.wait_for()
        if ime:
            result=composing(page,field,lambda:deliver(deferred[0]),created,sent,out,key)
            assert not errors and not unknown,(errors,unknown)
            page.close()
            return result
        replacement="稍后填写的第二份工作草稿，不应被第一份提交的结果清空。"
        field.fill(replacement)
        page.wait_for_function("""s=>JSON.parse(localStorage.getItem('chatcoder.composer-drafts')||
            '{}').home?.text===s""",arg=replacement)
        if fail:
            # 两份内容可以完全相同，不能拿文本替代草稿身份。
            replacement=text
            field.fill(text)
            page.wait_for_function("""s=>JSON.parse(localStorage.getItem('chatcoder.composer-drafts')||
                '{}').home?.text===s""",arg=replacement)
        deliver(deferred[0])
        page.wait_for_timeout(750)
        assert field.input_value()==replacement
        persisted=page.evaluate("JSON.parse(localStorage.getItem('chatcoder.composer-drafts')||'{}').home")
        assert persisted and persisted["text"]==replacement and len(persisted["attachments"])==1,(key,persisted)
        assert not page.locator(".print-resume-draft:visible,.toast-error:visible").count()
        assert field.evaluate("e=>e.value===JSON.parse(localStorage.getItem('chatcoder.composer-drafts')).home.text")
        assert len(sent)==len(created)==1 and not errors and not unknown,(key,errors,unknown)
        page.screenshot(path=str(out/(key+"-retained.png")))
        print("迟到回包",key,"一次提交，保留新输入",flush=True)
        page.close()
        return {"viewport":[w,h],"failedDelivery":fail,"laterDraftRetained":True}
    try:
        page.locator(".chat-panel .message-flow-outer").first.wait_for()
        page.wait_for_timeout(520)
        assert not errors and not unknown,(errors,unknown)
        assert len(created)==len(sent)==1,(len(created),len(sent))
        assert created[0]["project_id"]==1 and created[0]["model_id"]==7
        assert sent[0]["content"]==text and sent[0]["session_id"]==1 and sent[0]["model_id"]==7
        if include_file:
            assert len(sent[0]["attachments"])==1 and sent[0]["attachments"][0]["filename"]=="notes.txt"
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    finally:
        page.screenshot(path=str(out/(key+"-session.png")))
        print(key,len(created),len(sent),errors,unknown,flush=True)
    if fail:
        error=page.locator(".print-resume-draft")
        error.get_by_text("首条消息未发送",exact=True).wait_for()
        assert not page.locator(".toast-error:visible").count()
        back=error.get_by_role("button",name="返回草稿",exact=True)
        back.focus()
        assert back.evaluate("""b=>{const r=b.getBoundingClientRect();
          return b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}""")
        page.keyboard.press("Enter")
    else:
        page.keyboard.press("Control+n")
    field.wait_for()
    assert field.input_value()==(text if fail else "")
    if include_file:
        assert page.get_by_role("button",name="移除附件 notes.txt").count()==int(fail)
    assert len(sent)==len(created)==1
    if not fail and not legacy:
        home.locator(".wb-actions").wait_for()
        assert home.locator(".wb-steps").count()==0
    page.screenshot(path=str(out/(key+"-return.png")))
    page.close()
    return {"viewport":[w,h],"failedDelivery":fail,"created":len(created),"sent":len(sent),
            "restored":fail,"errors":errors,"unexpected":unknown}


def run(dist,out,legacy,race,quick,creating,ime):
    assert (dist/"index.html").is_file()
    out.mkdir(exist_ok=True,parents=True)
    results=[]
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for width,height in ([(640,660)] if race or quick or creating or ime else [(1380,900),(718,760),(640,660)]):
            for fail in (False,True):
                results.append(exercise(b,dist,out,width,height,fail,legacy,race,quick,creating,ime))
        b.close()
    (out/"first-task.json").write_text(json.dumps(results,indent=2),encoding="utf8")


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--legacy",action="store_true")
    parser.add_argument("--race",action="store_true")
    parser.add_argument("--quick",action="store_true")
    parser.add_argument("--creating",action="store_true")
    parser.add_argument("--ime",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.legacy,args.race,args.quick,args.creating,args.ime)
