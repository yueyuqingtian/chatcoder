"""合成失败轮后队列暂停；查看／收起，不真正提交、清空或编辑。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
from playwright.sync_api import sync_playwright,expect
import runpy,re,json

HERE=Path(__file__).resolve().parent
G=runpy.run_path(str(HERE/"ordinary-gate.py"))
B=runpy.run_path(str(HERE.parent/"sessions.browser.py"))
TEXT="暂存待检查的章节："+("本周阅读笔记"*8)+"。"
DRAFT="这份草稿不要发送。"

def preview(browser,a):
    B["catalog"][30]=B["history"](30)
    latest=B["catalog"][30][0][-1]
    latest.update(status="running",completed_at=None)
    wires={};errors=[];checks={}
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            errors.append((r.request.method,u.path))
            return r.abort()
        if u.path.startswith("/api/"):return r.fulfill(json=B["fixture"](u.path))
        f=(a.dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(a.dist) and f.is_file() else r.abort()
    def connect(ws):
        if urlsplit(ws.url).path!="/ws/sessions/30":return
        def sync(message):
            if json.loads(message)["event"]=="sync.request":
                wires["room"]=ws
                ws.send(json.dumps(dict(seq=0,event="sync.response",payload={"current_seq":0})))
        ws.on_message(sync)
    p=browser.new_page(viewport=dict(width=1320,height=854),service_workers="block")
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),connect)
    p.on("pageerror",lambda e:errors.append(str(e)[:120]))
    p.set_default_timeout(8000)
    if a.dark:
        p.emulate_media(reduced_motion="reduce",color_scheme="dark")
        p.add_init_script("""localStorage.setItem('chatcoder.theme','dark');
          localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'en',globalFontSize:18}))""")
    try:
        p.goto("https://local.ui/index.html",timeout=60000)
        p.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        box=p.locator(".chat-panel textarea.composer-input").first
        tray=p.locator(".chat-panel .cc-queue").first
        row=tray.locator(".cc-queue-item")
        toggle=row.locator(".cc-queue-text")
        expect(p.locator(".chat-panel")).to_contain_text("摘要 30 轮次 50 已保存。")
        box.fill(TEXT)
        box.press("Enter")
        expect(row).to_have_count(1)
        box.fill(DRAFT)
        for _ in range(100):
            if wires:break
            p.wait_for_timeout(25)
        latest.update(status="failed",completed_at="2026-11-01T05:04:10Z")
        for seq,name in enumerate(("turn.updated","turn.failed","session.completed"),1):
            wires["room"].send(json.dumps(dict(seq=seq,event=name,payload={
                "turn_id":30050,"session_id":30,"status":"failed","replay":True,"subagent_pending":0})))
        expect(tray).to_contain_text("Queue paused" if a.dark else "排队已暂停")
        if a.terse:
            card=p.locator(".chat-panel .flow-error-card").first
            expect(card.locator(".err-title")).to_have_text("Task failed" if a.dark else "任务执行失败")
            expect(card.locator(".err-summary")).to_have_count(0)
            names=["Copy error","Retry","Close"] if a.dark else ["复制报错","重试","关闭"]
            for name in names:expect(card.get_by_role("button",name=name,exact=True)).to_be_visible()
            checks["concise"]=dict(names=names,summary=False)
        for w,h in ((1260,820),(640,660),(390,650),(320,530)):
            p.set_viewport_size(dict(width=w,height=h))
            p.wait_for_timeout(380)
            toggle.focus()
            for state in ("closed","open"):
                if state=="open":
                    p.keyboard.press("Enter")
                    expect(toggle).to_have_attribute("aria-expanded","true")
                p.wait_for_timeout(270)
                report=tray.evaluate("""e=>{
                    const notice=e.querySelector(".queue-review"), box=document.querySelector(".chat-panel textarea.composer-input");
                    const hit=n=>{
                      const r=n.getBoundingClientRect(), x=r.left+r.width/2,y=r.top+r.height/2;
                      return {x:r.x,y:r.y,w:r.width,h:r.height,hit:n.contains(document.elementFromPoint(x,y))};
                    };
                    const buttons=[...e.querySelectorAll("button:not(:disabled)")].map(hit);
                    return {prompt:hit(notice),editor:hit(box),buttons,body:e.scrollWidth-e.clientWidth,
                        outer:document.documentElement.scrollWidth-innerWidth,tail:hit(notice).y+hit(notice).h};
                }""")
                checks[state+"-"+str(w)]=report
                print(w,state,report["prompt"]["hit"],report["editor"]["hit"],
                    [b["hit"] for b in report["buttons"]],report["body"],flush=True)
                p.screenshot(path=str(a.out/(state+"-"+str(w)+".png")))
                if not a.before:
                    assert report["outer"]<=1 and report["body"]<=1,report
                    assert report["editor"]["hit"] and report["prompt"]["hit"], report
                    assert report["tail"]<=report["editor"]["y"] and len(report["buttons"])==4,report
                    assert all(t["hit"] for t in report["buttons"]),report
                assert box.input_value()==DRAFT
            if a.travel:
                toggle.press("End")
                p.wait_for_timeout(300)
                tail=toggle.evaluate("e=>e.scrollHeight-e.scrollTop-e.clientHeight")
                assert tail<=1,(w,tail)
                p.keyboard.press("Tab")
                expect(row.locator(".cc-queue-ops button").first).to_be_focused()
                p.keyboard.press("Shift+Tab")
                expect(toggle).to_be_focused()
                toggle.press("Home")
                p.wait_for_timeout(300)
                assert toggle.evaluate("e=>e.scrollTop<=1")
            p.keyboard.press("Escape")
            expect(toggle).to_have_attribute("aria-expanded","false")
            expect(toggle).to_be_focused()
        assert not errors,errors
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:
        p.close()
        (a.out/"queue.json").write_text(json.dumps(dict(checks=checks,errors=errors),ensure_ascii=False,indent=2),encoding="utf8")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--terse",action="store_true",help="默认失败不把同义文案写两次，静态操作名称随语言切换")
    cli.add_argument("--travel",action="store_true",help="展开后按 End 读至最后一行，Tab 到首操作，再返回")
    cli.add_argument("--dark",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist):cli.error("需独立目录与完整断言")
    a.out.mkdir(exist_ok=False,parents=True)
    stamp=G["manifest"](a.dist)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        preview(b,a)
        b.close()
    assert G["manifest"](a.dist)==stamp
    (a.out/"evidence.json").write_text(json.dumps(dict(build=stamp,source=G["digest"](Path(__file__)),before=a.before,
        shots={p.name:G["digest"](p) for p in a.out.glob("*.png")}),indent=2),encoding="utf8")
