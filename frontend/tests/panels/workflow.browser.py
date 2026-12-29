"""工作流/诊断视图。模拟快照、尝试历史和空诊断状态；不调用真实执行、调试或写命令。"""
from playwright.sync_api import expect
from panel_fixture import button,open_panel

stamp="2026-12-01T09:08:07Z"
title="复查无障碍布局与界面交互"
graph={"flows":[{"key":"reading","title":"交互检查","depends_on":[],"nodes":[]}]}
run={"id":501,"session_id":30,"kind":"program","status":"running","title":title,
     "goal":"检查窄屏下的换行和键盘跳转。","rationale":"先核对，再调整。","token_used":12500,"token_budget":20000,
     "progress":{"done":1,"total":2},"rework_total":1,"resume_count":1,"started_at":stamp,"updated_at":stamp,
     "graph":graph,"plan_rev":1,"last_seq":4,"workspace":"","isolation":""}
runs=[run,dict(run,id=502,status="paused",title="已暂停的流程")]+[
    dict(run,id=503+i,title=f"验收记录 {i:03}",status="succeeded",finished_at=stamp) for i in range(62)]
base={"run_id":600,"kind":"review","role":"评估","key":"check","id":707,"title":"检查交互",
      "status":"running","agent_id":None,"reason":"复核长标题","attempt_no":2,"rework_round":1,
      "write_scope":[],"commands":[],"inputs":[],"acceptance":[],"task":"检查","token_used":1,"verdict":None,
      "output":{"rounds":[{"round":1,"checks_ok":False,"outcome":"rework","summary":"窄屏标题会溢出","issues":[]},
                          {"round":2,"checks_ok":True,"outcome":"passed","summary":"已修正","user_note":"可阅读"}]}}
snapshot={"run":run,"flows":[{"run":dict(run,id=600,parent_run_id=501,package_key="reading",title="交互检查"),
    "nodes":[dict(base,id=706,key="draft",kind="implement",status="done",attempt_no=0,title="绘制草稿",output=None),base]}]}
# 原诊断页挂载会用 POST 读取元数据，仍只返回合成空状态，不转发真实请求。
metadata={"/api/debug/idea/session":{"sessions":[]},"/api/debug/arthas/config":{},"/api/debug/arthas/status":{"attached":False,"jobs":[]},
          "/api/debug/breakpoints":{"breakpoints":[]},"/api/debug/idea/breakpoints":{"breakpoints":[]}}
def api(method,path,args,req):
    if method=="POST" and path in metadata: return metadata[path]
    if method!="GET": return None
    if path=="/api/sessions/30/workflows": return runs
    if path=="/api/workflows/501": return snapshot
    if path=="/api/workflows/501/nodes/reading/check/attempts":
        return [{"attempt_no":1,"status":"failed","mode":"fresh","started_at":stamp,"reason":"走查一次"},
                {"attempt_no":2,"status":"running","mode":"resume","started_at":stamp}]
    if path.endswith("/workflows"): return []

import sys
ordinary = "--ordinary" in sys.argv
if ordinary:
    sys.argv.remove("--ordinary")
with open_panel("workflow",api,ordinary=ordinary) as c:
    p=c.panel.locator("[role=tabpanel][data-panel-key=workflow]")
    selector=p.get_by_role("group",name="筛选工作流")
    page=c.page
    rows=p.locator(".wf-run")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text(title)
    button(selector,"进行中").press("ArrowRight")
    expect(rows).to_contain_text("已暂停的流程")
    button(selector,"已暂停").press("End")
    expect(rows).to_have_count(32)
    p.locator(".n-pagination-item").filter(has_text="2").first.click()
    expect(rows).to_have_count(32)
    expect(rows.last).to_contain_text("验收记录 061")
    c.panel.screenshot(path=str(c.out/"runs.png"))
    button(selector,"全部").press("Home")
    rows.first.click()
    expect(p.locator(".wf-detail-title")).to_have_text(title)
    expect(p.get_by_role("progressbar",name="Token 预算")).to_have_attribute("aria-valuenow","63")
    p.locator(".wf-detail-goal summary").click()
    expect(p.get_by_text("检查窄屏下的换行和键盘跳转。")).to_be_visible()
    expect(p.locator(".wf-node-row")).to_have_count(2)
    p.locator(".wf-rounds button").click()
    expect(p.locator(".wf-round")).to_have_count(2)
    expect(p.locator(".wf-round-note")).to_have_text("你的说明：可阅读")
    attempts=button(p,"尝试记录 · 2 次")
    assert not any(path.endswith("/check/attempts") for _,path,_ in c.requests)
    attempts.click()
    expect(p.locator(".wf-attempt")).to_have_count(2)
    expect(p.locator(".wf-attempt-reason")).to_have_text("走查一次")
    c.panel.screenshot(path=str(c.out/"review.png"))
    button(p,"收起尝试记录").click()
    expect(p.locator(".wf-attempt")).to_have_count(0)
    button(p,"存为模板").click()
    page.locator(".ui-dialog-footer").get_by_text("取消",exact=True).click()
    button(p,"返回列表").click()
    expect(rows).to_have_count(1)
    print("64 workflow histories: page size, keyboard, progress, goals, review, deferred attempts, template cancel passed",flush=True)
    c.show("debug")
    selector=c.panel.get_by_role("group",name="调试视图")
    panels=c.panel.locator(".dbgp>.dbgp-card:visible")
    expect(panels).to_have_count(3)
    button(selector,"全部").press("ArrowRight")
    expect(panels).to_have_count(1)
    expect(button(selector,"连接")).to_have_attribute("aria-pressed","true")
    button(selector,"连接").press("End")
    expect(panels).to_have_count(1)
    expect(button(selector,"断点")).to_have_attribute("aria-pressed","true")
    button(selector,"全部").click()
    expect(panels).to_have_count(3)
    assert all(m=="GET" or (m=="POST" and path in metadata) for m,path,_ in c.requests)
    print("diagnostics: synthetic empty sections and keyboard-only selection passed",flush=True)
