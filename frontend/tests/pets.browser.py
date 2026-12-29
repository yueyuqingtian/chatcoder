"""桌宠设置：合成偏好与图库，绝不操作真实设备、图库或安装目录。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

MOCK=r"""()=>{
  const trace=window.qaCalls=[],search=window.searchCalls=[];
  let pref={enabled:true,slug:"local-one",visible:false,scale:1,showBadge:true,blockOrder:[4,3],
    maxCapsuleRows:3,blockTheme:"dark",clickThrough:true,hideOnMinimize:true,showCapsule:true};
  const installed=[
    {slug:"local-one",displayName:"当前桌宠",bytes:2048,rows:9},
    {slug:"local-two",displayName:"另一只",bytes:2000000,rows:11},
    {slug:"local-damaged",displayName:"损坏的图集",broken:true},
  ];
  let dir={dir:"测试目录",custom:false,fallback:false};
  window.chatcoderAPI={
    getBackendPort:async()=>19991,
    petGetPref:async()=>pref,
    onPetPrefChanged:fn=>{window.broadcast=fn;return ()=>{window.broadcast=null}},
    petSetPref:async patch=>{
      trace.push(patch);pref={...pref,...patch};
      window.broadcast?.(pref);return pref;
    },
    petListInstalled:async()=>[...installed],
    petGetDir:async()=>dir,
    petListManifest:async opts=>{
      const q=opts.query;search.push(q);
      const pets=Array.from({length:q?1:60},(_,i)=>({
        slug:(q||"entry-")+i,kind:"示例",author:"测试",displayName:"图鉴 "+q+i,
        installed:false,previewUrl:"",spritesheetUrl:"",
      }));
      if(q==="旧")await new Promise(resolve=>window.resumeOld=resolve);
      return {total:pets.length,pets,fromCache:!opts.force};
    },
    petShowPet:async()=>{trace.push("show");pref={...pref,visible:true};return true;},
    petInstall:async slug=>{
      trace.push("add:"+slug);installed.push({slug,displayName:"合成条目",bytes:2048,rows:11});
    },
    petRemove:async slug=>{
      trace.push("remove:"+slug);
      installed.splice(installed.findIndex(p=>p.slug===slug),1);
    },
    petImportLocal:async()=>{trace.push("import");return {canceled:true};},
    selectDirectory:async()=>"测试目录2",
    petSetDir:async path=>{
      trace.push("dir");dir={...dir,dir:path,custom:true};return {...dir,moved:2,skipped:1};
    },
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
        if url.hostname=="assets.petdex.dev":return req.fulfill(status=404,body="")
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
    nav.locator('button[data-page="pets"]').click()
    root=page.locator(".wb-pets")
    root.wait_for()
    if not desktop:
        assert root.locator("button").count()==0 and "桌面客户端" in root.inner_text()
        page.close()
        return {"desktop":False,"readOnly":True}
    def button(text):
        return root.get_by_role("button",name=text,exact=True)
    gallery=root.locator("[data-entry]")
    gallery.first.wait_for()
    assert gallery.count()==24
    assert page.evaluate("qaCalls")==[]
    assert root.locator('[data-installed="local-damaged"] button').first.is_disabled()
    button("重新显示").click()
    button("浅色").click()
    button("恢复自动排序").click()
    root.locator('[data-installed="local-two"] button').first.click()
    root.locator('[data-installed="local-two"]').get_by_text("使用中",exact=True).wait_for()
    button("更改").click()
    dialog=page.locator(".n-dialog")
    dialog.get_by_text("取消",exact=True).click()
    dialog.wait_for(state="hidden")
    assert "dir" not in page.evaluate("qaCalls")
    button("更改").click()
    dialog.get_by_text("迁移",exact=True).click()
    root.get_by_text("已迁移 2 只。保留在原位置 1 只。",exact=True).wait_for()
    button("从本地导入").click()
    search=root.get_by_label("搜索宠物",exact=True)
    search.fill("旧")
    page.wait_for_function("typeof window.resumeOld==='function'")
    search.fill("新")
    fresh=root.locator('[data-entry="新0"]')
    fresh.wait_for()
    page.evaluate("resumeOld()")
    page.wait_for_timeout(420)
    assert fresh.count()==1 and gallery.count()==1
    assert page.evaluate("searchCalls")==["","旧","新"]
    fresh.get_by_text("安装",exact=True).click()
    added=root.locator('[data-installed="新0"]')
    added.wait_for()
    added.get_by_text("移除",exact=True).click()
    dialog.get_by_text("移除",exact=True).click()
    added.wait_for(state="hidden")
    trace=page.evaluate("qaCalls")
    assert trace==["show",{"blockTheme":"light"},{"blockOrder":[]},
       {"slug":"local-two","enabled":True,"visible":True},"dir","import","add:新0","remove:新0"],trace
    search.fill("")
    page.wait_for_function("document.querySelectorAll('[data-entry]').length===24")
    root.locator(".n-pagination").get_by_text("3",exact=True).click()
    assert gallery.count()==12
    page.set_viewport_size({"width":640,"height":710})
    page.wait_for_timeout(420)
    assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    root.locator("[data-entry]").first.scroll_into_view_if_needed()
    page.screenshot(path=str(out/"pets.png"))
    page.set_viewport_size({"width":1280,"height":800})
    page.wait_for_timeout(480)
    search.fill("离开")
    nav.locator('button[data-page="appearance"]').click()
    root.wait_for(state="detached")
    page.wait_for_timeout(510)
    assert page.evaluate("!window.broadcast")
    assert "离开" not in page.evaluate("searchCalls")
    assert not errors and not unexpected,(errors,unexpected)
    page.close()
    return {"desktop":"mock","ipc":trace,"initialNoWrites":True,"pages":[24,12],"stale":False,
            "unmounted":True,"narrow":True,"errors":errors,"unexpected":unexpected}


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
    (args.out/"pets.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
