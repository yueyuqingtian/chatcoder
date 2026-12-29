"""重试不是发送当前草稿。检查长失败说明、详情与键盘命中，不实际触发重试。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
from playwright.sync_api import sync_playwright,expect
import runpy,re,json

HERE=Path(__file__).resolve().parent
BASE=runpy.run_path(str(HERE.parent/"sessions.browser.py"))
BUILD=runpy.run_path(str(HERE/"ordinary-gate.py"))
DRAFT="另写的问题，不要发送。"
DETAIL="文件位置："+("sample-folder/"*17)+"临时文稿.md\n"+("\n".join("变更记录 %d" % i for i in range(32)))
REASON="本轮没有完成。"
NOTICE=REASON+"\n"+DETAIL

def inspect(page,args,w,state,box):
    page.set_viewport_size(dict(width=w,height=766 if w<620 else 844))
    page.wait_for_timeout(300)
    box.scroll_into_view_if_needed()
    page.wait_for_timeout(240)
    report=box.evaluate("""e=>{
        const q=sel=>e.querySelector(sel);
        const controls=Array.from(e.querySelectorAll("button")).map(b=>{
            const r=b.getBoundingClientRect();
            return {label:b.getAttribute("aria-label")||b.textContent,w:r.width,h:r.height,x:r.left,
                hit:b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};
        });
        const d=q(".err-detail");
        return {controls,detailWidth:d?.clientWidth,body:e.scrollWidth-e.clientWidth,
            outer:document.documentElement.scrollWidth-innerWidth,detail:d&&d.scrollWidth-d.clientWidth,
            motion:d&&getComputedStyle(d).animationName,focus:e.contains(document.activeElement)};
    }""")
    key=state+"-"+str(w)
    print(key,report["body"],report["detail"],[(b["label"],int(b["h"])) for b in report["controls"]],flush=True)
    page.screenshot(path=str(args.out/(key+".png")))
    if not args.legacy and not args.before:
        assert report["outer"]<=1 and report["body"]<=1 and (report["detail"] or 0)<=1,report
        assert report["focus"] and all(b["hit"] and min(b["w"],b["h"])>=24 for b in report["controls"]),report
        if args.dark and state=="open":assert report["motion"]=="none"
    return report

def exercise(browser,a):
    turns,messages=BASE["catalog"][30]=BASE["history"](30)
    turns[-2]["status"]="failed"
    messages[-4]["content"]={"text":"请检查本周文稿缺少的章节。"}
    messages[-2]["content"]={"text":"这段先别改。"}
    wires={};errors=[];rows={}
    def route(r):
        url=urlsplit(r.request.url)
        if url.hostname!="local.ui" or r.request.method!="GET":
            errors.append((r.request.method,url.path))
            return r.abort()
        if url.path.startswith("/api/"):
            return r.fulfill(json=BASE["fixture"](url.path))
        f=(a.dist/unquote(url.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(a.dist) and f.is_file() else r.abort()
    def socket(ws):
        if urlsplit(ws.url).path!="/ws/sessions/30":return
        def receive(msg):
            if json.loads(msg)["event"]=="sync.request":
                wires["chat"]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(receive)
    p=browser.new_page(viewport={"width":1260,"height":844},service_workers="block")
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),socket)
    p.on("pageerror",lambda e:errors.append(str(e)[:120]))
    p.set_default_timeout(8000)
    if a.dark:
        p.emulate_media(reduced_motion="reduce",color_scheme="dark")
        p.add_init_script("""localStorage.setItem('chatcoder.theme','dark');
            localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}));""")
    if a.en:
        prefs=json.dumps(dict(language="en",globalFontSize=18 if a.dark else 14))
        p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+")")
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if a.legacy else ""),timeout=60000)
        assert p.evaluate("!window.QA && !window.issueFrame")
        p.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        flow=p.locator(".chat-panel .message-flow").first
        expect(flow).to_contain_text("这段先别改。")
        editor=p.locator(".chat-panel textarea.composer-input").first
        editor.fill(DRAFT)
        for _ in range(100):
            if wires:break
            p.wait_for_timeout(25)
        payload=dict(session_id=30,turn_id=30049,replay=True,error=NOTICE)
        wires["chat"].send(json.dumps(dict(seq=1,event="turn.failed",payload=payload)))
        box=flow.locator(".turn-item-error").filter(has_text=REASON).first
        expect(box).to_be_visible()
        english=a.en and not a.legacy and not a.before
        expect(box.locator(".err-summary")).to_contain_text(REASON)
        toggle=box.get_by_role("button",name="Details" if english else "详情",exact=True)
        retry=box.get_by_role("button",name="Retry" if english else "重试",exact=True)
        if english:
            expect(box.get_by_role("button",name="Copy error",exact=True)).to_be_visible()
            expect(box.get_by_role("button",name="Close",exact=True)).to_be_visible()
        expect(retry).to_be_visible()
        flow.hover()
        p.mouse.wheel(0,-570)
        p.wait_for_timeout(230)
        for w in [1260,640,390,320]:
            toggle.focus()
            rows["shut-"+str(w)]=inspect(p,a,w,"shut",box)
            toggle.press("Enter")
            detail=box.locator(".err-detail")
            expect(detail).to_contain_text("变更记录 31")
            if english:expect(detail).to_have_attribute("aria-label","Error details")
            rows["open-"+str(w)]=inspect(p,a,w,"open",box)
            if not a.legacy:
                detail.focus()
                p.keyboard.press("End")
                expect(detail).to_be_focused()
                p.wait_for_timeout(300)
                assert detail.evaluate("e=>e.scrollHeight-e.clientHeight-e.scrollTop<2")
            toggle.press("Space")
            expect(toggle).to_have_attribute("aria-expanded","false")
            if a.legacy:
                # 旧壳使用非懒加载 .ui-collapse，节点留在 DOM，而不是 Vue 的关闭即卸载。
                assert detail.evaluate("e=>Boolean(e.closest('.ui-collapse[data-open=false] .ui-collapse-inner[inert]'))")
            else:expect(detail).to_have_count(0)
            expect(toggle).to_be_focused()
            assert editor.input_value()==DRAFT
        assert not errors,errors
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:
        (a.out/"status.json").write_text(json.dumps(dict(rows=rows,errors=errors),ensure_ascii=False,indent=2),encoding="utf8")
        p.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--before",action="store_true")
    parser.add_argument("--legacy",action="store_true")
    parser.add_argument("--en",action="store_true",help="静态按钮英文化，用户原文与详情保持原样")
    parser.add_argument("--dark",action="store_true")
    a=parser.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist):parser.error("使用独立目录和完整断言")
    a.out.mkdir(exist_ok=False,parents=True)
    initial=BUILD["manifest"](a.dist)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        exercise(b,a)
        b.close()
    assert BUILD["manifest"](a.dist)==initial
    (a.out/"evidence.json").write_text(json.dumps(dict(build=initial,source=BUILD["digest"](Path(__file__)),
        artifacts={p.name:BUILD["digest"](p) for p in a.out.glob("*") if p.is_file()}),indent=2),encoding="utf8")
