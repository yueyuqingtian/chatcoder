"""计划卡确认的权限归属；仅模拟单次确认，不执行任何计划或真实操作。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright,expect
base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
def run(dist,out):
    out.mkdir(parents=True,exist_ok=True)
    results=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for start,response,next_session,after in [
          ("readonly",None,False,"muted"),("plan",None,False,"accent"),("plan","agent",False,"neutral"),
          ("plan","agent",True,"muted"),("plan","agent","back","accent"),("readonly","agent",False,"muted"),("plan","409",False,"accent"),
        ]:
            errors,writes,held=[],[],[]
            for row in base["sessions"]:
                row["permission_mode"]=start if row["id"]==30 else "readonly"
            turns,messages=base["catalog"][30]
            last=turns[-1]
            last.update(status="awaiting_confirmation",plan_doc_path="ai/chatcoder-plan-30-30050.md",plan_status="proposed")
            messages[-1]["content"]["text"]="已生成 ai/chatcoder-plan-30-30050.md"
            def route(req):
                url=urlsplit(req.request.url)
                if url.hostname!="local.ui":
                    errors.append("external")
                    return req.abort()
                if req.request.method!="GET":
                    writes.append(url.path)
                    if url.path=="/api/turns/30050/plan/confirm" and req.request.post_data_json=={"accepted":True}:
                        held.append(req)
                        return
                    errors.append(url.path)
                    return req.abort()
                if url.path.startswith("/api/"):
                    return req.fulfill(json=base["fixture"](url.path))
                path=(dist/unquote(url.path.lstrip("/"))).resolve()
                if not path.is_file() or not path.is_relative_to(dist):
                    return req.abort()
                req.fulfill(path=path)
            page=browser.new_page(viewport={"width":1430,"height":930},service_workers="block")
            page.route(re.compile("^https?://"),route)
            page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
            page.on("pageerror",lambda e:errors.append(str(e)[:150]))
            page.set_default_timeout(6500)
            page.goto("https://local.ui/index.html",timeout=90000)
            try:
                title=page.locator(".sb-session-title")
                title.filter(has_text="工作记录 30").first.click()
                mode=page.locator(".chat-panel .cc-mode-chip")
                expect(mode).to_have_class(re.compile("tone-"+("muted" if start=="readonly" else "accent")))
                page.locator(".chat-panel .plan-card-actions").get_by_role("button",name="确认执行",exact=True).first.click()
                for _ in range(80):
                    if held:
                        break
                    page.wait_for_timeout(25)
                assert len(held)==1,(writes,errors)
                if next_session:
                    title.filter(has_text="工作记录 29").first.click()
                    expect(mode).to_have_class(re.compile("tone-muted"))
                    if next_session=="back":
                        title.filter(has_text="工作记录 30").first.click()
                        expect(mode).to_have_class(re.compile("tone-accent"))
                if response=="409":
                    held[0].fulfill(status=409,json={"detail":"已处理或不在待确认状态"})
                else:
                    held[0].fulfill(json={"ok":True,"mode":"confirmed","permission_mode":response})
                page.wait_for_timeout(500)
                expect(mode).to_have_class(re.compile("tone-"+after))
                assert len(writes)==1 and not errors,(writes,errors)
                row={"initial":start,"permission_mode":response,"switched":next_session,"finalTone":after,
                     "writes":writes,"errors":errors}
                results.append(row)
                print(row,flush=True)
            finally:
                page.close()
        browser.close()
    (out/"plan-mode.json").write_text(json.dumps(results,indent=2),encoding="utf8")

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
