"""完全合成预览：涵盖旧端、空串和跨仓库响应。不连接真实仓库、服务或模型。"""
from workspace_fixture import workspace,button,check,expect,re
with workspace() as state:
    page=state.page
    button(page,"连接模型").click()
    nav=page.locator(".wb-settings")
    nav.locator('button[data-page="appearance"]').wait_for()
    state.projects=True
    wt=dict(id=201,name="试作",path="D:/fixture/wt",branch="feature/demo",parent_project_id=1,
        parent_path="D:/sample/site",dirty=False,ahead=1,behind=2)
    root="http://local.ui/api/projects/worktrees/201/"
    page.route("http://local.ui/api/projects/1/worktrees",lambda r:r.fulfill(json=[wt]))
    page.route(root+"repos",lambda r:r.fulfill(json=[
        dict(name="主仓库",rel="",branch="main",dirty=False),dict(name="子模块",rel="src",branch="demo",dirty=False)]))
    held=[]
    reads=[]
    applied=[]
    scenario="normal"
    original="<<<<<<< HEAD\n目标\n=======\n来源\n>>>>>>> branch"
    def fixture(item):
        return dict(ok=True,preview_id="fresh-src",direction="to_main",engine="git",base_branch="main",
          branch="feature/demo",has_conflict=True,files=[
            dict(path="A.md",status="modified",has_auto_merge=True,merged="初始段落",conflict=False),
            dict(path="旧.md",status="deleted",conflict=False),
            dict(path="最后.txt",status="modified",has_auto_merge=False,conflict=True,merged=item)])
    def preview(r):
        data=r.request.post_data_json
        reads.append(data)
        if data["repo"]==".":
            held.append(r)
            return
        value=fixture(original)
        if scenario=="blocked":
            value["apply_disabled"]="请先核对源文件。"
        if scenario=="delete":
            value["files"]=[dict(path=f"待移除/{n}.md",status="deleted",conflict=False) for n in range(25)]
        if scenario=="old":value.pop("preview_id")
        if scenario=="binary":value["files"][-1].update(binary=True,merged=None)
        if scenario=="unknown":value["files"][-1].update(needs_manual=True,merged=None)
        if scenario=="null":value["files"][-1].update(merged=None)
        if scenario=="large":
            value["files"]=[dict(path=f"目录/{i}.md",status="added",has_auto_merge=True,merged="内容",
                conflict=False) for i in range(999)]+value["files"]
        r.fulfill(json=value)
    def file(r):
        data=r.request.post_data_json
        assert data["repo"]=="src" and data["direction"]=="to_main"
        r.fulfill(json=dict(ok=True,path=data["path"],base="原始",ours="目标",theirs="来源"))
    def capture(r):
        applied.append(r.request.post_data_json)
        if scenario=="delete":
            return r.fulfill(status=409,json={"error":{"message":"请检查示例路径 fixture/recovery",
              "code":"CONFLICT","merge_state":"recovery-required"}})
        r.fulfill(json={"ok":True,"committed":True,"written":["A.md","旧.md","最后.txt"]})
    page.route(root+"merge/preview",preview)
    page.route(root+"merge/file",file)
    page.route(root+"merge/apply",capture)
    nav.locator('[data-page="worktrees"]').click()
    button(page.locator(".wb-worktrees"),"合并到主工作区").first.click()
    dialog=page.locator(".wb-merge")
    expect(dialog).to_be_visible()
    scope=dialog.locator(".merge-scope-btn")
    expect(scope).to_contain_text("主仓库")
    scope.click()
    page.get_by_role("menuitemradio").filter(has_text="子模块").click()
    rows=dialog.locator(".merge-file-row")
    expect(rows).to_have_count(3)
    assert len(held)==1
    stale=fixture("过期")
    stale["files"][0]["path"]="过期文件"
    stale["preview_id"]="old-root"
    held.pop().fulfill(json=stale)
    page.wait_for_timeout(180)
    expect(rows.first).to_contain_text("A.md")
    expect(dialog).not_to_contain_text("过期文件")
    submit=dialog.get_by_role("button",name=re.compile("^提交合并"))
    expect(submit).to_be_disabled()
    save=button(dialog,"保存并标记已解决")
    editor=dialog.get_by_role("textbox",name="合并结果")
    def edit():
        button(rows.last,"合并").click()
        expect(editor).to_be_visible()
    def reload():
        count=len(reads)
        button(dialog,"重新检测").click()
        for _ in range(80):
            if len(reads)>count and rows.count():break
            page.wait_for_timeout(20)
        assert len(reads)==count+1
    edit()
    expect(save).to_be_disabled()
    expect(editor).to_have_value(original)
    editor.fill("手动校订")
    save.click()
    expect(submit).to_be_enabled()
    edit()
    expect(editor).to_have_value("手动校订")
    button(dialog,"返回文件列表").click()
    for scenario,part in [("blocked","请先核对源文件"),("old","服务未提供"),("binary","二进制文件"),("unknown","需要手工选侧")]:
        reload()
        expect(dialog).to_contain_text(part)
        expect(submit).to_be_disabled()
        assert not applied
    scenario="large"
    reload()
    expect(rows).to_have_count(32)
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(270)
    dialog.get_by_role("switch",name="仅待处理").click()
    expect(rows).to_have_count(1)
    check(dialog)
    page.screenshot(path=str(state.out/"filtered-640.png"))
    scenario="delete"
    reload()
    expect(rows).to_have_count(25)
    expect(submit).to_be_enabled()
    submit.click()
    confirm=page.get_by_role("dialog",name="提交合并",exact=True)
    expect(confirm).to_contain_text("25 个删除项")
    expect(button(confirm,"提交")).to_be_disabled()
    expect(confirm).to_contain_text("待移除/0.md")
    button(confirm,"下一页").click()
    expect(confirm).to_contain_text("待移除/24.md")
    button(confirm,"取消").click()
    expect(confirm).not_to_be_visible()
    assert not applied
    submit.click()
    consent=confirm.get_by_role("checkbox",name="我已核对并同意以上删除或清空操作")
    expect(consent).not_to_be_checked()
    consent.check()
    button(confirm,"提交").click()
    expect(dialog).to_contain_text("请勿重复提交")
    expect(dialog).to_contain_text("fixture/recovery")
    expect(submit).to_be_disabled()
    assert len(applied)==1 and applied[0]["files"]==[dict(path=f"待移除/{n}.md",deleted=True) for n in range(25)]
    page.screenshot(path=str(state.out/"recovery-640.png"))
    applied.clear()
    scenario="null"
    reload()
    expect(submit).to_be_disabled()
    assert not applied
    edit()
    editor.fill("")
    expect(save).to_be_disabled()
    dialog.get_by_role("checkbox",name="确认将本文件内容清空").check()
    save.click()
    expect(submit).to_be_enabled()
    submit.click()
    confirm=page.get_by_role("dialog",name="提交合并",exact=True)
    expect(confirm).to_contain_text("1 个手工清空项")
    assert not applied
    expect(button(confirm,"提交")).to_be_disabled()
    expect(confirm).to_contain_text("旧.md")
    expect(confirm).to_contain_text("最后.txt")
    consent.check()
    button(confirm,"提交").click()
    finish=page.get_by_role("dialog",name="合并完成")
    button(finish,"保留工作树").click()
    assert applied==[dict(direction="to_main",repo="src",preview_id="fresh-src",files=[
        dict(path="A.md",content="初始段落"),dict(path="旧.md",deleted=True),
        dict(path="最后.txt",content="",allow_empty=True)])],applied
    assert all(m.get("for_apply") is True for m in reads)
    print("stale A/B, terminal conflict, restored edits, binary, unselected null, old endpoint, 1002 files, deletion-only + cancel, 409 recovery and consent passed")
