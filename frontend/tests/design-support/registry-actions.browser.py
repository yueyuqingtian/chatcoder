"""五页窄栏真实键鼠路径。合成接口只读，包括 IME、跨页定位、焦点、动效。"""
from pathlib import Path
from playwright.sync_api import expect
import runpy

BASE=runpy.run_path(str(Path(__file__).with_name("registry-scenes.browser.py")))
NEW={"wr-reveal","scope-count-in","hook-unfold","wi-find","wt-land","shelf-locate"}


def actions(b,a):
    assert not a.before and not a.legacy
    p,nav,cat,calls=BASE["prepare"](b,a)
    save={}
    def enter(key):
        BASE["enter"](p,nav,a,key)
        p.set_viewport_size(dict(width=320,height=740))
        p.wait_for_timeout(310)

    def button(root,name):
        return root.get_by_role("button",name=name,exact=True)

    def snap(label,focus=None):
        if focus is not None:
            expect(focus).to_be_focused()
            assert focus.evaluate("""e=>{
               const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+Math.min(16,r.height/2);
               return e.contains(document.elementFromPoint(x,y));
            }"""),label
        BASE["snap"](p,a,label,save)

    try:
        enter("rules")
        rules=p.locator(".wb-rules")
        rules.locator(".scope-rail button").nth(1).click()
        expect(rules.locator(".wr-source")).to_have_count(2)
        for field,key in [("全局","global"),("项目","project")]:
            button(rules,"编辑"+field).press("Enter")
            snap(key,rules.locator('textarea[aria-label="'+field+'规则"]'))
        enter("hooks")
        hooks=p.locator(".wb-hooks")
        hooks.locator(".scope-rail button").nth(2).click()
        expect(hooks.locator("li[data-hook]")).to_have_count(12)
        expect(hooks.locator("li[data-enabled=true]")).to_have_count(0)
        more=hooks.locator("summary").first
        more.press("Enter")
        expect(hooks.locator("pre").first).to_be_visible()
        snap("hook-detail",more)
        search=hooks.get_by_label("筛选钩子",exact=True)
        search.fill("无结果")
        button(hooks,"清除筛选").press("Space")
        expect(search).to_have_value("")
        expect(hooks.locator("li[data-hook]")).to_have_count(20)
        snap("hook-clear",search)
        hooks.locator(".n-pagination-item").get_by_text("2",exact=True).first.click(timeout=2400)
        expect(hooks.locator("[data-hook='21']")).to_have_count(1)
        snap("hook-page",hooks.locator("summary").first)
        enter("index")
        index=p.locator(".wb-index")
        index.locator(".scope-rail button").nth(2).press("Enter")
        expect(index.locator(".wi-row")).to_have_count(1)
        expect(index.get_by_text("目录不存在")).to_be_visible()
        snap("index-problem")
        index.locator(".scope-rail button").nth(1).click()
        expect(index.locator(".wi-row")).to_have_count(1)
        button(index,"查符号").press("Enter")
        entry=index.get_by_label("检索符号",exact=True)
        entry.fill("createNote")
        entry.dispatch_event("keydown",{"key":"Enter","keyCode":229,"isComposing":True})
        p.wait_for_timeout(180)
        assert not any(path.endswith("/search") for path,_ in calls)
        entry.press("Enter")
        expect(index.locator(".wi-hit")).to_have_count(1)
        assert [q["workspace"][0] for path,q in calls if path.endswith("/search")]==[BASE["PROJECTS"][1]["path"]]
        snap("index-target",entry)
        enter("worktrees")
        trees=p.locator(".wb-worktrees")
        jump=trees.get_by_role("button",name="定位未提交")
        for ident in (100,112):
            jump.press("Enter")
            snap("changed-"+str(ident),trees.locator(f'[data-tree="{ident}"] strong'))
        search=trees.get_by_label("查找项目",exact=True)
        search.fill("无结果")
        button(trees,"清除筛选").press("Enter")
        snap("tree-clear",search)
        enter("extensions")
        ext=p.locator(".wb-installed")
        button(ext,"查看清单").press("Enter")
        snap("inventory",ext.locator("[data-entry] .wb-installed-item").first)
        search=ext.get_by_label("搜索已安装项",exact=True)
        search.fill("无结果")
        button(ext,"清除筛选").press("Space")
        snap("installed-clear",search)
        assert not cat.blocked and not cat.writes and not cat.errors,(cat.blocked,cat.writes,cat.errors)
        anim=set(p.evaluate("window.anim"))&NEW
        print("animations",sorted(anim),flush=True)
        assert anim==(set() if a.reduce else NEW)
        return dict(scenes=save,animated=sorted(anim),blocked=cat.blocked,writes=cat.writes,errors=cat.errors)
    except Exception:
        print("error",cat.errors,cat.blocked,calls[-3:],p.evaluate("document.activeElement.tagName"),flush=True)
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


if __name__=="__main__":BASE["main"](actions,Path(__file__))
