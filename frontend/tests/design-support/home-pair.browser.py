"""普通版首页与项目树，合成内容，只在封闭页面内渲染，禁止实际写请求与外网。"""
from pathlib import Path
from datetime import datetime,timedelta,timezone
import re,runpy,sys,json,argparse
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright

HERE=Path(__file__).resolve().parent
home=runpy.run_path(str(HERE/"home-activity.browser.py"))
audit=runpy.run_path(str(HERE/"ordinary-gate.py"))
cli=argparse.ArgumentParser()
cli.add_argument("dist",type=Path)
cli.add_argument("out",type=Path)
cli.add_argument("--old",action="store_true")
cli.add_argument("--before",action="store_true")
cli.add_argument("--reduce",action="store_true")
cli.add_argument("--return-link",action="store_true",help="320 键盘进入和退出设置，动态核标题、焦点和草稿")
cli.add_argument("--headline",action="store_true",help="小窗顶栏标题与首页标题去重")
cli.add_argument("--navigation",action="store_true",help="新入口首页、最近任务和侧栏键盘及命中")
a=cli.parse_args()
dist,out=a.dist.resolve(),a.out.resolve()
if not __debug__ or out.is_relative_to(dist):cli.error("请使用独立目录，保留断言")
feed=runpy.run_path(str(HERE.parent/"sessions.browser.py"))
views={}
out.mkdir(exist_ok=False,parents=True)
receipt=audit["manifest"](dist)
now=datetime(2026,12,17,1,0,tzinfo=timezone.utc)
projects=[dict(id=i,name=name,path="D:/sample/work"+str(i),archived=False,pinned=False)
          for i,name in enumerate(["青屿工作区","远帆 · 数据平台","松间文档","移动端组件库","实验室"],1)]
projects.append(dict(projects[0],id=6,name="分支预览",path="D:/sample/branch",is_worktree=True,
                     parent_project_id=1,worktree_branch="feature/preview"))
sessions=[]
for i,(p,title) in enumerate([(1,"新手引导与快捷任务"),(1,"调整工作台布局"),(1,"改进搜索结果排序"),
    (1,"补全键盘导航"),(6,"预览新组件"),(2,"核对导出字段"),(2,"统计图表配色"),(2,"重构筛选器"),
    (3,"查找缺失的示例"),(4,"日期控件适配"),(5,"离线缓存策略")],1):
    stamp=(now-timedelta(minutes=9*i*i)).isoformat()
    sessions.append(dict(home["session"],id=i,project_id=p,title=title,created_at=stamp,last_activity_at=stamp,
        pinned=i==1,pinned_at=stamp if i==1 else None))
usage=[dict(date=(now-timedelta(days=i)).date().isoformat(),tokens=800*i%13000+200) for i in range(140) if i%9 not in (2,6)]
stock={"/api/models":[dict(home["first"]["model"],name="云帆 · 通用助手")],
       "/api/providers":[dict(home["first"]["provider"],name="青屿")],"/api/usage/stats":{"daily_all":usage}}
with sync_playwright() as pw:
    b=pw.chromium.launch(headless=True)
    for mode in ("home","sidebar"):
        p=b.new_page(viewport={"width":1410 if mode=="home" else 1170,"height":862},
                     service_workers="block",color_scheme="light",timezone_id="Asia/Shanghai")
        errors=[];api=[]
        p.clock.install(time=now)
        if a.reduce:p.emulate_media(color_scheme="dark",reduced_motion="reduce")
        def intercept(r):
            u=urlsplit(r.request.url)
            if u.hostname!="local.ui" or r.request.method!="GET":
                errors.append([r.request.method,u.path])
                return r.abort()
            if u.path.startswith("/api/"):
                api.append(u.path)
                detail=re.fullmatch(r"/api/sessions/(\d+)",u.path)
                if detail:return r.fulfill(json=sessions[int(detail[1])-1])
                if u.path.startswith("/api/turns/sessions/"):return r.fulfill(json=feed["fixture"](u.path))
                return r.fulfill(json=stock.get(u.path,home["api"](u.path,True)))
            f=(dist/unquote(u.path.lstrip("/"))).resolve()
            return r.fulfill(path=f) if f.is_relative_to(dist) and f.is_file() else r.abort()
        if mode=="sidebar":
            stock.update({"/api/projects":projects,"/api/sessions":sessions})
            p.add_init_script("""localStorage.setItem('chatcoder:sidebar-view','project');
                localStorage.setItem('chatcoder:collapsed-projects',JSON.stringify({1:false,2:false,3:true,4:true,5:true,6:false}))""")
        p.route(re.compile("^https?://"),intercept)
        p.route_web_socket(re.compile("^wss?://"),lambda _:None)
        p.on("pageerror",lambda e:errors.append(str(e)[:160]))
        p.goto("https://local.ui/index.html"+("?legacy=1" if a.old else ""),timeout=45000)
        p.locator(".es-composer textarea").first.wait_for(timeout=14000)
        p.wait_for_timeout(690)
        for w in (1410,920,390,320):
            p.set_viewport_size(dict(width=w,height=862 if w>390 else 740))
            p.wait_for_timeout(280)
            key=mode+"-"+str(w)
            p.screenshot(path=str(out/(key+".png")))
            views[key]=row=p.evaluate("""()=>{
                const q=x=>document.querySelector(x);
                const top=x=>q(x)?.getBoundingClientRect().top;
                const send=q('.es-composer .cc-send'),r=send.getBoundingClientRect();
                const hit=send.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
                return {root:document.documentElement.scrollWidth-innerWidth,view:q('.es-home').scrollWidth-q('.es-home').clientWidth,
                    compose:top('.es-composer textarea'),nav:top('.wb-start,.wb-actions'),recent:top('.es-recent'),
                    usage:top('.es-usage'),buttons:document.querySelectorAll('.es-recent-task').length,
                    send:r.bottom<=innerHeight,hit,theme:document.documentElement.dataset.theme,
                    motion:getComputedStyle(q('.es-recent')||q('.es-home')).animationName}
            }""")
            print(key,row["compose"],row.get("recent"),row["send"],row["view"],errors,flush=True)
            if a.headline and not a.old:
                title=p.locator(".wb-header .titlebar-workspace-title")
                heading=p.locator(".es-headline h1")
                assert title.is_visible() and heading.count()==1
                row["headingWidth"]=heading.bounding_box()["width"]
                row["headerWidth"]=title.bounding_box()["width"]
                if w in (390,320):
                    assert row["headingWidth"]<=1 and row["headerWidth"]>=24,row
                elif w==1410:
                    assert row["headingWidth"]>24,row
            if not (a.old or a.before):
                assert row["root"]<=1 and row["view"]<=1 and row["send"] and row["compose"]<row["usage"],row
                assert row["buttons"]==(2 if mode=="sidebar" else 0)
                if a.reduce: assert row["motion"]=="none"
        if a.navigation and not a.old:
            # 320 宽先验证焦点，输入法合成键不能触发切换。校验真实按键后再移至宽屏。
            group=p.locator(".wb-steps button" if mode=="home" else ".wb-actions button")
            editor=p.locator(".es-composer textarea").first
            if mode=="home":editor.fill("保留本地文字。")
            group.first.focus()
            group.first.dispatch_event("keydown",dict(key="ArrowRight",keyCode=229,isComposing=True,bubbles=True))
            assert group.first.evaluate("e=>e===document.activeElement")
            group.first.press("ArrowRight")
            assert group.nth(1).evaluate("e=>e===document.activeElement")
            p.keyboard.press("End")
            assert group.last.evaluate("e=>e===document.activeElement")
            p.screenshot(path=str(out/(mode+"-navigation.png")))
            if mode=="home":
                p.keyboard.press("Enter")
                p.wait_for_function("document.activeElement.matches('.es-composer textarea')")
                assert editor.input_value()=="保留本地文字。"
                if a.return_link:
                    assert a.headline and p.viewport_size["width"]==320
                    group.first.press("Enter")
                    p.locator(".wb-models").first.wait_for()
                    assert p.locator(".wb-home").count()==0
                    leave=p.locator('.nav-cluster [aria-label="退出设置"]').first
                    leave.press("Enter")
                    editor.wait_for()
                    p.wait_for_function("document.activeElement.matches('.es-composer textarea')")
                    p.wait_for_function("""()=>{
                        const title=document.querySelector('.wb-header .titlebar-workspace-title'),
                            h=document.querySelector('.es-headline h1');
                        return title?.offsetWidth>=24 && h?.offsetWidth===1;
                    }""")
                    assert editor.input_value()=="保留本地文字。" and heading.count()==1
                    p.screenshot(path=str(out/"home-return-320.png"))
                    views["return-320"]=dict(heading=heading.bounding_box()["width"],title=title.bounding_box()["width"],
                        focused=True,draft=True)
                    print("return-320",views["return-320"],flush=True)
            else:
                links=p.locator(".es-recent-task")
                links.first.press("ArrowDown")
                assert links.last.evaluate("e=>e===document.activeElement")
                p.keyboard.press("Home")
                assert links.first.evaluate("e=>e===document.activeElement")
            views[mode+"-keys"]=dict(ime=True,focus=True)
        p.set_viewport_size(dict(width=1410,height=862))
        p.wait_for_timeout(260)
        if mode=="sidebar":
            p.locator(".sidebar").first.screenshot(path=str(out/"projects.png"))
            if a.navigation and not a.old:
                header=p.locator(".sb-project-name[aria-current=location]").filter(has_text="青屿工作区").first
                row=p.locator(".sb-session[data-renderer=vue]").filter(has_text="调整工作台布局").first
                def boxes():
                    return row.evaluate("""e=>{
                        const get=n=>{const r=n.getBoundingClientRect();return [r.left,r.top,r.width,r.height];};
                        return {text:get(e.querySelector(".sb-session-title")),
                          actions:[...e.querySelectorAll(".sb-session-actions")].map(n=>{
                            const r=n.getBoundingClientRect();
                            return {rect:get(n),hit:n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
                          })};
                    }""")
                p.mouse.move(800,750)
                p.wait_for_timeout(230)
                prior=boxes()
                row.hover()
                p.wait_for_timeout(260)
                hot=boxes()
                assert prior["text"]==hot["text"],(prior,hot)
                assert len(hot["actions"])==2 and all(r["hit"] and min(r["rect"][2:])>=24 for r in hot["actions"]),hot
                assert header.get_attribute("aria-expanded")=="true"
                header.dispatch_event("keydown",dict(key="Enter",keyCode=229,isComposing=True,bubbles=True))
                assert header.get_attribute("aria-expanded")=="true"
                header.press("Enter")
                p.wait_for_function("document.querySelector('.sb-project-name[aria-current=location]').ariaExpanded==='false'")
                header.press("Space")
                row.wait_for()
                views["side-hot"]=dict(idle=prior,hover=hot)
                p.locator(".sidebar").first.screenshot(path=str(out/"projects-navigation.png"))
            if not (a.old or a.before):
                links=p.locator(".es-recent-task")
                assert "新手引导与快捷任务" in links.nth(0).inner_text()
                assert "调整工作台布局" in links.nth(1).inner_text()
                assert not any(s.startswith("/api/turns/sessions/") for s in api)
                links.nth(1).press("Enter")
                p.locator(".wb-home").wait_for(state="detached")
                p.wait_for_timeout(520)
                assert any(s.startswith("/api/turns/sessions/2") for s in api),api[-8:]
                p.screenshot(path=str(out/"resume.png"))
        assert not errors,errors
        p.close()
    b.close()
assert audit["manifest"](dist)==receipt
images={f.name:audit["digest"](f) for f in out.glob("*.png")}
receipt=dict(build=receipt,views=views,old=a.old,before=a.before,reduce=a.reduce,shots=images,
             source=audit["digest"](Path(__file__)))
(out/"receipt.json").write_text(json.dumps(receipt),encoding="utf8")
