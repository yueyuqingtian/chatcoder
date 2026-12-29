"""验证计划状态及压缩原文按需分页；只读合成消息，不确认、不还原。"""
from card_fixture import cards,btn,msg,turn,expect

path="ai/synthetic-plan.md"
def extra(url,q):
    if url.endswith("/compactions/demo/messages"):
        return [msg(500+i,"text","原稿段落 "+str(i+1)) for i in range(123)]
    if url.endswith("/read-file") and q.get("path")==[path]:
        return {"path":path,"content":"# 排版清单\n\n校对标题和正文。","size":50,"truncated":False,"language":"markdown"}

history=[
    msg(1,"text","整理文档目录","user"),
    msg(2,"plan","排版清单",plan_doc_path=path,plan_status="confirmed"),
    msg(3,"summary","目录已就绪。",checkpoint=True,compaction_id="demo",index=8,
        shadowed_ids=list(range(123)),saved_tokens=1420,shadowed_tokens=2020),
    msg(4,"text","任务完成。"),
]
with cards(history,extra,[dict(turn(),plan_status="confirmed",plan_doc_path=path)]) as c:
    page=c.page
    page.locator(".turn-worktime-label").first.click()
    plan=page.locator(".plan-card")
    expect(plan.locator(".plan-card-head[data-card-renderer=vue]")).to_be_visible()
    expect(plan.locator(".plan-card-preview")).to_contain_text("校对标题和正文")
    expect(btn(plan,"复制计划")).to_be_enabled()
    expect(btn(plan,"查看完整计划")).to_be_enabled()
    expect(plan.locator(".plan-card-decide")).not_to_be_visible()
    row=page.locator("[data-card-renderer=vue] .compact-card-row")
    expect(row).to_contain_text("123 条消息")
    expect(row).to_have_attribute("aria-expanded","false")
    count=lambda:sum(url.endswith("/compactions/demo/messages") for url in c.reads)
    assert count()==0
    row.press("Enter")
    region=page.get_by_role("region",name="压缩前消息")
    expect(region.locator(".compact-restored-msg")).to_have_count(20)
    expect(region).to_contain_text("原稿段落 20")
    expect(row).to_have_attribute("aria-expanded","true")
    assert count()==1
    page.set_viewport_size({"width":640,"height":660})
    last=page.locator(".wb-restored-pages").get_by_text("7",exact=True)
    last.click()
    expect(region.locator(".compact-restored-msg")).to_have_count(3)
    expect(region).to_contain_text("原稿段落 123")
    assert region.evaluate("e=>e.scrollTop===0&&e.scrollWidth<=e.clientWidth+1")
    page.screenshot(path=str(c.out/"checkpoint-640.png"))
    row.press("Space")
    expect(region).not_to_be_visible()
    row.press("Enter")
    expect(region).to_be_visible()
    assert count()==1
    print("plan read, summary lazy GET, 123 originals in pages of 20, 640 keyboard and cache passed")
