"""新建、编辑、归档、恢复、工作树。所有路径和回执在独立 Chromium 中模拟，不写入用户磁盘项目。"""
from entry_matrix import button,expect,project,proposal,rect,resize,run,settle,shot,sidebar


def api(c,method,path,args,req):
    if method=="POST" and path=="/api/projects":
        data=req.post_data_json
        assert data["path"]==proposal and data["name"]=="北岸读书"
        assert len(c.projects)==1
        top={**project,**data,"id":2}
        c.projects.insert(0,top)
        return top
    if method=="PATCH" and path=="/api/projects/2":
        data=req.post_data_json
        top=c.projects[0]
        assert top["id"]==2 and top["path"]==proposal
        if "name" in data:assert data["name"]=="北岸手册"
        else:assert isinstance(data["archived"],bool)
        top.update(data)
        return top
    if method=="POST" and path=="/api/symbol-index/enable":
        assert req.post_data_json["workspace"]==proposal
        return {}


def check_button(c,key,target,widths):
    p=c.page
    states=c.result[key]={}
    p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
    for w,h in widths:
        resize(p,w,h)
        states[str(w)]=info=rect(target)
        if w<=390:shot(c,key+"-"+str(w))
        assert not info["cut"] and not info["blocked"],(key,w,info)
    return states


def project_cycle(c):
    p=c.page
    side=p.locator(".app-pane-left")
    create=button(side,"新建项目")
    dialog=p.locator(".pd-dialog")
    name=dialog.locator(".pd-name-input")
    submit=button(dialog,"创建")
    create.click()
    expect(submit).to_be_disabled()
    dialog.locator(".pd-drop").click()
    expect(name).to_have_value("北岸文档")
    name.fill("北岸读书")
    check_button(c,"create",submit,[(1360,850),(640,640),(390,640),(320,600)])
    name.press("Home")
    name.dispatch_event("keydown",{"key":"Enter","keyCode":229,"isComposing":True})
    assert len(c.projects)==1
    submit.click()
    expect(dialog).to_be_hidden()
    resize(p,1360,850)
    sidebar(p)
    def row(label):
        return side.locator(".sb-project").filter(has=side.page.get_by_text(label,exact=True))
    def reveal(label):
        src=row(label)
        expect(src).to_have_count(1)
        src.hover()
        src.locator('button[aria-haspopup="menu"]').click()
        menu=p.locator(".sb-floating-menu")
        expect(menu).to_be_visible()
        return menu
    expect(row("北岸读书")).to_be_visible()
    assert [v["name"] for v in c.projects]==["北岸读书","青屿工作区"]
    menu=reveal("北岸读书")
    c.result["menu"]=menu.get_by_role("menuitem").all_inner_texts()
    assert "归档项目" in c.result["menu"] and "编辑项目" in c.result["menu"]
    menu.get_by_text("编辑项目",exact=True).click()
    expect(name).to_have_value("北岸读书")
    expect(dialog).to_contain_text(proposal)
    expect(dialog.locator(".pd-drop")).to_have_count(0)
    name.fill("北岸手册")
    save=button(dialog,"保存")
    check_button(c,"rename",save,[(640,640),(390,640),(1360,850)])
    save.click()
    expect(dialog).to_be_hidden()
    expect(row("北岸手册")).to_be_visible()
    expect(row("北岸读书")).to_have_count(0)
    reveal("北岸手册").get_by_text("归档项目",exact=True).click()
    expect(row("北岸手册")).to_have_count(0)
    assert c.projects[0]["archived"]
    attempts=[]
    def conflict(route):
        r=route.request
        if r.method!="POST":return route.fallback()
        attempts.append(r.post_data_json["path"])
        route.fulfill(status=409,json={"detail":{"code":"project_archived","project_id":2,"path":proposal,"name":"北岸手册"}})
    p.route("https://local.ui/api/projects",conflict)
    create.click()
    dialog.locator(".pd-drop").click()
    expect(name).to_have_value("北岸文档")
    submit.click()
    restore=button(p,"恢复并打开")
    expect(restore).to_be_visible()
    assert attempts==[proposal]
    shot(c,"restore")
    restore.click()
    expect(row("北岸手册")).to_have_count(1)
    assert not c.projects[0]["archived"] and len(c.projects)==2
    expected=[v for v in c.errors if "Failed to load resource:" in v and "409" in v]
    assert len(expected)<=1
    for v in expected:c.errors.remove(v)
    writes=[m+" "+path for m,path,_ in c.requests if m!="GET" and not path.startswith("/api/utils/")]
    c.result["writes"]=writes
    assert writes.count("PATCH /api/projects/2")==3 and writes.count("POST /api/projects")==1,writes
    assert not any(op.startswith("DELETE") for op in writes)
    assert c.projects[1]==project
    shot(c,"restored")
    print("create rename archive restore",c.legacy,writes,flush=True)


def worktree(c):
    p=c.page
    row=p.locator(".sb-project").first
    row.hover()
    button(row,"新建工作树").click()
    dialog=p.get_by_role("dialog",name="新建工作树")
    name=dialog.get_by_role("textbox",name="工作树名称")
    branch=dialog.get_by_role("textbox",name="分支名")
    submit=button(dialog,"创建工作树")
    expect(dialog).to_contain_text("main")
    name.fill("阅读细节")
    branch.fill("含空格 bad")
    expect(submit).to_be_disabled()
    branch.fill("feature/docs")
    expect(submit).to_be_enabled()
    check_button(c,"worktree",submit,[(1360,850),(640,640),(390,640),(320,600)])
    expect(branch).to_have_value("feature/docs")
    button(dialog,"取消").click()
    expect(dialog).to_be_hidden()
    assert all(m=="GET" for m,_,_ in c.requests)
    c.result["repos"]=sum(1 for _,path,_ in c.requests if path.endswith("/repo-candidates"))
    assert c.result["repos"]==1
    print("branch validation and cancellation",c.legacy,flush=True)


if __name__=="__main__":
    run({"project":(project_cycle,api),"worktree":(worktree,None)})
