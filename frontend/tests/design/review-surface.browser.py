"""查看差异：旧壳/迭代前/新版在同一内存项目中切换标签、聚焦和键盘预览，不写仓库。"""
from pathlib import Path
import runpy
from entry_matrix import button, expect, rect, resize, run, settle, shot

panel = runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
base = panel["root"]
files = ["reader.ts","position.ts","shelf.ts","最近阅读.md","outline.ts"]
text = "export const chapter = 12\nexport const position = 30\n"


def row(path, code):
    return dict(path=path, code=code, old_path=None)


state = dict(panel["status"](), branch="feature/chapters", ahead=2, clean=False,
             staged=[row(files[0],"M"),row(files[1],"A")], unstaged=[row(files[2],"M")],
             untracked=[row(files[3],"?")])


def api(c, method, path, args, req):
    if method != "GET":
        return None
    if path in ("/api/git/status","/api/git/status-all"):
        return state
    if path == "/api/git/repos":
        return [dict(rel="",name="青屿工作区",path=base,is_root=True,branch=state["branch"],
                     detached=False,ahead=2,behind=0,changes=4)]
    if path == "/api/git/diff":
        return dict(path=files[0],binary=False,truncated=False,new=False,
                    text="--- a/reader.ts\n+++ b/reader.ts\n@@ -1,2 +1,2 @@\n-export const chapter = 2\n+export const chapter = 12\n export const position = 30\n")
    if path in ("/api/preview/children","/api/projects/1/tree"):
        return dict(path=base,children=[dict(name=name,path=base+"/"+name,type="file") for name in files])
    if path in ("/api/preview/stat","/api/preview/text","/api/preview/resource"):
        return dict(name=files[0],path=base+"/"+files[0],kind="text",exists=True,is_dir=False,
                    language="typescript",content=text,size=len(text.encode()),truncated=False)
    if path.startswith(("/api/git/","/api/preview/")):
        return panel["defaults"](path)


def inspect(c):
    p = c.page
    assert not c.qa
    verify = not c.before and not c.legacy
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    opener = p.locator(".wc-slot-panel button").first
    if opener.get_attribute("aria-expanded") != "true":
        opener.click()
    pane = p.locator(".app-pane-right:not(.collapsed)")
    add = button(pane,"新增标签")
    full = p.locator(".wc-slot-fs button").first

    def take(label):
        p.mouse.move(2,2)
        settle(p,350)
        shot(c,label)

    def open_tab(key):
        add.click()
        p.locator('.rp-menu-add [data-panel-key="'+key+'"]').click()
        expect(pane.locator('.rp-tab[data-panel-key="'+key+'"]')).to_be_visible()
        settle(p,400)

    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    take("dock")
    open_tab("files")
    tree = pane.locator(".ft-tree")
    first = tree.locator(".ft-row").filter(has_text="reader.ts").first
    expect(first).to_be_visible()
    c.result["treeRow"] = rect(first)
    tree.focus()
    p.keyboard.press("Home")
    settle(p,200)
    if verify:
        expect(tree).to_be_focused()
        expect(tree.locator(".ft-row.is-cursor")).to_be_visible()
    take("project")
    full.click()
    settle(p,600)
    if verify:
        tree.press("Home")
        tree.press("ArrowDown")
        expect(tree.locator(".ft-row.is-cursor")).to_contain_text(files[0])
        tree.press("Enter")
    else:
        first.click()
    expect(pane.locator(".ft-ph-name")).to_have_text(files[0])
    expect(pane.locator(".monaco-editor .view-lines").first).to_contain_text("chapter",timeout=18000)
    take("preview")
    open_tab("git")
    body = pane.locator(".gp-panel")
    rows = body.locator(".gp-row-main")
    expect(rows).to_have_count(4)
    selected = rows.filter(has_text="reader.ts").first
    label = selected.locator(".gp-state")
    p.mouse.move(2,2)
    settle(p,240)
    c.result["rest"] = rect(label)
    selected.hover()
    settle(p,240)
    c.result["over"] = rect(label)
    c.result["shift"] = abs(c.result["rest"]["x"]-c.result["over"]["x"])
    selected.press("Enter")
    expect(body.locator(".gp-diff")).to_contain_text("chapter")
    take("diff")
    if verify:
        expect(selected).to_be_focused()
        assert c.result["shift"] <= 1, c.result
        assert selected.evaluate("e=>getComputedStyle(e).outlineWidth==='2px' && e.matches(':focus-visible')")
        assert not any(c.result[k]["cut"] or c.result[k]["blocked"] for k in ("rest","over"))
        wrap = button(body.locator(".gp-diff-actions"),"自动换行")
        pressed = wrap.get_attribute("aria-pressed")
        wrap.press("Enter")
        expect(wrap).to_have_attribute("aria-pressed","true" if pressed=="false" else "false")
        wrap.press("Enter")
        expect(wrap).to_have_attribute("aria-pressed",pressed)
        normal = selected.locator("..").evaluate("e=>getComputedStyle(e).transitionDuration")
        p.emulate_media(reduced_motion="reduce")
        settle(p,150)
        reduced = selected.locator("..").evaluate("e=>getComputedStyle(e).transitionDuration")
        def ms(v):
            return max(float(x.rstrip("ms"))*(1 if x.endswith("ms") else 1000) for x in v.split(","))
        c.result["motion"] = [ms(normal),ms(reduced)]
        assert ms(normal) > ms(reduced) and ms(reduced)<=1
    for w in [640,320]:
        resize(p,w,710)
        take("narrow-"+str(w))
        if not pane.is_visible():
            opener.click()
            settle(p,420)
            take("reopen-"+str(w))
        details = c.result[str(w)] = dict(row=rect(selected),mark=rect(label),panel=rect(body))
        details["excess"] = body.evaluate("e=>e.scrollWidth-e.clientWidth")
        if verify:
            assert details["excess"]<=1 and not details["mark"]["cut"] and not details["mark"]["blocked"],details
    if verify:
        p.emulate_media(forced_colors="active")
        selected.press("Enter")
        expect(selected).to_be_focused()
        take("contrast")
        assert selected.evaluate("e=>getComputedStyle(e).outlineStyle==='solid'")
    assert all(method=="GET" for method,_,_ in c.requests)
    print(c.result,flush=True)


if __name__=="__main__":
    run({"review":(inspect,api)})
