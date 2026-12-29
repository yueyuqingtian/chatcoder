"""工作流右栏真实页面，服务仅合成 JSON。预设只能生成待确认草稿，禁止启动任何真实动作。"""
import json
import sys
from pathlib import Path
from playwright.sync_api import expect
from panel_fixture import button, open_panel

if not __debug__:
    raise SystemExit("请启用断言")
def pop(option):
    if option in sys.argv:
        sys.argv.remove(option)
        return True
    return False

ordinary=pop("--ordinary")
before=pop("--before")
legacy=pop("--legacy")
wrong=pop("--wrong")
if before and wrong: raise SystemExit("版本不支持该专项")
verified_readback=not before and not legacy
stamp="2026-12-02T09:08:07Z"
graph={"flows":[{"key":"notes","title":"资料整理","depends_on":[],"nodes":[]}]}
sample={"id":501,"session_id":30,"kind":"program","status":"succeeded","title":"资料整理",
        "goal":"保存示例步骤。","rationale":"核对。","token_used":20,"token_budget":100,
        "progress":{"done":1,"total":1},"rework_total":0,"resume_count":0,"started_at":stamp,"updated_at":stamp,
        "finished_at":stamp,"graph":graph,"plan_rev":1,"last_seq":3,"workspace":"","isolation":""}
snapshot={"run":sample,"flows":[{"run":dict(sample,id=600,kind="flow",parent_run_id=501,package_key="notes"),"nodes":[]}]}
presets=[dict(key=f"demo{i}",name=f"预设 {i:04}",description="字符"*60 if i==4 else "资料整理",
              source="preset",enabled=i!=2,plan=graph) for i in range(257)]
presets.append(dict(key="own",name="用户模板",source="user",enabled=True,plan=graph))
requests=[]
drafts=[]
saves=[]
created=False
stored_template=None
omit_once=False

def api(method,path,args,req):
    global created,stored_template,omit_once
    if method=="GET":
        if path=="/api/sessions/30/workflows":
            requests.append("list")
            return [sample] if created else []
        if path=="/api/workflows/501":return snapshot
        if path.endswith("/workflows"):return []
        if path=="/api/workflows/templates":
            requests.append("templates")
            if verified_readback and stored_template:
                if omit_once:
                    omit_once=False
                    return presets
                return [*presets,stored_template]
            return presets
        if path=="/api/workflows/pool":return {"programs":{}}
        return None
    if method=="POST" and path=="/api/sessions/30/workflows/draft":
        drafts.append(req.post_data_json)
        if wrong:return {**snapshot,"run":dict(sample,session_id=99)}
        created=True
        return snapshot
    if method=="POST" and path=="/api/workflows/501/template":
        body=req.post_data_json
        saves.append(body)
        if verified_readback:
            stored_template={**body,"key":"local","source":"user","enabled":True,"plan":{**graph,"after":None}}
            omit_once=True
            return stored_template
        return {**body,"name":"错位回执" if len(saves)==1 and not before else body["name"],
                "key":"local","source":"user","enabled":True,"plan":graph}
    return None


with open_panel("workflow",api,ordinary=ordinary,legacy=legacy) as c:
    p=c.page
    pane=c.panel.locator('[role=tabpanel][data-panel-key=workflow]')
    expect(pane.get_by_text("还没有工作流",exact=True)).to_be_visible()
    assert requests.count("templates")==0
    button(pane,"从预设开始").press("Enter")
    dialog=p.get_by_role("dialog",name="从预设开始")
    rows=dialog.locator(".wf-preset")
    rows.first.wait_for()
    mounted=rows.count()
    expected=257 if before or legacy else 8
    assert mounted==expected,(mounted,expected)
    assert not dialog.get_by_text("用户模板").count()
    target="demo0"
    if not before and not legacy:
        expect(dialog.locator('[data-workflow-presets="vue"]')).to_have_count(1)
        expect(button(rows.nth(2),"用这套开始")).to_be_disabled()
        p.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
        p.set_viewport_size({"width":390,"height":690})
        find=dialog.get_by_role("textbox",name="查找预设")
        expect(find).to_be_visible()
        find.fill("0256")
        expect(rows).to_have_count(1)
        expect(rows.first).to_contain_text("预设 0256")
        assert dialog.evaluate("e=>e.scrollWidth-e.clientWidth")<=1
        p.screenshot(path=str(c.out/"preset-390.png"))
        p.set_viewport_size({"width":1560,"height":920})
        target="demo256"
    at=requests.count("list")
    choose=button(rows.first,"用这套开始")
    choose.evaluate("el=>{el.click();el.click()}")
    if wrong:
        expect(dialog.get_by_role("alert")).to_contain_text("核对")
        expect(dialog).to_be_visible()
        assert not pane.locator(".wf-detail-title").count()
        assert not saves
    else:
        expect(dialog).to_be_hidden()
        expect(pane.locator(".wf-detail-title")).to_have_text("资料整理")
        button(pane,"存为模板").click()
        form=p.get_by_role("dialog",name="存为模板")
        name=form.locator(".wf-template-form input")
        note=form.locator(".wf-template-form textarea")
        submit=button(form,"保存")
        if not before:
            name.fill("字"*81)
            expect(submit).to_be_disabled()
            name.fill("😀"*80)
            expect(submit).to_be_enabled()
            note.fill("记"*301)
            expect(submit).to_be_disabled()
        name.fill("  资料核对  ")
        note.fill("  留下说明  ")
        expect(submit).to_be_enabled()
        submit.evaluate("el=>{el.click();el.click()}")
        if verified_readback:
            expect(form).to_be_hidden()
            expect(pane.locator('[data-template-readback="pending"]')).to_contain_text("可能已保存")
            expect(button(pane,"存为模板")).to_be_disabled()
            assert len(saves)==1,saves
            button(pane,"仅核对模板").click()
            expect(pane.locator('[data-template-readback="verified"]')).to_contain_text("资料核对")
        elif not before:
            expect(form.get_by_role("alert")).to_contain_text("核对")
            expect(name).to_have_value("  资料核对  ")
            expect(note).to_have_value("  留下说明  ")
            assert len(saves)==1,saves
            name.fill("资料核对·确认")
            submit.press("Enter")
            expect(pane.locator(".wf-saved-hint")).to_contain_text("资料核对·确认")
        expect(form).to_be_hidden()
    p.wait_for_timeout(220)
    info=dict(legacy=legacy,ordinary=ordinary,before=before,wrong=wrong,source=len(presets),mounted=mounted,
              templates=requests.count("templates"),after=requests.count("list")-at,drafts=drafts,saves=saves)
    print(info,flush=True)
    if not before:
        assert drafts==[{"preset":target}]
        assert info["after"]==(0 if wrong else 1),info
        assert info["templates"]==(1 if wrong else 4 if verified_readback else 2),info
        if not wrong:
            expected_names=["资料核对"] if verified_readback else ["资料核对","资料核对·确认"]
            assert saves==[{"name":n,"description":"留下说明"} for n in expected_names]
    output=c.out/("workflow-"+("legacy" if legacy else "current")+("-invalid" if wrong else "")+".json")
    output.write_text(json.dumps(info,ensure_ascii=False,indent=2),encoding="utf8")
