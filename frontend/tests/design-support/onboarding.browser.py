"""plan-20261216-qa-onboarding：首个任务的前置条件、收起恢复和键盘位置。
从真实 index.html 启动。所有请求经拦截，阻止外部网络和写入，不使用本机账号。
"""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
fixture = runpy.run_path(str(ROOT / "design/first-task.browser.py"))
api = runpy.run_path(str(ROOT / "workbench.browser.py"))["api"]
model = fixture["model"]
provider = fixture["provider"]
OPEN = ".wb-home .wb-steps [aria-current=step]"
FIELD = ".wb-home .es-composer textarea"
CHECK = """element => {
  const r = element.getBoundingClientRect(), hit = document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);
  const buttons = Array.from(element.closest(".wb-home").querySelectorAll(
      ".wb-steps button,.wb-actions button,.wb-caption button,.print-step-copy"));
  return {focus: document.activeElement === element, hit: !!hit && element.contains(hit),
    step: Number(element.closest(".wb-steps") ?
      Array.from(element.parentNode.querySelectorAll("button")).indexOf(element) + 1 : 0),
    expanded: element.getAttribute("aria-expanded"), box:[r.x, r.y, r.width, r.height].map(Math.round),
    overflow: document.documentElement.scrollWidth-innerWidth,
    clips: buttons.filter(b=>b.scrollWidth>b.clientWidth+2 || b.scrollHeight>b.clientHeight+3)
      .map(b=>b.innerText.slice(0,24)),
    label:element.getAttribute("aria-label")||element.innerText.slice(0,24),
    prompt:document.querySelector(".wb-home .es-composer textarea").value.length};
}"""


def exercise(browser, dist, out, name, models, project, step, width, lang="zh", forced=False):
    dark = width == 960 or lang == "en"
    page = browser.new_page(viewport={"width":width, "height":660 if width < 1000 else 900},
                            color_scheme="dark" if dark else "light", service_workers="block",
                            reduced_motion="reduce" if forced or dark else "no-preference")
    if forced:
        page.emulate_media(forced_colors="active")
    page.set_default_timeout(7500)
    errors, attempts, checks, problems = [], [], {}, []
    def intercept(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            errors.append("非本地请求")
            return req.abort()
        if req.request.method != "GET":
            attempts.append([req.request.method, url.path])
            return req.fulfill(status=422, json={"detail":"验收环境拒绝写入"})
        if url.path.startswith("/api/"):
            if url.path == "/api/models":
                return req.fulfill(json=models)
            if url.path == "/api/providers":
                return req.fulfill(json=[dict(provider,is_active=name!="supplier")] if models else [])
            if url.path == "/api/projects" and name == "archived":
                return req.fulfill(json=[dict(api(url.path, True)[0], archived=True)])
            return req.fulfill(json=api(url.path, project))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    def snapshot(tag, loc, focused=False):
        page.wait_for_timeout(300)
        d = checks[tag] = loc.evaluate(CHECK)
        if (focused and not d["focus"]) or not d["hit"] or d["overflow"] or d["clips"]:
            problems.append(tag + "：可见性、控件宽度或焦点")
        page.screenshot(path=str(out / (name+"-"+tag+".png")))
        return d

    page.route(re.compile(r"^https?://"),intercept)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _: None)
    page.on("pageerror",lambda e: errors.append(str(e)[:180]))
    if lang=="en" or forced:
        prefs = json.dumps({"globalFontSize":18,"language":lang})
        page.add_init_script("localStorage.setItem('chatcoder.ui-prefs', "+json.dumps(prefs)+");")
    page.goto("https://local.ui/index.html",wait_until="load",timeout=90000)
    field = page.locator(FIELD).first
    field.wait_for(timeout=30000)
    page.wait_for_function("() => document.fonts.status==='loaded'")
    current = page.locator(OPEN)
    stage = snapshot("initial",current)
    if stage["step"] != step:
        problems.append(f"引导第 {stage['step']} 步，应为第 {step} 步")
    draft = "不直接执行，只解释这个项目如何运行。"
    field.fill(draft)
    page.wait_for_function("""v=>JSON.parse(localStorage.getItem("chatcoder.composer-drafts")
        ||"{}").home?.text===v""", arg=draft)
    if step < 3:
        field.press("Enter")
        page.wait_for_timeout(370)
        if attempts or field.input_value()!=draft:
            problems.append("无可用配置仍尝试提交或草稿丢失")
        notice = page.locator(".toast-text").all_text_contents()
        expected = "模型管理" if step == 1 else "工作区"
        if not attempts and not any(expected in text for text in notice):
            problems.append("未向用户说明如何修复配置")
        checks["notice"] = bool(notice)
        # 切换配置前必须可以继续修改草稿，不能由检查本身触发导航。
        page.screenshot(path=str(out / (name+"-blocked.png")))
    if name in ("supplier","guide","english","contrast"):
        toggle = page.locator(".wb-home .wb-caption button")
        toggle.focus()
        page.keyboard.press("Enter")
        actions = page.locator(".wb-home .wb-actions")
        actions.wait_for()
        reopen = actions.locator("button[aria-expanded=false]")
        if not reopen.count():
            problems.append("收起后不能找回引导")
            checks["focusAfterHide"] = page.evaluate("document.activeElement.tagName")
        else:
            snapshot("closed",reopen,True)
            page.reload(timeout=90000)
            reopen.wait_for(timeout=30000)
            assert field.input_value()==draft
            reopen.focus()
            page.keyboard.press("Space")
            toggle.wait_for()
            info = snapshot("open",toggle,True)
            if info["expanded"]!="true" or not info["prompt"]:
                problems.append("恢复引导后状态或草稿不符")
            page.keyboard.press("Tab")
            page.wait_for_function("() => !!document.activeElement.closest('.wb-steps')")
            task = page.locator(".wb-steps button").last
            task.focus()
            page.keyboard.press("Enter")
            page.wait_for_function("() => document.activeElement.matches('.es-composer textarea')")
            assert field.input_value()==draft
            page.reload(timeout=90000)
            current.wait_for(timeout=30000)
            if current.evaluate(CHECK)["step"]!=step:
                problems.append("刷新后当前步骤改变")
    result = dict(width=width,lang=lang,checks=checks,attempts=attempts,errors=errors,issues=problems)
    page.close()
    return result


def run(args):
    dist, out = args.dist.resolve(), args.out.resolve()
    assert (dist/"index.html").is_file()
    assert not (dist/"performance.html").exists(), "这里需要普通包"
    out.mkdir(parents=True,exist_ok=True)
    results = {}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for entry in [
            ("supplier",[dict(model,provider_active=False)],True,1,640),
            ("trae",[dict(model,api_format="trae",trae_available=False)],True,1,960),
            ("off",[dict(model,is_active=False)],True,1,718),
            ("none",[],True,1,1440),
            ("archived",[model],False,2,640),
            ("guide",[model],True,3,1440),
            ("english",[model],True,3,640,"en"),
            ("contrast",[],False,1,718,"zh",True),
        ]:
            row = results[entry[0]] = exercise(browser,dist,out,*entry)
            print(entry[0],row["issues"],row["attempts"],row["errors"],flush=True)
        browser.close()
    report = dict(index=sha256((dist/"index.html").read_bytes()).hexdigest(),
                  baseline=args.baseline,results=results)
    (out/"onboarding.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    assert all(not r["errors"] for r in results.values())
    if not args.baseline:
        assert all(not r["issues"] and not r["attempts"] for r in results.values())


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    run(parser.parse_args())
