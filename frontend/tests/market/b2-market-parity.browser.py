"""plan-20261217-kernel：固定旧版 0.10.7 与 Vue 普通构建。禁止访问真实市场或正式用户资料。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

if not __debug__:
    raise SystemExit("不得关闭断言")
here = Path(__file__).resolve().parents[1]
base = runpy.run_path(str(Path(__file__).with_name("market.browser.py")))
bind = runpy.run_path(str(here / "design/native-pages.browser.py"))["bind"]
kinds = [("plugin", "插件"), ("skill", "技能"), ("connector", "连接器"), ("microapp", "微应用")]
words = {"plugin": "已安装", "skill": "自动匹配", "connector": "配置并启用", "microapp": "侧边面板"}
motion = {"plugin": (".mkt-snap", "mkt-snap-in"), "skill": (".mkt-fan", "mkt-fan-open"),
          "connector": (".mkt-plug", "mkt-plug-in")}
groups = ["内置", "本机已安装", "市场精选"]
master = "e24114a6d85060fd9636c0479132807f63c35a0c"


def button(root, text):
    return root.get_by_role("button", name=text, exact=True)


def probe(page, a, legacy, out, report):
    dist = a.old if legacy else a.new
    installed, written, state = set(), [], {"url": "https://example.invalid/catalog"}
    searches, errors, blocked, receipts = [], [], [], []

    def intercept(route):
        request = route.request
        u = urlsplit(request.url)
        if u.hostname != "local.ui":
            blocked.append((request.method, u.hostname, u.path))
            return route.abort()
        if request.method != "GET":
            if legacy or request.method != "POST" or u.path != "/api/market/install":
                blocked.append((request.method, u.path))
                return route.abort()
            payload = request.post_data_json
            name = payload.get("ident")
            assert payload["kind"] == "plugin" and name in ("2", "3"), payload
            written.append(name)
            if name == "2":
                installed.add(name)
            return route.fulfill(json={"ok": True, "kind": "plugin", "name": "plugin-" + name})
        if u.path == "/api/market/browse":
            q = {key: v[0] for key, v in parse_qs(u.query).items()}
            searches.append(q)
            res = base["result"](q)
            res["marketUrl"] = state["url"]
            if q.get("page", "1") == "1" and not q.get("keyword") and len(res["items"]) > 3:
                res["items"] = res["items"][2:4] + res["items"][:2] + res["items"][4:]
            for row in res["items"]:
                if row["kind"] == "plugin" and row["id"].split(":")[1] in installed:
                    row.update(installed=True, enabled=False, localName=row["name"], installKind="installed")
            return route.fulfill(json=res)
        if u.path == "/api/plugins/installed":
            normal = base["base"](u.path, True)
            receipts.append(sorted(installed))
            return route.fulfill(json=normal + [{"name": "plugin-" + i, "installed": True, "enabled": False} for i in sorted(installed)])
        if u.path == "/api/microapps":
            return route.fulfill(json={"apps": [{"appId": "calc", "name": "换算器", "version": "1.0.0", "source": "local"}]})
        if u.path.startswith("/api/"):
            return route.fulfill(json=base["base"](u.path, True))
        file = (dist / unquote(u.path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return route.fulfill(path=file)
        blocked.append((request.method, u.path))
        return route.abort()

    def snap(name):
        page.wait_for_timeout(240)
        page.screenshot(path=out / (name + ".png"))

    def select(index):
        controls.nth(index).click()
        expected = "换算器" if index == 3 else "样本 0000"
        expect(panel.locator(".mkt-card-name").first).to_contain_text(expected)
        key, label = kinds[index]
        expect(hero.locator("h1")).to_contain_text(label + "市场")
        expect(hero.locator(".mkt-wave-word")).to_have_text(words[key])
        assert hero.locator(".mkt-art-svg").count() == int(index != 3)
        assert panel.locator(".market-group-title").all_inner_texts() == (groups if index == 2 else [])
        if index != 3:
            expect(panel.locator(".mkt-card-name").nth(1)).to_have_text("样本 0001")
            expect(hero.locator(".market-hero-total")).to_contain_text("1,200" if index == 0 else "8")
            expect(hero.locator(motion[key][0]).first).to_have_css("animation-name", re.compile(motion[key][1]))
        else:
            expect(panel.locator(".mkt-filters")).to_have_count(0)
        snap(key)
        report[key] = dict(name=label, hero=hero.inner_text(), groups=panel.locator(".market-group-title").all_inner_texts())

    try:
        page.route(re.compile("^https?://"), intercept)
        page.route_web_socket(re.compile("^wss?://"), lambda _: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:180]))
        page.add_init_script("""window.externalTargets=[];window.open=(href,...args)=>{
          window.externalTargets.push([href,...args]);return null;};""")
        page.set_default_timeout(9000)
        page.goto("https://local.ui/index.html")
        page.locator(".sb-nav-item").filter(has_text=re.compile("^(拓展|扩展)$")).first.click()
        panel=page.locator(".market-panel")
        toolbar=panel.locator(".mkt-topbar")
        controls=toolbar.locator('[aria-label="拓展类型"] button')
        card=panel.locator(".mkt-card")
        hero=panel.locator(".market-hero")
        for i in range(4):
            select(i)
        if not legacy:
            assert all(q["kind"] in ("plugin", "skill", "connector") for q in searches)
            assert controls.nth(3).get_attribute("aria-pressed") == "true"
            controls.nth(3).press("Home")
            expect(controls.first).to_be_focused()
            expect(hero.locator("h1")).to_contain_text("插件市场")
            # 已安装置顶即排序，不再伪装成另外一段；精选也不丢掉用户本地项。
            button(panel, "精选").click()
            expect(card.locator(".mkt-card-name").nth(1)).to_have_text("样本 0001")
            button(panel, "全部").click()
        else:
            select(0)
        expect(card).to_have_count(40)
        query=toolbar.get_by_label("搜索市场",exact=True)
        query.fill("项目文档")
        expect(card).to_have_count(1)
        expect(card.first).to_contain_text("匹配：项目文档")
        query.fill("")
        expect(card).to_have_count(40)
        detail=card.nth(2) if legacy else card.nth(2).locator(".mkt-card-name")
        detail.press("Enter")
        dialog=page.locator(".market-detail")
        expect(dialog).to_contain_text("句读、缩进")
        href=page.get_by_role("button",name="在浏览器中查看该市场",exact=True)
        expect(href).to_be_visible()
        if not legacy:
            href.click()
            assert page.evaluate("externalTargets[0][0]")=="https://example.invalid/catalog"
        snap("detail")
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        if not legacy:
            expect(detail).to_be_focused()
            state["url"]="https://account:pass@example.invalid/catalog"
            button(toolbar,"刷新市场内容").click()
            expect(card).to_have_count(40)
            detail.click()
            expect(dialog).to_be_visible()
            expect(href).to_have_count(0)
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
        buttons = ("安装插件", "导入技能")
        geometry={}
        for i, start in enumerate(buttons):
            page.set_viewport_size(dict(width=1360,height=820))
            controls.nth(i).click()
            trigger=button(toolbar,start)
            trigger.click()
            body=page.get_by_role("dialog")
            fields=body.locator("input:visible")
            accept=button(body,"安装" if i==0 else "导入")
            expect(fields).to_have_count(2)
            expect(accept).to_be_disabled()
            fields.first.fill("D:/sample/notes.md" if i else "D:/sample/plugin")
            expect(accept).to_be_enabled()
            fields.last.fill("https://example.invalid/example.git")
            expect(fields.first).to_have_value("")
            fields.first.fill("D:/sample")
            expect(fields.last).to_have_value("")
            if i:
                button(body,"复制到应用目录").click()
            for w in (1360,640,390,320):
                page.set_viewport_size(dict(width=w,height=700))
                accept.scroll_into_view_if_needed()
                box=accept.bounding_box()
                geometry[f"{i}-{w}"]=box
                assert box and box["x"]>=-1 and box["x"]+box["width"]<=w+1,box
                if not legacy:
                    assert accept.evaluate("e=>e.contains(document.elementFromPoint(...[e.getBoundingClientRect().x+e.offsetWidth/2,e.getBoundingClientRect().y+e.offsetHeight/2]))")
                snap(f"form-{i}-{w}")
            button(body,"取消").click()
            expect(body).to_have_count(0)
        report["geometry"]=geometry
        page.set_viewport_size(dict(width=1360,height=850))
        if not legacy:
            controls.first.click()
            expect(card).to_have_count(40)
            failed=panel.get_by_role("button",name="安装 样本 0003",exact=True)
            page.once("dialog",lambda d:d.accept())
            failed.click()
            expect(page.get_by_text("结果未确认",exact=False).first).to_be_visible()
            assert written==["3"] and installed==set()
            expect(failed).to_be_enabled()
            passed=panel.get_by_role("button",name="安装 样本 0002",exact=True)
            page.once("dialog",lambda d:d.dismiss())
            passed.click()
            assert written==["3"]
            page.once("dialog",lambda d:d.accept())
            passed.click()
            expect(page.get_by_text("已安装「样本 0002」。",exact=True).first).to_be_visible()
            expect(panel.locator(".mkt-card.is-installed").filter(has_text="样本 0002")).to_have_count(1)
            assert written==["3","2"] and installed=={"2"} and ["2"] in receipts
        button(toolbar,"已安装").click()
        expect(page.get_by_text("插件目录演示",exact=True).first).to_be_visible()
        snap("installed")
        assert not errors and not blocked,(errors,blocked)
        report.update(passed=True,writes=written,reads=len(searches))
    finally:
        report.update(errors=errors,blocked=blocked)
        if not report.get("passed"):
            snap("failure")
        page.close()


if __name__=="__main__":
    parser=ArgumentParser()
    for key in ["old","old_assets","new","out"]:
        parser.add_argument(key,type=Path)
    args=parser.parse_args()
    args.old=args.old.resolve(strict=True)
    args.new=args.new.resolve(strict=True)
    args.out.mkdir(parents=True,exist_ok=False)
    snapshots=json.loads(args.old_assets.read_text(encoding="utf8"))
    assert {p.relative_to(args.old).as_posix():sha256(p.read_bytes()).hexdigest()
            for p in args.old.rglob("*") if p.is_file()}==snapshots
    result=dict(legacyGit=master,legacyAssets=len(snapshots),current=bind(args.new))
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        result["chromium"]=browser.version
        bad=[]
        try:
            for label,legacy in [("old",True),("vue",False)]:
                folder=args.out/label
                folder.mkdir()
                page=browser.new_page(viewport=dict(width=1360,height=850),locale="zh-CN",service_workers="block")
                result[label]={"passed":False}
                try:
                    probe(page,args,legacy,folder,result[label])
                except Exception as e:
                    result[label]["failure"]=str(e)[:700]
                    bad.append(e)
            assert bind(args.new)==result["current"]
            if bad:
                raise bad[0]
        finally:
            browser.close()
            (args.out/"report.json").write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
