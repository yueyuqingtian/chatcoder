"""工作树受控入口：延迟、取消、切换会话、加载失败重试；不允许真实网络或写操作。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
from playwright.sync_api import sync_playwright,expect
import json,re,runpy

sample=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
base=dict(id=1,name="项目",path="D:/sample",archived=False,pinned=False,rules_docs=None,auto_scan_rules=False)
branch=dict(base,id=221,name="副本",path="D:/sample-copy",parent_project_id=1,is_worktree=True,worktree_branch="qa")


def run(browser,dist,out,legacy=False,retry=False):
    mode="legacy" if legacy else ("retry" if retry else "vue")
    held={}
    errors,blocked,reads,seen=[],[],[],[]
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        if url.hostname!="local.ui" or req.method!="GET":
            blocked.append([req.method,url.path])
            return r.abort()
        if url.path=="/api/projects":return r.fulfill(json=[base,branch])
        if re.fullmatch(r"/api/projects/(?:1/repo-candidates|worktrees/221/repos)",url.path):
            reads.append(url.path)
            return r.fulfill(json=[])
        if url.path.startswith("/api/"):
            return r.fulfill(json=sample["fixture"](url.path))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():return r.abort()
        if item.suffix==".js":seen.append(item.name)
        part=re.fullmatch(r"worktree(Create|Merge)View-[\w_-]+\.js",item.name)
        if part:
            held[part[1].lower()]=(r,item)
            return
        return r.fulfill(path=item)
    p=browser.new_page(viewport={"width":1480,"height":900},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:180]))
    p.emulate_media(reduced_motion="reduce")
    p.set_default_timeout(8500)
    waiting=p.locator("[data-tree-wait]")
    def pending(key):
        for _ in range(120):
            if key in held:break
            p.wait_for_timeout(35)
        assert key in held,seen[-18:]
        expect(waiting).to_have_attribute("data-tree-wait",key)
        assert not reads,reads
        return held[key]
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=78000)
        p.locator(".sb-project-name").first.wait_for()
        titles=p.locator(".sb-session-title")
        if not titles.count():p.locator(".sb-project-name").first.click()
        titles.filter(has_text="工作记录 30").first.click()
        flow=p.locator(".chat-panel .message-flow").first
        expect(flow).to_contain_text("摘要 30 轮次 50")
        assert not held and not any(x.startswith(("MergeDialog-","WorktreeCreateDialog-")) for x in seen)
        opener=p.locator(".tb-wt-btn").first
        opener.click()
        req,asset=pending("create")
        if retry:
            req.abort()
            expect(waiting).to_have_attribute("role","alert")
            p.get_by_role("button",name="重试",exact=True).first.click()
        else:
            # 主项目可以被其他窗口的事件切换；不要让旧标题的异步操作转移到新会话。
            titles.filter(has_text="工作记录 29").first.evaluate("el=>el.click()")
            expect(waiting).to_have_count(0)
            req.fulfill(path=asset)
            expect(flow).to_contain_text("摘要 29 轮次 50")
            p.wait_for_timeout(180)
            expect(p.locator('[role=dialog][data-state=open]')).to_have_count(0)
            opener.click()
        dialog=p.get_by_role("dialog",name="新建工作树")
        expect(dialog.locator("input").first).to_be_visible()
        expect(dialog).to_contain_text("工作记录 30" if retry else "工作记录 29")
        p.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        copy=p.locator(".sb-project").filter(has_text="副本").first
        copy.locator('.sb-project-actions[aria-haspopup="menu"]').first.press("Enter")
        p.get_by_text("合并到主工作区",exact=True).first.click()
        req,asset=pending("merge")
        p.keyboard.press("Escape")
        expect(waiting).to_have_count(0)
        req.fulfill(path=asset)
        p.wait_for_timeout(350)
        expect(p.locator('[role=dialog][data-state=open]')).to_have_count(0)
        assert len(held)==2 and not errors and not blocked and not reads,(errors,blocked,reads)
        return dict(mode=mode,imports=sorted(held),lateRead=reads,blocked=blocked,errors=errors)
    except BaseException:
        print(mode,sorted(held),errors,blocked,reads,seen[-20:],flush=True)
        p.screenshot(path=str(out/(mode+".png")))
        raise
    finally:p.close()


if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    args=ap.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        rows=[]
        for opt in ({},{"legacy":True},{"retry":True}):
            row=run(browser,args.dist.resolve(),args.out,**opt)
            print(row,flush=True)
            rows.append(row)
        browser.close()
    (args.out/"lazy-worktree.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
