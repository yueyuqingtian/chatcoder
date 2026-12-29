"""Focused Vue integration of fork history. The browser never reaches a real service."""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs,urlsplit
from playwright.sync_api import Error,expect,sync_playwright
import json,re,runpy

F=runpy.run_path(str(Path(__file__).with_name("design")/"native-tools.browser.py"))
def session(id,project,title,parent=None):
    return dict(id=id,project_id=project,title=title,status="active",model_id=None,fork_parent_id=parent,
                fork_info=None if parent is None else {"version":1,"source_session_id":parent})
sessions=[session(1,1,"原会话"),session(2,1,"甲分支",1),session(3,2,"乙分支",4)]
def snapshot(sid,title):
    return dict(tasks=[dict(id=-1,session_id=sid,turn_id=110,title=title,status="completed"),
        dict(id=-2,session_id=sid,turn_id=110,title="不展示的隐藏任务",status="done",is_hidden=True)],
        workflows=[dict(id=-1,session_id=sid,origin_turn_id=110,title="只读流程",status="running")],
        nodes=[dict(id=-1,run_id=-1,title="只读步骤",status="paused")],
        writes=[{"path":"do-not-display.txt","new_content":"do-not-display-content"}])

def run(browser,dist,case):
    p=browser.new_page(viewport={"width":1300,"height":800},service_workers="block")
    p.set_default_timeout(8000)
    pending,reads,blocked,errors=[],[],[],[]
    header={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
             "access-control-allow-methods":"GET,OPTIONS"}
    def route(r):
        q=r.request
        u=urlsplit(q.url)
        if u.netloc=="local.ui" and q.method=="GET":
            file=(dist/u.path[1:]).resolve()
            if file.is_relative_to(dist) and file.is_file():
                return r.fulfill(path=file)
        if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/"):
            if q.method=="OPTIONS":
                return r.fulfill(status=204,headers=header)
            if q.method=="GET":
                if u.path=="/api/sessions":
                    return r.fulfill(json=sessions,headers=header)
                found=re.fullmatch(r"/api/sessions/(\d+)/fork-history",u.path)
                if found:
                    sid=int(found.group(1))
                    reads.append(sid)
                    if (case in ("switch","reopen") and len(reads)==1):
                        pending.append(r)
                        return
                    if case=="failure" and len(reads)==1:
                        return r.fulfill(status=404,json={"error":{"code":"fixture-not-found"}},headers=header)
                    return r.fulfill(json=snapshot(sid,"甲的有效快照" if sid==2 else "乙的有效快照"),headers=header)
                return r.fulfill(json=F["content"](u.path[4:],parse_qs(u.query)),headers=header)
        blocked.append([q.method,u.path])
        r.abort()
    p.route(re.compile(r"^https?://"),route)
    def websocket(ws):
        u=urlsplit(ws.url)
        if u.netloc!="127.0.0.1:19991" or not re.fullmatch(r"/ws/(?:global|sessions/[123])",u.path):
            blocked.append(["WS",u.path])
            ws.close()
            return
        ws.on_message(lambda _:ws.send('{"event":"sync.response","seq":0,"payload":{"current_seq":0}}'))
    p.route_web_socket(re.compile(r"^wss?://"),websocket)
    p.add_init_script(F["MOCK"])
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    try:
        p.goto("http://local.ui/index.html",timeout=60000)
        nav=lambda key:p.locator(f'[data-session-id="{key}"] .desk-open')
        menu=p.locator(".native-title .titlebar-more-btn")
        item=p.locator(".n-dropdown-option").filter(has_text=re.compile(r"^\s*分支历史\s*$"))
        box=p.locator(".native-composer textarea")
        modal=p.get_by_text("这是创建分支时保存的只读记录。",exact=False).locator("..")
        def open_view():
            menu.click()
            item.click()
            expect(modal).to_be_visible()
        nav(1).click()
        menu.click()
        expect(item).to_have_count(0)
        p.keyboard.press("Escape")
        nav(2).click()
        box.fill("仍是甲分支草稿")
        assert not reads
        open_view()
        if case=="failure":
            expect(modal.get_by_role("alert")).to_contain_text("未显示记录")
            expect(modal.get_by_text("这类历史记录为空。")).to_have_count(0)
            modal.get_by_role("button",name="重新读取").click()
        elif case in ("switch","reopen"):
            expect(modal.get_by_role("status")).to_contain_text("正在读取")
            for _ in range(80):
                if pending:break
                p.wait_for_timeout(20)
            assert len(pending)==1
            if case=="switch":
                # Mimic app navigation from a trusted keyboard/host action while the modal is open.
                nav(3).evaluate("b=>b.click()")
            else:
                p.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            open_view()
            try:pending[0].fulfill(json=snapshot(2,"甲的旧回执不能显示"),headers=header)
            except Error:pass  # the AbortSignal may already have cancelled it
        expect(modal).to_contain_text("乙的有效快照" if case=="switch" else "甲的有效快照")
        expect(modal).not_to_contain_text(re.compile("旧回执不能显示|不展示的隐藏任务|do-not-display"))
        modal.get_by_role("button",name=re.compile("工作流")).click()
        expect(modal).to_contain_text("只读流程")
        expect(modal).to_contain_text("进行中")
        modal.get_by_role("button",name=re.compile("步骤")).click()
        expect(modal).to_contain_text("只读步骤")
        expect(modal.get_by_role("button",name=re.compile("恢复|运行|发送"))).to_have_count(0)
        p.get_by_role("button",name="关闭",exact=True).last.click()
        expect(modal).to_have_count(0)
        if case!="switch":expect(box).to_have_value("仍是甲分支草稿")
        assert reads=={"normal":[2],"failure":[2,2],"switch":[2,3],"reopen":[2,2]}[case],reads
        assert not blocked and not errors,(blocked,errors)
        return dict(case=case,reads=reads,blocked=blocked,errors=errors)
    finally:
        p.close()

if __name__=="__main__":
    a=ArgumentParser()
    a.add_argument("dist",type=Path)
    a.add_argument("out",type=Path)
    args=a.parse_args()
    args.dist=args.dist.resolve(strict=True)
    assert __debug__ and not args.out.resolve().is_relative_to(args.dist)
    args.out.mkdir(parents=True)
    build=F["bind"](args.dist)
    rows=[]
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True,args=["--disable-background-networking"])
        try:
            for case in ("normal","failure","switch","reopen"):
                rows.append(run(b,args.dist,case))
                print(case,"ok",flush=True)
        finally:
            b.close()
            assert F["bind"](args.dist)==build
            (args.out/"result.json").write_text(json.dumps(dict(passed=len(rows)==4,rows=rows,build=build),indent=2,ensure_ascii=False)+"\n",encoding="utf8")

