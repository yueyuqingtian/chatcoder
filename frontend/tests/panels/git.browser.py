"""使用内存仓库测试真实 Git 面板 UI。没有磁盘仓库、外部 git 命令、远程操作或实际写入。"""
import sys
from playwright.sync_api import expect
from panel_fixture import open_panel, root, button, status

stamp="2026-12-01T09:08:07Z"
common="src/notes.ts"
entry={"path":common,"code":"M","old_path":None}
diff_text="diff --git a/src/notes.ts b/src/notes.ts\n--- a/src/notes.ts\n+++ b/src/notes.ts\n@@ -1 +1 @@\n-const value = 0;\n+const value = 1;\n"
stats={"files":[dict(entry,additions=1,deletions=1)],"additions":1,"deletions":1}
record={"sha":"a"*40,"short":"aaaaaaa","author":"离线样本","date":stamp,"subject":"修正说明",
        "parents":[],"refs":[{"name":"main","kind":"head"}]}
local={"name":"main","current":True,"upstream":"origin/main","date":stamp}
state=dict(status(),clean=False,ahead=2,behind=1,staged=[entry],unstaged=[entry],
           untracked=[{"path":f"src/样本{i:05}.md","code":"?"} for i in range(10000)])
def repo(rel):
    return {"rel":rel,"name":rel or "site","path":root+("/"+rel if rel else ""),"is_root":not rel,
            "branch":"other" if rel else "main","detached":False,"ahead":0,"behind":0,"changes":0 if rel else 10002}
def api(method,path,args,req):
    if method!="GET": return None
    if path=="/api/git/repos": return [repo(""),repo("嵌套工作区")]
    if path=="/api/git/status": return dict(status(),branch="other") if args.get("repo") else state
    if path in ("/api/git/diff","/api/git/commit/diff"):
        return {"path":common,"text":diff_text,"truncated":False,"binary":False,"new":False}
    if path=="/api/git/branches":
        return {"local":[local,dict(local,name="work/layout",current=False,upstream=None)],
                "remote":[{"name":f"origin/item-{i}","date":stamp} for i in range(125)]}
    if path=="/api/git/log": return [record]
    if path=="/api/git/commit": return dict(record,**stats,merge=False,email="",message="修正说明\n\n详情行")
    if path=="/api/git/stashes": return [{"ref":"stash@{0}","index":0,"message":"临时说明","date":stamp,
                                        "sha":"b"*40,"branch":"main"}]
    if path=="/api/git/stash/show": return dict(stats,ref="stash@{0}",index=0,stat="",patch=diff_text)
def tab(panel,name):
    return panel.get_by_role("tab",name=name,exact=True)

ordinary = "--ordinary" in sys.argv
if ordinary:
    sys.argv.remove("--ordinary")

with open_panel("git",api,ordinary=ordinary) as cfg:
    page=cfg.page
    p=cfg.panel.locator(".wb-git")
    rows=p.locator(".gp-row-main")
    expect(rows).to_have_count(66)
    panel_width=p.evaluate("el=>[el.clientWidth,el.scrollWidth]")
    assert panel_width[0]+1>=panel_width[1],panel_width
    assert p.locator(".gp-row-main").first.is_visible()
    cfg.panel.screenshot(path=str(cfg.out/"changes.png"))
    find=p.get_by_label("筛选变更文件",exact=True)
    find.fill("样本09999")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text("样本09999.md")
    find.fill("notes")
    expect(rows).to_have_count(2)
    rows.first.click()
    expect(p.locator(".gp-diff")).to_contain_text("value")
    expect(rows.first).to_have_attribute("aria-expanded","true")
    button(p,"自动换行").click()
    expect(p.locator(".gp-diff.is-wrap")).to_have_count(1)
    rows.nth(1).click()
    expect(rows.first).to_have_attribute("aria-expanded","false")
    expect(rows.nth(1)).to_have_attribute("aria-expanded","true")
    expect(p.locator(".gp-diff")).to_have_count(1)
    staged=[args["staged"] for _,path,args in cfg.requests if path=="/api/git/diff"]
    assert staged==["true","false"],staged
    button(p,"填入提交说明").click()
    message=p.get_by_label("提交信息",exact=True)
    expect(message).to_have_value("更新 src/notes.ts")
    message.dispatch_event("keydown",{"key":"Enter","isComposing":True,"ctrlKey":True})
    expect(message).to_have_value("更新 src/notes.ts")
    button(p,"放弃更改 notes.ts").click()
    page.locator(".ui-dialog-footer").get_by_text("取消",exact=True).click()
    cfg.panel.screenshot(path=str(cfg.out/"diff.png"))
    print("git changes: 10,002 rows -> 66 mounted, MM sections, diff portal, folding, IME and discard cancel",flush=True)
    tab(p,"更改").press("ArrowRight")
    expect(tab(p,"历史")).to_have_attribute("aria-selected","true")
    p.locator(".gp-hist-row").click()
    expect(p.locator(".gp-cv-body")).to_have_text("详情行")
    p.locator(".gp-cv-file").click()
    expect(p.locator(".gp-diff")).to_contain_text("value")
    button(p,"返回历史").click()
    tab(p,"分支").click()
    expect(p.locator(".gp-list-row")).to_have_count(66)
    p.get_by_label("筛选分支").fill("item-124")
    expect(p.locator(".gp-list-row")).to_have_count(1)
    button(p,"新建分支").click()
    page.get_by_label("新分支名称",exact=True).fill("work/草稿")
    page.locator(".ui-dialog-footer").get_by_text("取消",exact=True).click()
    tab(p,"贮藏").click()
    p.locator(".gp-stash-toggle").click()
    expect(p.locator(".gp-stash-files")).to_contain_text("notes.ts")
    expect(p.locator(".gp-diff")).to_contain_text("value")
    button(p,"删除 stash@{0}").click()
    page.locator(".ui-dialog-footer").get_by_text("取消",exact=True).click()
    print("git history, branches, 125th remote branch, stash patch and deletion cancel passed",flush=True)
    tab(p,"更改").click()
    p.locator(".gp-branch-btn").click()
    sheet=page.locator(".wb-git-sheet")
    expect(sheet).to_contain_text("work/layout")
    sheet.press("Escape")
    expect(sheet).to_have_count(0)
    p.locator(".gp-repo-btn").click()
    sheet.get_by_text("嵌套工作区",exact=True).click()
    expect(p.locator(".gp-branch-label")).to_have_text("other")
    expect(p.locator(".gp-clean")).to_be_visible()
    button(p,"刷新状态").click()
    assert all(method=="GET" for method,_,_ in cfg.requests)
    print("branch picker, escape, multi-repo switching, clean state, refresh, GET-only synthetic requests passed",flush=True)
