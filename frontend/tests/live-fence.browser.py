"""真实订阅的未闭合短代码块：持续追加、复制、语法、改写与封块。只用隔离 QA 包。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
from playwright.sync_api import sync_playwright


PRESSURE = r"""async extended=>{
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const article=()=>document.querySelector('[data-bucket="main"] .md-body');
  const code=()=>article()?.querySelector("pre code");
  const put=body=>window.issueFrame({body});
  async function settle(test){
    for(let n=0;n<300 && !test();n++)await frame();
    if(!test())throw Error("未追平代码回答 "+String(code()?.textContent.length));
  }
  let copy="";
  Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{copy=text}}});
  const source="~~~ts\n", first="const label = '文字 < & >';\n";
  let body=source+first;
  put(body);
  await settle(()=>code()?.textContent===first);
  await document.fonts.ready;
  const tasks=[],frames=[],lag=[];
  const perf=new PerformanceObserver(list=>tasks.push(...list.getEntries().map(e=>e.duration)));
  perf.observe({entryTypes:["longtask"]});
  const tokens=Array.from({length:315},(_,i)=>["const v"+i+" = ","i + "+i+"; // value\n"]).flat();
  let previous=await frame(),start=previous,index=0,peak=0,backwards=0,wrong=0,last=0;
  function sample(){
    const el=code();
    const visible=(el?.textContent??"").replace(/\n$/,"");
    peak=Math.max(peak,el?.childElementCount??0);
    if(!body.slice(source.length).startsWith(visible))wrong++;
    if(visible.length<last)backwards++;
    last=visible.length;
    lag.push(Math.max(0,body.length-source.length-visible.length));
  }
  while(index<tokens.length){
    const now=await frame();
    frames.push(now-previous);
    previous=now;
    const before=index;
    while(index<tokens.length&&now-start>=1000*(index+1)/150)body+=tokens[index++];
    if(index!==before)put(body);
    sample();
  }
  const expected=body.slice(source.length);
  await settle(()=>code()?.textContent===expected);
  sample();
  const elapsed=performance.now()-start;
  perf.disconnect();
  await settle(()=>code()?.querySelectorAll(".hljs-keyword").length===316);
  const syntaxDelay=performance.now()-start-elapsed;
  const syntax=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(
    [...code().querySelectorAll("[class]")].map(el=>[el.className,el.textContent]))));
  const highlighted=code().querySelectorAll(".hljs-keyword").length;
  const warm=code().className;
  article().querySelector('button[aria-label="复制代码"]').click();
  await settle(()=>copy===expected);
  const p95=list=>list.slice().sort((a,b)=>a-b)[Math.ceil(list.length*.95)-1];
  const result={tokens:index,elapsed,frameCount:frames.length,p95:p95(frames),max:Math.max(...frames),
    lagCharsP95:p95(lag),longFrames:frames.filter(x=>x>50).length,longTasks:tasks.length,
    highlighted,syntax:Array.from(new Uint8Array(syntax)),syntaxDelay,native:code().dataset.liveCode==="vue",
    source:body.length,peak,warm,backwards,wrong,copy:copy===expected};
  put(body+"~~~\n\n结束");
  await settle(()=>article()?.innerText.includes("结束"));
  result.closed=code()?.textContent===expected;
  put("## 新段落\n\n已切换");
  await settle(()=>article()?.querySelector("h2")?.textContent==="新段落");
  await new Promise(r=>setTimeout(r,300));
  result.replaced=!code()&&article()?.innerText.includes("已切换");
  return result;
}"""


OFFLINE = r"""async () => {
  const code=()=>document.querySelector('[data-bucket="main"] .md-body [data-live-code="vue"]');
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  let body="",copy="";
  Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{copy=text}}});
  for(let i=0;i<7;i++){
    body+="const row"+i+" = '标签 <abc> &';\n";
    window.issueFrame({body:"~~~ts\n"+body});
    for(let j=0;j<100&&code()?.textContent!==body;j++)await wait(25);
    if(code()?.textContent!==body)throw Error("配色器不可用时丢失文字");
    await wait(160);
  }
  code().closest(".md-code-block").querySelector('button[aria-label="复制代码"]').click();
  await wait(20);
  return {attempts:window.workerAttempts,copy:copy===body,exact:code()?.textContent===body,
          customElements:code().querySelectorAll("abc").length};
}"""


def run(dist, out, reference=None, before=False, extended=False, offline=False):
    out.mkdir(exist_ok=True, parents=True)
    errors, runs = [], []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        order = [True, False, False, True] if reference else [before]
        for ref in order:
            root = reference if ref and reference else dist
            page = browser.new_page(viewport={"width": 1210, "height": 890}, service_workers="block")
            rich = set()

            def route(req):
                url = urlsplit(req.request.url)
                path = (root / unquote(url.path.lstrip("/"))).resolve()
                if url.hostname != "local.ui" or not path.is_file() or not path.is_relative_to(root):
                    errors.append("非本地资源")
                    return req.abort()
                if path.name.startswith("RichMarkdown-"):
                    rich.add(path.name)
                req.fulfill(path=path)

            page.route(re.compile(r"^https?://"), route)
            page.route_web_socket(re.compile(r"^wss?://"), lambda ws: errors.append("意外连接"))
            page.on("pageerror", lambda e: errors.append(str(e)[:160]))
            if offline:
                page.add_init_script("""{
                  const Original = window.Worker;
                  window.workerAttempts = 0;
                  window.Worker = class extends Original {
                    constructor(url, options) {
                      if (String(url).includes('highlight.worker')) {
                        window.workerAttempts++;
                        throw new Error('synthetic unsupported worker');
                      }
                      super(url, options);
                    }
                  };
                }""")
            page.goto("https://local.ui/performance.html?live=1", timeout=90000)
            page.wait_for_function("typeof window.issueFrame==='function'")
            if offline:
                row = page.evaluate(OFFLINE)
                print(row, flush=True)
                runs.append(row)
                page.close()
                continue
            trace = page.context.new_cdp_session(page)
            trace.send("Performance.enable")

            def metrics():
                return {m["name"]: m["value"] for m in trace.send("Performance.getMetrics")["metrics"]}

            initial = metrics()
            row = page.evaluate(PRESSURE, extended)
            final = metrics()
            trace.detach()
            for metric in ("LayoutCount", "RecalcStyleCount", "ScriptDuration", "TaskDuration"):
                row[metric] = round((final[metric] - initial[metric]) * (1000 if metric.endswith("Duration") else 1), 3)
            row.update(before=ref, richChunks=len(rich))
            print({k: v for k, v in row.items() if k not in ("copy", "text", "markup")}, flush=True)
            runs.append(row)
            page.close()
        browser.close()
    if offline:
        (out / "live-fence-degraded.json").write_text(json.dumps({"errors": errors, "runs": runs}, indent=2), encoding="utf8")
        assert not errors
        for r in runs:
            assert r["copy"] and r["exact"] and not r["customElements"]
            if not before:
                assert r["attempts"] == 1, r
        return
    (out / "live-fence.json").write_text(json.dumps({"errors": errors, "runs": runs}, indent=2), encoding="utf8")
    assert not errors, errors
    for r in runs:
        assert r["tokens"] == 630 and r["closed"] and r["copy"] and r["replaced"], r
        assert r["wrong"] == r["backwards"] == 0 and r["highlighted"] == 316, r
        assert r["native"] != r["before"], r
    assert all(r["syntax"] == runs[0]["syntax"] for r in runs)


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--reference", type=Path)
    p.add_argument("--offline", action="store_true")
    p.add_argument("--before", action="store_true")
    args = p.parse_args()
    run(args.dist.resolve(), args.out.resolve(), args.reference and args.reference.resolve(),
        before=args.before, offline=args.offline)
