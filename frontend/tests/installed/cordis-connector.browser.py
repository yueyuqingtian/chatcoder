"""普通包双入口，宿主开关不等于工具可用；所有请求在内存处理，绝不启用、执行或刷新 MCP。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

here = Path(__file__).resolve().parent
api = runpy.run_path(str(here.parent / "workbench.browser.py"))["api"]
entry = {"id": 61, "name": "dsh-plugins", "display_name": "第三方插件", "source": "plugin",
         "description": "本地演示，未连接外部服务", "transport": "stdio", "is_active": False}
bridge = """()=>{
  const row = {id:'chapter',name:'reading',dir:'mock/chapter',description:'离线阅读',status:'loaded',
    version:'2.0',error:null};
  const edits=window.testEdits=[];
  window.chatcoderAPI={
    cordisStatus:async()=>[row], cordisSetEnabled:async()=>{edits.push('toggle')},
    cordisInstall:async()=>{edits.push('install')}, cordisReload:async()=>{edits.push('reload')},
    cordisUninstall:async()=>{edits.push('uninstall')},
  };
}"""


def trial(browser, args, legacy):
    dist = args.dist.resolve()
    page = browser.new_page(viewport={"width": 1280, "height": 820}, service_workers="block")
    summary, details, errors, states = [], [], [], []
    rows = []

    def serve(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui" or req.request.method != "GET":
            errors.append("意外请求 " + u.path)
            return req.abort()
        if u.path == "/api/mcp-servers":
            if u.query == "summary=true":
                summary.append(len(rows))
                return req.fulfill(json=rows)
            if u.query == "id=61" and len(rows) == 1 and rows[0]["source"] == "plugin":
                details.append(u.query)
                return req.fulfill(json=[{**rows[0], "tools": [], "command": "disabled.invalid"}])
            errors.append("意外读取 " + u.path)
            return req.abort()
        if u.path.startswith("/api/"):
            return req.fulfill(json=api(u.path, False))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    page.route(re.compile(r"^https?://"), serve)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:160]))
    page.set_default_timeout(12000)
    page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
    if legacy:
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav = page.locator(".app-pane-left").get_by_text(re.compile("^(拓展|扩展|扩展管理)$")).first
    else:
        page.get_by_role("button", name="连接模型", exact=True).click()
        nav = page.locator('.wb-settings [data-page="extensions"]')
    nav.wait_for()
    page.evaluate(bridge)
    nav.click()
    switch = page.get_by_role("switch", name="reading 启用状态", exact=True)
    expect(switch).to_have_attribute("aria-checked", "true")
    root = page.locator(".inst-page")
    note = root.locator(".cc-dsh-connector")
    inspect = note.get_by_role("button", name="查看工具连接器", exact=True)
    again = note.get_by_role("button", name="重新核对", exact=True)
    if args.before:
        expect(note).to_have_count(0)
        page.close()
        return {"legacy": legacy, "missingLink": True}

    expect(note).to_have_attribute("data-state", "missing")
    expect(again).to_be_enabled()
    states.append("missing")
    for dataset, phase in [
        ([entry, {**entry, "id": 62}], "conflict"),
        ([{**entry, "source": "manual"}], "conflict"),
        ([{**entry, "transport": "http"}], "conflict"),
        ([entry, {**entry, "name": "another"}], "conflict"),
        ([entry], "inactive"),
    ]:
        rows = dataset
        expect(again).to_be_enabled()
        start = len(summary)
        with page.expect_response(re.compile(r"/api/mcp-servers\?summary=true$")):
            again.evaluate("e=>{e.click();e.click();e.click()}")
        page.wait_for_function(
            """()=>!document.querySelector('.cc-dsh-connector button:disabled') &&
             !document.querySelector('.cc-dsh-connector').textContent.includes('正在核对')""")
        expect(note).to_have_attribute("data-state", phase)
        assert len(summary) == start + 1 and not details, (summary, details)
        if phase == "conflict":
            expect(inspect).to_have_count(0)
        states.append(phase)
    expect(note).to_contain_text("工具连接器已停用")
    expect(switch).to_have_attribute("aria-checked", "true")
    search = root.get_by_label("搜索已安装项")
    search.fill("reading")
    for width in [320, 390, 640, 1280]:
        page.set_viewport_size({"width": width, "height": 600 if width < 640 else 820})
        inspect.scroll_into_view_if_needed()
        expect(inspect).to_be_enabled()
        assert note.evaluate("e=>e.scrollWidth<=e.clientWidth+1"), (legacy, width)
        if width in (320, 1280):
            page.screenshot(path=str(args.out / (("legacy" if legacy else "vue") + "-" + str(width) + ".png")))
    inspect.focus()
    inspect.press("Enter")
    detail = page.get_by_role("dialog").last
    expect(detail).to_contain_text("dsh-plugins")
    expect(detail).to_contain_text("已停用")
    expect(detail).to_contain_text("disabled.invalid")
    assert details == ["id=61"]
    # 单击启用只显示确认，不触发实际注册或外部握手。
    detail.get_by_role("button", name="启用", exact=True).click()
    cancel = page.get_by_role("button", name="取消", exact=True).last
    expect(cancel).to_be_visible()
    cancel.click()
    page.keyboard.press("Escape")
    expect(page.get_by_text("disabled.invalid", exact=True)).to_have_count(0)
    expect(search).to_have_value("reading")
    expect(inspect).to_be_enabled()
    expect(switch).to_have_attribute("aria-checked", "true")
    search.fill("")
    rows = [{**entry, "is_active": True}]
    root.get_by_role("button", name="添加", exact=True).click()
    page.get_by_text("刷新列表", exact=True).last.click()
    expect(note).to_have_attribute("data-state", "active")
    expect(note).to_contain_text("实际工具列表")
    states.append("active")
    assert not errors and not page.evaluate("window.testEdits.length"), errors
    page.close()
    return {"legacy": legacy, "states": states, "summary": summary, "details": details,
            "writes": 0, "refreshTools": 0, "widths": [320, 390, 640, 1280]}


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    args = p.parse_args()
    assert not (args.dist / "performance.html").exists()
    args.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        results = [trial(browser, args, old) for old in (False, True)]
        browser.close()
    result = {"index": sha256((args.dist / "index.html").read_bytes()).hexdigest(), "results": results}
    (args.out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf8")
    print(result)
