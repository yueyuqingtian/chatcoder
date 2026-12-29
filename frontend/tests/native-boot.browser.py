"""冷页面 ABBA。仅浏览本机打包文件；内存读接口，不读取用户配置、文件或真实后端。"""
from argparse import ArgumentParser,Namespace
from pathlib import Path
import json,runpy,statistics
from urllib.parse import urlsplit,unquote
from playwright.sync_api import expect,sync_playwright
from hashlib import sha256
B=runpy.run_path(str(Path(__file__).parent/"design/native-tools.browser.py"))
def graph(folder):
    manifest=json.loads((folder.parent/"native-graph.json").read_text("utf-8"))
    assert manifest["kind"]=="desktop-vue" and manifest["react"]==[]
    chunks={row["file"]:row for row in manifest["chunks"]}
    for key,chunk in chunks.items():
        assert key.startswith("assets/") and sha256((folder/key).read_bytes()).hexdigest()==chunk["sha"]
    top=next(k for k,row in chunks.items() if row["entry"] and k.startswith("assets/main-"))
    used=set()
    def visit(key):
        if key in used:return
        used.add(key)
        for ref in chunks[key]["imports"]:visit(ref)
    visit(top)
    return dict(source=manifest["sourceSha256"],initialJS=sum((folder/k).stat().st_size for k in used),
        initial=sorted(used))
observer="""(()=>{
const marks={},state={start:0,name:'home',query:'.desk-task .desk-open'};
window.arm=(name,query)=>{state.name=name;state.query=query;state.start=performance.now()};
window.marks=marks;
const read=()=>{
 if(!marks[state.name]){
   const el=document.querySelector(state.query);
   if(el&&el.getClientRects().length){
     const files=performance.getEntriesByType('resource').filter(r=>/\\.(?:m?js|css)$/.test(r.name));
     marks[state.name]={ms:Math.round((performance.now()-state.start)*10)/10,files:files.map(r=>r.name)};
   }
 }
 requestAnimationFrame(read);
};
requestAnimationFrame(read);
})()"""
def measure(browser,dist):
    p=browser.new_page(viewport={"width":1360,"height":840},service_workers="block",reduced_motion="reduce")
    r=dict(errors=[],blocked=[],reads=[])
    B["install"](p,Namespace(dist=dist),r)
    p.add_init_script(observer)
    try:
        p.goto("http://local.ui/index.html",timeout=12000)
        p.wait_for_function("()=>!!marks.home",timeout=9000)
        p.locator(".native-composer textarea").fill("输入不丢")
        def click(key,fromSelector,waitFor):
            p.evaluate("""([n,sel,ready])=>{arm(n,ready);document.querySelector(sel).click()}""",[key,fromSelector,waitFor])
            p.wait_for_function("n=>!!marks[n]",arg=key,timeout=8000)
        for repeat in ("","2"):
            click("settings"+repeat,".sb-user-settings:not(.sb-archived-toggle)",".settings-tex-host .ui-page-title")
            expect(p.locator(".wb-settings button[data-page]")).to_have_count(21)
            click("return"+repeat,".wb-nav-cluster [aria-label=退出设置]",".native-composer textarea")
            expect(p.locator(".native-composer textarea")).to_have_value("输入不丢")
        click("chat",".desk-task .desk-open",".message-flow [data-message-id]")
        click("tools",".wc-slot-panel button",".rp-launch")
        click("files",".rp-launch [data-panel-key=files]",".ni-frame:not([hidden])")
        expect(p.locator(".ni-frame:not([hidden])")).to_contain_text("notes.md")
        assert not r["errors"] and not r["blocked"],r
        marks=p.evaluate("marks")
        for row in marks.values():
            resources=[]
            for item in row.pop("files"):
                u=urlsplit(item)
                if u.hostname!="local.ui":continue
                local=(dist/unquote(u.path.lstrip("/"))).resolve(strict=True)
                assert local.is_relative_to(dist)
                resources.append(local)
            row["js"]=sum(file.stat().st_size for file in resources if file.suffix==".js")
            row["css"]=sum(file.stat().st_size for file in resources if file.suffix==".css")
        return dict(marks=marks,requests=r["reads"])
    finally:p.close()

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("a",type=Path);cli.add_argument("b",type=Path);cli.add_argument("out",type=Path)
    args=cli.parse_args()
    dirs={k:getattr(args,k).resolve(strict=True) for k in ("a","b")}
    assert __debug__ and all(not args.out.resolve().is_relative_to(path) for path in dirs.values())
    args.out.mkdir(exist_ok=False,parents=True)
    sources={k:graph(path) for k,path in dirs.items()}
    result=dict(sources=sources,runs=[])
    with sync_playwright() as play:
        browser=play.chromium.launch(headless=True)
        try:
            for k in "abbabaab":
                row=measure(browser,dirs[k])
                result["runs"].append(dict(name=k,**row))
                print(k,{n:v["ms"] for n,v in row["marks"].items()},flush=True)
            result["medianMs"]={k:{n:statistics.median(r["marks"][n]["ms"] for r in result["runs"] if r["name"]==k)
                for n in row["marks"]} for k in dirs}
            assert sources=={k:graph(path) for k,path in dirs.items()}
            print(result["medianMs"])
        finally:
            browser.close()
            (args.out/"boot.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
