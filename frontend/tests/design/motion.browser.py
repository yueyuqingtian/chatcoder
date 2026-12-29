"""plan-20261216-split-ink：流式预览的位移、换行和运行中切换；仅 QA 包。"""
from pathlib import Path
import json,re,sys
from urllib.parse import urlsplit,unquote
from playwright.sync_api import sync_playwright

before="--before" in sys.argv
if before:sys.argv.remove("--before")
dist,out=[Path(x).resolve() for x in sys.argv[1:3]]
assert (dist/"performance.html").is_file()
out.mkdir(exist_ok=True,parents=True)
errors=[]
report={}
probe="""async()=>{
  const host=document.querySelector('[data-bucket="main"] .thinking-ticker');
  const row=host.querySelector('.thinking-ticker-line:not(.is-prev)');
  const dot=host.closest('.thinking-ticker-wrap').querySelector('.thinking-breath-dot');
  const x=[];
  const take=()=>{
    const m=new DOMMatrixReadOnly(getComputedStyle(row).transform);
    x.push(Math.round(-m.m41));
  };
  const start=performance.now();
  do { await new Promise(done=>requestAnimationFrame(done));take() } while(x.length<12||performance.now()-start<240);
  return {x,target:Math.max(0,row.scrollWidth-host.clientWidth),recorded:window.tracking.slice(-40),
    moving:new Set(x).size,pulsing:dot?.getAnimations().filter(a=>a.playState==='running').length||0,
    final:row.textContent.slice(-5),length:row.textContent.length,
    root:document.documentElement.dataset.motion,
    boxes:[row,host,...[1,2,3,4,5,6,7,8].map(n=>{let p=host;while(n--)p=p.parentElement;return p})]
      .map(el=>[el.className,el.clientWidth,el.scrollWidth,getComputedStyle(el).minWidth,getComputedStyle(el).whiteSpace])
  };
}"""
def route(req):
    u=urlsplit(req.request.url)
    file=(dist/unquote(u.path.lstrip("/"))).resolve()
    if u.hostname!="local.ui" or req.request.method!="GET" or not file.is_relative_to(dist) or not file.is_file():
        errors.append((u.hostname,u.path))
        return req.abort()
    return req.fulfill(path=file)

with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    p=browser.new_page(viewport={"width":720,"height":700},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    p.goto("https://local.ui/performance.html?live=1",timeout=90000)
    p.set_default_timeout(10000)
    p.wait_for_function("typeof window.issueFrame==='function'")
    def frame(line):p.evaluate("thinking=>window.issueFrame({thinking})",line)
    def mode(value,system=False):
        p.emulate_media(reduced_motion="reduce" if system else "no-preference")
        p.evaluate("value=>document.documentElement.dataset.motion=value",value)
        p.wait_for_timeout(100)
    tail=p.locator("[data-bucket='main'] .thinking-ticker")
    for name,system in (("full",False),("reduced",False),("off",False),("full",True)):
        key=name+"-system" if system else name
        mode(name,system)
        frame("整理")
        tail.wait_for()
        p.wait_for_timeout(120)
        long="整理"+"每一页的图文关系，核对章节次序。"*36+"校对已结束"
        tail.evaluate("""host=>{
          const row=host.querySelector('.thinking-ticker-line:not(.is-prev)');
          const x=window.tracking=[];
          new MutationObserver(()=>{
            const move=-(new DOMMatrixReadOnly(getComputedStyle(row).transform)).m41;
            // 数据源可能按帧逐步显字。只统计正文完整后，预览自身的连续位移。
            if(move>0&&row.textContent.endsWith('校对已结束'))x.push(Math.round(move));
          }).observe(row,{attributeFilter:['style']});
        }""")
        frame(long)
        tail.get_by_text(long,exact=True).wait_for(state="attached")
        p.wait_for_timeout(30)
        state=p.evaluate(probe)
        p.screenshot(path=str(out/(key+"-long.png")))
        frame(long+"\n下一行")
        tail.get_by_text("下一行",exact=True).wait_for(state="attached")
        state["previous"]=tail.locator(".is-prev").count()
        report[key]=state
        print(key,state,flush=True)
        p.screenshot(path=str(out/(key+".png")))
        if key=="full":
            frame(long+"\n下一行"+"正在检查标点。"*60+"校对已结束")
            p.wait_for_timeout(130)
            mode("off")
            # 切换时最后几个字符可能仍在逐个到达，不能把显字进程误认为补间动画。
            p.wait_for_function("""()=>document.querySelector(
              '[data-bucket="main"] .thinking-ticker-line:not(.is-prev)')?.textContent.endsWith('校对已结束')""")
            p.wait_for_timeout(55)
            report["interrupt"]=p.evaluate(probe)
            print("interrupt",report["interrupt"],flush=True)
        frame("")
        tail.wait_for(state="hidden")
    browser.close()
(out/"motion.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
assert not errors,errors
if not before:
    for key,d in report.items():
        assert d["final"]=="校对已结束" and d["target"]>500 and d["boxes"][1][1]<=700
        if key=="full":
            # 同一帧中先更新文本、后收到 ResizeObserver 的第一笔可能仍对应上一行宽度。
            assert len(set(d["recorded"]))>1 and min(d["recorded"][1:])>=d["target"]-145,d
            assert d["x"][-1]==d["target"],d
        else:assert d["moving"]==1 and d["x"][-1]==d["target"] and not d["pulsing"] and not d.get("previous",0),(key,d)
