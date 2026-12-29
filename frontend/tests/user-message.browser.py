"""主时间线用户消息，固定构建包；所有记录和媒体均由内存提供。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright,expect
base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
pix=runpy.run_path(str(Path(__file__).with_name("chips.browser.py")))["pix"]


def run(dist,out):
    out.mkdir(parents=True,exist_ok=True)
    kinds=["file","dir","skill","mcp","plugin","session","microapp","ui-selection"]
    labels=["标签"+str(i) for i in range(len(kinds))]
    labels[0]="<静态文本>"
    for sid,(_,messages) in base["catalog"].items():
        messages[-2]["content"]={
          "text":"读取 @dir/code.md 和 $整理\n"+"详细说明\n"*7+"原文结尾",
          "refs":[{"kind":kind,"label":labels[i],"value":str(i),"project_label":"草稿"} for i,kind in enumerate(kinds)],
          "attachments":[{"file_id":str(i),"path":"draft/test","url":"/api/uploads/"+str(i),"size":2048,
             "type":"image" if i else "text","filename":str(i)+(".png" if i else ".txt"),
             "mime_type":"image/png" if i else "text/plain"} for i in range(3)],
        }
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1430,"height":930},service_workers="block")
        errors=[]
        def route(req):
            url=urlsplit(req.request.url)
            if url.hostname!="local.ui" or req.request.method!="GET":
                errors.append("unexpected "+url.path)
                return req.abort()
            if url.path.startswith("/api/uploads/"):
                return req.fulfill(body=pix,content_type="image/png")
            if url.path.startswith("/api/"):
                result=base["fixture"](url.path)
                return req.fulfill(json=result)
            path=(dist/unquote(url.path.lstrip("/"))).resolve()
            if not path.is_file() or not path.is_relative_to(dist):
                return req.abort()
            req.fulfill(path=path)
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:150]))
        page.set_default_timeout(7800)
        page.goto("https://local.ui/index.html",timeout=90000)
        title=page.locator(".sb-session-title")
        title.first.click()
        flow=page.locator(".chat-panel .message-flow:not(.is-positioning)").first
        bubble=flow.locator('[data-user-renderer="vue"]').filter(has_text="原文结尾")
        expect(bubble).to_be_visible()
        more=bubble.get_by_role("button",name="展开全文",exact=True)
        expect(more).to_have_attribute("aria-expanded","false")
        expect(bubble.locator(".msg-ref-chip")).to_have_text(labels)
        expect(bubble.locator(".tok-skill")).to_have_count(1)
        expect(bubble.locator(".tok-file")).to_have_count(1)
        expect(bubble.locator(".attach-card-name")).to_have_text("0.txt")
        expect(bubble.locator(".attach-card-size")).to_have_text("2KB")
        more.press("Enter")
        less=bubble.get_by_role("button",name="收起",exact=True)
        expect(less).to_have_attribute("aria-expanded","true")
        page.wait_for_timeout(460)
        text=bubble.locator(".ub-text")
        assert text.evaluate("e=>Math.abs(e.scrollHeight-e.clientHeight)<=2")
        image=flow.get_by_role("button",name="预览 2.png",exact=True)
        image.press("Space")
        expect(page.locator(".gallery-caption-idx")).to_have_text("2 / 2")
        page.keyboard.press("Escape")
        expect(page.locator(".gallery-overlay")).to_have_count(0)
        first=bubble.get_attribute("data-message-id")
        title.nth(1).click()
        expect(bubble).not_to_have_attribute("data-message-id",first)
        expect(more).to_be_visible()
        title.first.click()
        expect(bubble).to_have_attribute("data-message-id",first)
        expect(less).to_be_visible()
        assert not errors,errors
        result={"native":True,"refs":len(kinds),"images":2,"files":1,"tokens":2,
                "restore":True,"otherCollapsed":True,"errors":errors}
        (out/"user-message.json").write_text(json.dumps(result,indent=2),encoding="utf8")
        print(result,flush=True)
        browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
