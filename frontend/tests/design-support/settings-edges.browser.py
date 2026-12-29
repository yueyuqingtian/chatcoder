"""普通构建 21 页设置小窗检查：真导航、真实组件、隔离的只读 API。切换窗口，不重建页面。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

if not __debug__:raise SystemExit("验证依赖断言，不能在 -O 下运行")

TESTS=Path(__file__).resolve().parents[1]
source=runpy.run_path(str(TESTS/"settings-parity.browser.py"))
WIDTHS=((1390,870),(960,760),(640,660),(390,710),(320,660))
BAND=[(w,780) for w in (1390,1010,960,910,835,820,805,765,725,724,723,668,641,640,639,574,515,442,410,390,346,320)]
SHORT=((1390,630),(960,540),(800,500),(720,480),(640,480),(600,510),(390,568),(320,568),(320,500))
SCAN="""root=>{
 const head=root.querySelector('.ui-page-title'), box=root.getBoundingClientRect();
 const content=root.querySelector('.ui-page-cards');
 const describe=e=>[e.classList[0]||e.tagName,(e.ariaLabel||e.innerText||e.title||'').slice(0,28)];
 const left=Math.max(0,box.left),right=Math.min(innerWidth,box.right);
 const info={heading:head?.innerText, width:root.clientWidth, font:getComputedStyle(document.documentElement).getPropertyValue('--ui-font-size'),
  viewport:document.documentElement.scrollWidth-innerWidth,
  overflow:root.scrollWidth-root.clientWidth, cards:content.scrollWidth-content.clientWidth,
  visible:0, clipped:[], blocked:[], short:[], scrollers:0, rails:[]};
 const rails=new Set();
 for(const node of root.querySelectorAll('input,select,textarea,button,[role=tab],[role=switch],[role=combobox]')){
   if(node.closest('[inert],[aria-hidden=true]')||!node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue;
   const b=node.getBoundingClientRect();
   if(b.height<8||b.width<4)continue;
   const cx=(b.left+b.right)/2,cy=(b.top+b.bottom)/2;
   let x0=left,x1=right,y0=box.top,y1=box.bottom;
   let rail=false;
   for(let e=node.parentElement;e&&e!==root;e=e.parentElement){
     const r=e.getBoundingClientRect(),s=getComputedStyle(e);
     if(s.overflowX!=='visible'){
       if(/^(scroll|auto)$/.test(s.overflowX) && e.scrollWidth>e.clientWidth+1){
         rail=true;
         if(!rails.has(e)){
           rails.add(e);
           info.rails.push([e.className,e.clientWidth,e.scrollWidth,e.clientHeight,e.scrollHeight]);
         }
       }
       x0=Math.max(x0,r.left);x1=Math.min(x1,r.right);
     }
     if(s.overflowY!=='visible'){y0=Math.max(y0,r.top);y1=Math.min(y1,r.bottom)}
   }
   if(rail){info.scrollers++;continue}
   const bounds=[Math.round(b.left),Math.round(b.right),Math.round(x0),Math.round(x1)];
   if(b.left<x0-2||b.right>x1+2)info.clipped.push([...describe(node),bounds]);
   if(cy<y0||cy>y1||cy<0||cy>innerHeight||cx<left||cx>right)continue;
   info.visible++;
   if(node.matches(':disabled,[aria-disabled=true]')||getComputedStyle(node).pointerEvents==='none')continue;
   const target=document.elementFromPoint(cx,cy);
   if(!node.contains(target)&&!target?.contains(node) && !node.closest('label')?.contains(target)){
     info.blocked.push([...describe(node),bounds,target?.classList[0]||target?.tagName]);
   }
   if(node.tagName==='BUTTON' && Math.min(b.width,b.height)<23.5)info.short.push([...describe(node),Math.round(b.width),Math.round(b.height)]);
 }
 info.ok=!!info.heading && info.width>0 && !content.innerText.includes('此面板出现异常')
    && Math.max(info.viewport,info.overflow,info.cards)<=1 && !info.clipped.length && !info.blocked.length;
 return info;
}"""


def run(browser,args,legacy,results,labels):
    dist=args.dist.resolve()
    mode="legacy" if legacy else "vue"
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
                       color_scheme="dark" if args.dark else "light",reduced_motion="reduce")
    p.set_default_timeout(14000)
    catalog=None
    if args.catalog:
        catalog=runpy.run_path(str(TESTS/"models/fixture.py"))["Catalog"](dist)
        catalog.rows[1]=catalog.rows[1][:args.catalog]
        for item in catalog.providers:item["model_count"]=len(catalog.rows[item["id"]])
    def route(r):
        url=urlsplit(r.request.url)
        if url.hostname!="local.ui" or r.request.method!="GET":
            results["errors"].append([r.request.method,url.path])
            return r.abort()
        if catalog and (url.path in ("/api/providers","/api/models") or url.path.startswith("/api/providers/")):
            return catalog.route(r)
        if url.path.startswith("/api/"):
            return r.fulfill(json=source["api"](url.path,False))
        f=(dist/unquote(url.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(dist) and f.is_file() else r.abort()
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:results["errors"].append(str(e)[:120]))
    prefs=json.dumps(dict(globalFontSize=args.font,language=args.lang))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    if args.css:p.add_style_tag(path=str(args.css))
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav=p.locator(".settings-sidebar .sb-list button.sb-nav-item" if legacy else ".wb-settings button[data-page]")
    expect(nav).to_have_count(21)
    links=nav.evaluate_all("els=>els.map(e=>[e.dataset.page,e.innerText.trim()])")
    if legacy:
        assert sorted(labels)==sorted(x[1] for x in links)
    else:
        labels.update({label:key for key,label in links})
        assert set(labels.values())==source["keys"]
    for index,(_,name) in enumerate(links):
        tab=labels[name]
        if args.only and tab not in args.only:continue
        p.set_viewport_size(dict(width=1390,height=870))
        p.wait_for_timeout(170)
        nav.nth(index).click()
        expect(nav.nth(index)).to_have_attribute("aria-current","page")
        p.locator(".settings-loading").wait_for(state="hidden")
        p.wait_for_function("()=>document.fonts.status==='loaded' && document.querySelector('.app-main .ui-page-cards')?.children.length>0")
        if catalog and tab=="models":
            selector=".models-model-item" if legacy else ".wb-models [data-model]"
            p.locator(selector).first.wait_for()
            assert "/api/providers/1/models" in catalog.reads
        p.mouse.move(1,1)
        for width,height in (SHORT if args.short else BAND if args.band else WIDTHS):
            p.set_viewport_size(dict(width=width,height=height))
            p.wait_for_timeout(240)
            key=f"{mode}-{tab}-{width}"+(f"x{height}" if args.short else "")
            root=p.locator(".app-main .ui-page").last
            row=results["samples"][key]=root.evaluate(SCAN)
            assert row["font"].strip()==f"{args.font}px"
            assert p.evaluate("document.documentElement.dataset.theme")==("dark" if args.dark else "light")
            if catalog and tab=="models":
                row["detail"]=root.locator(".wb-model-detail,.models-detail").last.evaluate("""
                  root=>{
                    const b=root.getBoundingClientRect();
                    const excess=root.scrollWidth-root.clientWidth;
                    const offenders=[];
                    if(excess>1)for(const e of root.querySelectorAll("*")){
                      const r=e.getBoundingClientRect();
                      if(r.right<=b.right+1||r.width<1||r.height<1)continue;
                      const s=getComputedStyle(e);
                      offenders.push([e.tagName,e.classList[0],e.parentElement.classList[0],Math.round(r.width),
                        Math.round(r.right-b.right),s.minWidth,s.flexShrink]);
                      if(offenders.length===16)break;
                    }
                    const targets=[...root.querySelectorAll(
                      '.wb-model-title .n-button,.wb-model-item .n-button')].map(el=>el.getBoundingClientRect().height);
                    const height=Math.round(Math.min(innerHeight,b.bottom)-Math.max(0,b.top));
                    return {excess,offenders,height,minTarget:targets.length?Math.min(...targets):null};
                  }
                """)
                detail=row["detail"]
                row["ok"]=row["ok"] and detail["excess"]<=1 and detail["height"]>=90
                if not legacy:row["ok"]=row["ok"] and detail["minTarget"] is not None and detail["minTarget"]>=24
                count=row["rendered"]=root.locator(selector).count()
                assert count==(args.catalog if legacy else min(24,args.catalog))
                if args.deep and width==320:
                    proxy=root.get_by_role("tablist",name="代理模式")
                    expect(proxy.get_by_role("tab")).to_have_count(4)
                    proxy.scroll_into_view_if_needed()
                    assert proxy.evaluate("""t=>[...t.querySelectorAll('button')].every(b=>{
                      const r=b.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
                      return b.contains(hit);
                    })""")
                    if args.gallery:p.screenshot(path=str(args.out/(key+"-proxy.png")))
                if width in (640,390,320) and args.deep:
                    target=root.locator(selector).first
                    target.scroll_into_view_if_needed()
                    if args.gallery:p.screenshot(path=str(args.out/(key+"-item.png")))
                    target.evaluate("""e=>{for(let a=e.parentNode;a&&a!==document;a=a.parentNode){
                      if(a.scrollHeight>a.clientHeight)a.scrollTop=0;
                      if(a.scrollWidth>a.clientWidth)a.scrollLeft=0;
                    }}""")
            if not row["ok"] or args.gallery and (width==1390 or args.deep and width==320):
                p.screenshot(path=str(args.out/(key+".png")))
            if legacy and args.deep and tab in ("collaboration","policy","index"):
                probe_entries(p,root,tab,key,args,results)
        if catalog and tab=="models" and args.catalog>24 and args.deep and not legacy:
            probe_filter(p,root,selector,catalog,args,results)
        cases=[(k,len(v["clipped"]),len(v["blocked"])) for k,v in results["samples"].items()
               if k.startswith(mode+"-"+tab+"-") and not v["ok"]]
        print(mode,tab,cases if cases else "ok",flush=True)
        (args.out/"settings-edges.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf-8")
    if catalog:assert not catalog.blocked and not catalog.writes and not catalog.errors
    p.close()


def probe_filter(p,root,selector,catalog,args,results):
    search=root.get_by_label("筛选模型",exact=True)
    search.click()
    search.fill("文稿助手-1200")
    target=root.locator(selector)
    expect(target).to_have_count(1)
    expect(target).to_have_attribute("data-model","1200")
    history=[]
    for width in (320,640,1390,390):
        p.set_viewport_size(dict(width=width,height=740))
        p.wait_for_timeout(300)
        expect(search).to_be_focused()
        expect(search).to_have_value("文稿助手-1200")
        expect(target).to_have_count(1)
        expect(target).to_have_attribute("data-model","1200")
        row=root.locator(".wb-model-detail").evaluate("""e=>{
            const s=e.querySelector('[aria-label="筛选模型"]').getBoundingClientRect(),b=e.getBoundingClientRect();
            const item=e.querySelector('[data-model]').getBoundingClientRect();
            return {width:innerWidth,excess:e.scrollWidth-e.clientWidth,
              distance:Math.round(Math.min(s.top-b.top,b.bottom-s.bottom)),
              fits:item.bottom-s.top<=b.height-8,
              result:Math.round(Math.min(item.top-b.top,b.bottom-item.bottom))};
        }""")
        history.append(row)
        if args.gallery:p.screenshot(path=str(args.out/("filter-"+str(width)+".png")))
    search.fill("")
    expect(target).to_have_count(24)
    results["filter"]=dict(states=history,reads=catalog.reads.count("/api/providers/1/models"))
    assert results["filter"]["reads"]==1
    print("filter",history,flush=True)
    if not args.before:
        assert all(s["excess"]<=1 and s["distance"]>=-1 and (not s["fits"] or s["result"]>=-1)
                   for s in history),history
    # 主动拖回上面连接表单时即使筛选框仍有焦点，也不能重置用户的滚位。
    detail=root.locator(".wb-model-detail")
    detail.evaluate("e=>e.scrollTop=0")
    p.wait_for_timeout(100)
    p.set_viewport_size(dict(width=350,height=710))
    p.wait_for_timeout(350)
    results["filter"]["manualScroll"]=detail.evaluate("e=>e.scrollTop")
    assert results["filter"]["manualScroll"]<=1
    expect(search).to_be_focused()


def probe_entries(p,root,tab,key,args,results):
    if tab=="index":
        search=root.locator(".idx-search-row .btn")
        search.scroll_into_view_if_needed()
        p.wait_for_timeout(100)
        assert search.is_disabled()
        assert search.evaluate("e=>{const b=e.getBoundingClientRect();return b.left>=0&&b.right<=innerWidth}")
        if args.gallery and key.endswith("-320"):p.screenshot(path=str(args.out/(key+"-search.png")))
        root.evaluate("e=>e.scrollTop=0")
        return
    tabs=root.locator(".co-pref-nav [role=tab]" if tab=="collaboration" else ".perm-tabs-bar [role=tab]")
    n=6 if tab=="collaboration" else 3
    expect(tabs).to_have_count(n)
    tabs.first.focus()
    for i in list(range(1,n))+[0]:
        p.keyboard.press("Home" if i==0 else "ArrowRight")
        current=tabs.nth(i)
        expect(current).to_be_focused()
        expect(current).to_have_attribute("aria-selected","true")
        p.wait_for_timeout(150)
        sample=results["subtabs"][key+"-"+str(i)]=root.evaluate(SCAN)
        if not sample["ok"] or args.gallery and key.endswith("-320"):
            p.screenshot(path=str(args.out/(key+"-"+str(i)+".png")))
        root.evaluate("e=>e.scrollTop=0")


def main(args):
    assert (args.dist/"index.html").exists() and not (args.dist/"performance.html").exists()
    args.out.mkdir(parents=True,exist_ok=False)
    labels={}
    results={"samples":{},"subtabs":{},"errors":[],"font":args.font,"lang":args.lang,"catalog":args.catalog,"dark":args.dark,"band":args.band,"short":args.short}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        run(browser,args,False,results,labels)
        if args.legacy:run(browser,args,True,results,labels)
        browser.close()
    bad=[k for k,v in results["samples"].items() if not v["ok"]]
    bad.extend(k for k,v in results["subtabs"].items() if not v["ok"])
    print("views",len(results["samples"]),"subtabs",len(results["subtabs"]),"issues",len(bad),"errors",results["errors"][:3])
    assert not results["errors"]
    if not args.before:assert not bad,bad


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--lang",choices=("en","zh"),default="zh")
    cli.add_argument("--font",type=int,choices=(14,18),default=18)
    cli.add_argument("--legacy",action="store_true")
    cli.add_argument("--gallery",action="store_true")
    cli.add_argument("--deep",action="store_true")
    size=cli.add_mutually_exclusive_group()
    size.add_argument("--band",action="store_true")
    size.add_argument("--short",action="store_true")
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--catalog",type=int,choices=(6,1200),default=0)
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--css",type=Path)
    cli.add_argument("--only",nargs="+",choices=sorted(source["keys"]))
    main(cli.parse_args())
