"""错误详情、建议步骤与历史过程摘要。全部为合成文字。"""
from card_fixture import cards,btn,msg,turn,expect

def extra(path,q):
    if path.endswith("/suggestions/latest"):
        return {"suggestion":{"id":7,"title":"准备排版清单","summary":"把内容划分为可核对的几步。",
            "session_id":30,"turn_id":30002,"steps":["核对字号","阅读顺序","补齐说明","最终检查"],"mode":"agent"}}

history=[
    msg(1,"text","整理文档目录","user"),
    msg(2,"thinking","\n".join("合成条目 "+str(i) for i in range(180))),
    msg(3,"text","文档目录已整理。"),
    msg(4,"text","展示离线错误","user",2),
    msg(5,"error","网络暂不可用\n离线测试："+("说明"*180),value=2),
]
with cards(history,extra,[turn(),turn(2)]) as c:
    page=c.page
    error=page.locator(".turn-item-error[data-card-renderer=vue]")
    expect(error).to_be_visible()
    expect(error).to_contain_text("网络暂不可用")
    expect(error.locator(".err-detail")).to_have_count(0)
    btn(error,"详情").press("Enter")
    expect(error.locator(".err-detail")).to_contain_text("离线测试")
    expect(btn(error,"详情")).to_have_attribute("aria-expanded","true")
    btn(error,"详情").press("Space")
    expect(error.locator(".err-detail")).to_have_count(0)
    suggestion=page.locator(".sg-card[data-card-renderer=vue]")
    expect(suggestion.locator("li")).to_have_count(2)
    btn(suggestion,"还有 2 步").click()
    expect(suggestion.locator("li")).to_have_count(4)
    expect(btn(suggestion,"开始执行")).to_be_enabled()
    btn(suggestion,"收起步骤").click()
    page.screenshot(path=str(c.out/"notices.png"))
    print("error details and suggestion steps passed without acting on the proposal",flush=True)
    assert suggestion.evaluate("e=>e.clientWidth>160&&e.scrollWidth<=e.clientWidth+1")
    page.locator(".turn-worktime-label").first.click()
    page.wait_for_timeout(300)
    node=page.locator(".thinking-row[data-card-renderer=vue]")
    if not node.count():
        header=page.locator(".tc-process-head").first
        if header.count():header.click()
    expect(node).to_be_visible()
    node.press("Enter")
    text=page.get_by_role("region",name="思考正文")
    expect(text).to_contain_text("合成条目 179")
    page.wait_for_timeout(300)
    assert text.evaluate("e=>e.scrollTop>0&&e.scrollHeight-e.scrollTop-e.clientHeight<5")
    text.evaluate("e=>e.scrollTop=0")
    page.wait_for_timeout(130)
    assert text.evaluate("e=>e.scrollTop===0")
    node.press("Space")
    expect(text).to_have_count(0)
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(400)
    btn(error,"详情").click()
    assert error.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    page.screenshot(path=str(c.out/"notice-640.png"))
    btn(error,"关闭").click()
    expect(error).to_have_count(0)
    print("history expansion, bottom-follow, manual review, narrow detail and dismiss passed",flush=True)
