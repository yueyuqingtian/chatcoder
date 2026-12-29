"""关于页真实交互、模拟桌面 IPC：不联网、不触发真实下载、更新、安装或剪贴板。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).with_name("about.browser.py")))
augment = r"""()=>{
  const api=window.chatcoderAPI, post=window.qaCalls;
  api.getUpdateState=()=>new Promise(resolve=>window.replyState=()=>resolve({state:'none'}));
  api.getUpdateSettings=()=>new Promise(resolve=>window.replyAuto=()=>resolve({autoDownload:true}));
  const channels=api.getUpdateChannels();
  api.getUpdateChannels=()=>new Promise(resolve=>window.replyChannel=()=>resolve(channels));
  api.getReleaseNotes=()=>new Promise(resolve=>window.replyHistory=()=>resolve({
      ok:true,source:'local',releases:[{version:'1.2.0',notes:'### 修复\n- 旧快照'}]
  }));
  window.freshChannel=()=>channels.then(c=>window.qaChannels({...c,mode:'github',effective:'github'}));
  api.checkForUpdates=()=>{post.push('check');return new Promise(resolve=>window.replyCheck=()=>resolve({state:'none'}))};
  window.refuseCheck=()=>{api.checkForUpdates=()=>{post.push('reject');return Promise.reject(new Error('离线样例'))}};
  window.qaNotes="### 新增\n- **目录** 支持 \x60Alt+K\x60。\n### 修复\n- [合成说明](https://example.invalid/notes)";
  window.available=()=>window.qaStatus({state:'available',version:'1.4.0',notes:window.qaNotes});
  window.offline=()=>window.qaStatus({state:'none'});
}"""


def test(browser, dist, out, desktop, classic, before, native=False):
    errors, other, writes = [], [], []
    page = browser.new_page(viewport={"width": 1320, "height": 790}, service_workers="block")
    page.set_default_timeout(9000)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:125]))

    def serve(r):
        u = urlsplit(r.request.url)
        if r.request.method not in ("GET", "OPTIONS"):
            writes.append([r.request.method, u.path])
            return r.abort()
        local = u.hostname == "local.ui"
        if u.path.startswith("/api/") and (local or (desktop and u.hostname == "127.0.0.1" and u.port == 19991)):
            return r.fulfill(json=fixture["api"](u.path, False), headers={"access-control-allow-origin": "http://local.ui"})
        if not local:
            other.append(u.hostname)
            return r.abort()
        path = (dist / unquote(u.path.lstrip("/"))).resolve()
        if path.is_file() and path.is_relative_to(dist):
            return r.fulfill(path=path)
        return r.abort()

    page.route(re.compile(r"^https?://"), serve)
    if desktop:
        page.add_init_script("(" + fixture["MOCK"] + ")();(" + augment + ")()")
    page.goto("http://local.ui/index.html" + ("?legacy=1" if classic else ""), timeout=90000)
    if classic:
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        page.locator(".settings-sidebar .sb-list button.sb-nav-item").filter(has_text="关于").first.click()
    else:
        if native:
            page.locator(".wb-shell[data-native-shell=vue]").wait_for()
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        else:
            page.get_by_role("button", name="连接模型", exact=True).click()
        page.locator('.wb-settings button[data-page="about"]').click()
    root = page.locator(".about-stack" if classic else ".wb-about")
    root.locator("svg").first.wait_for()
    result = dict(desktop=desktop, classic=classic, errors=errors, external=other, writes=writes)
    if not desktop:
        result["webControls"] = root.locator('button,input,[role=switch]').count()
        assert bool(result["webControls"]) == (classic and before), result
        assert not errors and not other and not writes
        page.close()
        return result

    def button(title):
        return root.get_by_role("button", name=title, exact=True)

    page.wait_for_function("() => typeof replyState==='function' && typeof replyChannel==='function'")
    page.evaluate("() => {available();return freshChannel()}")
    download = button("下载更新")
    download.wait_for()
    auto = root.locator('[aria-label="发现新版本时自动下载"]').first
    auto.click()
    page.wait_for_function("() => qaCalls.includes('auto:false')")
    active = root.locator(".wb-lanes button[aria-pressed=true]")
    if not classic:
        expect(active).to_contain_text("github")
    page.evaluate("() => {replyState();replyAuto();replyChannel()}")
    page.wait_for_timeout(230)
    result["staleInitial"] = not download.is_visible()
    if not classic:
        result["staleChannel"] = "github" not in active.inner_text()
        result["staleAuto"] = auto.get_attribute("aria-checked") != "false"
    page.evaluate("offline()")
    button("检查更新").click()
    page.wait_for_function("() => typeof replyCheck==='function'")
    page.evaluate("available()")
    download.wait_for()
    page.evaluate("replyCheck()")
    page.wait_for_timeout(250)
    result["staleCheck"] = not download.is_visible()
    page.evaluate("() => {offline();refuseCheck()}")
    button("检查更新").click()
    page.wait_for_function("() => qaCalls.includes('reject')")
    page.wait_for_timeout(230)
    result["stuckCheck"] = not button("检查更新").is_enabled() if button("检查更新").count() else not button("重试").is_visible()
    if not classic:
        page.evaluate("available()")
        root.locator(".rn-group strong").filter(has_text="目录").wait_for()
        expect(root.locator(".rn-group code").first).to_have_text("Alt+K")
        expect(root.locator(".rn-group a").first).to_have_attribute("href", "https://example.invalid/notes")
        if not before:
            expect(root.locator('[data-notes-renderer="vue"]')).to_have_count(1)
            expect(root.locator('[data-notes-renderer="compat"]')).to_have_count(1)
        note = root.locator(".rn-group code").first
        note.evaluate("e => window.firstCode=e")
        page.evaluate("""() => {for(let i=0;i<35;i++)qaStatus({state:'downloading',phase:'downloading',percent:i,
            total:1048576,transferred:i*10000,bytesPerSecond:131072,version:'1.4.0',notes:qaNotes})}""")
        progress = root.get_by_role("progressbar")
        expect(progress).to_have_attribute("aria-valuenow", "34")
        expect(root.locator(".upd-prog-sub")).to_contain_text("128 KB/s")
        result["retainedNotes"] = note.evaluate("e => e===window.firstCode")
        result["widths"] = []
        for w in (320, 390, 640, 1390):
            page.set_viewport_size(dict(width=w, height=660))
            page.wait_for_timeout(210)
            diff = root.evaluate("e => e.scrollWidth-e.clientWidth")
            result["widths"].append([w, diff])
            if w == 320:
                root.screenshot(path=str(out / "narrow.png"))
            if not before:
                assert diff <= 1, result
        if not before:
            assert result["retainedNotes"]
            if native:
                # 更新说明来自外部，保留标签文字；相对路径、图片、带凭据链接不能变成可点击的授权入口或自动联网。
                page.evaluate("""() => qaStatus({state:'available',version:'1.4.1',
                  notes:'[本地文件](./guide.md) · ![预览](https://example.invalid/cover.png) · [带身份](https://name@example.invalid/info)'})""")
                body=root.locator("[data-state=available] .wb-update-notes")
                expect(body).to_contain_text("本地文件")
                expect(body).to_contain_text("预览")
                expect(body).to_contain_text("带身份")
                assert not body.locator("img, a, iframe, button, script").count()
                result["inertMetadata"]=True
    result["calls"] = page.evaluate("qaCalls")
    print(result, flush=True)
    assert result["calls"] == ["auto:false", "check", "reject"]
    for key in ("staleInitial", "staleAuto", "staleChannel", "staleCheck", "stuckCheck"):
        if key in result:
            assert result[key] is before, (key, result)
    assert not errors and not other and not writes
    page.close()
    return result


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    p.add_argument("--native",action="store_true")
    opts = p.parse_args()
    dist = opts.dist.resolve(strict=True)
    assert not (dist / "performance.html").exists()
    opts.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        modes=(False,) if opts.native else (False,True)
        trials = [test(browser,dist,opts.out,d,c,opts.before,opts.native) for d in (False,True) for c in modes]
        browser.close()
    evidence = dict(index=sha256((dist / "index.html").read_bytes()).hexdigest(), before=opts.before, trials=trials)
    print(evidence)
    (opts.out / "result.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf8")
