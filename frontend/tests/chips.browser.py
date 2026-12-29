"""使用合成文件、浏览器自带事件、拦截式 API 检查附件和引用；不读写真实文件。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,base64,re,runpy
from playwright.sync_api import sync_playwright,expect
api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
pix=base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


def run(dist,out):
    out.mkdir(parents=True,exist_ok=True)
    results=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for legacy in (False,True):
            errors,uploads=[],[]
            names=["草稿.txt","测试.png","异常.txt","报告.png","测试.png","a.constructor"]
            def handle(request):
                url=urlsplit(request.request.url)
                if url.hostname!="local.ui":
                    errors.append("unexpected")
                    return request.abort()
                name=url.path
                if name=="/api/upload":
                    index=len(uploads)
                    filename=names[index]
                    uploads.append(filename)
                    if index==2:
                        return request.fulfill(status=422,json={"detail":"测试拒绝"})
                    img=filename.endswith(".png")
                    key="a-"+str(1 if index==4 else index)
                    return request.fulfill(json=dict(file_id=key,filename=filename,path="draft/"+filename,
                        url="/api/uploads/"+key,size=1600,mime_type="image/png" if img else "text/plain",
                        type="image" if img else "text"))
                if name.startswith("/api/uploads/"):
                    return request.fulfill(body=pix,content_type="image/png")
                if request.request.method!="GET":
                    errors.append(name)
                    return request.abort()
                if name.startswith("/api/"):
                    return request.fulfill(json=api(name,True))
                path=(dist/unquote(name.lstrip("/"))).resolve()
                if not path.is_file() or not path.is_relative_to(dist):
                    return request.abort()
                request.fulfill(path=path)
            page=browser.new_page(viewport={"width":640,"height":730},service_workers="block")
            page.route(re.compile(r"^https?://"),handle)
            page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
            page.on("pageerror",lambda e:errors.append(str(e)[:140]))
            page.set_default_timeout(7800)
            page.add_init_script("""localStorage.setItem("chatcoder.composer-drafts",JSON.stringify({home:{
              text:"未发送",attachments:[],mode:"agent",approvalMode:"ask",projectId:1,updatedAt:Date.now(),
              refs:["file","dir","session","skill","mcp","plugin"].map((kind,index)=>({
                kind,label:kind,value:String(index+1),project_label:"合成项目"
              }))
            }}))""")
            page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
            area=page.locator(".es-composer .composer-main")
            box=area.locator("textarea.composer-input")
            expect(area.locator(".composer-ref-name")).to_have_text(["file","dir","session","skill","mcp","plugin"])
            for label in ["文件","文件夹","会话","技能","连接器","插件"]:
                area.get_by_role("button",name="移除"+label+"引用",exact=True).press("Enter")
            box.fill("不自动提交")
            area.locator("input[type=file]").first.set_input_files([
                {"name":name,"mimeType":"image/png" if name.endswith(".png") else "text/plain","buffer":pix}
                for name in names])
            chips=area.locator(".composer-attach-chip")
            expect(chips).to_have_count(5)
            assert uploads==names
            expect(chips.locator(".file-ic svg")).to_have_count(2)
            expect(chips.locator(".attach-chip-thumb")).to_have_count(3)
            expect(area.get_by_role("alert")).to_contain_text("异常.txt")
            if not legacy:
                expect(area.locator("[data-chip-shelf]")).to_have_count(2)
            area.get_by_role("button",name=re.compile("^移除失败项")).press("Enter")
            expect(area.get_by_role("alert")).to_have_count(0)
            chips.nth(3).locator(".attach-chip-name").press("Enter")
            expect(page.locator(".gallery-caption-idx")).to_have_text("3 / 3")
            page.keyboard.press("ArrowLeft")
            expect(page.locator(".gallery-caption-name")).to_have_text("报告.png")
            page.keyboard.press("Escape")
            expect(page.locator(".gallery-overlay")).to_have_count(0)
            remove=area.get_by_role("button",name="移除附件 测试.png",exact=True)
            expect(remove).to_have_count(2)
            remove.first.press("Enter")
            expect(remove).to_have_count(1)
            if not legacy:
                expect(chips.nth(1).locator(".remove")).to_be_focused()
            page.evaluate("""()=>{
               const inject=(event,detail)=>window.dispatchEvent(new CustomEvent("chatcoder:composer-"+event,{detail}));
               for(let i=0;i<2;i++)inject("microapp",{appId:"local-demo",label:"小纸条",version:"2"});
               inject("ui-selection",{value:"A",label:"初稿",sessionId:null});
               inject("ui-selection",{value:"A",label:"定稿",sessionId:null});
               inject("ui-selection",{value:"B",label:"其他会话",sessionId:123});
            }""")
            labels=area.locator(".composer-ref-name")
            expect(labels).to_have_text(["小纸条","定稿"])
            page.wait_for_timeout(150)
            area.get_by_role("button",name="移除微应用引用",exact=True).press("Enter")
            expect(labels).to_have_text(["定稿"])
            last=area.get_by_role("button",name="移除交互方案引用",exact=True)
            if not legacy:
                expect(last).to_be_focused()
            last.press("Enter")
            expect(labels).to_have_count(0)
            if not legacy:
                expect(box).to_be_focused()
            assert box.input_value()=="不自动提交"
            assert not errors,errors
            assert page.evaluate("document.documentElement.scrollWidth-innerWidth")<=1
            results.append({"legacy":legacy,"uploads":len(uploads),"remaining":chips.count(),"failed":1,
                            "galleryIndex":"3 / 3","errors":errors,"references":["unique","updated","isolated"]})
            print(results[-1],flush=True)
            page.close()
        browser.close()
    (out/"chips.json").write_text(json.dumps(results,indent=2),encoding="utf8")


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
