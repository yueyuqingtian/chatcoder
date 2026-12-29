"""新旧入口、大小窗口切换、待发附件读取和移除。全部在无网络的本地静态包中。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs,urlsplit
import runpy,re
from playwright.sync_api import sync_playwright,expect

room=runpy.run_path(str(Path(__file__).with_name("room.browser.py")))


def exercise(browser,dist,out,dark,legacy):
    page,errors,calls=room["open_room"](browser,dist,[room["sample_room"]()],dark,640,660,legacy=legacy)
    name=("old" if legacy else "new")+("-dark" if dark else "-light")
    note="保留书签未发送。"
    names=["笔记.txt","有问题.txt","章节-"+"sketch"*22+"说明.txt"]
    uploads,reads=[],[]
    def attach(route):
        assert route.request.method=="POST"
        ix=len(uploads)
        filename=names[ix]
        uploads.append(filename)
        if ix==1:return route.fulfill(status=422,json={"detail":"示例：文件已损坏"})
        return route.fulfill(json=dict(file_id="test-"+str(ix),filename=filename,path="draft/"+filename,
            url="/api/uploads/test-"+str(ix),size=128,mime_type="text/plain",type="text"))
    def preview(route):
        assert route.request.method=="GET"
        info=parse_qs(urlsplit(route.request.url).query)
        assert info.get("file_id")==["test-0"],info
        reads.append(info)
        return route.fulfill(json=dict(kind="text",name=names[0],path=names[0],size=16,
            mime_type="text/plain",content="记录阅读位置",truncated=False))
    page.route("http://local.ui/api/upload",attach)
    page.route(re.compile(r"^http://local\.ui/api/preview/(resource|text)\?"),preview)
    area=page.locator(".co-composer")
    box=area.locator("textarea")
    box.fill(note)
    area.locator('input[type="file"]').first.set_input_files([
        dict(name=n,mimeType="text/plain",buffer=b"synthetic-notes") for n in names])
    chips=area.locator(".composer-attach-chip")
    expect(chips).to_have_count(2)
    expect(area.get_by_role("alert")).to_contain_text(names[1])
    assert uploads==names
    area.get_by_role("button",name=re.compile("^移除失败项")).press("Enter")
    expect(area.get_by_role("alert")).to_have_count(0)
    for width,height in [(640,660),(1440,900),(718,760)]:
        page.set_viewport_size({"width":width,"height":height})
        page.wait_for_timeout(340)
        expect(box).to_have_value(note)
        expect(chips).to_have_count(2)
        assert area.evaluate("e=>e.scrollWidth-e.clientWidth<=1 && document.documentElement.scrollWidth<=innerWidth+1")
        page.screenshot(path=str(out/(name+"-"+str(width)+".png")))
    chips.first.locator(".attach-chip-name").press("Enter")
    preview=page.locator(".co-resource-preview")
    expect(preview).to_contain_text("记录阅读位置")
    page.keyboard.press("Escape")
    expect(preview).to_have_count(0)
    for i in [0,2]:
        remove=area.get_by_role("button",name="移除附件 "+names[i],exact=True)
        remove.press("Enter")
        expect(remove).to_have_count(0)
    expect(chips).to_have_count(0)
    expect(box).to_have_value(note)
    assert not errors and reads and len(uploads)==3 and not any(c["method"]!="GET" for c in calls),(errors,reads)
    print(name,"640->1440->718, two attachments, 422 alert, preview, Escape, keyboard remove, unsent",flush=True)
    page.close()


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    a.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for dark in [False,True]:
            for legacy in [False,True]:
                exercise(browser,a.dist,a.out,dark,legacy)
        browser.close()
