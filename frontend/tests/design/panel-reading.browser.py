"""同一普通入口读浏览器、摘要、工作流。仅内存标签与本地 GET；不访问网址、不启动工具、不连接宿主。"""
from pathlib import Path
import runpy
from entry_matrix import button, expect, rect, resize, run, settle, shot

flow = runpy.run_path(str(Path(__file__).with_name("entry-tools.browser.py")))
panel = runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
names = ["项目手册","提交规范","参考文档和阅读清单 · 2026 年冬季版","本地预览","更新记录","帮助页面"]
duration = """e=>Math.max(...getComputedStyle(e).transitionDuration.split(',').map(x=>
  parseFloat(x)*(x.includes('ms')?1:1000)))"""


def data(c,method,path,args,req):
    if method != "GET":
        return None
    if path in ("/api/browser/bookmarks","/api/browser/history"):
        k=0 if path.endswith("bookmarks") else 3
        items=[dict(id=i+1,title=names[i],url="https://site.invalid/view/"+str(i),visit_count=i+1,
                    folder_id=None,favicon_url=None,last_visited_at=0,created_at=0,updated_at=0)
               for i in range(k,k+3)]
        return dict(items=items,folders=[],total=len(items))
    if path.startswith("/api/browser/"):
        return panel["defaults"](path)
    if path=="/api/workflows/501":
        # 与列表 progress 吻合。详情空节点会触发合法的 0/0 重算，不是样式导致。
        node = dict(run_id=600,kind="review",role="评估",key="check",id=707,title="复核阅读顺序",
                    status="running",agent_id=None,reason=None,attempt_no=0,rework_round=0,write_scope=[],
                    commands=[],inputs=[],acceptance=[],task="复核",token_used=1,verdict=None,output=None)
        prior = dict(node,id=706,key="draft",kind="implement",status="done",title="整理草稿")
        snap=flow["snapshot"]
        return dict(snap,flows=[dict(snap["flows"][0],nodes=[prior,node])])
    return flow["api"](c,method,path,args,req)


def start(c,key):
    assert not c.qa
    p=c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    pane=p.locator(".app-pane-right:not(.collapsed)")
    opener=p.locator(".wc-slot-panel button").first
    if opener.get_attribute("aria-expanded")!="true":opener.click()
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    button(pane,"新增标签").click()
    p.locator('.rp-menu-add [data-panel-key="'+key+'"]').click()
    expect(pane.locator('.rp-tab[data-panel-key="'+key+'"]')).to_be_visible()
    settle(p,480)
    return pane,opener


def views(c,pane,opener,root,ctrl):
    p=c.page
    for w,h in [(1360,850),(640,680),(320,660)]:
        resize(p,w,h)
        if not pane.is_visible():
            opener.click()
            settle(p,460)
        p.mouse.move(1,1)
        settle(p,220)
        shot(c,str(w))
        c.result[str(w)]=dict(spill=root.evaluate("e=>e.scrollWidth-e.clientWidth"),button=rect(ctrl))
        if not (c.before or c.legacy):
            item=c.result[str(w)]
            assert item["spill"]<=1 and not item["button"]["blocked"] and not item["button"]["cut"],item
    assert all(m=="GET" for m,_,_ in c.requests)


def motion(c,ctrl):
    p=c.page
    if c.before or c.legacy:
        return
    normal=ctrl.evaluate(duration)
    p.emulate_media(reduced_motion="reduce")
    settle(p,180)
    reduced=ctrl.evaluate(duration)
    c.result["motion"]=[normal,reduced]
    assert normal>reduced and reduced<=1,(normal,reduced)


def browser(c):
    p=c.page
    pane,opener=start(c,"browser")
    tabList=pane.locator(".bp-tabs")
    tabs=tabList.get_by_role("tab")
    add=button(tabList,"新建标签页")
    blank=pane.locator(".browser-start-page:visible")
    expect(blank).to_be_visible()
    expect(tabs).to_have_count(1)
    c.result["shortcuts"]=blank.locator(".bp-start-shortcut").count()
    add.click()
    expect(tabs).to_have_count(2)
    expect(p.get_by_role("combobox",name="网址",exact=True)).to_be_focused()
    if not (c.before or c.legacy):
        tabs.last.press("Home")
        expect(tabs.first).to_be_focused()
        tabs.first.press("ArrowRight")
        expect(tabs.last).to_be_focused()
        tabs.last.press("Shift+F10")
        menu=p.get_by_role("menu").filter(has_text="固定标签")
        expect(menu).to_be_visible()
        p.keyboard.press("Escape")
        expect(tabs.last).to_be_focused()
        c.result["tabRestore"]=True
    field=blank.get_by_label("搜索或打开网址",exact=True)
    field.fill("仅检查输入，不打开网页")
    expect(button(blank,"前往")).to_be_enabled()
    field.fill("")
    expect(button(blank,"前往")).to_be_disabled()
    views(c,pane,opener,blank,add)
    motion(c,tabs.first)


def summary(c):
    pane,opener=start(c,"task-summary")
    root=pane.locator(".ts-panel")
    first=root.locator(".ts-index button").first
    expect(first).to_be_visible()
    if not (c.before or c.legacy):
        tabs=root.locator(".ts-index").get_by_role("tab")
        expect(tabs).to_have_count(3)
        first.press("ArrowRight")
        expect(tabs.nth(1)).to_be_focused()
        expect(tabs.nth(1)).to_have_attribute("aria-selected","true")
        tabs.nth(1).press("End")
        expect(tabs.last).to_be_focused()
        tabs.last.press("Home")
        expect(first).to_be_focused()
        c.result["keyLoop"]=True
    views(c,pane,opener,root,first)
    motion(c,first)


def workflow(c):
    pane,opener=start(c,"workflow")
    root=pane.locator(".wf-panel")
    row=pane.locator(".wf-run").first
    expect(row).to_be_visible()
    if not (c.before or c.legacy):
        group=pane.locator(".wb-flow-switch")
        first=group.locator("button").first
        first.press("End")
        expect(pane.locator(".wf-run")).to_have_count(3)
        group.locator("button").last.press("Home")
        expect(pane.locator(".wf-run")).to_have_count(1)
        row.press("Enter")
        expect(pane.locator(".wf-detail-title")).to_have_text(flow["title"])
        button(pane,"返回列表").press("Enter")
        expect(row).to_be_visible()
        expect(row).to_contain_text("1/2 步")
        c.result["readOnly"]=True
    views(c,pane,opener,root,row)
    motion(c,row)


if __name__=="__main__":
    run({"browser":(browser,data),"summary":(summary,data),"workflow":(workflow,data)})
