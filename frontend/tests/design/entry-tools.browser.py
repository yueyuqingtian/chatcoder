"""通过普通标签菜单检查工作流筛选、详情、预设与弹窗撤销；不执行任何工作流。"""
from entry_matrix import button,expect,re,rect,resize,run,settle,shot


stamp="2026-12-01T09:08:07Z"
title="复查阅读窗口"
graph={"flows":[{"key":"notes","title":"阅读检查","depends_on":[],"nodes":[]}]}
sample={"id":501,"session_id":30,"kind":"program","status":"running","title":title,
        "goal":"核对标题与换行。","rationale":"跨尺寸检查。","token_used":1250,"token_budget":2000,
        "progress":{"done":1,"total":2},"rework_total":0,"resume_count":0,"started_at":stamp,"updated_at":stamp,
        "graph":graph,"plan_rev":1,"last_seq":4,"workspace":"","isolation":""}
history=[sample,dict(sample,id=502,status="paused",title="暂停记录"),dict(sample,id=503,title="历史记录",status="succeeded",finished_at=stamp)]
snapshot={"run":sample,"flows":[{"run":dict(sample,id=600,parent_run_id=501,package_key="notes",title="阅读检查"),"nodes":[]}]}

def api(c,method,path,args,req):
    if method!="GET":return None
    if path=="/api/sessions/30/workflows":return history
    if path=="/api/workflows/501":return snapshot
    if path=="/api/workflows/templates":
        return [dict(key="notes",name="阅读预设",description="示例预设",source="preset",plan=graph)]
    if path.endswith("/workflows"):return []


def empty(c,method,path,args,req):
    if method=="GET" and path.endswith("/workflows"):return []
    return api(c,method,path,args,req)


def start(c):
    p=c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    opener=p.locator(".wc-slot-panel button").first
    if opener.get_attribute("aria-expanded")!="true":opener.click()
    pane=p.locator(".app-pane-right:not(.collapsed)")
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    settle(p,500)
    button(pane,"新增标签").click()
    menu=p.locator(".rp-menu-add")
    entries=menu.locator("button[data-panel-key]")
    expect(entries).to_have_count(7)
    c.result["menu"]=entries.evaluate_all("els=>els.map(e=>e.dataset.panelKey)")
    assert c.result["menu"]==["task-summary","browser","terminal","files","workflow","side","git"]
    expect(menu.get_by_role("menuitem",name="去拓展里安装",exact=True)).to_be_visible()
    menu.locator('[data-panel-key="workflow"]').click()
    expect(pane.locator(".rp-tab[data-panel-key=workflow]")).to_be_visible()
    return pane,opener


def fit(c,pane,opener,name,w,h,targets):
    p=c.page
    resize(p,w,h)
    if not pane.is_visible():opener.click()
    settle(p,450)
    states=c.result.setdefault(name,{})[str(w)]={}
    for key,item in targets.items():
        expect(item).to_be_enabled()
        item.scroll_into_view_if_needed()
        states[key]=info=rect(item)
        assert not info["blocked"] and not info["cut"],(key,w,info)
    if w in (1360,320):shot(c,name+"-"+str(w))


def workflow(c):
    p=c.page
    pane,opener=start(c)
    rows=pane.locator(".wf-run")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text(title)
    for label,count in [("已暂停",1),("全部",3),("进行中",1)]:
        pane.locator(".wf-toolbar").get_by_role("tab" if c.legacy else "button",name=re.compile("^"+label)).click()
        expect(rows).to_have_count(count)
        c.result.setdefault("filters",{})[label]=rows.locator(".wf-run-title").all_inner_texts()
        if label=="已暂停":expect(rows).to_contain_text("暂停记录")
        if label=="全部":expect(pane.get_by_text("历史记录",exact=True)).to_be_visible()
    rows.first.press("Enter")
    expect(pane.locator(".wf-detail-title")).to_have_text(title)
    expect(pane.locator(".wf-detail-goal")).to_be_visible()
    pane.locator(".wf-detail-goal summary").click()
    expect(pane.get_by_text("核对标题与换行。",exact=True)).to_be_visible()
    p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
    back=button(pane,"返回列表")
    save=button(pane,"存为模板")
    for w,h in [(1360,850),(640,640),(390,640),(320,600)]:
        fit(c,pane,opener,"workflow",w,h,{"save":save,"back":back})
        expect(pane.locator(".wf-detail-title")).to_have_text(title)
    save.click()
    cancel=p.locator(".ui-dialog-footer").get_by_text("取消",exact=True)
    expect(cancel).to_be_visible()
    shot(c,"cancel-template")
    cancel.click()
    expect(cancel).to_be_hidden()
    back.click()
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text(title)
    c.result["templateCancelled"]=True
    assert all(m=="GET" for m,_,_ in c.requests)
    print("workflow filters, details, cancel and return",c.legacy,flush=True)


def presets(c):
    p=c.page
    pane,opener=start(c)
    expect(pane.get_by_text("还没有工作流",exact=True)).to_be_visible()
    ask=button(pane,"让嗒嗒规划")
    preset=button(pane,"从预设开始")
    p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
    for w,h in [(1360,850),(640,640),(390,640),(320,600)]:
        fit(c,pane,opener,"empty",w,h,{"ask":ask,"preset":preset})
    assert not any(path.endswith("/workflows/templates") for _,path,_ in c.requests)
    preset.press("Enter")
    dialog=p.get_by_role("dialog",name="从预设开始")
    expect(dialog).to_contain_text("阅读预设")
    expect(button(dialog,"用这套开始")).to_be_enabled()
    shot(c,"preset")
    button(dialog,"关闭").click()
    expect(dialog).to_be_hidden()
    expect(preset).to_be_visible()
    c.result["templateRequests"]=sum(path.endswith("/workflows/templates") for _,path,_ in c.requests)
    assert c.result["templateRequests"]==1
    assert all(m=="GET" for m,_,_ in c.requests)
    print("preset list on demand, cancelled",c.legacy,flush=True)


if __name__=="__main__":
    run({"workflow":(workflow,api),"presets":(presets,empty)})
