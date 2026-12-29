"""plan-20261229-at-mentions：主会话、侧边会话焦点与引用不能串用。"""
from panels.panel_fixture import open_panel,base
from playwright.sync_api import expect

side=dict(base["sessions"][0],id=101,title="侧边任务",side_parent_id=30,side_kind="side")
base["catalog"][101]=base["history"](101)
sent=[]
def api(method,path,args,req):
    if method=="POST" and path=="/api/turns":
        sent.append(req.post_data_json)
        return dict(id=101051,session_id=101,status="running",started_at=base["stamp"])
    if path.endswith("/side-sessions"):
        return [side]
    if path=="/api/sessions/101":
        return side
    if path.endswith("/files/search"):
        assert args.get("session_id") in ("101","30")
        return ["src/side.ts"]
    if path.endswith("/mention-candidates"):
        assert args.get("current_session_id") in ("101","30")
        return dict(items=[dict(base["sessions"][-1],side_kind=None,project_name="测试项目")],next_cursor=None)

with open_panel("side",api,ordinary=True) as cfg:
    chat=cfg.panel.locator(".wb-side")
    main=cfg.page.locator(".chat-panel textarea.composer-input").first
    box=chat.locator("textarea.composer-input").first
    main.fill("保留主草稿")
    box.fill("检查@")
    menu=chat.locator(".native-inline-mention")
    expect(menu.get_by_text("side.ts",exact=True)).to_be_visible()
    cfg.page.wait_for_timeout(300)
    assert menu.evaluate("""el=>{ const b=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)) }""")
    cfg.page.screenshot(path=cfg.out/"side.png")
    menu.get_by_text("side.ts",exact=True).click(modifiers=["Control"])
    expect(menu).to_be_visible()
    menu.get_by_text("工作记录 30",exact=True).click()
    expect(box).to_have_value("检查")
    expect(box).to_be_focused()
    expect(main).to_have_value("保留主草稿")
    box.press("Enter")
    for _ in range(100):
        if sent:break
        cfg.page.wait_for_timeout(30)
    assert len(sent)==1 and sent[0]["session_id"]==101 and [r["value"] for r in sent[0]["refs"]]==["src/side.ts","30"],sent
    expect(main).to_have_value("保留主草稿")
    print("侧边引用、连续选择、焦点和独立投递通过")

    cfg.page.locator(".wc-slot-fs button").first.click()
    cfg.page.locator(".mini-chat-pill").press("Enter")
    mini=cfg.page.locator(".mini-chat-input")
    expect(mini).to_have_value("保留主草稿")
    mini.fill("主对话@side")
    popup=cfg.page.locator(".mini-chat .native-inline-mention")
    expect(popup.get_by_text("side.ts",exact=True)).to_be_visible()
    mini.press("Escape")
    expect(popup).to_have_count(0)
    expect(mini).to_be_visible()
    mini.fill("主对话@sid")
    popup.get_by_text("side.ts",exact=True).click()
    expect(mini).to_have_value("主对话")
    expect(mini).to_be_focused()
    expect(cfg.page.locator(".mini-chat-pending")).to_contain_text("side.ts")
    assert len(sent)==1
    print("小窗焦点、分层关闭和复用主会话草稿通过")
