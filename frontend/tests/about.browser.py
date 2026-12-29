"""关于页：纯内存模拟更新 IPC；绝不调用真实下载、网络、重启、安装或剪贴板。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

MOCK=r"""()=>{
  const trace=window.qaCalls=[];
  const available={state:"available",version:"1.4.0",notes:"### 新增\n- 任务筛选"};
  const channels={mode:"auto",effective:"mirror1",preferred:"mirror1",measuring:false,
    report:{testedAt:Date.now(),channels:{
      mirror1:{ok:true,ms:120,bytesPerSecond:1048576},mirror2:{ok:true,ms:330,bytesPerSecond:2048},
      github:{ok:false,reason:"已模拟不可用"}
    }}};
  window.chatcoderAPI={
    getBackendPort:async()=>19991,
    onUpdateStatus:fn=>{window.qaStatus=fn;},
    onUpdateChannels:fn=>{window.qaChannels=fn;},
    getUpdateState:async()=>({state:"idle"}),
    getUpdateChannels:async()=>channels,
    getAppVersion:async()=>"1.3.0",
    getUpdateSettings:async()=>({autoDownload:false}),
    getReleaseNotes:async()=>({ok:true,source:"local",releases:Array.from({length:16},(_,i)=>({
      version:"1.3."+i,name:"版本 "+i,notes:"### 功能\n- 新版本说明 "+i,date:"2026-11-30",
    }))}),
    setUpdateSettings:async opts=>{trace.push("auto:"+opts.autoDownload);return opts;},
    setUpdateChannel:async mode=>{trace.push("channel:"+mode);return {...channels,mode,effective:mode==="auto"?"mirror1":mode};},
    measureUpdateChannels:async()=>{trace.push("measure");return channels;},
    checkForUpdates:async()=>{trace.push("check");return available;},
    downloadUpdate:async()=>{trace.push("download");return {state:"downloading",phase:"connecting",percent:0,version:"1.4.0"};},
    cancelUpdateDownload:async()=>{trace.push("cancel");return available;},
    switchUpdateSourceToPrimary:async()=>{trace.push("mirror");return {state:"downloading",phase:"waiting",percent:33,version:"1.4.0"};},
    installUpdate:async()=>{trace.push("mock-install");}
  };
}"""

def exercise(browser,dist,out,desktop,native=False):
    page=browser.new_page(viewport={"width":1280,"height":800},service_workers="block")
    errors,unexpected=[],[]
    def route(req):
        url=urlsplit(req.request.url)
        if req.request.method not in ("GET","OPTIONS"):
            unexpected.append(req.request.method+" "+url.path)
            return req.abort()
        if desktop and url.hostname=="127.0.0.1" and url.port==19991 and url.path.startswith("/api/"):
            return req.fulfill(json=api(url.path,False),headers={"access-control-allow-origin":"http://local.ui"})
        if url.hostname!="local.ui":
            unexpected.append(url.hostname)
            return req.abort()
        if url.path.startswith("/api/"):
            return req.fulfill(json=api(url.path,False))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:240]))
    page.set_default_timeout(10000)
    if desktop:page.add_init_script("("+MOCK+")()")
    page.goto("http://local.ui/index.html",timeout=90000)
    if native:
        page.locator(".wb-shell[data-native-shell=vue]").wait_for()
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    else:
        page.get_by_role("button",name="连接模型",exact=True).click()
    nav=page.locator(".wb-settings")
    nav.locator('button[data-page="about"]').click()
    root=page.locator(".wb-about")
    root.locator("svg").first.wait_for()
    if not desktop:
        assert root.locator("button").count()==0 and not errors and not unexpected
        page.close()
        return {"desktop":False,"inertWithoutIPC":True}
    def button(text):
        return root.get_by_role("button",name=text,exact=True)
    def state(**kwargs):
        page.evaluate("(s)=>window.qaStatus(s)",kwargs)
    def more():
        root.get_by_role("button",name=re.compile("显示更早的版本")).first.click()
    root.get_by_text("新版本说明 0",exact=True).first.wait_for()
    assert root.locator("article").count()==5
    more()
    assert root.locator("article").count()==15
    more()
    assert root.locator("article").count()==16
    root.locator("article button").nth(1).click()
    root.get_by_text("新版本说明 1",exact=True).wait_for()
    assert page.evaluate("qaCalls")==[]
    root.locator(".wb-lanes button").nth(1).click()
    button("恢复自动优选").click()
    button("重新测速").click()
    root.locator('[aria-label="发现新版本时自动下载"]').first.click()
    button("检查更新").click()
    root.get_by_text("任务筛选",exact=True).wait_for()
    button("下载更新").click()
    progress=root.get_by_role("progressbar")
    progress.wait_for()
    assert progress.get_attribute("aria-valuenow")==None
    state(state="downloading",tier="github",phase="retrying",retryInMs=3000,nextLabel="备用",
          percent=33,version="1.4.0",notes="### 新增\n- 任务筛选")
    root.get_by_text(re.compile("3 秒后")).wait_for()
    assert progress.get_attribute("aria-valuenow")=="33"
    button("切换镜像线路").click()
    button("取消下载").click()
    button("下载更新").click()
    state(state="downloading",phase="verifying",percent=100,version="1.4.0")
    assert button("取消下载").is_disabled()
    state(state="error",message="合成网络错误")
    button("复制错误").wait_for()
    state(state="downloaded",version="1.4.0")
    button("重启并更新").click()
    page.set_viewport_size({"width":680,"height":800})
    page.wait_for_timeout(450)
    assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    page.screenshot(path=str(out/"about.png"))
    trace=page.evaluate("qaCalls")
    assert trace==["channel:mirror2","channel:auto","measure","auto:true","check","download","mirror","cancel","download","mock-install"],trace
    page.keyboard.press('Control+b')
    page.locator('.wb-drawer').wait_for()
    nav.locator('button[data-page="appearance"]').click()
    page.locator('.wb-drawer').wait_for(state='detached')
    root.wait_for(state="hidden")
    state(state="downloading",phase="retrying",percent=30,version="1.4.0")
    page.wait_for_timeout(320)
    assert not errors and not unexpected,(errors,unexpected)
    page.close()
    return {"desktop":"mock","ipc":trace,"readOnlyBoot":True,"channels":3,"history":[5,15,16],
            "narrow":True,"protectedVerification":True,"errors":errors,"unexpected":unexpected}


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--native",action="store_true")
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        result=[exercise(browser,args.dist.resolve(),args.out,desktop,args.native) for desktop in (False,True)]
        browser.close()
    print(result)
    (args.out/"about.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
