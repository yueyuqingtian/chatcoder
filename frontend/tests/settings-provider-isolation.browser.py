"""设置→模型管理的合成归属回归；不打开用户程序、真实账号、网络或系统剪贴板。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

def run(dist):
    api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
    names = {1:"样例甲", 2:"样例乙"}
    credentials = {i:dict(id=i*101,provider_id=i,label="测试",priority=0,is_active=True,
                          has_api_key=True,api_key_preview="••••demo",key_revision="a"*64) for i in names}
    providers = [dict(id=i,name=n,api_format="openai",base_url="https://never-request.invalid/v1",
                      is_active=True,has_api_key=True,model_count=0,credential_count=1,
                      active_credential_count=1,proxy_mode="inherit",proxy_url=None) for i,n in names.items()]
    checks, writes, errors = [], [], []
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        ctx = b.new_context(viewport=dict(width=1360,height=820),service_workers="block",offline=True)
        ctx.route_web_socket(re.compile("^wss?://"),lambda ws: None)
        ctx.add_init_script("""(() => {
          const original=window.fetch.bind(window);
          window.__reads=[]; window.__copies=0;
          Object.defineProperty(navigator, 'clipboard', {value:{writeText:async()=>{++window.__copies;}}});
          window.fetch=(input,init)=>{ const path=new URL(input,location.href).pathname;
            if(!path.endsWith('/reveal')) return original(input,init);
            // 模拟底层忽略 AbortSignal 的桥接迟到回执，验证 UI 自身也检查归属。
            return new Promise(resolve=>window.__reads.push(()=>resolve(new Response(JSON.stringify({api_key:'SYNTHETIC_ONLY'})))));
          }; })()""")
        def route(r):
            u=urlsplit(r.request.url); method=r.request.method
            if u.hostname!="local.ui":return r.abort()
            if u.path.startswith("/api/"):
                if method=="GET":
                    if u.path=="/api/providers": return r.fulfill(json=providers)
                    match=re.fullmatch(r"/api/providers/([12])/credentials",u.path)
                    if match:return r.fulfill(json=[credentials[int(match[1])]])
                    return r.fulfill(json=api(u.path,False))
                if u.path=="/api/credentials/101" and method=="PATCH":
                    fields=sorted((r.request.post_data_json or {}).keys())
                    writes.append([method,u.path,fields])
                    return r.fulfill(json=credentials[1])
                if u.path!="/api/batch":writes.append([method,u.path,[]])
                return r.fulfill(status=400,json={})
            f=(dist/unquote(u.path.lstrip("/"))).resolve()
            return r.fulfill(path=f) if f.is_relative_to(dist) and f.is_file() else r.abort()
        ctx.route(re.compile("^https?://"),route)
        p=ctx.new_page();p.set_default_timeout(6000)
        p.on("pageerror",lambda e:errors.append(str(e)[:200]))
        p.goto("http://local.ui/index.html",timeout=45000)
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings [data-page="models"]').click()
        def field(i):return p.locator('input[aria-label="'+names[i]+' API Key"]')
        def select(i):
            p.locator(f'[data-provider="{i}"] .wb-supplier-btn').click()
            expect(field(i)).to_be_enabled()
        def release():
            p.wait_for_function("window.__reads.length>0")
            p.evaluate("window.__reads.shift()()");p.wait_for_timeout(75)
        def control(label):return p.get_by_role("button",name=label,exact=True)
        select(1)
        field(1).fill("SYNTHETIC_WRITE");field(1).press("Tab")
        expect(field(1)).to_have_value("••••demo")
        assert writes==[["PATCH","/api/credentials/101",["api_key"]]], writes
        checks.append("blur_saves_only_no_authorization")
        control("显示明文密钥").click();p.wait_for_function("window.__reads.length===1")
        select(2);select(1);release();expect(field(1)).to_have_attribute("type","password")
        assert field(1).input_value()!="SYNTHETIC_ONLY"
        checks.append("delayed_reveal_A_B_A_discarded")
        control("复制密钥").click();p.wait_for_function("window.__reads.length===1")
        select(2);release();assert p.evaluate("window.__copies")==0
        checks.append("delayed_copy_after_selection_discarded")
        control("显示明文密钥").click();release()
        expect(field(2)).to_have_value("SYNTHETIC_ONLY");expect(field(2)).to_have_attribute("type","text")
        p.evaluate("dispatchEvent(new Event('blur'))");expect(field(2)).to_have_attribute("type","password")
        assert field(2).input_value()!="SYNTHETIC_ONLY";checks.append("same_owner_reveal_and_blur_mask")
        control("复制密钥").click();release();assert p.evaluate("window.__copies")==1
        checks.append("same_owner_copy_explicit")
        assert not errors, errors
        assert len(writes)==1, writes
        ctx.close();b.close()
    return dict(checks=checks,writes=writes,page_errors=errors,mode="synthetic; no real keys, clipboard or backend")
if __name__=="__main__":
    parser=ArgumentParser();parser.add_argument("dist",type=Path);parser.add_argument("--out",type=Path);args=parser.parse_args()
    result=json.dumps(run(args.dist.resolve()),ensure_ascii=False,indent=2)
    if args.out:args.out.write_text(result,encoding="utf-8")
    print(result)
