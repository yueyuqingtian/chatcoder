"""真实模式菜单打开时隐藏被遮住的快捷键；关闭 / Esc 归还原位，不影响侧栏和草稿。"""
from pathlib import Path
import json,runpy
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
hist=[db["msg"](1,"text","切换前先保留草稿。","user"),db["msg"](2,"text","好的。")]
state="""()=>{
 const shell=document.querySelector('.app-shell'),kbd=shell.querySelector('.sb-nav .sb-kbd');
 const box=kbd.getBoundingClientRect(),trigger=shell.querySelector('.nav-cluster > .btn');
 return {open:shell.getAttribute('data-mode-menu'),expanded:trigger.getAttribute('aria-expanded'),
   focus:trigger===document.activeElement,visibility:getComputedStyle(kbd).visibility,
   size:[box.x,box.y,box.width,box.height],title:kbd.textContent,
   draft:shell.querySelector('.chat-panel textarea.composer-input')?.value};
}"""
# 兼容旧版状态标签：窄时压缩多个并列项，保持图标、数量和单项说明。
compact="""()=>{
 const host=document.createElement('div');
 host.style.cssText='position:fixed;inset:0 auto auto 0;visibility:hidden;container:co-room / inline-size';
 const chip='<span class="co-live-chip"><svg></svg><b>2</b><i class="co-spin"></i><span>说明</span><small>缩写</small></span>';
 const wrap=document.createElement('div');
 wrap.className='co-live-items';host.append(wrap);document.body.append(host);
 const result={};
 for(const width of [740,720,560,320]){
   host.style.width=width+'px';
   for(const n of [1,2]){
     wrap.innerHTML=chip.repeat(n);
     result[width+'-'+n]=[...wrap.firstElementChild.children].map(e=>getComputedStyle(e).display!=='none');
   }
 }
 host.remove();
 return result;
}"""
with db["cards"](hist) as ctx:
    p=ctx.page
    result={}
    for kind in ("vue","legacy"):
        p.goto("http://local.ui/index.html"+("?legacy=1" if kind=="legacy" else ""),timeout=90000)
        p.locator(".sb-session-title").first.click()
        editor=p.locator(".chat-panel textarea.composer-input").first
        editor.fill("继续写原来的草稿")
        trigger=p.locator(".nav-cluster > .btn")
        menu=p.locator(".mode-switch-menu")
        p.locator(".sb-nav .sb-kbd").first.wait_for()
        p.wait_for_timeout(250)
        before=p.evaluate(state)
        trigger.focus()
        p.keyboard.press("Enter")
        menu.wait_for()
        opened=p.evaluate(state)
        p.screenshot(path=str(ctx.out/(kind+"-menu.png")))
        p.keyboard.press("Escape")
        menu.wait_for(state="hidden")
        p.wait_for_timeout(150)
        closed=p.evaluate(state)
        trigger.click()
        menu.locator('[aria-checked="true"]').click()
        menu.wait_for(state="hidden")
        chosen=p.evaluate(state)
        result[kind]=dict(before=before,opened=opened,closed=closed,chosen=chosen)
        print(kind,opened,closed,flush=True)
        (ctx.out/"shell-mode.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        assert before["size"]==opened["size"]==closed["size"] and before["size"][2]>0
        assert opened["visibility"]=="hidden" and opened["open"]=="open" and opened["expanded"]=="true"
        assert closed["focus"] and closed["expanded"]=="false"
        for value in (before,closed,chosen):
            assert value["open"] is None and value["visibility"]=="visible" and value["draft"]=="继续写原来的草稿"
    shapes=p.evaluate(compact)
    print("co-live",shapes,flush=True)
    for key,row in shapes.items():
        width,n=map(int,key.split("-"))
        assert all(row[:3]) and row[3]==(n==1 or width>560) and row[4]==(n==1 or width>720),(key,row)
