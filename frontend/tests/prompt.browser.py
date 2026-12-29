"""双入口输入框：原生编辑历史、组合键、插入点、大段剪贴板与内部滚动；仅构造 DataTransfer。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import sync_playwright
api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist,out):
    out.mkdir(parents=True,exist_ok=True)
    results=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for legacy in (False,True):
            errors,uploads,sent=[],[],[]
            def route(req):
                url=urlsplit(req.request.url)
                if url.hostname!="local.ui":
                    errors.append("外部地址")
                    return req.abort()
                name=url.path
                if name=="/api/upload":
                    uploads.append(len(req.request.post_data_buffer))
                    key="paste-"+str(len(uploads))
                    return req.fulfill(json=dict(file_id=key,filename=key+".txt",path="draft/"+key+".txt",
                        url="/api/uploads/draft/"+key+".txt",size=32,mime_type="text/plain",type="text"))
                if name in ("/api/sessions","/api/turns") and req.request.method=="POST":
                    sent.append(name)
                    return req.fulfill(status=422,json={"detail":"不能发送"})
                if name.startswith("/api/"):
                    return req.fulfill(json=api(name,True))
                path=(dist/unquote(url.path.lstrip("/"))).resolve()
                if not path.is_file() or not path.is_relative_to(dist):
                    return req.abort()
                req.fulfill(path=path)
            page=browser.new_page(viewport={"width":1180,"height":860},service_workers="block")
            page.route(re.compile(r"^https?://"),route)
            page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
            page.on("pageerror",lambda e:errors.append(str(e)[:160]))
            page.set_default_timeout(8100)
            page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
            field=page.locator(".es-composer textarea.composer-input").first
            field.wait_for()
            assert (field.get_attribute("data-prompt-renderer")=="vue")== (not legacy)
            page.wait_for_timeout(440)
            field.fill("甲乙")
            field.evaluate("(el)=>{window.originalInput=el;el.setSelectionRange(1,1);}")
            page.keyboard.insert_text("文")
            assert field.input_value()=="甲文乙"
            page.keyboard.press("Control+z")
            assert field.input_value()=="甲乙",field.input_value()
            page.keyboard.press("Control+Shift+z")
            if field.input_value()!="甲文乙":
                page.keyboard.press("Control+y")
            assert field.input_value()=="甲文乙",field.input_value()
            field.evaluate("(el)=>el.setSelectionRange(1,2)")
            for width in (718,640,1490):
                page.set_viewport_size({"width":width,"height":790})
                page.wait_for_timeout(280)
                assert field.evaluate("(e)=>e===originalInput&&document.activeElement===e&&e.selectionStart===1&&e.selectionEnd===2")
            field.press("Shift+Enter")
            assert field.input_value()=="甲\n乙",field.input_value()
            field.fill("".join(f"第{i}行\n" for i in range(50)))
            result=field.evaluate("""e=>{
              let seen=0;
              function up(){seen++}
              window.addEventListener("wheel",up);
              e.scrollTop=0;
              e.dispatchEvent(new WheelEvent("wheel",{deltaY:-20,bubbles:true}));
              e.scrollTop=55;
              e.dispatchEvent(new WheelEvent("wheel",{deltaY:20,bubbles:true}));
              window.removeEventListener("wheel",up);
              return {height:e.clientHeight,full:e.scrollHeight,outerWheel:seen};
            }""")
            assert result["height"]<result["full"] and result["outerWheel"]==1,result
            field.fill("保留选区")
            field.evaluate("(e)=>e.setSelectionRange(1,3)")
            def paste(source):
                return field.evaluate("""(el,value)=>{
                  const data=new DataTransfer();data.setData("text/plain",value);
                  return !el.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:data}));
                }""",source)
            assert not paste("样"*9999) and not paste("行\n"*198)
            assert paste("样"*10000) and paste("行\n"*199)
            for i in (1,2):
                page.get_by_role("button",name=f"移除附件 paste-{i}.txt").wait_for()
            assert len(uploads)==2 and not sent and not errors,(uploads,sent,errors)
            assert field.input_value()=="保留选区" and field.evaluate("e=>e.selectionStart===1&&e.selectionEnd===3")
            results.append({"legacy":legacy,"uploads":len(uploads),"sent":sent,"errors":errors,
                             "undo":True,"sameElement":True,"selection":True,"geometry":result})
            page.close()
        browser.close()
    (out/"prompt.json").write_text(json.dumps(results,indent=2),encoding="utf8")
    print(results,flush=True)

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
