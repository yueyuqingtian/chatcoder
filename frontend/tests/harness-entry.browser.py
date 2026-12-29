"""plan-20261217-kernel：离线 Chromium 检验真实窗口命令、清单检查及撤权。不是 Electron 验收。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import os
import re
import runpy
from playwright.sync_api import expect, sync_playwright

if not __debug__:
    raise SystemExit("不得关闭断言")
here = Path(__file__).resolve().parent
bind = runpy.run_path(str(here / "design/native-pages.browser.py"))["bind"]
api = runpy.run_path(str(here / "workbench.browser.py"))["api"]
origin = "https://harness.test/"
manifest = {
    "name": "@local/demo", "version": "0.1.0", "scripts": {"postinstall": "DO_NOT_RUN"},
    "exports": {"./client": "./local.js"}, "engines": {"dsh": ">=0.3.0-rc.3"},
    "dsh": {
        "bundle": {"patch": ["./base.yml", "./local.yml"]},
        "profile": {"bundles": ["a", "@example/b"]},
        "client": {"platform": "web", "inject": ["@deepseek-ai/dsh-client-ui-commands",
            "@deepseek-ai/dsh-client-resources", "@deepseek-ai/dsh-client-ui-settings"], "external": ["react"]},
    },
}


def scenario(page, a, result):
    def route(r):
        u = urlsplit(r.request.url)
        if u.netloc == "harness.test" and r.request.method == "GET":
            if u.path.startswith("/api/"):
                if u.path.endswith("/files/search"):
                    result["searches"].append(unquote(u.query))
                return r.fulfill(json=api(u.path, True))
            file = (a.dist / unquote(u.path[1:])).resolve()
            if file.is_relative_to(a.dist) and file.is_file():
                return r.fulfill(path=file)
        result["blocked"].append([r.request.method, u.path])
        r.abort()

    page.route(re.compile("^https?://"), route)
    page.route_web_socket(re.compile("^wss?://"), lambda _: None)
    page.on("pageerror", lambda error: result["errors"].append(str(error)[:150]))
    page.add_init_script("""window.prefills=0;addEventListener('chatcoder:composer-prefill',()=>prefills++);""")
    page.set_default_timeout(9000)
    page.goto(origin + "index.html", timeout=45000)
    page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    page.locator("button[data-page=extensions]").click()
    button = page.get_by_role("button", name="检查 Harness 清单", exact=True)
    modal = page.locator(".inspection")
    switch = modal.get_by_role("switch")
    field = page.locator(".cmd-center-input[role=combobox]")
    options = page.locator(".cmd-center-list [role=option]")
    result_view = modal.locator("article[aria-label=清单检查结果]")
    slot = modal.locator("input[type=file]")
    enable = modal.get_by_role("button", name="启用快捷命令")
    revoke = modal.get_by_role("button", name="撤回快捷命令")
    clear = modal.get_by_role("button", name="清除结果")

    def choose(data):
        with page.expect_file_chooser() as pending:
            modal.get_by_role("button", name="选择清单").click()
        pending.value.set_files(dict(name="package.json", mimeType="application/json", buffer=data))

    def close_modal():
        page.keyboard.press("Escape")
        expect(modal).not_to_be_visible()

    def command(active, trigger=False):
        page.keyboard.press("Control+k")
        expect(field).to_be_focused()
        searches = len(result["searches"])
        field.fill("/harness")
        expect(options).to_have_count(2 if active else 1)
        expect(options.first).to_have_attribute("aria-selected", "true")
        expect(options.last).to_contain_text("填入草稿")
        if active:
            expect(options.first).to_contain_text("检查 Harness 清单")
            # 等过宿主搜索防抖窗口，确保本地命令没有被当作项目文件查找。
            page.wait_for_timeout(290)
            assert len(result["searches"]) == searches, result["searches"]
        field.press("Enter" if trigger else "Escape")
        expect(field).to_have_count(0)
        if trigger:
            expect(modal).to_be_visible()
            expect(slot).to_have_count(1)
            expect(result_view).to_have_count(0)
        else:
            expect(modal).not_to_be_visible()
        assert page.evaluate("window.prefills") == 0

    button.click()
    expect(enable).to_have_attribute("aria-pressed", "false")
    expect(clear).to_be_disabled()
    choose(json.dumps(manifest).encode())
    expect(result_view).to_contain_text("0.3.0-rc.2")
    expect(result_view).to_contain_text("未满足")
    expect(result_view).to_contain_text("版本声明相容，未执行")
    expect(result_view).to_contain_text("检测到 React 依赖")
    expect(result_view).not_to_contain_text("DO_NOT_RUN")
    for area in ("资源订阅", "设置操作", "客户端命令"):
        expect(result_view).to_contain_text(area)
    assert result_view.locator("ol").all_text_contents() == ["a@example/b", "./base.yml./local.yml"]
    for width in (1360, 640, 390, 320):
        page.set_viewport_size(dict(width=width, height=680))
        page.wait_for_timeout(250)
        geometry = modal.evaluate("""el=>{
          const box=el.getBoundingClientRect(),body=el.querySelector('.n-card-content');
          const rect=body.getBoundingClientRect(),style=getComputedStyle(body);
          return {overflow:Math.max(0,body.scrollWidth-body.clientWidth,el.scrollWidth-el.clientWidth,
              box.right-innerWidth,-box.left),width:box.width,
              vertical:Math.max(0,rect.bottom-box.bottom,box.bottom-innerHeight,-box.top),
              bodyScroll:body.scrollHeight>body.clientHeight,overflowY:style.overflowY};
        }""")
        result["geometry"][width] = geometry
        page.screenshot(path=a.out / f"manifest-{width}.png")
        assert geometry["overflow"] <= 1 and geometry["vertical"] <= 1, geometry
        assert geometry["bodyScroll"] and geometry["overflowY"] in ("auto", "scroll"), geometry
        enable.scroll_into_view_if_needed()
        expect(enable).to_be_in_viewport(ratio=0.95)
        modal.locator(".n-card-content").evaluate("el=>{el.scrollTop=0}")

    clear.click()
    expect(result_view).to_have_count(0)
    expect(clear).to_be_disabled()
    for bad, message in ((b"\xff", "UTF-8"), (b"{", "有效的 JSON"), (b"x" * (512 * 1024 + 1), "512 KiB")):
        choose(bad)
        expect(modal.get_by_role("alert")).to_contain_text(message)
        expect(result_view).to_have_count(0)
    choose(json.dumps({"dsh": {"profile": {"bundles": ["@example/local"]}}}).encode())
    expect(result_view).to_contain_text("本地配置档（未命名）")
    expect(result_view).to_contain_text("@example/local")
    choose(json.dumps({"dsh": {"profile": {}, "client": {"platform": "web"}}}).encode())
    expect(modal.get_by_role("alert")).to_contain_text("缺少有效的包名")
    expect(result_view).to_have_count(0)
    result["profileOnly"] = True
    # 两个目录和 Node 契约测试相同；原始清单只作已核过指纹的字节，不运行包内脚本。
    matrix = result["manifestMatrix"] = []
    for key, lock, suffix in (
        ("CHATCODER_HARNESS_SAMPLES", here.parents[1] / "docs/refactor-handoffs/kernel/harness-sources.json", ""),
        ("CHATCODER_HARNESS_CONTRACTS", here / "harness-sources.json", ".txt"),
    ):
        if not os.getenv(key):
            continue
        root = Path(os.environ[key]).resolve(strict=True)
        pins = json.loads(lock.read_text(encoding="utf8"))
        expected = 12 if not suffix else 8
        initial = len(matrix)
        for rc, path, digest, _ in pins["files"]:
            if not path.endswith("/package.json"):
                continue
            src = (root / f"dsh-{rc}" / (path + suffix)).resolve(strict=True)
            assert src.is_relative_to(root)
            data = src.read_bytes()
            assert sha256(data).hexdigest() == digest
            package = json.loads(data)
            choose(data)
            expect(result_view.locator("header strong")).to_have_text(package["name"])
            expect(result_view.locator("header span")).to_contain_text("0.3.0-rc." + str(rc))
            versions = result_view.locator(".version")
            expect(versions).to_have_count(2)
            for i in (0, 1):
                expect(versions.nth(i)).to_contain_text("0.3.0-rc." + str(i + 2))
                expect(versions.nth(i)).to_contain_text("未执行")
                expect(versions.nth(i)).not_to_contain_text("未满足")
            matrix.append(dict(name=package["name"], version=package["version"], sha256=digest,
                               sourceCommit=pins["commits"][str(rc)], targets=versions.all_text_contents(),
                               capabilities=result_view.locator("dt").all_text_contents()))
        assert len(matrix) - initial == expected
    choose(json.dumps(manifest).encode())
    expect(result_view).to_contain_text("@local/demo")
    result["clearedAndRecovered"] = True
    page.set_viewport_size(dict(width=1360, height=780))
    enable.click()
    expect(revoke).to_have_attribute("aria-pressed", "true")
    close_modal()
    page.locator("button[data-page=general]").click()
    expect(page.locator("[data-active-setting=general]")).to_be_visible()
    command(True, trigger=True)
    expect(revoke).to_be_visible()
    revoke.click()
    expect(enable).to_have_attribute("aria-pressed", "false")
    close_modal()
    command(False)
    button.click()
    enable.click()
    close_modal()
    command(True, trigger=True)
    choose(json.dumps(manifest).encode())
    expect(result_view).to_be_visible()
    switch.click()
    expect(slot).to_have_count(0)
    expect(result_view).to_have_count(0)
    close_modal()
    command(False)
    button.click()
    expect(switch).to_have_attribute("aria-checked", "false")
    switch.click()
    expect(enable).to_have_attribute("aria-pressed", "false")
    expect(result_view).to_have_count(0)
    close_modal()
    expect(page.locator(".wb-settings button[data-page]")).to_have_count(21)
    result["revokedAndRestarted"] = True
    assert not result["blocked"] and not result["errors"], result


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.dist = args.dist.resolve(strict=True)
    assert not args.out.resolve().is_relative_to(args.dist)
    args.out.mkdir(parents=True, exist_ok=False)
    report = dict(build=bind(args.dist), test=sha256(Path(__file__).read_bytes()).hexdigest(),
                  blocked=[], errors=[], searches=[], geometry={}, passed=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport=dict(width=1360, height=780), service_workers="block")
        report["chromium"] = browser.version
        try:
            scenario(page, args, report)
            assert bind(args.dist) == report["build"]
            report["passed"] = True
        except Exception:
            page.screenshot(path=args.out / "failure.png")
            raise
        finally:
            browser.close()
            (args.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
