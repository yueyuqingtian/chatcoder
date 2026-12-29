"""普通包：延迟项目与小窗入口、先关再到达和显式重试。只使用现有本地仿真夹具。"""
from pathlib import Path
import json,re,sys
from playwright.sync_api import expect

if not __debug__:raise SystemExit("需要开启断言")
base=Path(__file__).resolve().parent
sys.path[:0]=[str(base/"workspace-dialogs"),str(base/"panels")]
from panel_fixture import open_panel
from workspace_fixture import workspace,button

dist=Path(sys.argv[1]).resolve()
assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()

def hold(page,name):
    rows=[]
    expr=re.compile(r"^https?://local\.ui/assets/"+name+r"-[a-zA-Z0-9_-]+\.js$")
    assert not page.evaluate("""prefix => performance.getEntriesByType("resource")
        .some(row=>row.name.includes('/'+prefix+'-'))""",name),name
    def stop(r):
        file=(dist/"assets"/r.request.url.split("/")[-1]).resolve()
        assert r.request.method=="GET" and file.is_relative_to(dist) and file.is_file()
        rows.append((r,file))
    page.route(expr,stop)
    def pending():
        for i in range(100):
            if rows:break
            page.wait_for_timeout(45)
        assert len(rows)==1,(name,len(rows))
        return rows[0]
    return pending

def project(retry):
    with workspace() as state:
        p=state.page
        add=button(p,"添加项目")
        expect(add).to_be_visible()
        text=p.locator(".es-composer textarea").first
        text.fill("项目选择前的草稿")
        held=hold(p,"projectIntent")
        add.focus()
        add.press("Enter")
        req,source=held()
        wait=p.locator("[data-project-wait]")
        dialog=p.locator(".pd-dialog")
        expect(wait).to_be_visible()
        if retry:
            req.abort()
            expect(wait).to_have_attribute("role","alert")
            again=p.locator("[data-project-retry]")
            again.press("Enter")
        else:
            p.keyboard.press("Escape")
            expect(wait).to_have_count(0)
            expect(add).to_be_focused()
            text.focus()
            text.fill("切换回来保留这一行")
            text.press("Home")
            text.press("Shift+ArrowRight")
            req.fulfill(path=source)
            p.wait_for_timeout(550)
            expect(dialog).to_have_count(0)
            expect(text).to_be_focused()
            expect(text).to_have_value("切换回来保留这一行")
            assert text.evaluate("i=>[i.selectionStart,i.selectionEnd]")==[0,1]
            add.focus()
            add.press("Enter")
        expect(dialog.locator(".wb-project-fields .pd-name-input")).to_be_visible()
        expect(button(dialog,"创建")).to_be_disabled()
        p.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(add).to_be_focused()
        expect(text).to_have_value("项目选择前的草稿" if retry else "切换回来保留这一行")
        print("project", "retry" if retry else "late",source.name,"OK",flush=True)
        return dict(entry=source.name,retry=retry,cancelled=True,draftKept=True)

def mini(legacy):
    with open_panel("terminal",lambda *_:None,ordinary=True,legacy=legacy) as state:
        p=state.page
        held=hold(p,"miniIntent")
        toggle=p.locator(".wc-slot-fs button").first
        toggle.click()
        req,source=held()
        expect(p.locator(".wb-mini-wait")).to_be_visible()
        toggle.click()
        expect(p.locator(".wb-mini-wait")).to_have_count(0)
        req.fulfill(path=source)
        p.wait_for_timeout(620)
        expect(p.locator(".mini-chat-pill,.mini-chat")).to_have_count(0)
        assert not p.evaluate("localStorage.getItem('chatcoder.miniChat')")
        toggle.click()
        dock=p.locator(".mini-chat-pill")
        box=p.locator(".mini-chat-input")
        expect(dock).to_be_visible()
        dock.press("Enter")
        expect(box).to_be_focused()
        box.fill("仅小窗内测试")
        p.keyboard.press("Escape")
        expect(dock).to_be_focused()
        dock.press("Space")
        expect(box).to_have_value("仅小窗内测试")
        print("mini",legacy,source.name,"OK",flush=True)
        return dict(entry=source.name,legacy=legacy,lateWindows=0,draftKept=True)

if __name__=="__main__":
    rows=[project(False),project(True),mini(False),mini(True)]
    (Path(sys.argv[2])/"lazy-workspace.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
