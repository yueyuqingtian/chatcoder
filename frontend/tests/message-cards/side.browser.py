"""只在本地模拟服务接收两条临时会话的计划请求；不连接仓库或运行任务。"""
import re,sys
from pathlib import Path
from playwright.sync_api import expect
sys.path.insert(0,str(Path(__file__).parents[1]))
from panels.panel_fixture import open_panel,button,base

sides=[dict(base["sessions"][0],id=i,title="样本 "+str(i),side_parent_id=30,permission_mode="plan") for i in (101,102)]
mode_flag=next((s for s in ("--sync","--empty") if s in sys.argv),None)
if mode_flag:sys.argv.remove(mode_flag)
resolution={101:"proposed",102:"proposed"}
def sample(sid):
    turns,messages=base["history"](sid)
    t=turns[0]
    status=resolution[sid]
    doc="ai/demo-"+str(sid)+".md"
    t.update(plan_status=status,plan_doc_path=doc,status={"proposed":"awaiting_confirmation",
        "confirmed":"running","cancelled":"cancelled"}[status])
    messages[0]["content"]["text"]="样本 "+str(sid)
    messages[1].update(msg_type="plan",sender_type="system",content={
        "text":"演示计划","plan_status":status,"plan_doc_path":doc})
    cp=dict(messages[0],id=sid*10000+3,msg_type="summary",sender_type="system",content={
        "text":"摘要","checkpoint":True,"compaction_id":"batch-"+str(sid),"index":1,"shadowed_ids":[1]})
    return [t],[messages[0],cp,messages[1]]

def api(method,path,args,req):
    if method!="GET":return
    if path.endswith("/side-sessions"):return sides
    match=re.fullmatch(r"/api/turns/sessions/(10[12])(/messages)?",path)
    if match:
        turns,messages=sample(int(match[1]))
        return messages if match[2] else turns
    if re.fullmatch(r"/api/turns/sessions/10[12]/.*",path):
        return base["fixture"](re.sub(r"/sessions/10[12]/","/sessions/1/",path))
    if path.endswith("/read-file"):return {"path":args.get("path"),"content":"计划："+args["path"]}
    for side in sides:
        sid=side["id"]
        if path=="/api/sessions/"+str(sid):return side
        if path==f"/api/sessions/{sid}/compactions/batch-{sid}/messages":
            return [dict(sample(sid)[1][0],content={"text":"原文 "+str(sid)}),
                dict(sample(sid)[1][0],session_id=30,content={"text":"不属于侧聊"})]
    if "/compactions/" in path:return []

# 显式选择普通入口，保留带 performance.html 的原 QA 路径。
ordinary = "--ordinary" in sys.argv
if ordinary: sys.argv.remove("--ordinary")
with open_panel("side",api,ordinary=ordinary) as cfg:
    page=cfg.page
    chat=cfg.panel.locator(".wb-side")
    tabs=chat.get_by_role("tab")
    body=chat.locator(".sd-body")
    main=page.locator(".chat-panel .cc-mode-chip").first
    mode=main.get_attribute("class")
    held=[]
    def keep(route):
        req=route.request
        held.append((route,req.url.split("/api/")[-1],req.post_data_json))
    page.route(re.compile(r"^https://local\.ui/api/turns/\d+/plan/confirm$"),keep)
    def switch(sid):
        tabs.nth(sid-101).click()
        expect(body).to_contain_text("样本 "+str(sid))
        header=body.locator(".turn-worktime-label").first
        if not body.locator(".plan-card").count() and header.count():header.click()
        expect(body.locator(".plan-card-preview")).to_contain_text("demo-"+str(sid))
    def submit(sid,accepted):
        button(body,"确认执行" if accepted else "取消").click()
        for _ in range(60):
            if held:break
            page.wait_for_timeout(25)
        assert len(held)==1
        route,path,data=held.pop()
        assert (path,data)==(f"turns/{sid*1000+1}/plan/confirm",{"accepted":accepted}),(path,data)
        expect(button(body,"确认执行")).to_be_disabled()
        expect(button(body,"取消")).to_be_disabled()
        return route
    switch(101)
    checkpoint=body.locator(".compact-card-row")
    checkpoint.click()
    region=body.get_by_role("region",name="压缩前消息")
    expect(region).to_contain_text("原文 101")
    expect(region).not_to_contain_text("不属于侧聊")
    assert not any("/sessions/30/compactions/" in path for _,path,_ in cfg.requests)
    checkpoint.click()
    submit(101,True).fulfill(json={"ok":False})
    expect(body.get_by_role("status").filter(has_text="未更新")).to_be_visible()
    expect(button(body,"确认执行")).to_be_enabled()
    submit(101,True).fulfill(json={"ok":True,"mode":"cancelled","permission_mode":"agent"})
    expect(body.get_by_role("status").filter(has_text="未更新")).to_be_visible()
    expect(button(body,"确认执行")).to_be_enabled()
    chip=chat.locator(".sd-composer .cc-mode-chip").first
    expect(chip).to_have_class(re.compile("tone-accent"))
    request=submit(101,True)
    if not mode_flag:switch(102)
    resolution[101]="confirmed"
    sides[0]["permission_mode"]="agent"
    request.fulfill(json={"ok":True,"mode":"confirmed","permission_mode":None if mode_flag=="--empty" else "agent"})
    if mode_flag:
        expect(body.locator(".plan-card-status")).to_have_text("已确认执行")
        page.wait_for_timeout(300)
        expect(chip).to_have_class(re.compile("tone-neutral" if mode_flag=="--sync" else "tone-accent"))
        expect(main).to_have_attribute("class",mode)
        switch(102)
    page.wait_for_timeout(200)
    expect(button(body,"确认执行")).to_be_enabled()
    expect(body).not_to_contain_text("demo-101")
    expect(main).to_have_attribute("class",mode)
    request=submit(102,False)
    resolution[102]="cancelled"
    request.fulfill(json={"ok":True,"mode":"cancelled","permission_mode":None})
    expect(body.locator(".plan-card-status")).to_have_text("已调整")
    expect(button(body,"确认执行")).not_to_be_visible()
    switch(101)
    expect(body.locator(".plan-card-status")).to_have_text("已确认执行")
    expect(main).to_have_attribute("class",mode)
    assert not held
    page.screenshot(path=str(cfg.out/"side-scoped.png"))
    print("side checkpoint session, foreign rows, failed result, late A/B response and cancel scope passed")
