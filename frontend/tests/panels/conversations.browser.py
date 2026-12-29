"""右栏真实装配专项验收。Playwright 仅使用合成内存主/侧会话，不运行命令、后端或真实 IPC。"""
from pathlib import Path
from urllib.parse import unquote, urlsplit
from argparse import ArgumentParser
from datetime import datetime,timezone,timedelta
import re
import runpy
from playwright.sync_api import sync_playwright, expect

shared = runpy.run_path(str(Path(__file__).parents[1]/"sessions.browser.py"))
fixture = shared["fixture"]

def button(root,name):
    return root.get_by_role("button",name=name,exact=True)

def run(dist,out,ordinary=False):
    out.mkdir(exist_ok=True,parents=True)
    errors, unexpected, writes=[], [], []
    now=(datetime.now(timezone.utc)-timedelta(minutes=2)).isoformat()
    workflow={"node_id":44,"node_key":"inspect","node_title":"核对目录","kind":"review","status":"running",
      "attempt_no":2,"rework_round":1,"mode":"review","verdict":"rework","summary":"**合成**记录",
      "flow_key":"draft","flow_title":"目录与核对","program_id":5,"program_title":"样本流程",
      "detail":{"plan":["比对目录"],"verification":["检查名称"],"issues":[
        {"severity":"blocker" if i==3 else "minor","file":"sample.md","line":i+1,
         "problem":"合成问题"+str(i),"fix_hint":"更新名称"} for i in range(4)]}}
    agent={"agent_id":91,"name":"离线检查","turn_id":None,"task_id":77,"task_title":"核对目录",
           "status":"running","turn_status":"running","created_at":now,"updated_at":now,
           "token_usage":713,"files_count":3,"message_count":1,"workflow":workflow}
    side=[dict(shared["sessions"][0],id=i,title="侧边测试"+str(i),side_parent_id=30) for i in (101,102)]
    def route(route):
        req=route.request
        u=urlsplit(req.url)
        path,method=u.path,req.method
        if u.hostname!="local.ui":
            unexpected.append(u.hostname)
            return route.abort()
        if not path.startswith("/api/"):
            asset=(dist/unquote(path.lstrip("/"))).resolve()
            if method!="GET" or not asset.is_relative_to(dist) or not asset.is_file():
                return route.abort()
            return route.fulfill(path=asset)
        if method!="GET":
            writes.append((method,path))
            if method=="POST" and path=="/api/workflows/5/nodes/draft/inspect/note":
                assert req.post_data_json=={"content":"核对这两处"}
                return route.fulfill(json={"ok":True})
            if method=="POST" and path.endswith("/subagents/91/cancel"):
                agent["status"]="cancelled"
                workflow["status"]="cancelled"
                return route.fulfill(json={"result":"cancelled"})
            if method=="POST" and path.endswith("/side-sessions"):
                child=dict(side[-1],id=103,title="合成测试会话")
                side.append(child)
                return route.fulfill(json=child)
            if method=="DELETE" and path=="/api/sessions/103":
                side.pop()
                return route.fulfill(json={"ok":True})
            unexpected.append((method,path))
            return route.abort()
        if path.endswith("/products"):
            return route.fulfill(json={"files":["docs/产物"+str(i)+".md" for i in range(61)]+["./docs\\产物2.md"]})
        if path.endswith("/subagents"):
            return route.fulfill(json=[agent])
        if path=="/api/workflows/5/nodes/draft/inspect/attempts":
            return route.fulfill(json=[{"attempt_no":1,"status":"failed","mode":"fresh","started_at":now,
                                       "ended_at":now,"reason":"合成测试重试"}])
        if path.endswith("/side-sessions"):
            return route.fulfill(json=side)
        if "thread_id" in u.query and path.endswith("/messages/page"):
            return route.fulfill(json={"items":[],"context":[],"has_before":False,"has_after":False,
                "before_id":None,"after_id":None,"revision":0,"boundary_turn_ids":[]})
        if "thread_id" in u.query and path.endswith("/messages"):
            return route.fulfill(json=[])
        match=re.fullmatch(r"/api/turns/sessions/(10[123])(/messages)?",path)
        if match:
            sid=int(match[1])
            turns,msgs=shared["history"](sid)
            msgs[1]["content"]["text"]="侧会话合成回复 "+str(sid)
            return route.fulfill(json=msgs[:2] if match[2] else turns[:1])
        for row in side:
            if path=="/api/sessions/"+str(row["id"]):
                return route.fulfill(json=row)
        # 其他子会话只请求合成目录中配置的展示用元数据；不读取真实会话。
        if re.fullmatch(r"/api/turns/sessions/10[123]/.*",path):
            return route.fulfill(json=fixture(re.sub(r"/sessions/10[123]/","/sessions/1/",path)))
        return route.fulfill(json=fixture(path))

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1560,"height":920},service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        page.on("console",lambda m:errors.append(m.text[:160]) if m.type=="error" else None)
        page.set_default_timeout(10000)
        pane=page.locator(".app-pane-right:not(.collapsed)")
        def show(key):
            pane.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
            page.locator('.rp-menu-add [data-panel-key="'+key+'"]').click()
        try:
            if ordinary:assert not (dist/"performance.html").exists()
            entry="index.html" if ordinary else "performance.html?panels=1"
            page.goto("https://local.ui/"+entry,timeout=90000)
            page.locator(".wb-shell").wait_for()
            page.locator(".sb-session-title").first.click()
            page.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
            toggle=page.locator(".wc-slot-panel button").first
            if toggle.get_attribute("aria-expanded")!="true":
                toggle.click()
            show("task-summary")
            summary=pane.locator(".wb-summary")
            summary.get_by_text("61 份产物",exact=True).click()
            expect(summary.get_by_role("tab").nth(1)).to_be_focused()
            expect(summary.locator(".ts-rows .btn-summary-row")).to_have_count(32)
            summary.get_by_label("筛选产物",exact=True).fill("产物60")
            expect(summary.locator(".ts-rows .btn-summary-row")).to_have_count(1)
            expect(summary.locator(".ts-row-note")).to_have_text("docs")
            summary.get_by_role("tab").nth(1).press("ArrowRight")
            expect(summary.get_by_role("tab").nth(2)).to_be_focused()
            section=summary.locator(".btn-summary-heading").first
            section.click()
            expect(section).to_have_attribute("aria-expanded","false")
            section.click()
            expect(section).to_have_attribute("aria-expanded","true")
            summary.get_by_text("工作流 · 核对目录").click()
            print("summary: path dedup, search, pagination, keyboard, folding, agent target passed",flush=True)

            agent_view=pane.locator(".wb-agent")
            expect(agent_view.locator(".subagent-panel-meta").filter(has_text="已用")).to_have_text(re.compile(r"已用 [2-9] 分 \d+ 秒"))
            button(agent_view,"详情").click()
            expect(agent_view.locator(".subagent-panel-details")).to_contain_text("713 tokens")
            button(agent_view,"工作流详情").click()
            detail=agent_view.locator(".subagent-wf-detail")
            expect(detail.locator(".wf-issue-text").first).to_have_text("合成问题3")
            button(detail,"展开全部 4 条").click()
            expect(detail.locator(".wf-issue-text")).to_have_count(4)
            button(detail,"尝试记录 · 2 次").click()
            detail.get_by_text("合成测试重试").wait_for()
            page.screenshot(path=str(out/"agent.png"))
            page.keyboard.press("Escape")
            detail.wait_for(state="hidden")
            note=agent_view.get_by_label("补充说明（下一步生效）",exact=True)
            note.fill("核对这两处")
            note.evaluate("""e=>e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))""")
            assert not writes
            note.press("Enter")
            agent_view.get_by_text("已加入，下一步生效").wait_for()
            button(agent_view,"终止").click()
            box=page.locator(".n-dialog")
            button(box,"取消").click()
            box.wait_for(state="hidden")
            assert len(writes)==1
            button(agent_view,"终止").click()
            button(box,"终止").click()
            expect(agent_view.locator(".subagent-panel-status")).to_contain_text("已停止")
            print("subagent: facts, workflow, issue order, attempt history, IME, note and stop confirmation passed",flush=True)

            show("side")
            chat=pane.locator(".wb-side")
            tabs=chat.get_by_role("tab")
            expect(tabs).to_have_count(2)
            expect(chat.locator(".sd-body")).to_contain_text("侧会话合成回复 102")
            tabs.last.press("Home")
            expect(tabs.first).to_be_focused()
            expect(chat.locator(".sd-body")).to_contain_text("侧会话合成回复 101")
            assert "侧会话合成回复 102" not in chat.locator(".sd-body").inner_text()
            quote=button(chat,"引用主对话上下文")
            quote.click()
            picker=chat.locator(".wb-side-picker")
            expect(picker.locator(".sd-pick")).to_have_count(20)
            button(picker,"全选").click()
            expect(picker.locator(".sd-picker-count")).to_have_text("已选 50 轮")
            button(picker,"取消全选").click()
            picker.locator(".sd-pick").first.click()
            page.screenshot(path=str(out/"quote.png"))
            button(picker,"引用到提问").click()
            expect(chat.locator(".sd-context")).to_contain_text("已引用主对话 1 轮")
            tabs.first.press("End")
            expect(chat.locator(".sd-context")).to_have_count(0)
            quote.click()
            expect(picker.locator(".sd-picker-count")).to_have_text("已选 0 轮")
            page.keyboard.press("Escape")
            picker.wait_for(state="hidden")
            tabs.first.click()
            button(chat,"取消引用").click()
            expect(chat.locator(".sd-context")).to_have_count(0)
            button(chat,"新建侧边会话").click()
            expect(tabs).to_have_count(3)
            button(chat,"删除侧边会话").click()
            page.locator(".ui-dialog-footer .btn-danger").click()
            expect(tabs).to_have_count(2)
            assert len(writes)==4 and not errors and not unexpected,(writes,errors,unexpected)
            print("side: scope, keyboard, quotes, no cross-session leakage, create and delete passed",flush=True)
        except Exception:
            print("errors:",errors[:3],"blocked:",unexpected[:4],"mock writes:",writes[-4:],flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--ordinary",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out,args.ordinary)
