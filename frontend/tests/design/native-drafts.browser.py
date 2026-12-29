"""纯 Vue 工作流面板：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]
def exercise(p,a,result,width,guest):
    p.set_default_timeout(7500)
    T["install"](p,a,result)
    steps=result.setdefault("events",{}).setdefault(str(width),[])
    def snap(key):
        p.wait_for_timeout(220)
        p.screenshot(path=str(a.out/(str(width)+"-"+key+".png")))
        steps.append(key)
        print(width,key,flush=True)
    writes=[];steps_req=result.setdefault("requests",{}).setdefault(str(width),writes)
    def run(state="running",seq=2):
        return dict(id=66,session_id=1,kind="program",title="校验流程",goal="检查自主决定",
            status=state,parent_run_id=None,plan_rev=1,last_seq=seq,
            progress=dict(done=int(state=="done"),total=1),graph={},token_budget=0,token_used=0,
            updated_at="2026-12-17T01:12:23Z")
    data=run("draft");created=False
    def snap_data():
        waiting=data["status"]=="waiting_human"
        sub={**data,"kind":"flow","id":67,"parent_run_id":66,"package_key":"a","title":"确认输入"}
        node=dict(id=9,run_id=67,key="b",title="核对路径",kind="execute",role="read",task="列出改动",
            inputs=[],acceptance=[],write_scope=[],commands=[],attempt_no=0,rework_round=0,status=data["status"],
            token_used=0,output=None,checks=None,verdict=None,question="继续确认路径？" if waiting else None,
            conflict={"kind":"gate"} if waiting else None)
        return dict(run=data,flows=[dict(run=sub,nodes=[node])])
    templates=[dict(key=k,name=name,enabled=live,source=source,description="基本流程",
        plan=dict(flows=[dict(key="plan",title="核对步骤")])) for k,name,live,source in [
            ("basic","快速核对",True,"preset"),("review","复核模板",True,"user"),("old","已过期",False,"user")]]
    def respond(method,path,q,body):
        nonlocal created
        if method=="GET":
            if path=="/sessions/1/workflows":return [data] if created else []
            if path=="/workflows/pool":return {"global":dict(limit=8,in_use=1),"session":dict(limit=4,in_use={}),"queued":0}
            if path=="/workflows/66":return snap_data()
            if path=="/workflows/templates":return templates
        if method!="POST":return None
        if path=="/sessions/1/workflows/draft":
            assert not created and body==dict(preset="basic"),body
            steps_req.append("draft")
            created=True
            return snap_data()
        if path=="/workflows/66/flows/a/template":
            assert body==dict(template="review",flow="plan") and writes==["draft"],body
            data.update(title="复核新的路径",plan_rev=2,last_seq=3)
            steps_req.append("swap")
            return snap_data()
        if path=="/turns":
            assert body["session_id"]==1 and body["content"]=="请调整刚才的工作流计划：先检查文档",body
            assert not body.get("refs") and not body.get("attachments"),body
            assert writes[:2]==["draft","swap"] and len(writes) in (2,3),writes
            wrong=len(writes)==2
            steps_req.append("wrong-owner" if wrong else "ack")
            return dict(id=48,session_id=2 if wrong else 1,status="completed",summary="收到",user_message_id=None)
        if path=="/workflows/66/cancel":
            assert body==dict(reason="adjusted") and writes==["draft","swap","wrong-owner","ack"],writes
            steps_req.append("cancel")
            data.update(status="cancelled",last_seq=4)
            return snap_data()
    def handle(r):
        u=urlsplit(r.request.url)
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,OPTIONS,DELETE"}
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        try:
            payload=respond(method,u.path[4:],parse_qs(u.query),r.request.post_data_json)
            if payload is not None:return r.fulfill(json=payload,headers=headers)
        except Exception as ex:result["errors"].append(repr(ex))
        result["blocked"].append([method,u.path])
        r.abort()
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/(?:sessions/1/workflows|workflows/|turns$)"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    primary=p.locator(".native-composer .composer-input")
    primary.fill("保留主草稿")
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="workflow"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    def button(name,area=root):
        return area.get_by_role("button",name=name,exact=True)
    button("从预设开始").press("Enter")
    expect(root).to_contain_text("快速核对")
    expect(root).not_to_contain_text("复核模板")
    button("用这套开始").click()
    expect(root).to_contain_text("校验流程")
    pick=root.locator(".ni-flow-plan .n-select")
    pick.click()
    opts=p.locator(".n-base-select-option:visible")
    expect(opts).to_have_count(2)
    opts.filter(has_text="复核模板").click()
    dlg=p.locator(".ni-flow-modal")
    expect(dlg).to_contain_text("仅更新草稿")
    snap("replace")
    assert writes==["draft"]
    button("替换模板",dlg).click()
    expect(dlg).to_have_count(0)
    expect(root).to_contain_text("复核新的路径")
    assert writes==["draft","swap"]
    button("调整").click()
    expect(dlg).to_contain_text("不会自动创建新计划")
    submit=button("发送要求并取消旧计划",dlg)
    expect(submit).to_be_disabled()
    field=dlg.get_by_role("textbox",name="调整要求")
    field.fill("先检查文档")
    expect(dlg).to_contain_text("请调整刚才的工作流计划：先检查文档")
    submit.press("Enter")
    expect(dlg).to_contain_text("旧计划已保留")
    assert writes==["draft","swap","wrong-owner"],writes
    expect(primary).to_have_value("保留主草稿")
    snap("mismatch")
    submit.click()
    expect(dlg).to_have_count(0)
    expect(button("调整")).to_have_count(0)
    assert writes==["draft","swap","wrong-owner","ack","cancel"],writes
    expect(primary).to_have_value("保留主草稿")
    snap("confirmed")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    def signature():
        return dict(build=bind(a.dist),driver=digest(Path(__file__)),fixture=digest(Path(T["__file__"])))
    result=dict(passed=False,errors=[],blocked=[],reads=[],source=signature())
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            for w in (1390,320):
                p=b.new_page(viewport=dict(width=1460,height=840),service_workers="block",
                    color_scheme="dark" if w==320 else "light",reduced_motion="reduce" if w==320 else "no-preference")
                exercise(p,a,result,w,w==640)
                assert not result["errors"] and not result["blocked"],(result["errors"],result["blocked"])
                print(w,"ok",flush=True)
                p.close()
            assert signature()==result["source"]
            result["passed"]=True
        except Exception:
            if not p.is_closed():p.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            b.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
