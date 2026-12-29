"""键盘取消项目不能产生写操作；文件夹对话框用离线 IPC 占位，绝不开系统窗口；离线模拟，不接触本地真实会话。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright
import json,re,runpy
HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]

def case(browser,a,width,row):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    projects=[dict(id=1,name="主项目",path="D:/synthetic/main",archived=False)]
    N["REG"]["CATALOG"]["/api/sessions"]=[]
    N["REG"]["CATALOG"]["/api/projects"]=projects.copy()
    mock=I["T"]["MOCK"]
    I["T"]["MOCK"]=mock+"""
      window.__qaPickerCalls=0;
      window.chatcoderAPI.selectDirectory=async()=>{
        const n=++window.__qaPickerCalls;
        if(n===1)return null;
        if(n===2)throw new Error("mock cancel");
        if(n===3)return "D:/synthetic/main";
        return "D:/synthetic/另一个项目";
      };
    """
    headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
             "access-control-allow-methods":"GET,POST,OPTIONS"}
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="127.0.0.1:19991" or u.path!="/api/projects":return r.fallback()
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if method=="GET":return r.fulfill(json=projects,headers=headers)
        if method=="POST":
            data=r.request.post_data_json
            if data in [dict(path="D:/synthetic/仅草稿"),dict(path="D:/synthetic/另一个项目",name="项目二")]:
                row["writes"].append(data)
                projects.append(dict(id=2,name=data.get("name","未确认"),path=data["path"],archived=False))
                return r.fulfill(json=projects[-1],headers=headers)
        row["blocked"].append([method,u.path])
        r.abort()
    def snap(key):
        p.wait_for_timeout(130)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        sample=modal.evaluate("""e=>[e,...e.querySelectorAll('.desk-form,.desk-path-entry,.desk-tools')].filter(el=>el.scrollWidth-el.clientWidth>2).map(el=>[el.className,el.scrollWidth-el.clientWidth])""")
        row["layout"][key]=sample
        assert not sample,sample
    try:
        I["init"](p,a,row)
        I["T"]["MOCK"]=mock
        p.route(re.compile("^https?://"),route)
        p.keyboard.press("Escape")
        p.keyboard.press("Control+n")
        p.set_viewport_size(dict(width=width,height=730))
        modal=p.locator(".desk-pick-modal")
        opener=p.locator(".wb-steps > button").nth(1)
        if not opener.count():
            p.locator(".wb-actions .wb-resume button").click()
        path=modal.locator("input[aria-label='项目路径']")
        def enter():
            opener.press("Enter")
            expect(path).to_be_focused()
        enter()
        path.fill("D:/synthetic/仅草稿")
        cancel=btn(modal,"取消")
        # 从路径输入出发，实测完整 Tab 顺序（浏览、名称、取消）。
        row["tabOrder"]=[]
        for _ in range(7):
            p.keyboard.press("Tab")
            row["tabOrder"].append(p.evaluate("""()=>document.activeElement.getAttribute('aria-label')||document.activeElement.innerText||document.activeElement.tagName"""))
            if cancel.evaluate("el=>document.activeElement===el"):break
        expect(cancel).to_be_focused()
        snap("focused-cancel")
        cancel.press("Enter")
        expect(modal).to_have_count(0)
        p.wait_for_timeout(120)
        if a.before:
            assert row["writes"]==[dict(path="D:/synthetic/仅草稿")],row["writes"]
        else:
            assert row["writes"]==[],row["writes"]
            enter()
            path.fill("D:/synthetic/仅草稿")
            browse=btn(modal,"浏览…")
            browse.press("Enter")
            expect(path).to_be_focused()
            expect(path).to_have_value("D:/synthetic/仅草稿")
            browse.click()
            expect(modal.get_by_role("alert")).to_contain_text("请直接输入路径")
            expect(path).to_have_value("D:/synthetic/仅草稿")
            snap("picker-error")
            browse.click()
            expect(path).to_have_value("D:/synthetic/main")
            path.press("Enter")
            expect(modal).to_have_count(0)
            assert row["writes"]==[]
            enter()
            browse.press("Enter")
            expect(path).to_have_value("D:/synthetic/另一个项目")
            n=modal.locator("input[aria-label='项目名称']")
            n.fill("项目二")
            snap("confirm")
            btn(modal,"添加项目").press("Enter")
            expect(modal).to_have_count(0)
            expect(p.locator(".wb-home .desk-project-picker")).to_contain_text("项目二")
            assert row["writes"]==[dict(path="D:/synthetic/另一个项目",name="项目二")]
            assert p.evaluate("window.__qaPickerCalls")==4
        assert len(p.context.pages)==1
    except Exception as e:
        I["T"]["MOCK"]=mock
        row["errors"].append(str(e)[:580])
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
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,320])
    cli.add_argument("--timeout",type=int,default=5000)
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def source():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=source(),before=a.before,dark=a.dark,passed=False,rows={})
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

