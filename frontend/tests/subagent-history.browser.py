"""仅合成数据：派发消息定位仍在等待时切走再回来，旧请求不得吃掉新面板的补头。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote,parse_qs
import json,re,runpy
from playwright.sync_api import expect,sync_playwright

fixture=runpy.run_path(str(Path(__file__).parent/"sessions.browser.py"))
stamp=fixture["stamp"]
agent=dict(agent_id=91,name="示意任务",turn_id=None,task_id=77,task_title="核对目录",status="running",
           turn_status="running",created_at=stamp,updated_at=stamp,spawn_message_id=901,
           token_usage=713,files_count=3,message_count=2,
           workflow=dict(node_id=44,node_key="inspect",node_title="核对目录",kind="review",
                         status="running",attempt_no=1,flow_key="draft",program_id=5))
def message(n,text,who="agent"):
    return dict(id=n,session_id=30,thread_id=91,turn_id=30001,sender_type=who,sender_id=1,
                msg_type="text",content=dict(text=text),token_usage=0,created_at=stamp)

head=message(901,"请核对合成目录","user")
tail=message(1101,"合成任务执行中")
def data(items,older=False):
    return dict(items=items,context=[],has_before=older,has_after=False,revision=1,boundary_turn_ids=[],
                before_id=items[0]["id"] if items else None,after_id=items[-1]["id"] if items else None)

def run(browser,dist,out,before,fail=False):
    mode="failure" if fail else "ok"
    errors,blocked,around,reads=[],[],[],[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            blocked.append((req.method,u.path))
            return r.abort()
        if not u.path.startswith("/api/"):
            item=(dist/unquote(u.path.lstrip("/"))).resolve()
            if not item.is_relative_to(dist) or not item.is_file():return r.abort()
            return r.fulfill(path=item)
        if u.path.endswith("/subagents"):return r.fulfill(json=[agent])
        if u.path.endswith("/products"):return r.fulfill(json={"files":["synthetic.md"]})
        if u.path.endswith("/attempts"):return r.fulfill(json=[])
        query=parse_qs(u.query)
        if u.path.endswith("/messages/page") and query.get("thread_id")==["91"]:
            if "around_id" in query:
                assert query["around_id"]==["901"]
                around.append(r)
                return
            reads.append(sorted(query))
            if "before_id" in query:return r.fulfill(json=data([]))
            return r.fulfill(json=data([tail]))
        if u.path.endswith("/messages") and "thread_id" in query:return r.fulfill(json=[tail])
        return r.fulfill(json=fixture["fixture"](u.path))
    p=browser.new_page(viewport={"width":1560,"height":920},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:130]))
    p.set_default_timeout(11500)
    p.emulate_media(reduced_motion="reduce")
    def until(fn):
        for _ in range(200):
            if fn():return
            p.wait_for_timeout(30)
        assert fn(),(len(around),reads)
    try:
        p.goto("https://local.ui/index.html",timeout=90000)
        p.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
        pane=p.locator(".app-pane-right:not(.collapsed)")
        toggle=p.locator(".wc-slot-panel button").first
        if toggle.get_attribute("aria-expanded")!="true":toggle.click()
        pane.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
        p.locator('.rp-menu-add [data-panel-key="task-summary"]').click()
        summary=pane.locator(".wb-summary")
        summary.get_by_role("tab").nth(2).click()
        summary.get_by_text("工作流 · 核对目录").first.click()
        panel=pane.locator(".wb-agent")
        expect(panel).to_contain_text("合成任务执行中")
        until(lambda:len(around)==1)
        tabs=pane.locator(".rp-head")
        def swap():
            tabs.locator(".rp-tab[data-panel-key='task-summary']").first.click()
            expect(panel).not_to_be_visible()
            tabs.locator(".rp-tab[data-panel-key='subagent']").first.click()
            expect(panel).to_be_visible()
        count=len(reads)
        swap()
        until(lambda:len(reads)>count)
        p.wait_for_timeout(260)
        assert len(around)==1
        if fail:around[0].fulfill(json=data([]))
        else:around[0].fulfill(json=data([head]))
        retry=panel.get_by_text("任务消息加载失败，点击重试",exact=True)
        if before:
            p.wait_for_timeout(630)
            assert "请核对合成目录" not in panel.inner_text() and not retry.count()
        else:
            if fail:
                expect(retry).to_be_visible()
                retry.click()
                until(lambda:len(around)==2)
                around[-1].fulfill(json=data([head]))
            expect(panel).to_contain_text("请核对合成目录")
            expect(panel).to_contain_text("合成任务执行中")
            count=len(reads)
            swap()
            until(lambda:len(reads)>count)
            expect(panel).to_contain_text("请核对合成目录")
            p.wait_for_timeout(200)
            assert panel.inner_text().count("请核对合成目录")==1
            assert len(around)==(2 if fail else 1)
        assert not errors and not blocked
        return dict(mode=mode,pages=len(reads),around=len(around),showsTask="请核对合成目录" in panel.inner_text(),
                    errors=errors,blocked=blocked)
    except BaseException:
        print(mode,"around",len(around),"pages",reads,"blocked",blocked,"errors",errors,flush=True)
        print(p.locator(".app-pane-right").first.inner_text()[:310],flush=True)
        p.screenshot(path=str(out/(mode+"-failed.png")))
        raise
    finally:p.close()

if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--before",action="store_true")
    args=ap.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        rows=[]
        for fail in [False, True]:
            row=run(browser,args.dist.resolve(),args.out,args.before,fail)
            print(row,flush=True)
            rows.append(row)
        browser.close()
    (args.out/"subagent-history.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
