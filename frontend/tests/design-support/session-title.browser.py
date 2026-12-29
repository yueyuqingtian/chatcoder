"""正常聊天标题与菜单：合成 GET，无外网、文件夹、插件执行或任何写入。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json
import re
import runpy

from playwright.sync_api import sync_playwright

session=runpy.run_path(str(Path(__file__).resolve().parents[1]/"sessions.browser.py"))
TITLE="继续整理图书馆借阅摘要及重新回到上次阅读的位置，保留完整的会话名"
fixture=session["fixture"]
audit="""()=>{
 const a=document.activeElement,t=document.querySelector('.titlebar-workspace-title');
 const more=document.querySelector('.titlebar-more-btn'),m=document.querySelector('.titlebar-pop');
 const bar=document.querySelector('.titlebar');
 const rp=document.querySelector('.app-pane-right:not(.collapsed)'),chat=document.querySelector('.chat-panel');
 const r=e=>e?.getBoundingClientRect(), rect=e=>{const b=r(e);return b&&[b.x,b.y,b.width,b.height].map(Math.round)};
 const hit=e=>{const b=r(e);return !!b&&e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));};
 function boxTree(bar) {
  return [bar,...bar.querySelectorAll(':scope > div,.titlebar-workspace > :is(button,span,div)')].map(n=>{
   const s=getComputedStyle(n);
   return {cls:n.className,box:rect(n),display:s.display,flex:s.flex,min:s.minWidth,max:s.maxWidth,
     gap:s.gap,padding:s.paddingInline,cont:s.containerName,overflow:s.overflow};
  });
 }
 const sampleText=t?.firstChild;
 const titleInk=sampleText&&sampleText.nodeType===3?(()=>{
   const text=sampleText.data,b=r(t),range=document.createRange(),s=getComputedStyle(t);
   const clip=b.right-(t.scrollWidth>t.clientWidth?Math.ceil(parseFloat(s.fontSize)*.85):0);
   let n=0;
   for (let i=0;i<Math.min(text.length,120);i++) {
     range.setStart(sampleText,i);range.setEnd(sampleText,i+1);
     if(range.getBoundingClientRect().right>clip+1) break;
     n++;
   }
   return n;
 })():null;
 const context=m?.querySelector('.wb-bar-context strong');
 const items=m?[...m.querySelectorAll(':is(button,[role=menuitem],.context-menu-item)')].map(n=>({
   text:n.textContent.trim(),tag:n.localName,role:n.getAttribute('role'),tab:n.tabIndex,inViewport:hit(n)})):[];
 return {width:innerWidth,height:innerHeight,theme:document.documentElement.dataset.theme,
   title:rect(t),titleText:t?.textContent,titleStyle:t&&getComputedStyle(t).textOverflow,
   titleFont:t&&getComputedStyle(t).fontSize,titleInk,
   bar:boxTree(bar),more:rect(more),moreHit:hit(more),
   centerInert:!!document.querySelector('.app-center')?.hasAttribute('inert'),
   moreEnabled:!more?.disabled,menu:rect(m),items,
   context:context&&{text:context.textContent,box:rect(context),width:context.clientWidth,
      scrollWidth:context.scrollWidth,scrollHeight:context.scrollHeight,hit:hit(context)},
   chat:rect(chat),side:rect(rp),sideFull:rp?.classList.contains('fullscreen')||false,
   focus:a?.getAttribute('aria-label')||a?.textContent?.trim().slice(0,35),focusHit:hit(a),
   focusVisible:a?.matches(':focus-visible'),focusClass:a?.getAttribute('class'),
   moreFocus:more===a,docOverflow:document.documentElement.scrollWidth-innerWidth};
}"""


def run(args):
    out,dist=args.out.resolve(),args.dist.resolve()
    out.mkdir(parents=True,exist_ok=True)
    assert (dist/"index.html").is_file()
    rows,blocked,issues={},[],[]
    page_errors=[]

    def route(req):
        u=urlsplit(req.request.url)
        method=req.request.method
        if method!="GET" or u.hostname!="local.ui":
            blocked.append((method,u.path))
            return req.abort()
        if u.path.startswith("/api/"):
            value=fixture(u.path)
            if u.path=="/api/sessions":
                value=[dict(value[0],title=TITLE)]
            elif u.path=="/api/sessions/1":
                value=dict(value,title=TITLE)
            return req.fulfill(json=value)
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as p:
        b=p.chromium.launch(headless=True)
        page=b.new_page(viewport=dict(width=1440,height=900),color_scheme="dark" if args.dark else "light",
                        reduced_motion="reduce", service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda _:None)
        page.on("pageerror",lambda e:page_errors.append(str(e)[:160]))
        page.set_default_timeout(4500)
        page.goto("http://local.ui/index.html",timeout=90000)
        page.locator(".sb-session-title").first.click()
        page.locator(".chat-panel .message-flow").first.wait_for()

        more=page.locator(".titlebar-more-btn")
        menu=page.locator(".titlebar-pop")
        editor=page.locator(".titlebar-rename")
        toggle=page.locator(".wc-slot-panel button").first

        def shot(key):
            page.wait_for_timeout(230)
            x=rows[key]=page.evaluate(audit)
            page.screenshot(path=str(out/(key+".png")))
            (out/"title.json").write_text(json.dumps(dict(rows=rows,issues=issues,blocked=blocked,
                                                           errors=page_errors),ensure_ascii=False,indent=2),
                                           encoding="utf8")
            print(key,x["title"],x["more"],x["moreHit"],x["focus"],x["moreFocus"],x["sideFull"],flush=True)
            if x["docOverflow"]>1:issues.append([key,"根横向溢出"])
            return x

        def keyboard_item(key,label):
            for e in ["ArrowDown"]*12+["Tab"]*8:
                if page.evaluate("tag=>document.activeElement.closest('.titlebar-pop')!==null && document.activeElement.innerText.trim()===tag",
                                 label):
                    page.keyboard.press("Enter")
                    return
                page.keyboard.press(e)
            issues.append([key,"菜单动作不能由方向键或 Tab 到达"])
            if args.baseline:
                if more.get_attribute("aria-expanded")!="true":
                    open_menu()
                target=menu.locator(".context-menu-item, [role=menuitem]").filter(has_text=label).first
                target.click()
                return
            raise AssertionError((key,label,"missing keyboard action"))

        def open_menu():
            more.focus()
            page.keyboard.press("Enter")
            menu.wait_for()

        def inspect(key):
            x=shot(key+"-layout")
            if x["sideFull"]:
                if x["moreHit"] or not x["centerInert"]:
                    issues.append([key,"全屏右栏仍允许命中背景"])
                return
            if x["titleText"]!=TITLE or not x["moreHit"] or x["titleInk"] is not None and x["titleInk"]<2:
                issues.append([key,"标题严重裁切或会话菜单不可命中"])
            if not x["moreHit"] and args.baseline:
                return
            # 从固定前置控件起 Tab；仅 blur 仍沿用浏览器上一次顺序起点。
            origin=page.get_by_role("button",name="切换工作模式",exact=True).first
            if origin.is_visible():
                origin.focus()
            else:
                page.locator(".tb-wt-btn").first.focus()
            for ix in range(55):
                page.keyboard.press("Tab")
                if more.evaluate("e=>e===document.activeElement"):
                    break
            else:
                issues.append([key,"会话操作按钮不在当前窗口真实 Tab 路径上"])
            cap=shot(key+"-tab")
            cap["tabSteps"]=ix+1
            open_menu()
            info=shot(key+"-open")
            context=info["context"]
            if not args.baseline and (not context or context["text"]!=TITLE or context["scrollWidth"]>context["width"]+1 or not context["hit"]):
                issues.append([key,"完整长标题在浮层里仍不可读"])
            if not args.baseline:
                in_menu=page.evaluate("document.activeElement.matches('.titlebar-pop button[role=menuitem]')")
                if not in_menu:
                    issues.append([key,"Enter 开浮层未把焦点移入首项"])
                    page.keyboard.press("ArrowDown")
                page.keyboard.press("Home")
                start=page.evaluate("document.activeElement.innerText.trim()")
                page.keyboard.press("End")
                end=page.evaluate("document.activeElement.innerText.trim()")
                info["homeEnd"]=[in_menu,start[:72],end[:72]]
                if start!=info["items"][0]["text"] or end!="删除":
                    issues.append([key,"菜单首尾导航不准确"])
            page.keyboard.press("Escape")
            menu.wait_for(state="hidden")
            back=shot(key+"-dismiss")
            if not back["moreFocus"] or not back["focusHit"]:issues.append([key,"关闭菜单后未回可见触发器"])
            open_menu()
            keyboard_item(key+"-rename","重命名")
            editor.wait_for()
            editor.fill("仅用于取消，不保存这个标题")
            editor.press("Escape")
            editor.wait_for(state="hidden")
            state=shot(key+"-rename-cancel")
            if state["titleText"]!=TITLE or not state["moreFocus"] or not state["focusHit"]:
                issues.append([key,"取消重命名未保留标题或焦点"])
            open_menu()
            keyboard_item(key+"-delete","删除")
            dialog=page.get_by_role("dialog",name="删除会话")
            dialog.wait_for()
            shot(key+"-delete-review")
            if key=="640" and not args.baseline:
                cancel=dialog.get_by_role("button",name="取消",exact=True)
                for _ in range(10):
                    if cancel.evaluate("e=>e===document.activeElement"):break
                    page.keyboard.press("Tab")
                assert cancel.evaluate("e=>e===document.activeElement"),"取消按钮键盘不可达"
                page.keyboard.press("Enter")  # 仅作用于已核实的“取消”，永不确认删除。
            else:
                page.keyboard.press("Escape")
            dialog.wait_for(state="hidden")
            state=shot(key+"-delete-cancel")
            if state["titleText"]!=TITLE or not state["moreFocus"] or not state["focusHit"]:
                issues.append([key,"取消删除未保留会话或焦点"])

        if toggle.get_attribute("aria-expanded")=="true":toggle.click()
        for w,h in ((960,640),(640,660)):
            page.set_viewport_size(dict(width=w,height=h))
            inspect(str(w))
        page.set_viewport_size(dict(width=960,height=640))
        if toggle.get_attribute("aria-expanded")!="true":toggle.click()
        page.locator(".app-pane-right:not(.collapsed)").wait_for()
        inspect("960-right")
        if toggle.get_attribute("aria-expanded")=="true":toggle.click()
        page.set_viewport_size(dict(width=1440,height=780))
        if toggle.get_attribute("aria-expanded")!="true":toggle.click()
        page.locator(".app-pane-right:not(.collapsed):not(.fullscreen)").wait_for()
        page.set_viewport_size(dict(width=1280,height=700))
        if page.locator(".app-pane-right:not(.collapsed):not(.fullscreen)").is_visible():
            inspect("1280-docked")
        else:
            page.set_viewport_size(dict(width=1440,height=780))
            inspect("1440-docked")
        assert not blocked and not page_errors,(blocked,page_errors)
        b.close()
    (out/"title.json").write_text(json.dumps(dict(rows=rows,issues=issues,blocked=blocked,errors=page_errors),
                                               ensure_ascii=False,indent=2),encoding="utf8")
    print("result",len(rows),issues,flush=True)
    if not args.baseline:
        assert not issues,issues


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--dark",action="store_true")
    parser.add_argument("--baseline",action="store_true")
    run(parser.parse_args())
