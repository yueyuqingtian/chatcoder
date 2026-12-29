"""离线桌面 Web 用例。仅使用隔离的 Playwright 页面；绝不连接用户后端。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import faulthandler

from playwright.sync_api import sync_playwright


def api(path, project):
    if path == "/api/projects":
        return ([{"id": 1, "name": "青屿工作区", "path": "D:/sample/site", "archived": False}]
                if project else [])
    if path == "/api/plugins/installed":
        return [{"name": "sample-plugin", "displayName": "插件目录演示", "enabled": True, "installed": True}]
    if path == "/api/sessions":
        return []
    if path.startswith("/api/collaboration/agents/"):
        return {"models": [], "enabled": False, "available": False}
    if path == "/api/settings/ai-rules":
        return {"sources": [], "global_rules": "", "workdir_rules": ""}
    if path == "/api/symbol-index/workspaces":
        return {"workspaces": []}
    if path == "/api/workflows/pool":
        return {"global": {"in_use": 0, "limit": 2}, "queued": 0, "sessions": []}
    if path == "/api/settings":
        return {}
    if path == "/api/market/browse":
        return {"items": [], "page": 1, "lastPage": 1, "total": 0, "categories": []}
    if path.endswith("/market/search"):
        return {"items": [], "total": 0}
    if path.startswith("/api/usage"):
        return {"items": [], "daily": [], "daily_all": [], "by_model": [], "daily_by_model": [], "providers": [],
                "total": {"prompt": 0, "completion": 0, "reasoning": 0, "cached": 0, "total": 0, "calls": 0}}
    if path.endswith("/status"):
        return {"ok": True, "enabled": False}
    if path.startswith("/api/diagnostics/"):
        return {}
    return []


def run(dist: Path, out: Path):
    faulthandler.dump_traceback_later(120, exit=True)
    assert (dist / "index.html").is_file(), dist
    out.mkdir(exist_ok=True, parents=True)
    errors, calls, checks, menus = [], set(), [], set()
    rich_requests = []
    project = False

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            return req.abort()
        if url.path.startswith("/api/"):
            calls.add(url.path)
            if url.path in ("/api/mcp-servers", "/api/skills") and url.query == "summary=true":
                menus.add(url.path)
                label = "技能目录演示" if url.path.endswith("skills") else "连接器目录演示"
                return req.fulfill(json=[{"id": 80, "name": "sample-item", "is_active": True,
                                         "display_name": label, "description": "仅供测试", "meta": None}])
            return req.fulfill(json=api(url.path, project))
        if "/assets/RichMarkdown-" in url.path:
            rich_requests.append(url.path)
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)  # 模拟已连接空闲通道，不建立外部连接
        page.on("pageerror", lambda e: errors.append(str(e)[:300]))
        page.on("console", lambda m: errors.append(m.text[:240]) if m.type == "error" and "WebSocket" not in m.text else None)
        page.set_default_timeout(5000)
        page.goto("http://local.ui/index.html", wait_until="load", timeout=90000)
        page.wait_for_timeout(1200)
        print("首次打开", page.locator("body").inner_text()[:200], errors[:3], flush=True)
        page.screenshot(path=str(out / "home.png"))
        page.locator(".wb-shell").wait_for()
        initial_rich = list(rich_requests)

        def inspect(tag):
            page.wait_for_timeout(320)
            row = page.evaluate("""name=>{
              const box=s=>{const el=document.querySelector(s); if(!el)return null;
                let {width,x,height,y}=el.getBoundingClientRect();
                return [x,y,width,height].map(Math.round)};
              return {name, viewport:innerWidth,
                overflow:document.documentElement.scrollWidth-innerWidth,
                left:box('.app-pane-left'), center:box('.app-center'), main:box('.app-main'),
                right:box('.app-pane-right'), composer:box('.es-composer .composer'),
                visibleAlerts:[...document.querySelectorAll('[role="alert"]')].map(x=>x.innerText.slice(0,100))}
            }""", tag)
            checks.append(row)
            print(row, flush=True)

        for w, h in ((640, 660), (960, 720), (1440, 900), (3840, 1400)):
            page.set_viewport_size({"width": w, "height": h})
            inspect("home")
            if w == 640:
                page.screenshot(path=str(out / "compact.png"))
                page.keyboard.press("Control+b")
                page.locator(".wb-drawer").wait_for()
                page.keyboard.press("Escape")
                page.locator(".wb-drawer").wait_for(state="detached")
        page.set_viewport_size({"width": 1366, "height": 840})
        assert menus == {"/api/skills", "/api/mcp-servers"}, menus
        primary = page.locator(".wb-primary")
        primary.wait_for()
        assert primary.locator("button[data-nav]").count() == 4
        primary.locator('[data-nav="chat"]').focus()
        page.keyboard.press("ArrowUp")
        assert page.evaluate("document.activeElement.dataset.nav") == "skills"
        page.keyboard.press("Enter")
        page.locator(".market-panel").wait_for()
        primary.locator('[data-nav="skills"][aria-current="page"]').wait_for()
        inspect("market")
        primary.locator('[data-nav="scheduled"]').click()
        page.locator(".automation-grid").first.wait_for()
        primary.locator('[data-nav="scheduled"][aria-current="page"]').wait_for()
        inspect("automation")
        primary.locator('[data-nav="search"]').click()
        page.locator(".cmd-center-input").wait_for()
        page.keyboard.press("Escape")
        primary.locator('[data-nav="chat"]').click()
        page.locator(".wb-home").wait_for()
        assert primary.locator("[aria-current]").count() == 0
        composer = page.locator(".es-composer textarea").first
        composer.fill("/sample")
        page.get_by_text("技能目录演示", exact=True).first.wait_for()
        page.get_by_text("连接器目录演示", exact=True).first.wait_for()
        page.get_by_text("插件目录演示", exact=True).first.wait_for()
        composer.fill("")
        composer.press("Escape")
        page.get_by_role("button", name="连接模型", exact=True).click()
        page.wait_for_timeout(650)
        page.screenshot(path=str(out / "models.png"))
        nav = page.locator(".wb-settings")
        nav.wait_for()
        assert nav.locator("button[data-page]").count() == 21
        field = page.get_by_role("textbox", name="查找设置")
        field.fill("模型")
        assert nav.locator('[data-page="models"]').count() == 1
        field.fill("worktrees")
        assert nav.locator("button[data-page]").count() == 1
        field.press("Enter")
        nav.locator('[data-page="worktrees"][aria-current="page"]').wait_for()
        field.fill("no_such_setting")
        nav.get_by_role("status").wait_for()
        field.press("Escape")
        field.press("ArrowDown")
        assert page.evaluate("document.activeElement.dataset.page") == "general"
        page.keyboard.press("End")
        assert page.evaluate("document.activeElement.dataset.page") == nav.locator("button[data-page]").last.get_attribute("data-page")
        page.keyboard.press("Home")
        page.keyboard.press("Enter")
        nav.locator('[data-page="general"][aria-current="page"]').wait_for()
        page.get_by_role("button", name="检查显示", exact=True).click()
        page.get_by_text(re.compile("1366 × 840")).wait_for()
        page.set_viewport_size({"width":640,"height":660})
        page.locator('.wb-shell[data-size="sm"] .app-pane-left.collapsed').wait_for(state="attached")
        page.keyboard.press("Control+b")
        page.locator(".wb-drawer").wait_for()
        field.fill("models")
        field.press("Enter")
        page.locator(".wb-drawer").wait_for(state="detached")
        page.set_viewport_size({"width":1366,"height":840})
        page.locator('.wb-shell[data-size="lg"] .app-pane-left:not(.collapsed)').wait_for()
        print("原生 Vue 设置目录：检索、键盘、21 项、卡片、窄窗切换通过", flush=True)
        for tab in ("models general appearance extensions subagents workflows collaboration rules policy "
                    "scheduled hooks memory usage diagnostics about index archive worktrees pets desktop playground").split():
            nav.locator(f'[data-page="{tab}"]').click()
            nav.locator(f'[data-page="{tab}"][aria-current="page"]').wait_for()
            inspect(tab)
        # 只在已加载的隔离页面接入合成元数据源。保留未安装插槽和未来版本设置。
        page.evaluate("""() => {
          localStorage.setItem('chatcoder.plugin-overrides', JSON.stringify({
            composer:'sample.unavailable', future:{untouched:true}
          }));
          window.scanCount = 0;
          window.chatcoderAPI = { listUserPluginMetadata: async () => {
            window.scanCount++;
            return [{id:'sample.unavailable', name:'<本地示例>', slot:'composer',
                     description:'仅作展示', code:'不应出现在页面的标记'}, null, {slot:'composer'}];
          }};
        }""")
        nav.locator('[data-page="extensions"]').click()
        section = page.get_by_role("region", name="界面插件")
        page.wait_for_timeout(500)
        print("扩展管理", page.locator(".app-main").inner_text()[:140], errors[:2], flush=True)
        section.wait_for()
        assert page.evaluate("window.scanCount") == 0
        section.get_by_role("button", name="查看本地清单").click()
        section.get_by_text("<本地示例>", exact=True).wait_for()
        assert "不应出现在页面的标记" not in section.inner_text()
        assert section.locator("li").count() == 1
        assert page.evaluate("window.scanCount") == 1
        assert "sample.unavailable" in section.inner_text()
        section.get_by_role("button", name="经典首页").click()
        section.locator('button[aria-pressed="true"]').get_by_text("经典首页", exact=True).wait_for()
        page.screenshot(path=str(out / "extensions.png"))
        override = lambda: page.evaluate("JSON.parse(localStorage.getItem('chatcoder.plugin-overrides'))")
        saved = {"composer": "sample.unavailable", "future": {"untouched": True}}
        assert override() == {**saved, "empty-state": "reviewed.classic-start"}
        page.evaluate("delete window.chatcoderAPI")
        nav.locator(".sb-back-item").click()
        page.locator('.wb-shell [data-region=main] .workspace-empty .es-home').wait_for()
        assert not page.get_by_role("button", name="连接模型", exact=True).count()
        page.reload()
        page.locator('.wb-shell [data-region=main] .workspace-empty .es-home').wait_for(timeout=25000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").click()
        nav.wait_for()
        nav.locator('[data-page="extensions"]').click()
        section.get_by_role("button", name="查看本地清单").click()
        section.get_by_text("请在已更新的桌面客户端查看本地清单。").wait_for()
        section.get_by_role("button", name="引导首页").click()
        page.get_by_text("已选择「引导首页」。").wait_for()
        assert override() == saved
        print("界面插件：清单无代码、独立偏好、多次重载和回退均正常", flush=True)
        nav.locator(".sb-back-item").click()
        nav.wait_for(state="detached")
        page.locator(".app-pane-left > .sidebar").wait_for()
        page.wait_for_timeout(500)
        page.get_by_role("button", name="添加项目", exact=True).click()
        page.wait_for_timeout(280)
        page.screenshot(path=str(out / "project.png"))
        page.keyboard.press("Escape")
        page.get_by_role("button", name="收起引导", exact=True).click()
        page.reload()
        page.locator(".wb-actions").wait_for()
        page.get_by_role("button", name="搜索命令", exact=False).click()
        page.wait_for_timeout(280)
        page.screenshot(path=str(out / "commands.png"))
        page.keyboard.press("Escape")
        page.emulate_media(color_scheme="dark", reduced_motion="reduce")
        page.reload()
        page.locator('html[data-theme="dark"] .wb-home').wait_for(timeout=30000)
        page.locator(".wb-actions").wait_for()
        inspect("dark")
        page.screenshot(path=str(out / "dark.png"))
        project = True
        page.goto("http://local.ui/index.html?legacy=1", timeout=90000)
        page.locator(".app-shell").wait_for()
        assert page.locator(".wb-shell").count() == 0
        inspect("legacy")
        browser.close()
    report = {"initialRich": initial_rich, "errors": errors, "checks": checks, "requests": sorted(calls), "summary": sorted(menus)}
    (out / "browser.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print("异常", len(errors), errors[:5])
    assert all(not r["overflow"] and not r["visibleAlerts"] and r["main"] for r in checks)
    assert not errors


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    args = p.parse_args()
    run(args.dist.resolve(), args.out.resolve())
