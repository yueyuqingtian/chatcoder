"""真实工作流面板入口，只返回合成 JSON，不启动工作流、终端或任何外部服务。"""
from pathlib import Path
import json
import sys
from panel_fixture import button, open_panel
from playwright.sync_api import expect

if not __debug__:
    raise SystemExit("请启用断言")
def pop(flag):
    if flag in sys.argv:
        sys.argv.remove(flag)
        return True
    return False

legacy=pop("--legacy")
ordinary=pop("--ordinary")
before=pop("--before")
native=pop("--native")
if before and native: raise SystemExit("不能混合版本")
stamp="2026-12-02T09:08:07Z"
graph={"flows":[{"key":"notes","title":"资料整理","depends_on":[],"nodes":[]}]}
sample={"id":501,"session_id":30,"kind":"program","status":"running","title":"资料整理",
        "goal":"留存修改。","rationale":"核对。","token_used":20,"token_budget":100,
        "progress":{"done":0,"total":1},"rework_total":0,"resume_count":0,"started_at":stamp,"updated_at":stamp,
        "finished_at":None,"graph":graph,"plan_rev":1,"last_seq":3,"workspace":"","isolation":""}
calls=[]
def snap(status,**values):
    run=dict(sample,status=status,**values)
    flow=dict(run,id=600,kind="flow",parent_run_id=501,package_key="notes")
    return {"run":run,"flows":[{"run":flow,"nodes":[]}]}

def api(method,path,args,req):
    if method=="GET":
        if path=="/api/sessions/30/workflows":return [sample]
        if path=="/api/workflows/501":return snap("running")
        if path.endswith("/workflows"):return []
        if path=="/api/workflows/pool":return {"programs":{}}
        if path=="/api/workflows/501/drift":
            calls.append("preview")
            return {"files":["notes/a.txt"],"head":None}
        if path=="/api/workflows/501/drift/diff":
            calls.append("diff")
            return {"path":"notes/a.txt","diff":"@@ -1 +1 @@\n-原文\n+新文","status":"modified","reason":None}
    if method=="POST" and path=="/api/workflows/501/pause":
        calls.append("pause")
        return snap("paused",last_seq=4)
    if method=="POST" and path=="/api/workflows/501/resume":
        assert req.post_data_json=={"note":"","accept_drift":True}
        calls.append("resume")
        # 故意给另一个程序的回包，不应该盖掉被用户选中的状态。
        return snap("running",id=704,title="不应显示",last_seq=5)
    return None

with open_panel("workflow",api,ordinary=ordinary,legacy=legacy) as c:
    p=c.page
    pane=c.panel.locator('[role=tabpanel][data-panel-key=workflow]')
    row=pane.locator(".wf-run").first
    row.click()
    controls=pane.get_by_role("group",name="工作流操作")
    expect(button(controls,"暂停")).to_be_visible()
    vue=pane.locator('[data-workflow-actions="vue"]')
    expect(vue).to_have_count(int(native and not legacy))
    button(controls,"暂停").evaluate("el=>{el.click();el.click()}")
    expect(button(controls,"继续")).to_be_visible()
    if before:
        expect(pane.locator(".wf-detail-title")).to_have_text("资料整理")
        p.wait_for_timeout(100)
        assert calls==["pause","pause"],calls
    else:
        assert calls==["pause"],calls
        button(controls,"继续").evaluate("el=>{el.click();el.click()}")
        dialog=p.get_by_role("dialog",name="继续前请确认")
        expect(dialog.get_by_text("notes/a.txt")).to_be_visible()
        assert calls==["pause","preview"],calls
        button(dialog,"查看差异").press("Enter")
        expect(dialog).to_contain_text("新文")
        button(dialog,"取消").click()
        expect(dialog).to_have_count(0)
        button(controls,"继续").click()
        expect(dialog).to_be_visible()
        expect(dialog).not_to_contain_text("新文")
        button(dialog,"仍然继续").press("Enter")
        expect(pane.get_by_role("alert")).to_contain_text("核对")
        expect(pane.locator(".wf-detail-title")).to_have_text("资料整理")
        expect(button(controls,"继续")).to_be_enabled()
        assert calls==["pause","preview","diff","preview","resume"],calls
        p.screenshot(path=str(c.out/("receipt-legacy.png" if legacy else "receipt.png")))
    report=dict(legacy=legacy,ordinary=ordinary,before=before,native=native,calls=calls)
    (c.out/("actions-legacy.json" if legacy else "actions-current.json")).write_text(
        json.dumps(report,indent=2,ensure_ascii=False),encoding="utf8")
    print(report)
