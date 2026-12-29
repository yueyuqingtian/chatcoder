"""从首页进入模型设置再返回，独立检查窄窗与收栏状态。所有请求仅在浏览器内处理。"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright

TESTS=Path(__file__).resolve().parents[1]
first=runpy.run_path(str(TESTS/"design/first-task.browser.py"))
api=runpy.run_path(str(TESTS/"workbench.browser.py"))["api"]
MEASURE="""e=>{
  const r=e.getBoundingClientRect();
  return {label:e.getAttribute('aria-label'),disabled:e.disabled,focus:e===document.activeElement,
      hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
      overflow:document.documentElement.scrollWidth-innerWidth,
      appDrag:getComputedStyle(e).getPropertyValue('-webkit-app-region'),
      box:[r.left,r.top,r.width,r.height].map(Math.round)};
}"""


def exercise(b,dist,out,w,h,lang,base):
    page=b.new_page(viewport={"width":w,"height":h},service_workers="block",
                    color_scheme="dark" if lang=="en" else "light")
    cfg=json.dumps({"language":lang,"globalFontSize":18})
    page.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(cfg)+");")
    page.add_init_script("""window.qaOldHome=0;new MutationObserver(rows=>{
      for (const row of rows) for (const node of row.addedNodes) {
        if (node.nodeType===1 && (node.matches(".workspace-empty:not(.wb-home)") ||
          node.querySelector(".workspace-empty:not(.wb-home)"))) window.qaOldHome++;
      }
    }).observe(document,{subtree:true,childList:true});""")
    errors,writes=[],[]
    reads={"/api/usage/stats":0,"/api/permission-profiles":0}
    ready=False
    def route(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui":
            errors.append("外部请求")
            return req.abort()
        if req.request.method!="GET":
            writes.append([req.request.method,u.path])
            return req.abort()
        if u.path in reads:
            reads[u.path]+=1
        if u.path.startswith("/api/"):
            if u.path=="/api/models":
                return req.fulfill(json=[first["model"]] if ready else [])
            if u.path=="/api/providers":
                return req.fulfill(json=[first["provider"]] if ready else [])
            return req.fulfill(json=api(u.path,w!=640))
        f=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not f.is_relative_to(dist) or not f.is_file():
            return req.abort()
        return req.fulfill(path=f)
    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:160]))
    page.set_default_timeout(7500)
    page.goto("https://local.ui/index.html",timeout=90000)
    editor=page.locator(".wb-home .es-composer textarea").first
    editor.wait_for(timeout=30000)
    if w==960:
        page.keyboard.press("Control+b")
        page.locator(".app-pane-left[inert]").wait_for(state="attached")
    action=page.locator(".wb-steps button[aria-current=step]")
    action.wait_for()
    prefix="已编辑但未发送的任务。"
    editor.fill(prefix)
    action.focus()
    page.keyboard.press("Enter")
    page.locator(".wb-models").wait_for()
    page.wait_for_timeout(350)
    root=page.locator(".nav-cluster")
    back=root.locator(".sb-nav-arrow").nth(1)
    info=back.evaluate(MEASURE)
    result={"view":[w,h],"lang":lang,"back":info,"writes":writes,"errors":errors,
            "sidebarVisible":page.locator(".wb-settings .sb-back-item").is_visible()}
    page.screenshot(path=str(out/(f"{w}-settings.png")))
    if not base:
        assert info["label"]==("Leave settings" if lang=="en" else "退出设置"),info
        assert not info["disabled"] and info["hit"] and not info["overflow"],info
        assert info["appDrag"]!="drag"
        # 在模拟的设置加载期间切到可用的模型列表，不提交任何供应商或账户数据。
        ready=True
        toggle=root.locator(".sb-nav-arrow").first
        toggle.focus()
        page.keyboard.press("Tab")
        assert back.evaluate("e=>e===document.activeElement && e.matches(':focus-visible')")
        # 键盘停留至提示可见；返回后按钮禁用，旧提示应一并收起。
        # 旧壳自绘；Naive UI 的弹层位于 Teleport 内。仅接受可见且与当前按钮同名的提示。
        tip=page.locator(".ui-tooltip[role=tooltip],.n-tooltip,.n-popover[role=tooltip]").filter(
            has_text=re.compile(r"^"+re.escape(info["label"])+r"$"))
        def shown():
            return tip.evaluate_all("""els=>els.some(e=>{
              const r=e.getBoundingClientRect(),s=getComputedStyle(e);
              return r.width>0 && r.height>0 && r.left>=-1 && r.right<=innerWidth+1 &&
                r.top>=-1 && r.bottom<=innerHeight+1 && s.visibility==="visible" && +s.opacity>=.8;
            })""")
        for _ in range(24):
            if shown():break
            page.wait_for_timeout(75)
        result["keyHint"]=shown()
        page.screenshot(path=str(out/f"{w}-key-hint.png"))
        if not result["keyHint"]:
            # 鼠标可见不能替代键盘结果；只在失败时追查路径差异，随后保持失败。
            back.hover()
            page.wait_for_timeout(850)
            page.screenshot(path=str(out/f"{w}-mouse-hint.png"))
            print("No focus hint",info["label"],"hover visible:",shown(),flush=True)
            raise AssertionError("退出设置的提示不能通过键盘焦点触发")
        assert back.evaluate("e=>e===document.activeElement")
        page.keyboard.press("Enter")
        editor.wait_for()
        step=2 if w==640 else 3
        page.wait_for_function("""n => Array.from(document.querySelectorAll('.wb-steps button'))
             .findIndex(e=>e.getAttribute('aria-current')==='step')===n-1""",arg=step)
        page.wait_for_function("() => document.activeElement.matches('.es-composer textarea')")
        assert editor.input_value()==prefix
        assert back.is_disabled(), "返回后不能假造会话历史"
        tip.first.wait_for(state="hidden",timeout=1200)
        assert not shown(), "离开设置后仍有旧提示"
        # 模型状态刚就绪时，首项由深变浅、次项由浅变深。不能让字和底色交叉淡变。
        transitions=page.locator(".wb-steps button").evaluate_all(
            "buttons=>buttons.map(b=>getComputedStyle(b).transitionProperty)")
        assert all(not (set(t.split(', ')) & {'color','background-color','all'}) for t in transitions),transitions
        result.update(tooltipClosed=True,colorsAtomic=True)
        restored=back.evaluate(MEASURE)
        assert not restored["overflow"]
        result.update(step=step,draftKept=True,editorFocused=True,restored=restored)
        page.wait_for_timeout(200)
        result.update(oldHome=page.evaluate("window.qaOldHome"),reads=reads)
        print("首页切换",w,reads,"旧入口挂载",result["oldHome"],flush=True)
        # 初始首页一次，设置退出一次；不能再额外挂一次 React 旧首页。
        assert result["oldHome"]==0 and list(reads.values())==[2,2],result
        page.screenshot(path=str(out/(f"{w}-restored.png")))
    page.close()
    assert not writes and not errors,result
    return result


def run(args):
    dist,out=args.dist.resolve(),args.out.resolve()
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    if not __debug__ or out.is_relative_to(dist):raise ValueError("请用完整断言与独立输出")
    gate=runpy.run_path(str(Path(__file__).with_name("ordinary-gate.py")))
    before=gate["manifest"](dist)
    out.mkdir(parents=True,exist_ok=True)
    if any(out.iterdir()):raise ValueError("请使用未占用的输出目录")
    rows=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for w,h,lang in [(640,660,"zh"),(960,640,"en"),(1440,840,"zh")]:
            result=exercise(browser,dist,out,w,h,lang,args.baseline)
            rows.append(result)
            print(w,result["back"],result.get("step"),flush=True)
        browser.close()
    assert before==gate["manifest"](dist)
    data=dict(index=before["index"],build=before,script=gate["digest"](Path(__file__)),rows=rows,baseline=args.baseline,
        shots={f.name:gate["digest"](f) for f in out.glob("*.png")})
    (out/"guide-return.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf-8")


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    run(parser.parse_args())
