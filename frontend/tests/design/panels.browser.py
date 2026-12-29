"""plan-20261216-letterpress：钩子、团队、桌宠和协作的窄容器、长匹配、详情、编辑和键盘关闭；只读造数。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json
import re
import runpy

from playwright.sync_api import sync_playwright

fixture=runpy.run_path(str(Path(__file__).with_name("state.browser.py")))
audit,probe,api=fixture["AUDIT"],fixture["PROBE"],fixture["api"]
suffix="项目_"+"DocumentWindow_"*10+"最终版.vue"
items=[{"id":1,"hook_type":"prompt","event":"post_tool_use","enabled":True,
        "prompt":"仅供预览，不执行。"*40,"command":"","matcher":suffix},
       {"id":2,"hook_type":"prompt","event":"post_tool_use","enabled":False,
        "prompt":"示例文本","command":"","matcher":"*.ts"}]


roster=[{"id":i,"name":"member"+str(i),"display_name":title,"execution_mode":"readonly",
         "is_active":True,"builtin":i<3,"revision":3,"description":"整理相关变更并准备交接。","model_id":None,
         "reasoning_effort":None,"system_prompt":None,"default_prompt":"结合任务目标检查边界情况。",
         "runtime_rules":"演示","preview":{"standard":"通用预览","ta3":"格式预览"}}
         for i,title in enumerate(["项目观察员","前端审查","文档整理",suffix,"体验验收","测试记录"],1)]


def desktop_pets(page,sample,widths,baseline,out,dark):
    root=page.locator(".wb-pets")
    card=root.locator("[data-entry]").first
    card.wait_for()
    assert root.locator("[data-entry]").count()==24
    for w,h in widths:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(250)
        sample("pets-"+str(w),root,root.get_by_role("button",name="重新显示",exact=True))
        sample("shelf-"+str(w),root,card.get_by_role("button",name="安装",exact=True))
        gallery=root.locator(".pets-gallery")
        assert gallery.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        if not baseline:
            assert card.get_by_text("暂无预览",exact=True).count()==1
    query=root.get_by_label("搜索宠物",exact=True)
    query.fill(suffix)
    item=root.locator("[data-entry]").first
    page.wait_for_function("()=>document.querySelectorAll('[data-entry]').length===1")
    if not baseline:
        summary=item.locator("summary").first
        sample("full-640",root,summary)
        page.keyboard.press("Enter")
        assert suffix in summary.inner_text()
        assert summary.evaluate("e=>e.parentElement.open && e.scrollWidth<=e.clientWidth+1")
        page.screenshot(path=str(out/"full-640-open.png"))
        page.keyboard.press("Enter")
        assert not summary.evaluate("e=>e.parentElement.open")
    assert page.evaluate("qaCalls")==[]


def desktop_team(page,sample,widths,baseline,out,dark):
    root=page.locator(".wb-team")
    first=root.locator('[data-member="1"]')
    next_row=root.locator('[data-member="2"]')
    first.wait_for()
    root.locator('[data-detail="1"]').wait_for(state="attached")
    for w,h in widths:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(230)
        back=root.get_by_role("button",name="返回成员",exact=True)
        if back.is_visible():
            back.click()
        sample("team-"+str(w),root,next_row)
        next_row.hover()
        page.wait_for_timeout(220)
        assert first.get_attribute("aria-current")=="true"
        if not baseline:
            selected=first.evaluate("e=>getComputedStyle(e).backgroundColor")
            assert selected!=next_row.evaluate("e=>getComputedStyle(e).backgroundColor")
            assert first.evaluate("e=>getComputedStyle(e,'::after').content!=='none'")
        page.screenshot(path=str(out/("comparison-"+str(w)+".png")))
        first.click()
        field=root.get_by_label("成员名称",exact=True)
        field.wait_for()
        assert field.input_value()==roster[0]["display_name"]
        sample("member-"+str(w),root,root.get_by_role("button",name="恢复默认配置",exact=True))
        sample("prompt-"+str(w),root,root.get_by_role("button",name="默认模板",exact=True))
    if back.is_visible():
        back.click()
    root.locator('[data-member="4"]').click()
    assert field.input_value()==suffix
    sample("long-name-640",root,root.get_by_role("button",name="删除成员",exact=True))


recipes=[{"id":i,"scope":"desktop","app_name":suffix if i==1 else "收件箱",
          "intent":"整理项目资料" if i!=1 else suffix,"principle":"按时间顺序整理资料。"*26,
          "pitfalls":"保留原目录。","usage_count":120,"source":"user","steps":[]} for i in range(1,56)]


def desktop(page,sample,widths,baseline,out,dark):
    root=page.locator(".wb-desktop")
    button=lambda label:root.get_by_role("button",name=label,exact=True)
    root.get_by_text("未找到内核",exact=True).wait_for()
    form=page.locator(".wb-recipe-form")
    save=page.get_by_role("button",name="保存",exact=True)
    first=root.locator('[data-recipe="1"]')
    for w,h in widths:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(250)
        sample("basic-"+str(w),root,button("基础配置"))
        button("操作路线").click()
        first.wait_for()
        assert root.locator("[data-recipe]").count()==24
        edit=first.get_by_role("button",name="编辑",exact=True)
        sample("recipes-"+str(w),root,edit)
        if not baseline:
            check=first.locator(".n-checkbox")
            check.click()
            assert first.get_attribute("data-selected") is not None
            second=root.locator('[data-recipe="2"]')
            second.hover()
            page.wait_for_timeout(270)
            assert first.evaluate("e=>getComputedStyle(e).backgroundColor!==getComputedStyle(e.nextElementSibling).backgroundColor")
            page.screenshot(path=str(out/("selected-"+str(w)+".png")))
            check.click()
            assert first.get_attribute("data-selected") is None
        target=first.locator(".wb-recipe-text")
        sample("full-"+str(w),root,target)
        page.keyboard.press("Enter")
        title=form.get_by_label("操作意图",exact=True)
        assert title.input_value()==suffix
        sample("edit-desktop-"+str(w),form,form.get_by_role("button",name="网页",exact=True))
        last=form.get_by_label("坑点",exact=True)
        last.focus()
        assert last.evaluate("e=>e.getBoundingClientRect().bottom<=innerHeight")
        page.keyboard.press("Tab")
        page.keyboard.press("Tab")
        assert save.evaluate("e=>e===document.activeElement&&e.contains(document.elementFromPoint(e.getBoundingClientRect().x+15,e.getBoundingClientRect().y+10))")
        page.screenshot(path=str(out/("footer-"+str(w)+".png")))
        page.keyboard.press("Escape")
        form.wait_for(state="hidden")
        button("基础配置").click()
        root.get_by_text("未找到内核",exact=True).wait_for()


def collaboration(page,sample,widths,baseline,out,dark):
    root=page.locator(".wb-collaboration")
    tabs=root.get_by_role("group",name="协作设置分区")
    button=lambda label:root.get_by_role("button",name=label,exact=True)
    root.get_by_text("0 / 3 个软件可用",exact=True).wait_for()
    # 权限选项和本机扫描按钮仅 hover/focus，不实际触发。
    for w,h in widths:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(220)
        for label,key in [("接入","sources"),("账号额度","accounts"),("角色分工","roles"),
                          ("交接","handoff"),("权限","permissions"),("显示","display")]:
            current=tabs.get_by_role("button",name=label,exact=True)
            current.click()
            assert current.get_attribute("aria-pressed")=="true"
            if key=="accounts":root.locator('[data-widget="accounts"] .co-acct-wrap').wait_for()
            if key=="roles":
                root.get_by_text("协作角色库",exact=True).wait_for()
                if not baseline and dark:
                    tag=root.locator(".co-role-badge").first
                    assert tag.inner_text()==suffix
                    assert tag.evaluate("e=>e.scrollWidth<=e.clientWidth+1&&e.scrollHeight<=e.clientHeight+1")
                elif not baseline:
                    root.get_by_text("当前没有可显示的角色。",exact=True).wait_for()
            if key=="handoff":assert suffix in root.get_by_label("协作附加提示词",exact=True).input_value()
            option={"sources":button("重新扫描"),"handoff":button("并行对照"),
                    "permissions":button("工作区可写")}
            target=option.get(key,current)
            sample(key+"-"+str(w),root,target)
            assert current.get_attribute("aria-pressed")=="true"


# 本轮只检查隔离的展示、选择态和键盘路径，不提交或实际执行任何策略。
patterns=[{"id":i,"session_id":37 if i==1 else None,"command_pattern":suffix if i==1 else "样本"+str(i),
           "decision":["ask","allow","deny"][i%3],"justification":"示例说明。","tool_name":None}
           for i in range(1,53)]


def policy(page,sample,widths,baseline,out,dark):
    root=page.locator(".wb-policy")
    button=lambda label:root.get_by_role("button",name=label,exact=True)
    first=root.locator('[data-rule="1"]')
    first.wait_for()
    assert root.locator("[data-rule]").count()==24
    if not baseline:
        assert not root.locator(".wb-rules").count()
        root.locator(".wb-policy-rules").wait_for()
    for w,h in widths:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(200)
        edit=first.get_by_role("button",name="编辑",exact=True)
        sample("pattern-"+str(w),root,edit)
        check=first.locator(".n-checkbox")
        check.click()
        if not baseline:assert first.get_attribute("data-selected") is not None
        sample("batch-"+str(w),root,button("删除所选"))
        check.click()
        edit.click()
        form=page.locator(".wb-rule-edit")
        assert form.get_by_label("命令前缀",exact=True).input_value()==suffix
        sample("edit-rule-"+str(w),form,form.get_by_role("button",name="工具",exact=True))
        page.keyboard.press("Escape")
        form.wait_for(state="hidden")
        button("权限模式").click()
        section=root.locator(".wb-profile")
        section.wait_for()
        sample("mode-"+str(w),root,button("新建模式"))
        grid=section.locator(".wb-policy-tools")
        assert grid.locator(".n-checkbox").count()==30
        assert grid.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        query=section.get_by_label("筛选可用工具")
        query.fill("DocumentWindow")
        page.wait_for_function("()=>document.querySelectorAll('.wb-policy-tools .n-checkbox').length===1")
        sample("mode-end-"+str(w),root,button("保存模式"))
        query.fill("")
        button("审批解释").click()
        root.locator(".wb-policy-picker button").first.wait_for()
        sample("explain-"+str(w),root,button("审批解释"))
        button("执行规则").click()
        first.wait_for()
    if not baseline:
        page.set_viewport_size({"width":1380,"height":900})
        page.wait_for_timeout(280)
        page.locator('.wb-settings [data-page="rules"]').click()
        ai=page.locator('.wb-rules[data-native-settings="rules"]')
        ai.wait_for()
        measure="e=>[e.clientWidth,getComputedStyle(e).gap,getComputedStyle(e).display]"
        assert ai.evaluate(measure)==page.initial_rules


# 安装目录只读摘要和离线示例详情；不执行安装、删除、检测或来源访问。
skills=[{"id":i,"name":"skill_"+str(i),"display_name":suffix if i==1 else "示例技能"+str(i),
         "is_active":True,"source":"custom","auto_load":i>1,"meta":None,
         "description":"为当前项目提供工作区摘要和复核清单。"+("长描述。"*90 if i==1 else "")} for i in range(1,61)]
connectors=[{"id":7,"name":"database","display_name":"内置连接","transport":"stdio",
             "is_active":False,"description":"","source":"builtin","meta":None},
            {"id":8,"name":"sample","display_name":"示例连接","transport":"http",
             "is_active":False,"description":"查看项目任务","source":"custom","meta":None}]


def installed(page,sample,widths,baseline,out,dark):
    root=page.locator(".wb-installed")
    root.get_by_role("region",name="界面插件").wait_for()
    search=root.get_by_label("搜索已安装项",exact=True)
    button=lambda name:root.get_by_role("button",name=name,exact=True)
    first=root.locator('[data-entry="skill:1"]')
    for w,h in widths:
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(240)
        sample("source-"+str(w),root,button("添加"))
        button("技能 60").click()
        first.wait_for()
        assert root.locator("[data-entry]").count()==24
        assert root.locator(".inst-scroll").evaluate("e=>e.clientHeight>100&&e.scrollHeight>e.clientHeight")
        sample("skill-"+str(w),root,first.locator(".wb-installed-item"))
        if not baseline:
            assert first.locator(".wb-installed-icon svg").count()==1
            assert first.locator("strong").evaluate("e=>e.scrollWidth<=e.clientWidth+1&&e.scrollHeight<=e.clientHeight+1")
        if w==640:
            page.keyboard.press("Enter")
            page.get_by_text("D:/demo/skill",exact=True).wait_for()
            page.keyboard.press("Escape")
            page.get_by_text("D:/demo/skill",exact=True).wait_for(state="hidden")
        button("连接器 2").click()
        sample("connector-"+str(w),root,button("配置"))
        button("全部 64").click()
        search.fill("演示应用")
        app=root.locator('[data-entry="microapp:calc"]')
        sample("app-"+str(w),root,app.locator(".wb-installed-item"))
        search.fill("无命中结果")
        clear=button("清除筛选")
        sample("empty-"+str(w),root,clear)
        page.keyboard.press("Enter")
        assert search.input_value()==""
        root.get_by_role("region",name="界面插件").wait_for()


def run(dist,out,dark,baseline,scope):
    assert (dist/"index.html").is_file()
    out.mkdir(exist_ok=True,parents=True)
    rows,issues,errors={},{},[]
    def route(req):
        u=urlsplit(req.request.url)
        if scope=="pets" and u.hostname=="127.0.0.1" and u.port==19991 and u.path.startswith("/api/") and req.request.method=="GET":
            return req.fulfill(json=api(u.path,False),headers={"access-control-allow-origin":"http://local.ui"})
        if scope=="pets" and u.hostname=="assets.petdex.dev":
            return req.fulfill(status=404,body="")
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append(req.request.method+" "+u.path)
            return req.abort()
        if u.path=="/api/subagents":
            return req.fulfill(json=roster)
        if u.path.startswith("/api/subagents/") and u.path.split("/")[-1].isdigit():
            return req.fulfill(json=roster[int(u.path.split("/")[-1])-1])
        if u.path=="/api/settings/global" and scope=="subagents":
            return req.fulfill(json={"max_concurrent_subagents":4})
        if u.path=="/api/hooks":
            return req.fulfill(json=items)
        if scope=="extensions":
            if u.path in ("/api/skills","/api/mcp-servers"):
                if u.query=="summary=true":return req.fulfill(json=skills if u.path=="/api/skills" else connectors)
                if u.path=="/api/skills" and u.query=="id=1":
                    return req.fulfill(json=[dict(skills[0],path="D:/demo/skill")])
                errors.append("目录意外读取 "+u.path)
                return req.abort()
            if u.path=="/api/microapps":
                return req.fulfill(json={"apps":[{"appId":"calc","name":"演示应用","version":"1.0.0","source":"local"}]})
        if scope=="policy":
            if u.path=="/api/exec-policy":return req.fulfill(json=patterns)
            if u.path=="/api/exec-policy/tools":
                return req.fulfill(json=[{"name":suffix if i==0 else "示例"+str(i),"group":"core",
                    "risk_level":"low","description":"工具说明"} for i in range(70)])
            if u.path=="/api/permission-profiles":
                return req.fulfill(json=[{"name":"sample","display_name":"只读配置","kind":"readonly",
                    "description":"演示","tools":["示例1"],"hint":"演示","builtin":False}])
        if scope=="desktop":
            if u.path=="/api/settings/global":return req.fulfill(json={"desktop_enabled":True,"browser_enabled":False})
            if u.path=="/api/desktop/status":return req.fulfill(json={"core_found":False,"running":False})
            if u.path=="/api/desktop/recipes":return req.fulfill(json={"items":recipes,"count":len(recipes)})
        if scope=="collaboration":
            if u.path=="/api/settings/global":
                return req.fulfill(json={"collab_default_mode":"relay","collab_codex_sandbox":"read-only",
                    "collab_system_prompt":"条目 "+suffix,"collab_member_timeout_sec":0})
            if u.path.startswith("/api/collaboration/agents/"):
                return req.fulfill(json={"installed":False,"models":[],"path":"","error":"模拟离线"})
            if u.path=="/api/collaboration/roles" and dark:
                return req.fulfill(json=[{"key":"sample","name":suffix,"is_builtin":False,"color":"neutral",
                    "description":suffix,"responsibilities":"梳理功能说明。","can_plan":True}])
            if u.path.startswith("/api/collaboration/"):return req.fulfill(json=[])
        if u.path.startswith("/api/"):
            return req.fulfill(json=api(u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1380,"height":900},service_workers="block",
            color_scheme="dark" if dark else "light",reduced_motion="reduce" if dark else "no-preference")
        if dark:
            page.add_init_script("""localStorage.setItem("chatcoder.ui-prefs",JSON.stringify({globalFontSize:18}))""")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:200]))
        if scope=="pets":
            mock=runpy.run_path(str(Path(__file__).resolve().parents[1]/"pets.browser.py"))["MOCK"]
            page.add_init_script("("+mock+")()")
        page.goto("http://local.ui/index.html",timeout=90000)
        page.get_by_role("button",name="连接模型",exact=True).click()
        if scope=="policy":
            page.locator('.wb-settings [data-page="rules"]').click()
            ai=page.locator('.wb-rules[data-native-settings="rules"]')
            ai.wait_for()
            page.wait_for_timeout(280)
            page.initial_rules=ai.evaluate("e=>[e.clientWidth,getComputedStyle(e).gap,getComputedStyle(e).display]")
        page.locator('.wb-settings [data-page="'+scope+'"]').click()
        hooks=page.locator(".wb-hooks")
        row=hooks.locator('[data-hook="1"]')
        if scope=="hooks":row.wait_for()
        form=page.locator(".wb-hook-form")
        save=page.get_by_role("button",name="保存",exact=True)

        def sample(name,host,target):
            risk=[]
            page.mouse.move(2,2)
            page.evaluate("document.activeElement?.blur()")
            target.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
            page.wait_for_timeout(210)
            rec=host.evaluate(audit)
            rows[name]=rec
            rec["idle"]=target.evaluate(probe)
            target.hover()
            page.wait_for_timeout(260)
            rec["over"]=target.evaluate(probe)
            page.mouse.move(2,2)
            page.keyboard.press("Tab")
            target.focus()
            page.wait_for_timeout(210)
            rec["focused"]=target.evaluate(probe)
            if rec["root"]>1 or rec["clipped"]:
                risk.append(["overflow",rec["root"],rec["clipped"][:1]])
            if not rec["over"]["hover"] or not rec["focused"]["focus"] or not rec["focused"]["hit"]:
                risk.append("focus")
            if any(rec[k]["geometry"]!=rec["idle"]["geometry"] for k in ("focused","over")):
                risk.append("movement")
            if min(rec[k]["contrast"] for k in ("focused","over","idle"))<4.5:
                risk.append("contrast")
            if name.startswith(("pattern-","batch-")):
                rec["tags"]=[host.locator(f'[data-rule="{i}"] .n-tag__content').evaluate(probe)["contrast"]
                             for i in [1,2,3]]
                if min(rec["tags"])<4.5:risk.append(["tags",rec["tags"]])
            if name.startswith(("pattern-","recipes-")) and " none " in rec["focused"]["outline"]:
                risk.append("no-focus-ring")
            if name.startswith("edit-"):
                rec["save"]=save.evaluate(probe)
                if not rec["save"]["inWindow"] or not rec["save"]["hit"]:
                    risk.append("blocked-save")
            if risk:issues[name]=risk
            page.screenshot(path=str(out/(name+".png")))
            (out/"panels.json").write_text(json.dumps(dict(rows=rows,issues=issues,errors=errors),
                ensure_ascii=False,indent=2),encoding="utf8")

        widths=[(1380,900),(860,780),(718,760),(640,660)]
        if scope in ("pets","subagents","collaboration","desktop","policy","extensions"):
            handler={"pets":desktop_pets,"subagents":desktop_team,"collaboration":collaboration,"desktop":desktop,"policy":policy,"extensions":installed}[scope]
            handler(page,sample,widths,baseline,out,dark)
            browser.close()
            print(len(rows),issues,errors[:4])
            assert not errors
            if not baseline:assert not issues,issues
            return
        for w,h in widths:
            page.set_viewport_size({"width":w,"height":h})
            page.wait_for_timeout(200)
            sample("list-"+str(w),hooks,row.locator("summary"))
            page.keyboard.press("Enter")
            assert row.locator("pre").inner_text()==items[0]["prompt"]
            sample("expanded-"+str(w),hooks,row.get_by_role("button",name="删除",exact=True))
            row.locator("summary").click()
        row.get_by_text("编辑",exact=True).click()
        form.wait_for()
        assert form.get_by_label("工具匹配",exact=True).input_value()==suffix
        for w,h in widths:
            page.set_viewport_size({"width":w,"height":h})
            page.wait_for_timeout(240)
            sample("edit-"+str(w),form,form.get_by_role("button",name="注入提示词",exact=True))
            sample("edit-end-"+str(w),form,form.locator('[role="switch"]'))
        page.keyboard.press("Escape")
        form.wait_for(state="hidden")
        browser.close()
    print(len(rows),issues,errors[:4])
    assert not errors
    if not baseline:assert not issues,issues


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--dark",action="store_true")
    p.add_argument("--baseline",action="store_true")
    p.add_argument("--scope",choices=["pets","subagents","hooks","collaboration","desktop","policy","extensions"],default="hooks")
    a=p.parse_args()
    run(a.dist.resolve(),a.out.resolve(),a.dark,a.baseline,a.scope)
