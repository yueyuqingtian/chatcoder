"""跨壳复现两个真实入口：工具悬停与导入失败。--before 仅记录旧现象。"""
from entry_matrix import button,expect,json,market,rect,resize,run,settle,shot


def launch(c):
    p=c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    opener=p.locator(".wc-slot-panel button").first
    if opener.get_attribute("aria-expanded")!="true":opener.click()
    pane=p.locator(".app-pane-right:not(.collapsed)")
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    settle(p,600)
    return pane

def launcher(c):
    p=c.page
    pane=launch(c)
    tiles=pane.locator(".rp-launch-tile")
    expected=["摘要","浏览器","终端","文件管理","工作流","侧边对话","Git","微应用"]
    titles=tiles.locator(".rp-launch-name").all_inner_texts()
    assert titles==expected,titles
    c.result["titles"]=titles
    previous=c.result["hover"]=[]
    for i in [0,2,4]:
        p.mouse.move(4,4)
        settle(p)
        tiles.nth(i).hover()
        settle(p,850)
        if not c.legacy:
            description=tiles.nth(i).get_attribute("aria-description")
            expect(p.locator(".n-popover__content").filter(has_text=description).last).to_be_visible()
        next_item=tiles.nth(i+2)
        hit=rect(next_item)
        previous.append({"from":titles[i],"to":titles[i+2],**hit})
        print("hover",c.legacy,titles[i],"→",titles[i+2],hit["blocked"],flush=True)
        shot(c,"held-"+str(i))
        if not c.before:assert not hit["cut"] and not hit["blocked"],hit
    if c.before:return
    p.mouse.move(4,4)
    settle(p)
    tiles.nth(2).hover()
    settle(p,800)
    row=tiles.nth(4).bounding_box()
    p.mouse.click(row["x"]+row["width"]/2,row["y"]+row["height"]/2)
    expect(pane.get_by_text("还没有工作流",exact=True)).to_be_visible()
    c.result["pointerOpens"]="工作流"
    close=pane.locator(".rp-tab-close").first
    close.click()
    expect(tiles).to_have_count(8)
    for width,height in ((1360,850),(640,670),(390,640),(320,600)):
        resize(p,width,height)
        if not pane.is_visible():p.locator(".wc-slot-panel button").first.click()
        settle(p,500)
        expect(tiles).to_have_count(8)
        last=tiles.last
        last.scroll_into_view_if_needed()
        last.press("Enter")
        expect(pane.get_by_text("去拓展里安装",exact=True).last).to_be_visible()
        shot(c,"microapps-"+str(width))
        last.press("Enter")
        expect(pane.get_by_text("去拓展里安装",exact=True).last).to_be_hidden()
        c.result.setdefault("microappWidths",[]).append(width)
    assert all(m=="GET" for m,_,_ in c.requests)


def connector(c):
    p=c.page
    market(c)
    top=p.locator(".mkt-topbar")
    top.locator('[aria-label="拓展类型"] button').nth(2).click()
    writes=[]
    waiting=[]
    def stage(route):
        req=route.request
        if req.method!="POST":return route.fallback()
        body=req.post_data_json
        assert body["is_active"] is False and body["name"] in ("记录A","记录B","一次","恢复"),body
        writes.append(body["name"])
        if body["name"]=="一次":
            waiting.append((route,body))
            return
        if body["name"]=="记录B":
            return route.fulfill(status=409,json={"detail":"合成冲突，不应回显内部信息"})
        return route.fulfill(json=dict(body,id=87))
    p.route("https://local.ui/api/mcp-servers",stage)
    dialog=p.get_by_role("dialog")
    area=dialog.locator("textarea")
    submit=button(dialog,"确认导入")
    button(top,"添加连接器").click()
    expect(submit).to_be_disabled()
    invalid='{"mcpServers":{"未完成":'
    area.fill(invalid)
    submit.click()
    settle(p,600)
    c.result["invalid"]={"dialog":dialog.is_visible(),"retained":area.count()==1 and area.input_value()==invalid,
      "error":dialog.locator(".market-form-error").count(),"writes":len(writes)}
    print("invalid",c.legacy,c.result["invalid"],flush=True)
    shot(c,"invalid")
    if c.before:return
    expect(area).to_have_value(invalid)
    expect(area).to_be_focused()
    expect(area).to_have_attribute("aria-invalid","true")
    expect(dialog.get_by_role("alert")).to_contain_text("JSON")
    assert not writes
    endpoint={"type":"http","url":"https://example.invalid/ui-sample"}
    def fill(value):
        area.fill(json.dumps(value,ensure_ascii=False))
        expect(dialog.get_by_role("alert")).to_have_count(0)
        expect(submit).to_be_enabled()
    for bad in [{},[],{"mcpServers":{"记录A":endpoint,"记录B":None}}]:
        fill(bad)
        submit.click()
        expect(dialog.get_by_role("alert")).to_be_visible()
        expect(area).to_be_focused()
        assert not writes
    c.result["rejectedBeforeSubmit"]=4
    resize(p,390,640)
    fill({"mcpServers":{"一次":endpoint}})
    submit.click()
    for _ in range(40):
        if waiting:break
        settle(p,70)
    assert len(waiting)==1
    expect(area).not_to_be_editable()
    expect(button(dialog,"取消")).to_be_disabled()
    expect(button(dialog,"导入中…")).to_be_disabled()
    p.keyboard.press("Escape")
    settle(p)
    expect(dialog).to_be_visible()
    expect(area).to_have_value(json.dumps({"mcpServers":{"一次":endpoint}},ensure_ascii=False))
    assert writes==["一次"]
    c.result["protectedWhileBusy"]=True
    route,body=waiting[0]
    route.fulfill(json=dict(body,id=87))
    expect(dialog).to_be_hidden()
    assert writes==["一次"]
    settle(p,400)
    button(top,"添加连接器").click()
    expect(area).to_have_value("")
    fill({"mcpServers":{"记录A":endpoint,"记录B":endpoint,"恢复":endpoint}})
    value=area.input_value()
    submit.click()
    expect(dialog.get_by_role("alert")).to_contain_text("已确认导入 1 项")
    expect(area).to_have_value(value)
    expect(submit).to_be_disabled()
    assert "合成冲突" not in dialog.inner_text()
    assert writes==["一次","记录A","记录B"]
    shot(c,"interrupted")
    c.result["partial"]={"retained":True,"attempts":writes[1:],"automaticRetry":False}
    # 仅允许上述内存冲突的 HTTP 409 浏览器通知，其他错误保留。
    expected=[v for v in c.errors if "Failed to load resource:" in v and "409" in v]
    assert len(expected)<=1
    for v in expected:c.errors.remove(v)
    button(dialog,"取消").click()
    button(top,"添加连接器").click()
    expect(area).to_have_value("")
    fill({"恢复":endpoint})
    submit.click()
    expect(dialog).to_be_hidden()
    assert writes==["一次","记录A","记录B","恢复"]
    c.result["submittedInactive"]=writes
    assert all(m=="GET" for m,_,_ in c.requests)


if __name__=="__main__":
    run({"launcher":(launcher,None),"connector":(connector,None)})
