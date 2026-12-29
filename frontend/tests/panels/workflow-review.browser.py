"""只读取合成评估与确认状态；任何提交都被拦截并判失败。真实工作流及文件系统均不访问。"""
import json
import sys
from panel_fixture import button, open_panel
from playwright.sync_api import expect

if not __debug__:
    raise SystemExit("请启用断言")
def take(flag):
    if flag in sys.argv:
        sys.argv.remove(flag)
        return True
    return False

legacy=take("--legacy")
ordinary=take("--ordinary")
before=take("--before")
native=not legacy and not before
kinds=["review","scope_violation","integration","gate","conflict","draft","paused"]
stamp="2026-12-02T09:08:07Z"
titles=["检查通知与周报","核对变更范围","查看合并结果","核准新内容","文字变更对比","调整摘要","资料整理"]
files=["notes/项目记录/"+str(i).zfill(4)+".md" for i in range(83)]
issues=[{"severity":"minor","problem":"检查第 "+str(i)+" 节的段间距"} for i in range(56)]
issues.append({"severity":"blocker","problem":"通知标题缺少本周日期","file":"src/home/title.ts","line":57,
    "fix_hint":"在标题内显示周一的日期。"})
def make(i):
    kind=kinds[i]
    phase=kind if kind in ("draft","paused") else "waiting_human"
    graph={"flows":[{"key":"notes","title":"资料复查","depends_on":[],"nodes":[]}]}
    run=dict(id=410+i,session_id=30,kind="program",status=phase,title=titles[i],goal="核对本周待办。",
       rationale="先查看归档，再调整工作区。",token_used=120,token_budget=500,progress={"done":0,"total":1},
       rework_total=0,resume_count=0,started_at=stamp,updated_at=stamp,finished_at=None,graph=graph,plan_rev=1,
       last_seq=3,workspace="",isolation="")
    payload=dict(kind=kind,stage="confirm")
    if kind=="scope_violation":payload.update(paths=files)
    if kind=="integration":payload.update(files=files)
    if kind=="conflict":payload.update(path="notes/summary.md",base="第一版",current="校对稿",
        pending="复核通知。\n"*340+"最后一句")
    node=dict(id=3450+i,key="proof",kind="review" if kind=="review" else "gate",status=phase,title="核对标题",
       rework_round=1,attempt_no=0,verdict={"issues":issues} if kind=="review" else None,conflict=payload,
       rework_to=None,max_rework=3,question="是否继续整理？")
    return dict(run=run,flows=[{"run":dict(run,id=515+i,kind="flow",parent_run_id=410+i,
        package_key="notes",title="资料复查"),"nodes":[node]}])

snaps=[make(i) for i in range(len(kinds))]
calls=[]
def api(method,path,args,req):
    if method!="GET":return None
    if path=="/api/sessions/30/workflows":return [s["run"] for s in snaps]
    if path.endswith("/workflows"):return []
    if path=="/api/workflows/pool":return {"programs":{}}
    if path=="/api/workflows/416/drift":return {"files":files,"head":None}
    if path=="/api/workflows/416/drift/diff":
        calls.append(args["path"])
        return {"path":args["path"],"diff":"\n".join("+段落 "+str(i) for i in range(405)),
                "status":"modified","reason":None}
    if path.startswith("/api/workflows/") and path.split("/")[-1].isdigit():
        return snaps[int(path.split("/")[-1])-410]

with open_panel("workflow",api,ordinary=ordinary,legacy=legacy) as c:
    p=c.page
    panel=c.panel.locator('[role=tabpanel][data-panel-key=workflow]')
    def pick(i):
        row=panel.locator(".wf-run").filter(has_text=titles[i])
        row.click()
        expect(panel.locator(".wf-detail-title")).to_have_text(titles[i])
        if i<5:
            expect(panel.locator('[data-workflow-gate="vue"]')).to_have_count(int(native))

    def back():
        button(panel,"返回列表").click()

    pick(0)
    gate=panel.locator(".wf-gate")
    expect(gate.locator(".wf-issue").first).to_contain_text("通知标题")
    expect(gate.locator(".wf-issue:visible")).to_have_count(6)
    c.panel.screenshot(path=str(c.out/"gate-review.png"))
    gate.locator(".wf-issues-more").click()
    expect(gate.locator(".wf-issue:visible")).to_have_count(20 if native else 57)
    if native:
        button(gate,"下一页").click()
        button(gate,"下一页").click()
        expect(gate).to_contain_text("第 55 节")
        expect(gate.locator(".wf-issue:visible")).to_have_count(17)
    button(gate,"收起").click()
    button(gate,"中止").press("Enter")
    p.get_by_text("中止这个子工作流？",exact=True).wait_for()
    p.keyboard.press("Escape")
    expect(p.get_by_text("中止这个子工作流？",exact=True)).not_to_be_visible()
    back()
    for i in (1,2):
        pick(i)
        expect(gate.locator(".wf-scope-path")).to_have_count(8)
        if native:
            button(gate,"下一页").click()
            expect(gate).to_contain_text("0015.md")
        back()
    pick(3)
    expect(gate).to_contain_text("是否继续整理？")
    back()
    pick(4)
    expect(gate.locator(".wf-conflict-pane")).to_have_count(3)
    if native:
        expect(gate).to_contain_text("最后一句")
        p.set_viewport_size({"width":390,"height":700})
        p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
        expect(button(gate,"中止")).to_be_visible()
        assert gate.evaluate("e=>e.scrollWidth-e.clientWidth")<=1
        c.panel.screenshot(path=str(c.out/"gate-compact.png"))
        p.set_viewport_size({"width":1560,"height":920})
    back()
    pick(5)
    button(panel,"调整").press("Enter")
    dialog=p.get_by_role("dialog",name="调整工作流计划")
    field=dialog.get_by_role("textbox")
    field.fill("先核对区间")
    button(dialog,"取消").click()
    button(panel,"调整").click()
    expect(field).to_have_value("先核对区间")
    button(dialog,"取消").click()
    if native:
        button(panel,"取消").click()
        p.get_by_text("取消这版计划？",exact=True).wait_for()
        p.keyboard.press("Escape")
    back()
    # 兼容壳使用分段 tab，新壳使用明确命名的筛选按钮。仍需打开同一项并验证文件对照。
    if legacy:
        panel.get_by_role("tablist",name="筛选工作流").locator('button[data-value="paused"]').click()
    else:
        button(panel,"已暂停").click()
    pick(6)
    button(panel,"继续").click()
    pause=p.get_by_role("dialog",name="继续前请确认")
    expect(pause.get_by_text(files[0],exact=True)).to_be_visible()
    expect(pause.locator(".wf-drift-file")).to_have_count(6 if native else 5)
    if native:
        pause.get_by_role("textbox",name="筛选变更文件").fill("0082")
        expect(pause.locator(".wf-drift-file")).to_have_count(1)
        button(pause,"查看差异").click()
        expect(pause.locator(".wf-diff-line")).to_have_count(120)
        for _ in range(3):
            button(pause,"下一页").click()
        expect(pause).to_contain_text("段落 404")
        assert calls==[files[-1]]
        pause.screenshot(path=str(c.out/"gate-diff.png"))
    button(pause,"取消").click()
    p.wait_for_timeout(80)
    assert not [path for method,path,_ in c.requests if method!="GET"]
    summary=dict(ordinary=ordinary,legacy=legacy,before=before,native=native,states=len(kinds),reviewed=len(issues),
        issuesMounted=20 if native else 57,files=len(files),filesMounted=6 if native else 5,
        active=calls,posts=0)
    name="review-old.json" if legacy else "review-new.json"
    (c.out/name).write_text(json.dumps(summary,ensure_ascii=False,indent=2),encoding="utf8")
    print(summary)
