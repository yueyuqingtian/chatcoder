"""普通入口：查看显式请求的本地插件元数据。模拟 256 项、错误和旧客户端；不扫描用户目录。"""
from argparse import ArgumentParser
from pathlib import Path
import json,runpy
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
R=runpy.run_path(str(HERE/"registry-scenes.browser.py"))
G=runpy.run_path(str(HERE/"ordinary-gate.py"))
PROBE=runpy.run_path(str(HERE/"world-controls.browser.py"))["probe"]
INSTALL="""()=>{
  if(window.chatcoderAPI!==undefined) throw Error("只允许空白测试页面");
  window.callsForShelf=0;
  window.previewMode="long";
  window.chatcoderAPI={listUserPluginMetadata:async()=>{
    window.callsForShelf++;
    if(window.previewMode==="pending")await new Promise(resolve=>{window.releaseScan=resolve;});
    if(window.previewMode==="error")throw Error("模拟故障");
    if(window.previewMode==="empty")return [];
    return Array.from({length:258},(_,i)=>({
      id:"sample."+i,name:i===251?"<离线清单 251>":"本地预览 "+String(i).padStart(3,"0"),
      slot:i===251?"test-slot-for-251":"workbench.home",
      description:i===251?"校验末尾且不执行":"样例条目 "+("窄窗长描述".repeat(4)),
      code:"不得展示的脚本字段"
    }));
  }};
}"""
METRICS="""e=>{
  const r=e.getBoundingClientRect();
  return {width:innerWidth,count:e.querySelectorAll("li").length,
    overflow:Math.max(e.scrollWidth-e.clientWidth,document.documentElement.scrollWidth-innerWidth),
    cut:[...e.querySelectorAll("button")].filter(b=>b.scrollWidth>b.clientWidth+1).map(b=>b.innerText),
    call:window.callsForShelf,focus:e.contains(document.activeElement)};
}"""


def run(browser,a):
    page,nav,cat,calls=R["prepare"](browser,a)
    page.set_default_timeout(8000)
    report={}
    def snap(tag):
        page.wait_for_timeout(260)
        metrics=section.evaluate(METRICS)
        page.screenshot(path=str(a.out/(tag+".png")))
        report[tag]=metrics
        print(tag,metrics,flush=True)
        if not a.before:
            assert metrics["overflow"]<=1 and not metrics["cut"] and metrics["count"]<=16,metrics
    try:
        page.evaluate(INSTALL)
        R["enter"](page,nav,a,"extensions")
        section=page.get_by_role("region",name="界面插件")
        button=section.get_by_role("button",name="查看本地清单",exact=True)
        rows=section.locator("ul.wb-local-readout")
        items=rows.locator("li")
        assert page.evaluate("window.callsForShelf")==0
        if a.pending:page.evaluate("window.previewMode='pending'")
        button.press("Enter")
        if a.pending:
            busy=section.get_by_role("button",name="正在查看",exact=True)
            expect(busy).to_have_attribute("aria-busy","true")
            expect(busy).to_have_attribute("aria-disabled","true")
            expect(busy).to_be_focused()
            page.keyboard.press("Enter")
            assert page.evaluate("window.callsForShelf")==1
            snap("pending-1390")
            page.evaluate("window.releaseScan()")
            expect(button).to_be_focused()
        expect(items).to_have_count(256 if a.before else 16)
        assert "不得展示的脚本字段" not in section.inner_text()
        assert page.evaluate("window.callsForShelf")==1
        for w in (1390,390,320):
            page.set_viewport_size(dict(width=w,height=740 if w<640 else 820))
            button.scroll_into_view_if_needed()
            snap("loaded-"+str(w))
        if a.before:
            assert "离线清单 251" in section.inner_text()
            assert section.get_by_role("textbox").count()==0
            assert not cat.errors and not cat.blocked and not cat.writes
            return report
        field=section.get_by_role("textbox",name="筛选本地清单")
        if a.ink:
            page.mouse.move(2,2)
            buttons=section.get_by_role("button",name="本地清单下一页").locator(".n-button__content")
            color=report["ink"]={}
            for key,node in [("field",field),("next",buttons)]:
                sampled=node.evaluate(PROBE)
                color[key]={k:sampled[k] for k in ("fg","bg","contrast")}
            print("controls",color,flush=True)
            if a.ink=="before":
                assert a.dark and color["next"]["contrast"]<4.5 and color["field"]["bg"].lower()=="#ffffff"
            else:
                assert all(row["contrast"]>=4.5 for row in color.values())
                if a.dark:assert color["field"]["bg"].lower()=="#353535"
        field.fill("TEST-SLOT-FOR-251")
        expect(field).to_be_focused()
        expect(items).to_have_count(1)
        expect(items.first).to_contain_text("<离线清单 251>")
        assert items.first.locator("script").count()==0
        field.dispatch_event("keydown",dict(key="Enter",keyCode=229,isComposing=True,bubbles=True))
        expect(field).to_be_focused()
        field.press("Enter")
        expect(rows).to_be_focused()
        snap("filter-320")
        field.fill("sample.256")
        expect(section.get_by_text("本地清单没有匹配项",exact=True)).to_be_visible()
        field.press("Escape")
        expect(field).to_be_focused()
        expect(field).to_have_value("")
        expect(items).to_have_count(16)
        next_page=section.get_by_role("button",name="本地清单下一页")
        prev_page=section.get_by_role("button",name="本地清单上一页")
        expect(prev_page).to_be_disabled()
        next_page.press("Space")
        expect(rows).to_be_focused()
        expect(items.first).to_have_attribute("aria-posinset","17")
        expect(items.first).to_have_attribute("aria-setsize","256")
        page.keyboard.press("End")
        page.wait_for_timeout(450)
        assert rows.evaluate("e=>e.scrollHeight-e.scrollTop-e.clientHeight<2")
        snap("page2-320")
        prev_page.press("Enter")
        expect(items.first).to_have_attribute("aria-posinset","1")
        assert rows.evaluate("e=>e.scrollTop===0")
        field.fill("校验末尾")
        expect(items).to_have_count(1)
        expect(items.first).to_contain_text("sample.251")
        assert page.evaluate("window.callsForShelf")==1
        options=section.locator(".wb-choice-list button")
        selected=section.locator(".wb-choice-list button[aria-pressed=true]").first
        saved=selected.inner_text()
        options.first.press("End")
        expect(options.last).to_be_focused()
        assert saved==selected.inner_text()
        page.evaluate("window.previewMode='error'")
        button.press("Enter")
        expect(section.get_by_text("无法读取本地清单，请稍后重试。",exact=True)).to_be_visible()
        expect(field).to_have_count(0)
        expect(rows).to_have_count(0)
        snap("error-320")
        page.evaluate("window.previewMode='empty'")
        button.click()
        expect(section.get_by_text("未找到可列出的本地插件。",exact=True)).to_be_visible()
        assert page.evaluate("window.callsForShelf")==3
        assert not cat.errors and not cat.blocked and not cat.writes,(cat.errors,cat.blocked,cat.writes)
        snap("empty-320")
        return report
    except Exception:
        page.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:
        page.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--pending",action="store_true",help="慢清单请求保留焦点，重复 Enter 不多读一次")
    cli.add_argument("--ink",choices=["before","after"],help="实测明暗输入和可翻页按钮颜色，与 143 漏传主题版本对比")
    cli.add_argument("--dark",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    a.reduce=a.dark
    a.font=18 if a.dark else 14
    a.legacy=False
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("请使用普通构建与新建目录")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        rows=run(browser,a)
        browser.close()
    assert build==G["manifest"](a.dist)
    (a.out/"result.json").write_text(json.dumps(dict(build=build,rows=rows,before=a.before,dark=a.dark,pending=a.pending,ink=a.ink,
        script=G["digest"](Path(__file__)),shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),
        ensure_ascii=False,indent=2),encoding="utf8")
