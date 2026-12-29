"""设置→调试→设置、调试→设置→调试：同一会话内复验异步 CSS，不连接任何桌面进程。"""
from entry_matrix import button, expect, run, session, settle, shot


def fake(c,method,path,args,req):
    if path=="/api/mcp-servers" and method=="GET":
        return session["fixture"](path)
    if method!="POST":
        return None
    docs={
        "/api/debug/idea/session":dict(sessions=[],idea_running=False),
        "/api/debug/arthas/config":{},
        "/api/debug/arthas/status":dict(attached=False,jobs=[dict(job_id=i,command="演示作业 %d"%i) for i in range(3)]),
        "/api/debug/idea/breakpoints":dict(available=True,breakpoints=[]),
        "/api/debug/breakpoints":dict(breakpoints=[]),
    }
    return docs.get(path)


PROBE="""e=>{
  const s=getComputedStyle(e),box=e.getBoundingClientRect();
  return {display:s.display,gap:s.gap,width:box.width,height:box.height,spill:e.scrollWidth-e.clientWidth,
          rows:new Set([...e.children].map(b=>Math.round(b.getBoundingClientRect().y))).size};
}"""


def mixed(c,order):
    p=c.page
    assert not c.qa and not c.legacy
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    for turn,key in enumerate(order):
        label=str(turn)+"-"+key
        if key=="settings":
            p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            p.locator('.wb-settings [data-page="diagnostics"]').click()
            group=p.locator('[data-native-settings="diagnostics"]')
            expect(group).to_be_visible()
            expect(button(group,"开始检查")).to_be_visible()
            settle(p,400)
            c.result[label]=group.evaluate(PROBE)
            shot(c,label)
            p.locator(".wb-settings .sb-back-item").first.click()
            expect(group).not_to_be_visible()
        else:
            pane=p.locator(".app-pane-right:not(.collapsed)")
            opener=p.locator(".wc-slot-panel button").first
            if not pane.is_visible():
                opener.click()
                settle(p,460)
            group=pane.get_by_role("group",name="调试视图",exact=True)
            if not group.is_visible():
                button(pane,"新增标签").click()
                p.locator('.rp-menu-add [data-panel-key="debug"]').click()
            expect(group).to_be_visible()
            toggle=group.locator('button[aria-pressed="true"]').first
            toggle.press("End")
            expect(button(group,"断点")).to_have_attribute("aria-pressed","true")
            toggle.press("Home")
            expect(button(group,"全部")).to_have_attribute("aria-pressed","true")
            settle(p,400)
            c.result[label]=group.evaluate(PROBE)
            shot(c,label)
        print(label,c.result[label],flush=True)
    assert all(method=="GET" or path.startswith("/api/debug/") for method,path,_ in c.requests)
    if not c.before:
        for key,item in c.result.items():
            assert item["spill"]<=1,(key,item)
            if "settings" in key:
                assert item["display"]=="grid" and item["gap"]=="16px" and item["rows"]>=2,(key,item)
            else:
                assert item["display"]=="flex" and item["rows"]==1 and item["gap"]=="4px",(key,item)
        assert len(c.result)==3


if __name__=="__main__":
    run({"settings-first":(lambda c:mixed(c,["settings","tools","settings"]),fake),
         "tools-first":(lambda c:mixed(c,["tools","settings","tools"]),fake)})
