"""仅浏览压缩记录；不按还原按钮。隔离合成测试，完整消息分页和迟滞/聚焦单独验收。"""
from pathlib import Path
import runpy,json
from playwright.sync_api import expect

root=Path(__file__).resolve().parent
db=runpy.run_path(str(root.parent/"message-cards"/"card_fixture.py"))
msg,turn=db["msg"],db["turn"]
probe=runpy.run_path(str(root/"state.browser.py"))["PROBE"]
path="ai/synthetic-plan.md"
request="/compactions/read-only/messages"
long="月桂枝校对组·"+"ProofreaderPlus-"*9


def extra(url,q):
    if url.endswith(request):
        return [msg(500+i,"text","原文片段 "+str(i+1)+(" 「"+"bookmark-"*62+"」" if i==0 else ""),
                    agent_name=long if i==0 else "校对") for i in range(123)]
    if url.endswith("/read-file") and q.get("path")==[path]:
        return dict(path=path,content="# 排版清单\n\n校对标题和正文。",size=50,truncated=False,language="markdown")


history=[
    msg(1,"text","整理文档目录","user"),
    msg(2,"plan","排版清单",plan_doc_path=path,plan_status="confirmed"),
    msg(3,"summary","校对已完成，下一步核对插图。",checkpoint=True,compaction_id="read-only",index=8,
        shadowed_ids=[i*2 for i in range(123)],saved_tokens=1420,shadowed_tokens=2020,session_memory_count=3),
    msg(4,"text","任务完成。"),
]


def hit(node):
    expect(node).to_be_focused()
    page.wait_for_timeout(170)
    state=node.evaluate(probe)
    assert state["hit"] and state["focus"],(node,state)
    return state


def within(node):
    return node.evaluate("""e=>e.clientWidth>=e.scrollWidth-1&&e.getBoundingClientRect().left>=0
        &&e.getBoundingClientRect().right<=innerWidth+1""")


results={}
for scheme,legacy in [("light",False),("dark",False),("dark",True)]:
    with db["cards"](history,extra,[dict(turn(),plan_status="confirmed",plan_doc_path=path)]) as c:
        page=c.page
        page.emulate_media(color_scheme=scheme,reduced_motion="reduce")
        page.evaluate("s=>localStorage.setItem('chatcoder.theme',s)",scheme)
        page.goto("http://local.ui/index.html"+("?legacy=1" if legacy else ""))
        page.locator(".sb-session-title").first.click()
        page.locator(".turn-worktime-label").first.click()
        row=page.locator(".compact-card-row")
        body=page.locator(".compact-card-body")
        details=body.locator(".wb-fold-index")
        facts=body.locator(".wb-fold-facts")
        originals=body.locator(".compact-restored-list")
        reads=lambda:sum(k.endswith(request) for k in c.reads)
        expect(row).to_contain_text("123 条消息")
        assert reads()==0 and facts.count()==0
        row.press("Enter")
        expect(originals).to_be_visible()
        assert reads()==1
        if legacy:
            expect(body).to_contain_text("Checkpoint 摘要")
            expect(facts).to_have_count(0)
            row.press("Space")
            expect(originals).not_to_be_visible()
            continue
        expect(facts.locator("dt")).to_have_count(3)
        expect(facts).to_contain_text("查看原文无需还原")
        expect(body).to_contain_text("压缩摘要")
        expect(originals.locator(".compact-restored-msg")).to_have_count(20)
        for w,h in [(1360,900),(960,640),(640,660)]:
            key=scheme+"-"+str(w)
            page.set_viewport_size(dict(width=w,height=h))
            page.evaluate("""w=>{const s=document.documentElement.style;
                if(w<1000)s.setProperty("--ui-font-size","18px");else s.removeProperty("--ui-font-size")}""",w)
            page.wait_for_timeout(410)
            for box in (body,details,facts,originals):
                assert within(box),(key,box)
            summary=details.locator("summary")
            row.focus()
            page.keyboard.press("Tab")
            draft=results[key]={"index":hit(summary)}
            expect(body.get_by_text("compaction_view",exact=True)).not_to_be_visible()
            summary.press("Enter")
            expect(body.get_by_text("compaction_view",exact=True)).to_be_visible()
            expect(details).to_contain_text("memory_search")
            expect(details).to_contain_text("0 → 244")
            assert within(details)
            page.screenshot(path=str(c.out/(key+"-open.png")))
            summary.press("Space")
            expect(body.get_by_text("compaction_view",exact=True)).not_to_be_visible()
            page.keyboard.press("Tab")
            restore=body.get_by_role("button",name="还原被压缩消息",exact=True)
            draft["restore"]=hit(restore)
            page.keyboard.press("Tab")
            draft["originals"]=hit(originals)
            originals.press("End")
            page.wait_for_function("""()=>{const t=document.querySelector('.compact-restored-list');
                return t.scrollHeight-t.scrollTop<=t.clientHeight+1}""")
            last=body.locator(".wb-restored-pages").get_by_text("7",exact=True)
            last.click()
            expect(originals.locator(".compact-restored-msg")).to_have_count(3)
            expect(originals).to_contain_text("原文片段 123")
            assert originals.evaluate("el=>el.scrollTop===0") and within(originals)
            page.screenshot(path=str(c.out/(key+"-end.png")))
            body.locator(".wb-restored-pages").get_by_text("1",exact=True).click()
            expect(originals.locator(".compact-restored-msg")).to_have_count(20)
            assert reads()==1
            print(key,"3 stops, all records, single read",flush=True)
        row.press("Space")
        expect(originals).not_to_be_visible()
        row.press("Enter")
        expect(originals).to_be_visible()
        assert reads()==1
        (c.out/"notes-state.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
