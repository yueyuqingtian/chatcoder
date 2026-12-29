"""在合成 320×500 页面核验弹层和普通行两条错误路径。数据仅在内存，所有请求由模型夹具处理。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy

from playwright.sync_api import sync_playwright,expect

if not __debug__:raise SystemExit("不得关闭断言")
here=Path(__file__).parent
fixture=here.parent/"models/fixture.py"
Catalog=runpy.run_path(str(fixture))["Catalog"]
common=runpy.run_path(str(here/"ordinary-gate.py"))
digest=common["digest"]
toast="未能保存模型变更，请稍后重试。"


def button(parent,text):
    return parent.get_by_role("button",name=text,exact=True)


def check(browser,dist,out):
    db=Catalog(dist)
    p=browser.new_page(viewport=dict(width=320,height=500),service_workers="block",color_scheme="dark")
    db.install(p)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'zh',theme:'dark'}))")
    p.goto("https://local.ui/index.html",timeout=90000)
    root=p.locator(".wb-models")
    first=root.locator('[data-model="1"]')
    dialog=p.locator(".wb-model-dialog")
    old=p.get_by_text(toast,exact=True)
    observations={}

    def fail(name,save,verb,path):
        before=len(db.writes)
        db.fail=(verb,path)
        trigger=button(dialog,save)
        trigger.click()
        alert=dialog.get_by_role("alert")
        expect(alert).to_contain_text("未能保存")
        expect(trigger).to_be_enabled()
        p.mouse.move(0,0)
        p.wait_for_timeout(350)
        row=observations[name]=alert.evaluate("""e=>{
            const b=e.getBoundingClientRect(),f=e.closest(".n-card__footer"),box=e.closest(".wb-model-dialog");
            return {bottom:Math.ceil(b.bottom),footer:!!f,hit:e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)),
                    height:Math.ceil(b.height),inside:b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight,
                    overflow:Math.max(box.scrollWidth-box.clientWidth,document.documentElement.scrollWidth-innerWidth)};
        }""")
        row["toast"]=old.count()
        row["buttons"]=trigger.evaluate("""e=>{
            const b=e.getBoundingClientRect();return b.height>=24&&b.width>=24&&e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
        }""")
        p.screenshot(path=str(out/(name+".png")))
        print(name,row,flush=True)
        assert row["inside"] and row["hit"] and row["footer"] and row["buttons"]
        assert row["overflow"]<=1 and not row["toast"] and db.fail is None and len(db.writes)==before
        trigger.click()
        dialog.wait_for(state="hidden")
        assert db.writes[-1][:2]==(verb,path) and len(db.writes)==before+1

    try:
        button(p,"连接模型").click()
        first.wait_for(timeout=24000)
        button(root,"管理模型").click()
        first.get_by_text("编辑",exact=True).click()
        new_name="示例改名"
        dialog.get_by_label("模型名称 / ID",exact=True).fill(new_name)
        fail("edit","保存","PATCH","/api/models/1")
        expect(first).to_contain_text(new_name)
        button(root,"批量管理").click()
        first.locator(".n-checkbox").click()
        button(root,"批量配置（1）").click()
        dialog.get_by_label("批量设置上下文窗口",exact=True).fill("32768")
        fail("batch","应用配置","PATCH","/api/providers/1/models/batch")
        assert db.writes[-1][2]["context_window"]==32768
        button(root,"退出批量").click()
        button(root,"扫描模型").click()
        dialog.locator(".wb-scan-row").nth(1).locator(".n-checkbox").first.click()
        fail("scan","保存（启用 2 个）","POST","/api/providers/1/models")
        assert len(db.writes[-1][2]["models"])==2
        db.fail=("PATCH","/api/models/1")
        switch=first.locator(".n-switch")
        switch.click()
        expect(old).to_be_visible()
        expect(switch).to_have_attribute("aria-checked","true")
        assert db.fail is None and old.count()==1 and not db.errors and not db.blocked
        observations["toggle"]=dict(toast=old.count(),state=switch.get_attribute("aria-checked"))
        p.screenshot(path=str(out/"toggle.png"))
        print("ordinary row rollback",observations["toggle"],flush=True)
        return observations
    except Exception:
        p.screenshot(path=str(out/"failure.png"))
        raise
    finally:
        p.close()


def stamp(dist):
    return dict(build=common["manifest"](dist),
                inputs={f.relative_to(here.parent).as_posix():digest(f) for f in
                        (Path(__file__),fixture,here/"ordinary-gate.py",here.parent/"workbench.browser.py")})


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    opts=cli.parse_args()
    assert not opts.out.resolve().is_relative_to(opts.dist.resolve())
    before=stamp(opts.dist)
    opts.out.mkdir(parents=True,exist_ok=False)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        rows=check(b,opts.dist,opts.out)
        b.close()
    assert before==stamp(opts.dist)
    evidence={f.name:digest(f) for f in sorted(opts.out.glob("*.png"))}
    assert set(evidence)=={k+".png" for k in rows}
    (opts.out/"model-feedback.json").write_text(json.dumps(dict(**before,rows=rows,
        images=evidence),ensure_ascii=False,indent=2),encoding="utf8")
