# plan-core4-1228 使用正式 Vue 组件与主题。所有页面只读取合成数据，网络默认拒绝。
from pathlib import Path
import runpy,sys
from playwright.sync_api import sync_playwright,expect
base=runpy.run_path(str(Path(__file__).with_name("core4.browser.py")))
open_view,shot,out=base["open_view"],base["shot"],base["out"]

def verify(browser,view,w,h,theme):
    calls=[]
    def answer(path,args,method,req):
        if path=="/api/collaboration/roles":return []
        if path=="/api/collaboration/rooms/5/events":
            return dict(room_id=5,generation="room-a",project_id=2,more=False,next_cursor=2,items=[
                dict(seq=i+1,round_seq=14+i*4,round_id=7,event_id="e"+str(i+1),exchange_id="question",kind=k,
                    sender_name=a,recipient_name=b,from_member_id="member-"+str(i*2),to_member_id="member-"+str(2-i*2),
                    text=t,chars=len(t),created=1750000000000)
                for i,(k,a,b,t) in enumerate([("requested","知微","小满","能复现这个异常吗？"),("answered","小满","知微","双窗口测试已复现。")])])
        if path=="/api/collaboration/rooms/5/handoff/preview":
            return dict(roster_rev=1,members=[dict(member_id="member-"+str(i),fixed_tokens=1800,history_tokens=6000,window=200000,
                entries=[],included_rounds=3,requested_rounds=4,eligible_rounds=3,reason="最近三轮已完成") for i in range(3)])
        if path=="/api/projects/2/tree":
            calls.append(("files",path))
            return dict(path="D:/fixture-mobile",name="移动端工程",type="dir",children=[dict(path="D:/fixture-mobile/App.vue",name="App.vue",type="file")])
        if path.startswith("/api/git/"):
            calls.append(("git",args))

        if path=="/api/collaboration/rooms" and method=="POST":
            body=req.post_data_json
            calls.append(("create",body))
            return {**body,"members":[{**m,"member_id":f"member-{i}","binding_revision":f"binding-{i}"} for i,m in enumerate(body["members"])],
                "archived":False,"roster_rev":1,"id":501,"generation":"room1","lead_member_id":"member-0"}
        if path=="/api/collaboration/rooms/501/send":
            calls.append(("send",req.post_data_json))
            if len(calls)==2:return {}
            return {"room_id":501,"id":42}
        return base["api"](path,args,method,req)
    page,errors=open_view(browser,view,w,h,theme,answer)
    def fits(selector):
        bad=page.locator(selector).evaluate_all("(els)=>els.filter(e=>e.offsetHeight&&e.scrollWidth>e.clientWidth+2).map(e=>[e.className,e.clientWidth,e.scrollWidth])")
        assert not bad,bad
    def button(name):return page.get_by_role("button",name=name,exact=True)
    def snap(name):
        page.wait_for_timeout(450)
        shot(page,f"{name}-{w}")
    try:
        if view=="emptyroom":
            expect(page.locator(".co2-empty-team>.btn")).to_have_count(3)
            button("联合排查").click()
            expect(page.get_by_role("textbox",name="协作消息")).to_have_value(__import__("re").compile("请独立排查"))
            snap("team-empty")
        elif view=="teamrail":
            expect(page.locator(".co2-member")).to_have_count(3)
            page.locator(".co2-member>.co2-row>.btn").first.click()
            snap("team-people")
            fits(".co2-nav,.co2-rail,.co2-member,.co2-team-list")
            button("进展").click()
            expect(page.locator(".co2-progress-entry")).not_to_have_count(0)
            button("交流").click()
            expect(page.locator(".co2-progress-entry")).to_have_count(2)
            button("查看技术详情").click()
            snap("team-progress")
            button("工具").click()
            expect(page.locator(".co2-progress .tc-row").first).to_be_visible()
            expect(page.locator(".co2-progress .tc-row").first).to_contain_text("编辑")
            snap("team-progress-tools")
            button("异常").click()
            expect(page.locator(".co2-progress")).to_contain_text("未发现异常")
            button("记录").click()
            keyword=page.get_by_role("textbox",name="搜索协作记录")
            keyword.fill("最早的对齐任务")
            expect(page.locator(".co2-history>.btn-ghost")).to_have_count(1)
            page.locator(".co2-history>.btn-ghost").click()
            page.wait_for_timeout(450)
            expect(page.locator('[data-slot="1"]')).to_be_in_viewport()
            keyword.fill("")
            snap("team-history")
            with page.expect_download(timeout=8000) as download:
                button("导出 Markdown").click()
            body=Path(download.value.path()).read_text(encoding="utf8")
            assert body.index("双窗口测试已复现")<body.index("回归用例已补齐")
            button("工作区").click()
            expect(page.locator(".co2-space")).to_contain_text("App.vue")
            snap("team-files")
            page.locator(".co2-space").get_by_role("button",name="Git",exact=True).click()
            expect(page.locator(".gp-panel").first).to_be_visible()
            page.wait_for_timeout(600)
            snap("team-git")
            assert any(k=="git" for k,a in calls),calls
            assert page.evaluate("inspectOwner()")[:3]==[1,37,"collaboration"]
            page.evaluate("revokeRoom()")
            expect(page.locator(".co2-space")).to_contain_text("重新打开房间")
        elif view=="launch":
            box=page.get_by_role("textbox",name="首条协作任务")
            expect(box).to_be_visible()
            expect(page.locator(".co2-roster .co2-person")).to_have_count(2)
            expect(page.locator(".co2-preset-note")).to_have_count(4)
            fits(".co2-preset-note,.co2-choices>.btn>b")
            snap("team-launch")
            fits(".co2-launch,.co2-choices,.co2-start-form,footer,.co2-person,.co2-strategy")
            assert page.locator(".co2-choices").evaluate("e=>getComputedStyle(e).overflowY")=="visible"
            page.locator(".co2-choices>.btn").nth(2).click()
            expect(button("讨论")).to_have_attribute("aria-pressed","true")
            button("文档对照").click()
            expect(box).to_have_value("请对照需求文档和现有实现，列出已实现的条目、差异以及仍需确认的问题。")
            button("添加附件或引用").click()
            expect(button("引用项目文件")).to_be_visible()
            page.keyboard.press("Escape")
            expect(button("引用项目文件")).to_be_hidden()
            await_task="请核实更新时序。另查一下丢失的回执。"
            box.fill(await_task)
            box.press("Shift+Enter")
            assert not calls
            snap("team-draft")
            box.press("Enter")
            expect(page.get_by_role("alert")).to_contain_text("房间已建")
            expect(box).to_have_value(await_task+"\n")
            assert len(calls)==2 and calls[0][1]["title"]=="请核实更新时序",calls
            button("核对并重试").click()
            expect(page.locator("#room-opened")).to_have_text("501")
            assert [a[0] for a in calls]==["create","send","send"]
            assert calls[1]==calls[2]
            sent=calls[1][1]
            assert sent["target_member_ids"]==["member-0","member-1"] and sent["strategy"]=="discuss"
            assert sent["prompt"]==await_task and not sent["resource_member_ids"] and not sent["read_member_ids"]
        elif view=="teamflow":
            expect(page.locator("article.co2-answer")).to_have_count(3)
            expect(page.locator(".co2-process")).to_have_count(3)
            expect(page.locator(".co2-process").first).to_contain_text("编辑")
            snap("team-running")
            fits(".co2-process, .co2-replies, .co2-answer, .tc-row")
            page.evaluate("finishTeam()")
            expect(page.locator("article.co2-answer")).to_have_count(4)
            expect(page.locator(".co2-exchange")).to_have_count(1)
            snap("team-conclusion")
            assert page.locator(".co2-replies>[data-round-seq]").evaluate_all("els=>els.map(e=>Number(e.dataset.roundSeq))")==[1,2,3,14,22]
            assert page.locator(".co2-replies").inner_text().count("确认旧回执覆盖了新窗口。")==1
            page.locator(".co2-answer .co2-process").first.get_by_role("button").first.click()
            page.wait_for_timeout(380)
            page.locator(".co2-answer .co2-process .tc-process-group").first.get_by_role("button").first.click()
            snap("team-tools")
            assert page.locator(".co2-replies").inner_text().count("确认旧回执覆盖了新窗口。")==1
            page.locator(".co2-exchange>.btn").click()
            expect(page.locator(".co2-exchange")).to_contain_text("稳定复现")
            page.locator(".co2-exchange .co2-process").first.get_by_role("button").first.click()
            page.locator(".co2-exchange").scroll_into_view_if_needed()
            snap("team-exchange")
            fits(".co2-exchange,.co2-answer,.co2-process")
        assert not errors,errors
        print(view,w,h,theme,"通过",flush=True)
    except Exception:
        print("页面诊断",view,errors,page.locator("body").inner_text()[:500],flush=True)
        page.screenshot(path=out/f"failed-{view}.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for view in sys.argv[1:] or ["launch","teamflow"]:
            for size in ([(1160,820,"light"),(1000,770,"dark")] if view in ["teamrail","emptyroom"] else [(1000,850,"light"),(440,830,"dark"),(320,780,"light")]):
                verify(browser,view,*size)
        browser.close()
