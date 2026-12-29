"""普通入口撤销预览：大文件、重名、保留项、窄屏键盘、取消。无实际撤回请求。"""
import json
import re
import sys
from pathlib import Path

from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("请保留断言")
before="--before" in sys.argv
if before:sys.argv.remove("--before")


def preview(tid):
    left="\n".join("新行 "+str(i+1) for i in range(2500))
    right="\n".join("原行 "+str(i+1) for i in range(2500))
    files=[
        dict(path="文档/保留.md",conflict=True,action="restore",reason="有外部编辑",before=None,after=None),
        dict(path="外部/保留.md",conflict=True,action="restore",reason=None,before=None,after=None),
        dict(path="资料/"+"长目录/"*15+"大文件.md",conflict=False,action="restore",reason=None,before=left,after=right),
    ]
    for i in range(70):
        files.append(dict(path=f"子目录/{i}.md",conflict=False,action="delete",reason=None,before=f"新增 {i}",after=""))
    return dict(ok=True,turn_id=tid,files=files,conflicts=[],affected={"tasks":3,"messages":18})


def verify(width):
    calls=[]
    def api(method,path,args,req):
        m=re.fullmatch(r"/api/turns/(\d+)/rollback_preview",path)
        if method=="GET" and m:
            calls.append(path)
            return preview(int(m[1]))
    with open_panel("terminal",api,ordinary=True,width=1400,height=810) as c:
        p=c.page
        main=p.locator(".chat-panel")
        box=main.locator("textarea.composer-input").first
        box.fill("保留原有草稿")
        target=main.locator(".msg-actions.scope-user").last.get_by_role("button",name="撤销该轮及之后的对话与改动")
        target.press("Enter")
        dialog=p.get_by_role("dialog").filter(has_text="回滚确认")
        expect(dialog).to_be_visible()
        expect(dialog).to_contain_text("2 个文件将保留当前内容")
        expect(dialog).to_contain_text("撤销 71 个文件的改动")
        expect(dialog).to_contain_text("取消 3 个任务")
        expect(dialog.locator(".rb-file-reason").first).to_have_text("有外部编辑")
        expect(dialog.locator(".rb-file-reason").last).to_have_text("无法校验文件状态")
        expect(dialog.locator("button.rb-file-row").filter(has_text="保留.md")).to_have_count(0)
        if width!=1400:
            p.set_viewport_size({"width":width,"height":700})
            p.wait_for_timeout(350)
        files=dialog.locator(".rb-file-row")
        mount=files.count()
        change=dialog.locator("button.rb-file-row").filter(has_text="大文件.md")
        expect(dialog.locator(".rc-diff")).to_have_count(0)
        change.press("Enter")
        lines=dialog.locator(".rc-line")
        expect(lines.first).to_contain_text("新行 1")
        mounted=lines.count()
        print("mount",width,mount,mounted,flush=True)
        if before:
            assert mount==73 and mounted==5000
        else:
            assert mount<=26 and mounted<=96
            expect(dialog.locator("[data-review-files=vue]")).to_have_count(1)
            next_page=dialog.get_by_role("button",name="下一页差异",exact=True)
            next_page.press("Space")
            expect(lines.first).to_contain_text("新行 49")
            expect(next_page).to_be_focused()
            dialog.get_by_role("button",name="末页差异",exact=True).click()
            expect(lines.last).to_contain_text("原行 2500")
            expect(lines.first).to_contain_text("新行 2497")
            expect(dialog.get_by_role("button",name="上一页差异",exact=True)).to_be_focused()
            assert dialog.evaluate("el=>el.scrollWidth-el.clientWidth<=1")
            p.screenshot(path=str(c.out/("last-"+str(width)+".png")))
            change.press("Space")
            expect(dialog.locator(".rc-diff")).to_have_count(0)
            for k in range(2):
                dialog.get_by_role("button",name="撤销改动下一页",exact=True).press("Enter")
            expect(dialog.locator("button.rb-file-row").last).to_contain_text("69.md")
            dialog.locator("button.rb-file-row").last.press("Enter")
            expect(lines.first).to_contain_text("新增 69")
            expect(lines).to_have_count(2)
        dialog.get_by_role("button",name="取消",exact=True).click()
        expect(dialog).to_have_count(0)
        expect(box).to_have_value("保留原有草稿")
        assert len(calls)==1 and all(m=="GET" for m,_,_ in c.requests)
        return dict(width=width,files=mount,diff=mounted,previews=len(calls),writes=0)


if __name__=="__main__":
    rows=[verify(1400)] if before else [verify(1400),verify(390),verify(320)]
    (Path(sys.argv[2])/"rollback-files.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
