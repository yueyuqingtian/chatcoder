"""静态生产入口：合成在途协作跨窗、读稿焦点与轮询暂不可用。没有任何真实写入。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy

from playwright.sync_api import sync_playwright

qa=runpy.run_path(str(Path(__file__).with_name("room-progress.browser.py")))
SETTLE=340
PROBE="""() => {
 const d=document.querySelector('.co-queue-reading'), t=document.querySelector('.co-queue');
 const trigger=t?.querySelector('.co-queue-peek[aria-expanded=true]'), a=document.activeElement;
 const textarea=document.querySelector('.co-composer textarea');
 const box=e=>e?.getBoundingClientRect(), rect=e=>{const r=box(e);return r&&[r.x,r.y,r.width,r.height].map(Math.round)};
 const hit=e=>{const r=box(e);return !!r&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));};
 const active=a===d?'reading':a?.matches('.co-queue-peek')?'trigger':a===textarea?'draft':a===document.body?'body':'other';
 return {view:[innerWidth,innerHeight],active,focus:hit(a),theme:document.documentElement.dataset.theme,
         draft: textarea?.value||"",trigger:rect(trigger),reading:rect(d),tray:rect(t),
         reached:hit(trigger),content:hit(d),top:box(trigger)?.top-box(t?.querySelector('.co-queue-caption'))?.bottom,
         bottom:box(t)?.bottom-box(d)?.bottom,selection:[textarea?.selectionStart,textarea?.selectionEnd],
         pageOverflow:document.documentElement.scrollWidth-innerWidth,
         readingOverflow:d?d.scrollWidth-d.clientWidth:null,order:trigger?.getAttribute('aria-label'),
         trayScroll:t?.scrollTop,readingScroll:d?.scrollTop,
         focusedPrompt:a?.matches('.co-queue-peek')?a.textContent.slice(0,24):null,
         banner:!!document.querySelector('.co-error-banner')};
}"""


def run(args):
    dist,out=args.dist.resolve(),args.out.resolve()
    assert (dist/"index.html").is_file()
    if not args.fixture:
        assert not (dist/"performance.html").is_file(),"普通构建应无压测入口"
    out.mkdir(parents=True,exist_ok=True)
    room=qa["record"]("queue")
    draft="核对书签；当前输入未发送。"
    for i,q in enumerate(room["queue"]):
        q["prompt"]=f"第 {i+1} 段。\n"+"翻阅已归档的阅读记录。\n"+"A"*1000+("目录里有连续未断行的标题。\n"*108)
    original=room["queue"][-1]["prompt"]
    initial_queue=list(room["queue"])
    other=None
    if args.drop:
        other=qa["fixture"]["sample_room"]()
        other.update(id=74,title="核对独立会话",running=False,queue=[],rounds=[],active=[])
    status={"code":0,"request":0,"transient":0,"methods":[]}
    snapshots,issues={},[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page,errors,calls=qa["fixture"]["open_room"](browser,dist,[room]+([other] if other else []),args.dark,640,660)
        editor=page.locator(".co-composer textarea").first
        preview=page.locator(".co-queue-reading")
        buttons=page.locator(".cc-queue-slot[data-state=open] .co-queue-peek")

        def poll(route):
            status["methods"].append(route.request.method)
            status["request"]+=1
            if route.request.method!="GET":
                return route.abort()
            if status["code"]:
                status["transient"]+=1
                return route.fulfill(status=status["code"],json={"detail":"合成：协作室读取暂不可用"})
            return route.fallback()

        page.route(re.compile(r"^http://local\.ui/api/collaboration/rooms/73/?(\?|$)"),poll)

        def measure(name,expect_focus=None,static_text=None):
            # 仅检查滚动结束的真实界面，不重定位焦点或滚动，保留自然丢焦作为失败证据。
            page.wait_for_timeout(SETTLE)
            state=snapshots[name]=page.evaluate(PROBE)
            if state["draft"]!=draft or state["pageOverflow"]>1:issues.append([name,"草稿或窗口溢出"])
            if state["theme"]!=("dark" if args.dark else "light"):issues.append([name,"明暗不一致"])
            if expect_focus and (state["active"]!=expect_focus or not state["focus"]):
                issues.append([name,"键焦点丢失或被遮"])
            if static_text is not None:
                if not preview.count() or preview.text_content()!=static_text:
                    issues.append([name,"阅读项丢失或更换"])
                if state["readingOverflow"] is None or state["readingOverflow"]>1:
                    issues.append([name,"长文横溢"])
                if not state["content"]:issues.append([name,"长文区域不可命中"])
                if state["top"] is None or state["bottom"] is None or min(state["top"],state["bottom"]) < -1:
                    issues.append([name,"读稿或其按钮被托盘裁切"])
            page.screenshot(path=str(out/(name+".png")))
            (out/"room-trajectory.json").write_text(json.dumps(dict(snapshots=snapshots,poll=status,issues=issues,
                errors=errors,writes=[x["method"] for x in calls if x["method"]!="GET"]),ensure_ascii=False,indent=2),
                encoding="utf8")
            print(name,state["active"],state["view"],state["reached"],state["content"],state["top"],state["bottom"],
                  state["readingScroll"],state["order"],status["transient"],flush=True)
            return state

        editor.fill(draft)
        editor.evaluate("e=>e.setSelectionRange(2,7)")
        measure("draft","draft")
        target=buttons.last
        target.wait_for()
        target.focus()
        page.keyboard.press("Enter")
        preview.wait_for()
        page.keyboard.press("Tab")
        measure("read-640","reading",original)
        page.keyboard.press("End")
        state=measure("read-end","reading",original)
        if not state["readingScroll"]:issues.append(["read-end","长文末尾不可达"])
        if not args.no_outage:
            # 只暂时截断内存轮询读取，缓存、写入和服务程序均不修改。
            status["code"]=503
            for _ in range(100):
                if status["transient"]>=1:break
                page.wait_for_timeout(100)
            assert status["transient"]>=1,"没有经过故障路由"
            banner=page.locator(".co-error-banner")
            banner.wait_for()
            measure("poll-503","reading",original)
            status["code"]=0
            banner.wait_for(state="hidden",timeout=12000)
            measure("poll-recovered","reading",original)
        for w,h in ((718,760),(960,640),(1440,900),(640,660),(640,550)):
            page.set_viewport_size(dict(width=w,height=h))
            measure(f"resize-{w}-{h}","reading",original)
        room["queue"]=list(reversed(room["queue"]))
        page.wait_for_function("""piece=>document.querySelector('.co-queue-peek')?.textContent.startsWith(piece)""",
                               arg=original[:13],timeout=12000)
        order=measure("reordered","reading",original)["order"]
        if not order or "第 1 条" not in order:issues.append(["reordered","实序号不一致"])
        page.keyboard.press("Escape")
        preview.wait_for(state="hidden")
        measure("collapsed","trigger")
        if not buttons.first.evaluate("e=>e===document.activeElement"):
            issues.append(["collapsed","未返回同一待发项"])
        editor.focus()
        select=measure("draft-return","draft")["selection"]
        if select!=[2,7]:issues.append(["draft-return","编辑器原来选区丢失"])
        buttons.first.focus()
        page.keyboard.press("Enter")
        preview.wait_for()
        editor.focus()
        page.set_viewport_size(dict(width=960,height=640))
        state=measure("resize-while-drafting","draft")
        if state["selection"]!=[2,7]:issues.append(["resize-while-drafting","非读稿焦点被抢"])
        if args.drop:
            first=buttons.first
            first.focus()
            assert first.get_attribute("aria-expanded")=="true"
            page.keyboard.press("Tab")
            measure("drop-start","reading",original)
            room["queue"].pop(0)
            preview.wait_for(state="hidden",timeout=12000)
            page.wait_for_timeout(300)
            after=measure("drop-one","trigger")
            if not after["focusedPrompt"] or not after["focusedPrompt"].startswith(room["queue"][0]["prompt"][:13]):
                issues.append(["drop-one","当前待发项自然移出后未到下一条"])
            room["queue"]=room["queue"][:1]
            page.wait_for_function("()=>document.querySelectorAll('.co-queue-peek').length===1")
            buttons.first.focus()  # 失败基线也继续检查最后一项。
            page.keyboard.press("Enter")
            preview.wait_for()
            page.keyboard.press("Tab")
            measure("drop-last-start","reading",room["queue"][0]["prompt"])
            room["queue"].clear()
            preview.wait_for(state="hidden",timeout=12000)
            measure("drop-last","draft")
            for operation in ("tab","pointer-ime"):
                room["queue"]=initial_queue[:1]
                item=buttons.first
                item.wait_for()
                item.focus()
                page.keyboard.press("Enter")
                preview.wait_for()
                page.keyboard.press("Tab")
                assert preview.evaluate("e=>e===document.activeElement")
                if operation=="tab":
                    for _ in range(35):
                        page.keyboard.press("Tab")
                        if page.evaluate("!!document.activeElement.closest('.co-composer')"):break
                    assert page.evaluate("!!document.activeElement.closest('.co-composer')"),"Tab 未离开待发区"
                    before=page.locator(":focus").element_handle()
                else:
                    editor.click()
                    editor.evaluate("""e=>{e.setSelectionRange(2,7);e.dispatchEvent(new CompositionEvent(
                        'compositionstart',{bubbles:true,data:'模'}));}""")
                    before=editor.element_handle()
                room["queue"].clear()
                preview.wait_for(state="hidden",timeout=12000)
                measure("drop-"+operation)
                if not before.evaluate("e=>e===document.activeElement"):
                    issues.append(["drop-"+operation,"活跃控件被抢焦"])
                if operation=="pointer-ime":
                    editor.evaluate("e=>e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:''}))")
                    state=snapshots["drop-pointer-ime"]
                    if state["selection"]!=[2,7]:issues.append(["drop-pointer-ime","合成组合输入时选区丢失"])
            room["queue"]=initial_queue[:1]
            item=buttons.first
            item.wait_for()
            item.focus()
            page.keyboard.press("Enter")
            preview.wait_for()
            page.keyboard.press("Tab")
            room["queue"].clear()
            other_entry=page.locator(".sb-session").filter(has_text=other["title"]).first
            other_entry.click()
            page.locator(".co-head").get_by_text(other["title"],exact=True).wait_for()
            fresh=page.locator(".co-composer textarea").first
            fresh.fill("本会话独立草稿")
            page.wait_for_timeout(620)
            assert fresh.input_value()=="本会话独立草稿" and fresh.evaluate("e=>e===document.activeElement")
            assert not preview.count()
            snapshots["switch-room"]=page.evaluate(PROBE)
            page.screenshot(path=str(out/"switch-room.png"))
        assert not errors and not any(x["method"]!="GET" for x in calls) and set(status["methods"])=={"GET"},(errors,status)
        page.close()
        browser.close()
    (out/"room-trajectory.json").write_text(json.dumps(dict(snapshots=snapshots,poll=status,issues=issues,
        errors=errors,writes=[]),ensure_ascii=False,indent=2),encoding="utf8")
    print("result",len(snapshots),issues)
    if args.strict:
        assert not issues,issues


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--dark",action="store_true")
    p.add_argument("--strict",action="store_true")
    p.add_argument("--fixture",action="store_true")
    p.add_argument("--no-outage",action="store_true")
    p.add_argument("--drop",action="store_true")
    run(p.parse_args())
