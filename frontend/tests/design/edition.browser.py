"""plan-20261216-letterpress：版本区与下载通道视觉验证。只在内存中模拟 IPC，不触发任何更新请求。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy

from playwright.sync_api import sync_playwright

common = runpy.run_path(str(Path(__file__).with_name("state.browser.py")))
ipc = runpy.run_path(str(Path(__file__).resolve().parents[1]/"about.browser.py"))["MOCK"]
api, audit, probe = (common[k] for k in ("api","AUDIT","PROBE"))


def run(dist, out, baseline, dark, contrast):
    assert (dist/"index.html").is_file()
    out.mkdir(exist_ok=True,parents=True)
    errors, issues, rows = [], [], {}
    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname=="127.0.0.1" and u.port==19991 and u.path.startswith("/api/") and req.request.method=="GET":
            return req.fulfill(json=api(u.path,False),headers={"access-control-allow-origin":"http://local.ui"})
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append(req.request.method+" "+u.path)
            return req.abort()
        if u.path.startswith("/api/"):
            return req.fulfill(json=api(u.path,False))
        item = (dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1380,"height":900},service_workers="block",
            color_scheme="dark" if dark else "light",reduced_motion="reduce" if dark else "no-preference",
            forced_colors="active" if contrast else "none")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:120]))
        page.add_init_script("("+ipc+")()")
        if dark:
            page.add_init_script("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}))""")
        page.goto("http://local.ui/index.html",wait_until="load",timeout=90000)
        page.get_by_role("button",name="连接模型",exact=True).click()
        page.locator('.wb-settings [data-page="about"]').click()
        root=page.locator(".wb-about")
        bad=root.locator(".wb-lanes button").last
        active=root.locator('.wb-lanes button[aria-pressed="true"]')
        history=root.locator("article button").nth(1)
        head=root.get_by_role("button",name="检查更新",exact=True)
        root.locator("article").first.wait_for()
        fail="网络拥塞，已切换至可用线路。"+"ResponseMetadata_"*7
        if dark:
            page.evaluate("""reason=>window.qaChannels({
                mode:"auto",effective:"mirror1",preferred:"mirror1",measuring:false,
                report:{testedAt:Date.now(),channels:{
                    mirror1:{ok:true,ms:120,bytesPerSecond:1048576},mirror2:{ok:true,ms:330,bytesPerSecond:2048},
                    github:{ok:false,reason}
                }}})""",fail)
        if not baseline:
            bad.get_by_text(fail if dark else "已模拟不可用",exact=True).wait_for(timeout=4000)
        page.wait_for_timeout(260)

        def inspect(key, target, w):
            name=f"{key}-{w}"
            page.mouse.move(2,2)
            page.evaluate("document.activeElement?.blur()")
            target.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
            page.wait_for_timeout(165)
            row=root.evaluate(audit)
            rows[name]=row
            row["idle"]=target.evaluate(probe)
            target.hover(timeout=5000)
            page.wait_for_timeout(240)
            row["over"]=target.evaluate(probe)
            page.mouse.move(2,2)
            page.keyboard.press("Tab")
            target.focus()
            page.wait_for_timeout(220)
            row["focused"]=target.evaluate(probe)
            if row["root"]>1 or row["clipped"]:
                issues.append((name,"overflow",row["root"],row["clipped"][:2]))
            if not row["over"]["hover"] or not row["focused"]["focus"] or not row["focused"]["hit"]:
                issues.append((name,"focus"))
            if any(row[k]["geometry"]!=row["idle"]["geometry"] for k in ("focused","over")):
                issues.append((name,"motion"))
            if not contrast and min(row[k]["contrast"] for k in ("idle","over","focused"))<4.5:
                issues.append((name,"contrast"))
            if active.locator("svg").count():
                overlap=active.evaluate("""e=>{
                    const b=e.querySelector('svg').getBoundingClientRect();
                    return Array.from(e.querySelectorAll('strong,span')).some(item=>{
                      const t=item.getBoundingClientRect();
                      return Math.min(t.right,b.right)>Math.max(t.left,b.left)
                         && Math.min(t.bottom,b.bottom)>Math.max(t.top,b.top)
                    })
                }""")
                if overlap: issues.append((name,"checkmark"))
            page.screenshot(path=str(out/(name+".png")))
            (out/"edition.json").write_text(json.dumps(dict(rows=rows,errors=errors,issues=issues),
                ensure_ascii=False,indent=2),encoding="utf8")

        for w,h in ((1380,900),(860,780),(718,760),(640,660)):
            page.set_viewport_size({"width":w,"height":h})
            page.wait_for_timeout(180)
            for key,target in (("top",head),("lane",active),("offline",bad),("history",history)):
                inspect(key,target,w)
            page.keyboard.press("Enter")
            assert history.get_attribute("aria-expanded")=="true"
            page.keyboard.press("Enter")
            assert history.get_attribute("aria-expanded")=="false"
        page.evaluate("""()=>window.qaStatus({state:'downloading',tier:'github',phase:'retrying',
            retryInMs:3000,nextLabel:'备用',percent:33,version:'1.4.0',notes:'### 新增\\n- 任务筛选'})""")
        inspect("pause",root.get_by_role("button",name="取消下载",exact=True),640)
        assert root.get_by_role("progressbar").get_attribute("aria-valuenow")=="33"
        page.evaluate("()=>window.qaStatus({state:'error',message:'模拟错误：'+'ReleaseMetadata_'.repeat(12)})")
        inspect("error",root.get_by_role("button",name="重试",exact=True),640)
        assert page.evaluate("qaCalls")==[]
        browser.close()
    print("画面",len(rows),"受限",issues[:5],"脚本错误",errors[:4])
    assert not errors,errors
    if not baseline:
        assert not issues,issues[:6]


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    parser.add_argument("--dark",action="store_true")
    parser.add_argument("--contrast",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.baseline,args.dark,args.contrast)
