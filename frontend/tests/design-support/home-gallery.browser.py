"""普通版首页与项目树，合成内容，只在封闭页面内渲染，禁止实际写请求与外网。"""
from pathlib import Path
from datetime import datetime,timedelta,timezone
import re,runpy,sys,json
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright

HERE=Path(__file__).resolve().parent
home=runpy.run_path(str(HERE/"home-activity.browser.py"))
audit=runpy.run_path(str(HERE/"ordinary-gate.py"))
dist,out=map(lambda x:Path(x).resolve(),sys.argv[1:])
out.mkdir(exist_ok=False,parents=True)
receipt=audit["manifest"](dist)
now=datetime.now(timezone.utc)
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
        errors=[]
        def intercept(r):
            u=urlsplit(r.request.url)
            if u.hostname!="local.ui" or r.request.method!="GET":
                errors.append([r.request.method,u.path])
                return r.abort()
            if u.path.startswith("/api/"):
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
        p.goto("https://local.ui/index.html")
        p.locator(".es-composer textarea").first.wait_for(timeout=14000)
        p.wait_for_timeout(690)
        print(mode,p.locator("body").inner_text()[:200],errors)
        p.screenshot(path=str(out/("ChatCoder-131b-"+mode+".png")))
        if mode=="sidebar":
            p.locator(".sidebar").first.screenshot(path=str(out/"ChatCoder-131b-projects.png"))
        assert not errors
        p.close()
    b.close()
assert audit["manifest"](dist)==receipt
(out/"receipt.json").write_text(json.dumps(receipt),encoding="utf8")
