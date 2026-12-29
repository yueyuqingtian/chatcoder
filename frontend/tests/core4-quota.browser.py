# plan-core4-1228：只回放本地合成快照。时钟快进一分钟，检查按卡片的等待、错误、重试和分组作用域。
import time,runpy,re
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
base=runpy.run_path(str(Path(__file__).with_name("core4.browser.py")))

def check(browser,w,h,theme):
    now=int(time.time())
    calls=[]
    def account(i,provider,local=False,stale=False):
        windows=[("codex:primary","5 小时限额","5h",72,8300),("codex:secondary","周限额","weekly",13,360000)]
        if i==1:
            windows.extend([("codex:review:primary","代码评审 · 5 小时窗口","5h",6,4500),("codex:extra:primary","长上下文任务 · 5 小时窗口","5h",0,9400)])
        return dict(id=i,provider=provider,account_uid=str(i),label=["","开发账号","审查账号","本机 agy"][i],
            email="developer-long-workspace-address@example.invalid",is_active=i==1,
            desktop_managed=not local,local_cli=local,refreshable=True,switchable=not local,quota_supported=True,
            plan_type="Pro" if i!=2 else "Team",status="ok" if i==1 else "low",error="",quota_stale=stale,
            quota_updated_at=(now-(700 if stale else 5))*1000,ordinary_allowed=i!=2,credits={"balance":"18.40"} if i==1 else {"unlimited":True},
            buckets=[dict(id=key,group=provider,label=label,window=window,remaining_pct=pct,used_pct=100-pct,reset_epoch=now+reset) for key,label,window,pct,reset in windows])
    codex=account(1,"codex")
    other=account(2,"codex")
    agy=account(3,"antigravity",True,True)
    def answer(path,args,method,req):
        if path=="/api/collaboration/teams":return []
        if path=="/api/collaboration/accounts":
            calls.append((method,path,args))
            if args.get("refresh"):
                kind=args["provider"]
                if kind=="antigravity":
                    return dict(accounts=[agy],failed=[dict(id=3,provider=kind,error="本机额度暂时无法读取")],refreshed=[])
                return dict(accounts=[codex,other],refreshed=[1,2],failed=[])
            return [codex,other,agy]
        if path=="/api/collaboration/accounts/3/refresh":
            calls.append((method,path,args))
            return account(3,"antigravity",True)
        if path=="/api/collaboration/accounts/1/refresh":
            calls.append((method,path,args))
            return codex
        if path=="/api/collaboration/accounts/2" and method=="PATCH":
            calls.append((method,path,req.post_data_json))
            if req.post_data_json["label"]=="未确认备注":return other
            return {**other,"label":req.post_data_json["label"]}
        return base["api"](path,args,method,req)
    page,errors=base["open_view"](browser,"quota",w,h,theme,answer)
    def shot(name):
        page.wait_for_timeout(460)
        base["shot"](page,"quota-"+name+"-"+str(w))
    try:
        a=page.locator('[data-account="1"]')
        b=page.locator('[data-account="2"]')
        c=page.locator('[data-account="3"]')
        expect(a).to_contain_text("可用余额 18.40")
        expect(c).to_contain_text("本机额度暂时无法读取")
        expect(c).to_contain_text("本机只读")
        expect(c).to_contain_text("刷新失败")
        expect(c).to_contain_text("上次快照")
        expect(c.get_by_text("切换使用")).to_have_count(0)
        expect(b).to_contain_text("常规用量受限")
        expect(c).to_contain_text("积分不限量")
        assert len(calls)==2 and calls[1][2].get("provider")=="antigravity" and calls[1][2].get("stale_only")=="1",calls
        shot("settings")
        a.get_by_role("button",name=re.compile("查看 2 项")).click()
        expect(a).to_contain_text("长上下文任务")
        a.scroll_into_view_if_needed()
        shot("detail")
        c.scroll_into_view_if_needed()
        shot("cli")
        label=c.locator(".co-quota-window small").first
        initial=label.inner_text()
        assert "小时" in initial,initial
        page.evaluate("() => {const before=Date.now; Date.now=()=>before()+60000; window.__tickQuota?.();}")
        expect(label).not_to_have_text(initial,timeout=2500)
        c.get_by_role("button",name="重试",exact=True).click()
        expect(c).not_to_contain_text("本机额度暂时无法读取")
        page.evaluate("""()=>{const original=window.fetch;window.fetch=async(...args)=>{
          if(String(args[0]).includes('/accounts/1/refresh'))await new Promise(ok=>window.__allow=ok);
          return original(...args);
        }}""")
        a.get_by_role("button",name="刷新 开发账号 额度").click()
        expect(a).to_have_attribute("aria-busy","true")
        expect(b.get_by_role("button",name="切换使用")).to_be_enabled()
        page.evaluate("window.__allow()")
        expect(a).to_have_attribute("aria-busy","false")
        b.get_by_role("button",name="重命名备注").click()
        editor=b.get_by_role("textbox",name="账号备注")
        editor.fill("未确认备注")
        expect(b).to_contain_text("备注未保存")
        expect(b).to_contain_text("返回的备注与输入不一致")
        rect=editor.bounding_box()
        warning=b.get_by_role("alert").bounding_box()
        assert rect and warning and 0<warning["y"]-rect["y"]<140,(rect,warning)
        expect(b.get_by_role("button",name="重试",exact=True)).to_have_count(0)
        expect(b).not_to_contain_text("上次快照")
        expect(b).not_to_contain_text("刷新失败")
        expect(b).to_contain_text("偏低")
        b.scroll_into_view_if_needed()
        shot("rename-error")
        editor.fill("独立复核")
        expect(b).not_to_contain_text("备注未保存")
        page.wait_for_timeout(540)
        editor.press("Enter")
        expect(b).to_contain_text("独立复核")
        assert sum(v[0]=="PATCH" for v in calls)==2,calls
        page.get_by_role("button",name="刷新本组额度").first.click()
        page.wait_for_timeout(500)
        assert calls[-1][2].get("provider")=="codex",calls
        # plan-core4-1228：导航吸顶的实色背景已足够，向上的实色阴影会挡住页面说明。
        assert page.locator(".co-pref-nav").evaluate("e=>getComputedStyle(e).boxShadow")=="none"
        bad=page.locator(".wb-acct-v2,.co-acct-card,.co-quota-window,.co-quota-grid,.co2-sheet,.co-pref-nav").evaluate_all("(list)=>list.filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>[e.className,e.scrollWidth,e.clientWidth])")
        assert not bad,bad
        changed=label.inner_text()
        if w>900:
            for name in ["团队与角色","协作与交接","权限与展示","接入与额度"]:
                page.get_by_text(name,exact=True).first.click()
                page.wait_for_timeout(250)
                if name=="协作与交接":shot("handoff")
                if name=="权限与展示":shot("permissions")
        assert not errors,errors
        print("账号设置",w,theme,"通过",initial,"→",changed,flush=True)
    except Exception:
        print("诊断",errors,calls,page.locator("body").inner_text()[:540],flush=True)
        page.screenshot(path=base["out"]/f"failed-quota-{w}.png")
        raise
    finally:page.close()
if __name__=="__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for data in [(1070,880,"light"),(460,860,"dark"),(320,790,"light")]:check(browser,*data)
        browser.close()
