"""plan-core4-1228：旧服务只回整份贮藏补丁，真实共享组件仍要准确定位单个文件。"""
from playwright.sync_api import expect
from panel_fixture import open_panel, root, status

paths=["src/第一个 文件.ts","src/第二项.ts","src/x.ts","src/第三项.ts","docs/终稿.md"]
stamp="2026-12-01T09:08:07Z"
record=dict(sha="a"*40,short="aaaaaaa",author="离线验收",date=stamp,subject="修正文件预览",
            parents=[],refs=[dict(name="main",kind="head")])
files=[dict(path=p,code="M",old_path=None,additions=1,deletions=1) for p in paths]

def patch(p):
    return f"diff --git a/{p} b/{p}\n--- a/{p}\n+++ b/{p}\n@@ -1 +1 @@\n-原有内容\n+文件改动 {paths.index(p)+1}\n"

def api(method,path,args,req):
    if method!="GET":return None
    if path=="/api/git/repos":
        return [dict(rel="",name="验收仓库",path=root,is_root=True,branch="main",detached=False,ahead=0,behind=0,changes=0)]
    if path=="/api/git/status":return status()
    if path=="/api/git/log":return [record]
    if path=="/api/git/commit":return dict(record,files=files,merge=False,email="",message="修正文件预览",additions=5,deletions=5)
    if path=="/api/git/commit/diff":
        p=args["path"]
        return dict(path=p,text=patch(p),truncated=False,binary=False,new=False)
    if path=="/api/git/stashes":return [dict(ref="stash@{0}",index=0,message="检查单文件",date=stamp,sha="b"*40,branch="main")]
    if path=="/api/git/stash/show":
        return dict(ref="stash@{0}",index=0,files=files,stat="",patch="".join(map(patch,paths)),truncated=False)

with open_panel("git",api,ordinary=True) as cfg:
    p=cfg.panel.locator(".wb-git-host .wb-git")
    for tab,sel,shot in [("历史",".gp-hist-row","history"),("贮藏",".gp-stash-toggle","stash")]:
        p.get_by_role("tab",name=tab).click()
        p.locator(sel).click()
        rows=p.locator(".gp-cv-file")
        expect(rows).to_have_count(5)
        for i in (4,0,1,0):
            rows.nth(i).click()
            diff=rows.nth(i).locator("..").locator(".gp-diff")
            expect(diff).to_contain_text(f"文件改动 {i+1}")
            expect(p.locator(".gp-diff")).to_have_count(1)
            cfg.page.mouse.move(3,3)
            cfg.page.wait_for_timeout(410)
            expect(diff).to_be_visible()
            assert diff.inner_text().count("文件改动")==1
            assert diff.bounding_box()["height"]>15
        if tab=="贮藏":
            expect(p.locator(".gp-stash-stat")).to_contain_text("+5")
            expect(p.locator(".gp-stash-stat")).not_to_contain_text("二进制")
        cfg.panel.screenshot(path=str(cfg.out/(shot+".png")))
        print(tab,"通过",flush=True)
    assert all(method=="GET" for method,_,_ in cfg.requests)
