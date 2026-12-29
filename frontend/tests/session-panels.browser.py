"""会话工具栏 6 项：真实 index.html，UI 指定主项目，数据全为内存示意。绝不触及真实仓库/命令。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit,parse_qs
import json,re,runpy
from playwright.sync_api import expect,sync_playwright

fake=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
stamp=fake["stamp"]
def rows():
    return [dict(id=i+1,session_id=30,turn_id=30050,parent_task_id=1,kind="step",is_hidden=False,
        title="核对步骤 %04d"%i,note="",agent_id=201 if i==52 else None,
        status="done" if i<50 else "pending",priority=0,artifact_ids=None) for i in range(135)]
def people():
    return [dict(agent_id=i,name="示意成员 "+str(i),status=status,turn_id=30050 if i==201 else None,
        turn_status="completed",created_at=stamp,updated_at=stamp,task_id=i,task_title="检查示例",
        token_usage=30,files_count=0,message_count=1)
        for i,status in [(201,"running"),(202,"pending"),(203,"failed"),(204,"cancelled")]]+[
        dict(agent_id=i,name="归档成员 "+str(i),status="completed",turn_id=None,task_id=i,message_count=1)
        for i in range(210,411)]
def flows():
    # 与 store_view.list_programs / load_program 的正式响应一致。换成 generic
    # 必须被详情拒绝；该负例由 workflow-drafts.test.mjs 明确约束。
    return [dict(id=i,session_id=30,title="版本核验 "+str(i),status="running" if i==710 else
        "failed" if i==711 else "succeeded",progress=dict(total=8,done=3 if i==710 else 8),
        goal="文件示意",rationale="",kind="program",parent_run_id=None,workspace="sample",isolation="none",token_used=120,
        token_budget=2000,last_seq=0,plan_rev=0,resume_count=0,rework_total=0,
        created_at=stamp,updated_at=stamp) for i in range(710,762)]


def run(browser,dist,out,before=False,legacy=False,english=False,count=0,unbounded=False):
    mode=("legacy" if legacy else "vue")+("-en" if english else "")
    if count:mode+="-window"+("-before" if unbounded else "")
    blocked,errors,seen,stops=[],[],[],[]
    path="ai/chatcoder-plan-30-30050.md"
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        key=url.path
        if url.hostname!="local.ui":
            blocked.append([req.method,url.hostname])
            return r.abort()
        if req.method=="POST" and key=="/api/sessions/30/bg-processes/sample-32/stop":
            stops.append(r)
            return
        if req.method!="GET":
            blocked.append([req.method,key])
            return r.abort()
        if not key.startswith("/api/"):
            item=(dist/unquote(key.lstrip("/"))).resolve()
            if not item.is_relative_to(dist) or not item.is_file():return r.abort()
            return r.fulfill(path=item)
        seen.append(key)
        if key=="/api/git/diff-stat":
            repo=dict(rel="",name="样本仓库",branch="main",detached=False,oid=None,ahead=4,behind=1,files=1)
            return r.fulfill(json=dict(repos=[repo],files=1,additions=25,deletions=9))
        if key in ("/api/git/status","/api/git/status-all"):
            return r.fulfill(json=dict(root="D:/sample",branch="main",state="normal",staged=[],unstaged=[],
                conflicts=[],untracked=[],clean=True,detached=False,ahead=0,behind=0,oid=None,upstream=None,repos=[]))
        if key=="/api/git/repos":
            return r.fulfill(json=[dict(rel="",name="样本仓库",branch="main",detached=False)])
        if key=="/api/workflows/710":return r.fulfill(json=dict(run=flows()[0],flows=[]))
        if key in ("/api/projects/1/tree","/api/preview/children"):
            return r.fulfill(json=dict(path="D:/sample",children=[]))
        if key=="/api/git/branches":
            return r.fulfill(json=dict(local=[dict(name="main",current=True)],remote=[]))
        if key.endswith("/read-file"):
            return r.fulfill(json=dict(path=path,content="# 虚拟计划样例\n\n标题下的段落",size=120,truncated=False))
        if key=="/api/turns/sessions/30":
            turns=fake["history"](30)[0]
            turns[-1].update(plan_doc_path=path,plan_status="proposed",summary="核对示例")
            return r.fulfill(json=turns)
        if count and key=="/api/turns/sessions/30/tasks":
            base=rows()[0]
            return r.fulfill(json=[dict(base,id=i+1,status="done" if i%2 else "pending",title="步骤 %05d"%i)
                for i in range(count)])
        if count and key=="/api/turns/sessions/30/subagents":
            base=people()[0]
            return r.fulfill(json=[dict(base,agent_id=5000+i,task_id=5000+i,name="成员 %05d"%i,turn_id=None)
                for i in range(count)])
        if count and key=="/api/sessions/30/workflows":
            base=flows()[0]
            return r.fulfill(json=[dict(base,id=i+1,title="工作流 %05d"%i) for i in range(count)])
        if count and key=="/api/sessions/30/bg-processes":
            return r.fulfill(json=dict(items=[dict(shell_id="sample-"+str(i),command="后台 %05d"%i,
                cwd="D:/sample",elapsed=6) for i in range(count)]))
        if key=="/api/turns/sessions/30/tasks":return r.fulfill(json=rows())
        if key=="/api/turns/sessions/30/subagents":return r.fulfill(json=people())
        if key=="/api/sessions/30/workflows":return r.fulfill(json=flows())
        if key=="/api/sessions/30/bg-processes":
            return r.fulfill(json=dict(items=[dict(shell_id="sample-32",command="演示任务标签\n第二行",cwd="D:/sample",elapsed=6)]))
        if key.endswith("/messages/page") and "thread_id" in url.query:
            return r.fulfill(json=dict(items=[],context=[],has_before=False,has_after=False,
                before_id=None,after_id=None,revision=1,boundary_turn_ids=[]))
        return r.fulfill(json=fake["fixture"](key))

    p=browser.new_page(viewport={"width":1840,"height":950},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    p.emulate_media(reduced_motion="reduce")
    p.set_default_timeout(10000)
    if english:p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'en',globalFontSize:18}))")
    tool=p.locator(".chat-panel .tcard-card-body").first
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=80000)
        p.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
        p.locator(".chat-panel .tcard-capsule").press("Enter")
        expect(tool.locator(".tcard-sec")).to_have_count(5 if before else 6)
        expect(tool).to_contain_text("虚拟计划样例")
        if count:
            samples=[]
            bound=62
            total=tool.locator(".tcard-row").count()
            for tag,title in [("process","步骤"),("subagent","成员"),("workflow","工作流"),("bgtask","后台")]:
                panel=tool.locator("[data-session-panel="+tag+"]")
                if unbounded:
                    expect(panel.locator(".tcard-row")).to_have_count(count)
                    samples.append(dict(name=tag,rows=count))
                    continue
                scroll=panel.locator(".tcard-window")
                expect(scroll).to_have_attribute("data-window-total",str(count))
                assert scroll.evaluate("e=>e.scrollHeight<=e.clientHeight+1")
                for key,idx in (("End",count-1),("Home",0),("ArrowDown",1),("End",count-1)):
                    if key=="End":scroll.press(key)
                    else:p.keyboard.press(key)
                    hit=scroll.locator('[data-window-item="'+str(idx)+'"]')
                    expect(hit).to_contain_text(title+" %05d"%idx)
                    expect(hit).to_be_in_viewport()
                    metrics=hit.evaluate("""el=>{
                        const p=el.closest('.tcard-card-body').getBoundingClientRect(),r=el.getBoundingClientRect();
                        return [el.contains(document.activeElement),r.top-p.top,p.bottom-r.bottom,r.height,
                            document.activeElement?.tagName,document.activeElement?.className];
                    }""")
                    assert metrics[0] and min(metrics[1:3])>=-2 and metrics[3]>=20,(tag,key,idx,metrics)
                    actual=tool.locator(".tcard-window-slot").count()
                    assert 1<=actual<=bound,(tag,actual)
                    samples.append(dict(name=tag,key=key,index=idx,totalMounted=actual,rowHeight=metrics[3]))
            assert not errors and not blocked and not stops,(errors,blocked,len(stops))
            tool.screenshot(path=str(out/(mode+"-body.png")))
            return dict(mode=mode,perGroup=count,initialRows=total,samples=samples,errors=errors,blocked=blocked)
        expect(tool).to_contain_text("核对步骤")
        expect(tool).to_contain_text("演示任务标签")
        if not before:expect(tool).to_contain_text("版本核验 710")
        expect(tool).to_contain_text("示意成员 201")
        expect(tool.locator(".tcard-diffstat")).to_contain_text("+25-9")
        labels=tool.locator(".tcard-sec-label").all_inner_texts()
        native=tool.locator("[data-session-panel]").evaluate_all("els=>els.map(e=>e.dataset.sessionPanel).sort()")
        assert native==([] if before or legacy else ["bgtask","git","plan","process","subagent","workflow"]),native
        tool.screenshot(path=str(out/(mode+"-body.png")))
        reads=seen.count("/api/sessions/30/workflows")
        assert reads==(0 if before else 1),reads
        pages,opened,heads={},[],[]
        if not before:
            sections=tool.locator(".tcard-sec")
            git,plan,process,agent,flow,bg=[sections.nth(i) for i in range(6)]
            if not legacy:
                heads=tool.locator(".tcard-sec-head").evaluate_all("""els=>els.map(el=>({
                    text:el.innerText.replace(/\\s+/g,' '),wide:Math.max(0,el.scrollWidth-el.clientWidth)
                }))""")
                assert all(i["wide"]<=1 for i in heads),heads
                if english:
                    assert not any(re.search("[一-鿿]",i["text"]) for i in heads),heads
                    expect(bg.locator(".tcard-bg-elapsed")).to_have_text(re.compile(r"^\d+s$"))
                hover=process.locator(".tcard-row-fold").first
                hover.hover()
                expect(p.locator(".tcard-fold-pop:visible .tcard-fold-head")).to_contain_text("1–50")
                p.mouse.move(30,630)
                expect(p.locator(".tcard-fold-pop:visible")).to_have_count(0)
                for panel,index,n in ((process,0,50),(process,1,80),(agent,0,1),(agent,1,203),(flow,0,51)):
                    trigger=panel.locator(".tcard-row-fold").nth(index)
                    expect(trigger).to_contain_text(str(n))
                    trigger.press("Enter")
                    pop=p.locator(".tcard-fold-pop:visible")
                    items=pop.locator(".tcard-fold-item")
                    expect(items).to_have_count(min(n,12))
                    if n>12:
                        first=items.first.text_content()
                        pager=pop.locator(".tcard-page")
                        expect(pager).to_contain_text("1 / "+str((n+11)//12))
                        pager.locator("button").last.click()
                        expect(pager).to_contain_text("2 / ")
                        assert items.first.text_content()!=first
                        pager.locator("button").first.click()
                        expect(items.first).to_have_text(first)
                    pages[str(n)]=items.count()
                    pop.locator(".tcard-fold-list").press("Escape")
                    expect(pop).not_to_be_visible()
                    expect(trigger).to_be_focused()
                expect(flow.locator(".tcard-row-fold")).to_contain_text("ended" if english else "已结束")
                heading=agent.locator(".tcard-sec-head")
                heading.press("Enter")
                expect(agent.locator("[data-session-panel]")).to_have_count(0)
                heading.press("Enter")
                expect(agent.locator("[data-session-panel]")).to_have_count(1)
            branch=git.locator(".tcard-branch-row")
            branch.press("Enter")
            expect(p.locator(".tcard-br-list [role=option]")).to_contain_text("main")
            p.keyboard.press("Escape")
            expect(branch).to_have_attribute("aria-expanded","false")
            stop=bg.locator(".tcard-bg-stop")
            with p.expect_request(lambda req:req.url.endswith("/bg-processes/sample-32/stop")):
                stop.click()
            expect(stop).to_be_disabled()
            stop.evaluate("el=>el.click()")
            p.wait_for_timeout(100)
            assert len(stops)==1,len(stops)
            stops[0].fulfill(json=dict(ok=True,stopped=True,returncode=0))
            expect(tool).not_to_contain_text("演示任务标签")
            def click_target(button,key):
                button.click()
                active=p.locator(".rp-tab[aria-selected=true]")
                expect(active).to_have_attribute("data-panel-key",key)
                opened.append(key)
            click_target(plan.locator("button.tcard-row"),"files")
            click_target(process.locator(".tcard-owner").first,"subagent")
            click_target(git.locator(".tcard-diffstat"),"git")
            click_target(agent.locator(".is-running").first,"subagent")
            click_target(flow.locator(".is-running").first,"workflow")
            expect(p.locator(".wf-panel").first).to_contain_text("版本核验 710")
            assert seen.count("/api/workflows/710")>=1
        assert not blocked and not errors,(blocked,errors)
        return dict(mode=mode,labels=labels,native=native,workflowReads=reads,foldSizes=pages,tabs=opened,stops=len(stops),headings=heads,errors=errors,blocked=blocked)
    except BaseException:
        print(mode,errors,blocked,len(stops),sorted(set(seen))[-35:],flush=True)
        print(tool.inner_text()[:390] if tool.count() else "card missing",flush=True)
        p.screenshot(path=str(out/(mode+"-failed.png")))
        raise
    finally:p.close()

if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--before",action="store_true")
    ap.add_argument("--legacy",action="store_true")
    ap.add_argument("--english",action="store_true")
    ap.add_argument("--window",type=int,default=0)
    ap.add_argument("--unbounded",action="store_true")
    args=ap.parse_args()
    if args.window:assert 100<=args.window<=5000 and not args.before and not args.legacy
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        result=run(browser,args.dist.resolve(),args.out,args.before,args.legacy,args.english,args.window,args.unbounded)
        print(result,flush=True)
        browser.close()
    (args.out/("session-panels-"+result["mode"]+".json")).write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
