"""V59 real Vue settings entry over synthetic routes; never a real repository, API, Git or write."""
from pathlib import Path
from urllib.parse import unquote, urlsplit
import argparse
import re
import runpy
from playwright.sync_api import expect, sync_playwright

fixture=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
A,B="src/A.txt","src/B.txt"
member=[dict(rel="alpha",name="Alpha",branch="feat",dirty=True),
        dict(rel="beta",name="Beta",branch="feat",dirty=False)]
tree=dict(id=37,name="合成工作树",branch="feat",path="D:/mock/tree",dirty=True,
          parent_project_id=1,parent_path="D:/mock/main",repos=member,ahead=1,behind=0)
project=dict(id=1,name="演示项目",path="D:/mock/main",archived=False,is_worktree=False)
items=[dict(path=path,status="modified",binary=False,merged="existing preview "+path,
            conflict=(path==B),needs_manual=(path==B)) for path in (A,B)]


def scenario(p,dist):
    comparisons,previews,held,blocked,errors=[],[],[],[],[]
    hold_a=True
    legacy=False

    def payload(data):
        return dict(ok=True,version=1,basis="committed_heads",worktree_id=37,**data,
                    binary=False,base=None,ours="",theirs="<b>保留字面标签</b>")

    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.netloc!="local.ui":
            blocked.append((req.method,u.netloc,u.path))
            return r.abort()
        if req.method=="POST" and u.path=="/api/projects/worktrees/37/merge/preview":
            body=req.post_data_json
            previews.append(body)
            assert body.get("for_apply")==True and body["repo"] in ("alpha","beta")
            return r.fulfill(json=dict(ok=True,direction=body["direction"],base_branch="main",branch="feat",
                                      files=items,has_conflict=True,preview_id="original-ticket"))
        if req.method=="POST" and u.path=="/api/projects/worktrees/37/merge/file-readonly":
            body=req.post_data_json
            comparisons.append(body)
            assert set(body)=={"path","direction","repo"} and body["path"] in (A,B)
            assert body["repo"] in ("alpha","beta")
            if legacy:return r.fulfill(status=404,json={"detail":"synthetic old server"})
            if hold_a and body["path"]==A:
                held.append((r,body))
                return
            return r.fulfill(json=payload(body))
        if req.method!="GET":
            blocked.append((req.method,u.path))
            return r.abort()
        if u.path=="/api/projects":return r.fulfill(json=[project])
        if u.path=="/api/projects/1/worktrees":return r.fulfill(json=[tree])
        if u.path.startswith("/api/"):return r.fulfill(json=fixture(u.path,True))
        asset=(dist/unquote(u.path.lstrip("/"))).resolve()
        if asset.is_relative_to(dist) and asset.is_file():return r.fulfill(path=asset)
        return r.abort()

    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    p.set_default_timeout(8500)
    p.goto("http://local.ui/index.html")
    expect(p.locator(".wb-shell[data-native-shell=vue]")).to_be_visible()
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    p.locator('.wb-settings button[data-page="worktrees"]').click()
    row=p.locator(".wb-worktrees [data-tree='37']")
    modal=p.locator(".desk-form").filter(has=p.get_by_text("重新预览",exact=True))
    panel=p.get_by_role("region",name="已提交版本三方对照（只读）")
    def select_file(path):
        details=modal.locator("details").filter(has=p.locator("summary").filter(has_text=path))
        details.locator("summary").press("Enter")
        button=details.get_by_role("button",name="对照已提交版本："+path,exact=True)
        button.click()
        return button

    row.get_by_role("button",name="合并到主工作区",exact=True).click()
    expect(modal.locator("details")).to_have_count(2)
    assert not comparisons
    again=select_file(A)
    expect(panel.get_by_text("正在读取所选文件",exact=False)).to_be_visible()
    again.click()
    select_file(B)
    expect(panel.get_by_role("region",name="来源侧 · 工作树")).to_contain_text("<b>保留字面标签</b>")
    expect(panel.get_by_role("region",name="目标侧 · 主工作区")).to_contain_text("空文件")
    expect(panel.get_by_role("region",name="共同祖先")).to_contain_text("此提交中无此文件")
    expect(panel.locator("pre b")).to_have_count(0)
    assert len(comparisons)==2 and len(held)==1
    old,body=held.pop()
    with p.expect_response(lambda res:urlsplit(res.url).path.endswith("/file-readonly") and res.request.post_data_json["path"]==A):
        old.fulfill(json={**payload(body),"theirs":"旧 A 迟到，不允许显示"})
    p.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
    expect(panel.get_by_text(B,exact=True)).to_be_visible()
    expect(panel.get_by_text("旧 A 迟到",exact=False)).to_have_count(0)
    expect(modal.get_by_role("button",name="合并所选文件",exact=True)).to_be_disabled()

    modal.locator(".n-select").click()
    p.locator(".n-base-select-option").filter(has_text="Beta").click()
    expect(panel).to_have_count(0)
    expect(modal.locator("details")).to_have_count(2)
    hold_a=False
    select_file(A)
    expect(panel.get_by_role("region",name="来源侧 · 工作树")).to_be_visible()
    assert comparisons[-1]=={"direction":"to_main","repo":"beta","path":A}
    p.keyboard.press("Escape")
    expect(modal).not_to_be_visible()

    row.get_by_role("button",name="从主工作区更新",exact=True).click()
    expect(modal.locator("details")).to_have_count(2)
    select_file(B)
    expect(panel.get_by_role("region",name="来源侧 · 主工作区")).to_contain_text("<b>保留字面标签</b>")
    expect(panel.get_by_role("region",name="目标侧 · 工作树")).to_contain_text("空文件")
    legacy=True
    select_file(A)
    expect(panel.get_by_text("未尝试旧接口",exact=False)).to_be_visible()
    expect(panel.locator("pre")).to_have_count(0)
    assert comparisons[-1]=={"direction":"from_main","repo":"alpha","path":A}
    assert len(comparisons)==5 and len(previews)==3 and not blocked and not errors


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("dist",type=Path)
    args=parser.parse_args()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            scenario(browser.new_page(service_workers="block"),args.dist.resolve(strict=True))
        finally:
            browser.close()
