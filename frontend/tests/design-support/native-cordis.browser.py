"""纯主入口：合成桌面 IPC，无第三方代码。确认插件启停、主页切换、持久化与异常。"""
from pathlib import Path
from argparse import ArgumentParser
from playwright.sync_api import expect,sync_playwright
import json,runpy,re
from urllib.parse import urlsplit
HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]

def case(browser,a,width,row):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    def snap(key):
        p.wait_for_timeout(200)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        row["layout"][key]=p.evaluate("""()=>[...document.querySelectorAll('.wb-dsh,.wb-choice,.wb-choice-list,.wb-ins-modal,.wb-settings')].filter(x=>x.offsetWidth&&x.scrollWidth-x.clientWidth>2).map(x=>[x.className,x.scrollWidth-x.clientWidth])""")
        if row["layout"][key]:row["errors"].append(["overflow",key])
    def read():
        return p.evaluate('()=>JSON.parse(localStorage.getItem("chatcoder.plugin-overrides"))')
    try:
        p.add_init_script("""if(localStorage.getItem('chatcoder.plugin-overrides')===null)
          localStorage.setItem('chatcoder.plugin-overrides', JSON.stringify({'empty-state':'future.choice','other':'keep'}));""")
        I["init"](p,a,row)
        if a.connector:
            state=dict(id=29,name="dsh-plugins",is_active=False,transport="stdio",source="plugin",description="宿主")
            row["link"]=[]
            def intercept(r):
                url=urlsplit(r.request.url)
                if url.netloc!="127.0.0.1:19991" or not url.path.startswith("/api/mcp-servers"):return r.fallback()
                method=r.request.method
                headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
                    "access-control-allow-methods":"GET,PATCH,OPTIONS"}
                if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
                if url.path=="/api/mcp-servers" and method=="GET":return r.fulfill(json=[state],headers=headers)
                if url.path=="/api/mcp-servers/29" and method=="PATCH" and r.request.post_data_json==dict(is_active=True):
                    state["is_active"]=True
                    row["link"].append([method,url.path])
                    return r.fulfill(json=state,headers=headers)
                row["blocked"].append([method,url.path])
                r.abort()
            p.route(re.compile("^https?://"),intercept)
        p.evaluate("""() => {
          localStorage.setItem('chatcoder.plugin-overrides', JSON.stringify({'empty-state':'future.choice','other':'keep'}));
          window.qaCordis={calls:[],data:[{id:'plug-1',name:'fmt-doc',dir:'./fmt-doc',status:'loaded',version:'1.0.0',description:'本机排版'}]};
          const s=window.qaCordis;
          Object.assign(window.chatcoderAPI,{
            cordisStatus:async()=>s.data,
            cordisInstall:async()=>{s.calls.push('unexpected-install');return {canceled:true}},
            cordisSetEnabled:async(name,v)=>{s.calls.push([name,v]);s.data[0].status=v?'loaded':'disabled';return {ok:true,plugins:s.data}},
            cordisUninstall:async name=>{s.calls.push(['remove',name]);s.data=[];return {ok:true,plugins:[]}},
            onCordisChanged:fn=>{s.push=fn;return ()=>{s.push=undefined}},
          });
        }""")
        nav=p.locator('.wb-settings button[data-page="extensions"]')
        nav.press("Enter")
        expect(nav).to_have_attribute("aria-current","page")
        p.set_viewport_size(dict(width=width,height=720 if width<800 else 870))
        panel=p.locator(".wb-dsh")
        prefs=p.locator(".wb-choice")
        expect(panel).to_contain_text("fmt-doc")
        expect(prefs).to_contain_text("future.choice")
        assert read()=={'empty-state':'future.choice','other':'keep'}
        if a.connector:
            link=panel.locator(".cc-dsh-connector")
            expect(link).to_have_attribute("data-state","inactive")
            btn(link,"启用连接器").click()
            assert not row["link"]
            p.once("dialog",lambda d:d.accept())
            btn(link,"启用连接器").click()
            expect(link).to_have_attribute("data-state","active")
            assert row["link"]==[["PATCH","/api/mcp-servers/29"]]
            search=p.locator("input[aria-label=搜索已安装项]")
            search.fill("DSH")
            expect(panel).to_contain_text("fmt-doc")
            search.fill("")
            p.evaluate("""()=>qaCordis.push([{...qaCordis.data[0],dir:""}])""")
            expect(panel.locator('[aria-label="fmt-doc 启用状态"]')).to_have_attribute("aria-disabled","true")
            p.evaluate("""()=>qaCordis.push([qaCordis.data[0],{...qaCordis.data[0],id:"dup",dir:"./dup"}])""")
            expect(panel.locator('[aria-label="fmt-doc 启用状态"][aria-disabled=true]')).to_have_count(2)
            p.evaluate("()=>qaCordis.push(qaCordis.data)")
            expect(panel.locator('[aria-label="fmt-doc 启用状态"]')).to_have_count(1)
        panel.scroll_into_view_if_needed()
        snap("host")
        toggle=panel.locator('[aria-label="fmt-doc 启用状态"]')
        expect(toggle).to_have_attribute("aria-checked","true")
        toggle.press("Space")
        expect(toggle).to_have_attribute("aria-checked","false")
        expect(panel).to_contain_text("已停用")
        toggle.click()
        expect(toggle).to_have_attribute("aria-checked","false")
        row["writes"]=p.evaluate("()=>qaCordis.calls")
        assert row["writes"]==[["fmt-doc",False]]
        p.once("dialog",lambda d:d.accept())
        toggle.click()
        expect(toggle).to_have_attribute("aria-checked","true")
        panel.get_by_role("button",name="fmt-doc 详情",exact=True).click()
        modal=p.locator(".wb-ins-modal")
        expect(modal).to_contain_text("./fmt-doc")
        snap("detail")
        p.once("dialog",lambda d:d.accept())
        btn(modal,"卸载").press("Enter")
        expect(modal).to_have_count(0)
        expect(panel).not_to_contain_text("fmt-doc")
        row["writes"]=p.evaluate("()=>qaCordis.calls")
        assert row["writes"]==[["fmt-doc",False],["fmt-doc",True],["remove","fmt-doc"]]
        default=prefs.locator('button[data-slot-module="builtin.empty-state"]')
        classic=prefs.locator('button[data-slot-module="reviewed.classic-start"]')
        # 未知模块临时回退默认；用户明确选中默认时必须真的清除该槽覆盖，不能影响其他槽。
        expect(default).to_have_attribute("aria-pressed","true")
        default.click()
        assert read()=={'other':'keep'}
        expect(prefs).to_have_attribute("data-pending","false")
        # 写偏好失败可以只在本窗口切换，但恢复写权限后再按同一项必须能持久化。
        p.evaluate("""()=>{window.writeSlot=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){
          if(k==='chatcoder.plugin-overrides')throw new DOMException('fixture','QuotaExceededError');
          return window.writeSlot.call(this,k,v)}}""")
        classic.press("Enter")
        expect(classic).to_have_attribute("aria-pressed","true")
        expect(p.get_by_text("偏好未能写入，仅本次生效。",exact=True)).to_be_visible()
        assert read()=={'other':'keep'}
        p.evaluate("()=>{Storage.prototype.setItem=window.writeSlot;delete window.writeSlot}")
        classic.press("Enter")
        assert read()=={'empty-state':'reviewed.classic-start','other':'keep'}
        snap("classic-selection")
        p.keyboard.press("Escape")
        expect(p.locator(".es-composer textarea")).to_be_visible()
        expect(p.locator(".wb-starters")).to_have_count(0)
        expect(p.locator(".wb-home .desk-project-picker")).to_be_visible()
        expect(p.locator(".wb-home [data-plugin=home-activity]")).to_be_visible()
        snap("classic")
        p.set_viewport_size(dict(width=1390,height=870))
        p.reload()
        expect(p.locator(".es-composer textarea")).to_be_visible()
        expect(p.locator(".wb-starters")).to_have_count(0)
        p.locator('.sb-user-settings:not(.sb-archived-toggle)').first.click()
        nav.press("Enter")
        default.click()
        expect(default).to_have_attribute("aria-pressed","true")
        assert read()=={'other':'keep'}
        p.keyboard.press("Escape")
        expect(p.locator(".wb-starters")).to_be_visible()
        row["slots"]="future→default→write-failed→classic→reload→default"
    except Exception as e:
        row["errors"].append(str(e)[:550])
        p.screenshot(path=str(a.out/f"{width}-failed.png"))
    finally:p.close()
    row["passed"]=not row["errors"] and not row["blocked"]
    print(width,row["passed"],row["errors"][:1],row["blocked"][:1],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--bound",action="store_true")
    cli.add_argument("--connector",action="store_true")
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,320])
    cli.add_argument("--timeout",type=int,default=5000)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def source():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=source(),dark=a.dark,connector=a.connector,passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in a.widths:
                row=report["rows"][width]=dict(passed=False,errors=[],blocked=[],writes=[],snapshots=[],layout={})
                case(b,a,width,row)
            b.close()
        assert source()==report["source"] and all(x["passed"] for x in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")

