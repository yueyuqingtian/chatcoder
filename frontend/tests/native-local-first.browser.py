"""L1 Vue handshake / ownership fixture; bridge and HTTP/WS all synthetic, no model worker."""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import hashlib,json,re,runpy

F=runpy.run_path(str(Path(__file__).with_name("design")/"native-tools.browser.py"))
bridge=r"""
(()=>{
 const records={creates:[],sent:[],queried:[],snapshot:{state:'ungranted'},listeners:new Set(),mode:''};
 window.qaL1=records;
 records.change=(value)=>{records.snapshot=value;for(const fn of records.listeners)fn();};
 const receipt=(info,phase)=>{
   if(phase==='completed')return {...info,state:'accepted',stage:phase,committed:true,turnId:800};
   if(phase==='interrupted_after_dispatch')return {...info,state:'unknown',stage:phase};
   return {...info,state:'pending',stage:phase};
 };
 window.chatcoderAPI.getNativeCapabilities=async()=>({isolated:true,protocols:[],git:false,checkModels:false});
 window.chatcoderAPI.getLocalModelStatus=async()=>{
   const value={...records.snapshot};
   if(records.holdStatus){
     records.holdStatus=false;
     return new Promise(resolve=>{records.oldStatus=()=>resolve(value);});
   }
   return value;
 };
 window.chatcoderAPI.onLocalModelStatus=(fn)=>{records.listeners.add(fn);return ()=>records.listeners.delete(fn);};
 window.chatcoderAPI.sendLocalModelFirst=async(body)=>{
   records.sent.push(body);
   const {text,...identity}=body;
   records.last=identity;
   if(records.mode==='lost')throw new Error('fixture receipt lost');
   if(records.mode==='late-owner')return new Promise(resolve=>{records.oldSubmit=()=>resolve(receipt(identity,'completed'));});
   if(records.mode==='bad')return receipt({...identity,sessionId:99},'completed');
   if(records.mode==='revoke')return receipt(identity,'possibly_dispatched');
   return receipt(identity,'completed');
 };
 window.chatcoderAPI.getLocalModelReceipt=async(info)=>{
   records.queried.push(info);
   if(records.receipt==="completed")return receipt(info,"completed");
   if(records.receipt==="interrupted_after_dispatch")return receipt(info,"interrupted_after_dispatch");
   return {ok:false,code:'unknown'};
 };
})();
"""

def run(browser,dist,case):
    p=browser.new_page(viewport={"width":1420,"height":820},service_workers="block")
    p.set_default_timeout(8000)
    log=dict(case=case,creates=[],blocked=[],errors=[])
    headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
             "access-control-allow-methods":"GET,POST,OPTIONS"}
    message="只发送显式当前文本"
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.netloc=="local.ui" and req.method=="GET":
            f=(dist/u.path[1:]).resolve()
            if f.is_relative_to(dist) and f.is_file():return r.fulfill(path=f)
        if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/"):
            if req.method=="OPTIONS":return r.fulfill(status=204,headers=headers)
            if req.method=="POST" and u.path=="/api/sessions":
                log["creates"].append(req.post_data_json)
                return r.fulfill(status=500,json={"error":"unexpected creation"},headers=headers)
            if req.method=="GET":
                if u.path=="/api/sessions":
                    data=F["content"]("/sessions",{})
                    return r.fulfill(json=[dict(x,model_id=7,permission_mode="agent",approval_mode="ask") for x in data],headers=headers)
                if case!="historical" and u.path=="/api/turns/sessions/1/messages/page":
                    return r.fulfill(json=dict(items=[],context=[]),headers=headers)
                if case!="historical" and u.path=="/api/turns/sessions/1":
                    return r.fulfill(json=[],headers=headers)
                return r.fulfill(json=F["content"](u.path[4:],parse_qs(u.query)),headers=headers)
        log["blocked"].append([req.method,u.path])
        r.abort()
    def wire(ws):
        if re.fullmatch(r"ws://127\.0\.0\.1:19991/ws/(?:global|sessions/\d+)",ws.url):
            ws.on_message(lambda _:ws.send('{"event":"sync.response","seq":0,"payload":{"current_seq":0}}'))
        else:
            log["blocked"].append(["WS",urlsplit(ws.url).path])
            ws.close()
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),wire)
    p.add_init_script(F["MOCK"]+";"+bridge)
    p.on("pageerror",lambda e:log["errors"].append(str(e)[:150]))
    try:
        p.goto("http://local.ui/index.html",timeout=60000)
        box=p.locator(".native-composer textarea")
        info=p.locator("[data-local-model-state]")
        send=p.get_by_role("button",name="发送首条本机消息")
        expect(info).to_have_attribute("data-local-model-state","disabled")
        p.locator('[data-session-id="1"] .desk-open').click()
        expect(p.locator(".wb-shell")).to_have_attribute("data-route","chat")
        box.fill(message)
        expect(send).to_be_disabled()
        p.evaluate("c=>{qaL1.mode=c;qaL1.change({state:'ready',bindingGeneration:'2',modelId:7,projectId:1,sessionId:1})}",case)
        expect(info).to_have_attribute("data-local-model-state","ready")
        assert not log["creates"] and p.evaluate("qaL1.sent.length")==0
        if case=="stale-status":
            p.evaluate("qaL1.holdStatus=true")
            p.get_by_role("button",name="刷新授权").click()
            p.wait_for_function("!!qaL1.oldStatus")
            p.evaluate("qaL1.change({state:'revoking',bindingGeneration:'3'})")
            expect(info).to_have_attribute("data-local-model-state","revoking")
            p.evaluate("qaL1.oldStatus()")
            p.wait_for_timeout(240)
            expect(info).to_have_attribute("data-local-model-state","revoking")
            expect(send).to_be_disabled()
            expect(box).to_have_value(message)
            assert not log["creates"] and p.evaluate("qaL1.sent.length")==0
        elif case=="historical":
            expect(p.locator(".native-chat .ntr-flow")).to_contain_text("离线消息")
            box.fill("已有会话草稿")
            expect(send).to_be_disabled()
            box.press("Enter")
            expect(box).to_have_value("已有会话草稿")
            assert not log["creates"] and p.evaluate("qaL1.sent.length")==0
        else:
            expect(send).to_be_enabled()
            if case in ("create-revoked","edited"):p.evaluate("qaL1.holdStatus=true")
            send.evaluate("b=>{b.click();b.click();}")
            if case in ("create-revoked","edited"):
                p.wait_for_function("!!qaL1.oldStatus")
                if case=="edited":box.fill("用户稍后写入的新草稿")
                else:p.evaluate("qaL1.change({state:'revoking',bindingGeneration:'3'})")
                p.evaluate("qaL1.oldStatus()")
                p.wait_for_timeout(250)
                expect(box).to_have_value("用户稍后写入的新草稿" if case=="edited" else message)
                assert p.evaluate("qaL1.sent.length")==0
            elif case in ("lost","bad"):
                expect(info).to_contain_text("发送结果未确认")
                expect(box).to_have_value(message)
                expect(send).to_be_disabled()
                expect(p.locator(".wb-shell")).to_have_attribute("data-route","chat")
                if case=="lost":
                    p.evaluate("qaL1.receipt='completed'")
                    p.get_by_role("button",name="核对发送状态").click()
                    expect(info).to_contain_text("本机模型已完成")
                    expect(box).to_have_value("")
            elif case=="late-owner":
                p.wait_for_function("!!qaL1.oldSubmit")
                p.locator('[data-session-id="2"] .desk-open').click()
                expect(p.locator(".native-chat .ntr-flow")).to_contain_text("离线消息")
                box.fill("另一会话的独立草稿")
                p.evaluate("qaL1.oldSubmit()")
                p.wait_for_timeout(280)
                expect(box).to_have_value("另一会话的独立草稿")
                expect(info).not_to_contain_text("本机模型已完成")
                expect(send).to_be_disabled()
            elif case=="revoke":
                expect(info).to_contain_text("已受理")
                p.evaluate("()=>{qaL1.receipt='interrupted_after_dispatch';qaL1.change({state:'revoking',bindingGeneration:'3'})}")
                expect(info).to_contain_text("可能已经收到了文本")
                expect(send).to_be_disabled()
            else:
                expect(info).to_contain_text("本机模型已完成")
                expect(box).to_have_value("")
            assert not log["creates"]
            assert message not in json.dumps(log["creates"],ensure_ascii=False)
            send_count=p.evaluate("qaL1.sent.length")
            assert send_count==int(case not in ("create-revoked","edited"))
            if send_count:
                sent=p.evaluate("qaL1.sent[0]")
                assert set(sent)=={"requestId","bindingGeneration","projectId","sessionId","modelId","text"}
                assert re.fullmatch("[0-9a-f]{32}",sent["requestId"])
                assert sent["text"]==message and sent["sessionId"]==1 and sent["bindingGeneration"]=="2"
                assert p.evaluate("qaL1.queried.every(x=>x.requestId===qaL1.sent[0].requestId && !('text' in x))")
        assert not log["blocked"] and not log["errors"],log
        return {'case':case,'pass':True,'errors':[],'blocked':[]}
    finally:p.close()

if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    args=ap.parse_args()
    args.out.mkdir(parents=True)
    args.dist=args.dist.resolve(strict=True)
    assert __debug__ and not args.out.resolve().is_relative_to(args.dist)
    binding=F["bind"](args.dist)
    fixtures=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True,args=["--disable-background-networking"])
        try:
            for case in ("normal","historical","lost","bad","create-revoked","edited","revoke","stale-status","late-owner"):
                fixtures.append(run(browser,args.dist,case))
                print(case,"ok",flush=True)
        finally:
            browser.close()
            assert binding==F["bind"](args.dist)
            (args.out/"result.json").write_text(json.dumps(dict(passed=len(fixtures)==9,fixtures=fixtures,build=binding,
                driver=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()),ensure_ascii=False,indent=2)+"\n",encoding="utf8")

