"""超出 20 段的活动回答。基线和新版都由真实订阅驱动，不连接服务端。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
from playwright.sync_api import sync_playwright


PRESSURE = r"""async extended => {
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const article=()=>document.querySelector('[data-bucket="main"] .md-body');
  const put=body=>window.issueFrame({body});
  const shown=text=>article()?.dataset.renderedLength===String(text.length)&&!article()?.dataset.richState;
  async function settle(value){
    for(let n=0;n<240 && !shown(value);n++)await frame();
    if(!shown(value))throw Error("未追平活动正文");
  }
  const startText="## 汇总\n\n";
  put(startText);
  await settle(startText);
  await document.fonts.ready;
  const heading=article().querySelector("h2");
  if(!heading)throw Error("未渲染封闭标题");
  const tasks=[],frames=[],lag=[];
  const perf=new PerformanceObserver(list=>tasks.push(...list.getEntries().map(e=>e.duration)));
  perf.observe({entryTypes:["longtask"]});
  // 首标题后追加 90 个各自不同的段落，避免重复文本命中缓存掩盖前缀重算。
  const tokens=Array.from({length:90},(_,i)=>["第 ",String(i+1)," 段 ","**进度**","：","更新完成。".repeat(extended?40:1),"\n\n"]).flat();
  let previous=await frame(),start=previous,body=startText,index=0,peak=0,lost=null;
  function sample(){
    const el=article();
    if(lost===null&&heading!==el?.querySelector("h2"))lost=index;
    peak=Math.max(peak,el?.childElementCount??0);
    lag.push(Math.max(0,body.length-Number(el?.dataset.renderedLength??0)));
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
  await settle(body);
  sample();
  const elapsed=performance.now()-start;
  perf.disconnect();
  const el=article();
  const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))),
    c=>c.toString(16).padStart(2,"0")).join("");
  const p95=list=>list.slice().sort((a,b)=>a-b)[Math.ceil(list.length*.95)-1];
  const result={tokens:index,elapsed,frameCount:frames.length,p95:p95(frames),max:Math.max(...frames),
    lagP95:p95(lag),longFrames:frames.filter(x=>x>50).length,longTasks:tasks.length,
    paragraphs:el.querySelectorAll("p").length,strong:el.querySelectorAll("strong").length,
    native:el.dataset.liveArticle==="native",retained:lost===null,firstLostAt:lost,
    nodes:el.querySelectorAll("*").length,peakChildren:peak,source:body.length,
    text:await digest(el.textContent),copy:await digest(el.innerText),
    markup:await digest(JSON.stringify([...el.querySelectorAll("*")].map(e=>[e.tagName,e.className,e.textContent])))};
  put("## 改写\n\n**仅剩一行**");
  await settle("## 改写\n\n**仅剩一行**");
  result.replaced=article().querySelectorAll("p").length===1&&article().querySelector("h2")?.textContent==="改写";
  return result;
}"""


def run(dist, out, reference=None, before=False, extended=False):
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
            page.goto("https://local.ui/performance.html?live=1", timeout=90000)
            page.wait_for_function("typeof window.issueFrame==='function'")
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
    name = "live-prefix-long.json" if extended else "live-prefix.json"
    (out / name).write_text(json.dumps({"errors": errors, "runs": runs}, indent=2), encoding="utf8")
    assert not errors, errors
    for r in runs:
        assert r["tokens"] == 630 and r["paragraphs"] == r["strong"] == 90 and r["replaced"], r
        if not r["before"]:
            assert r["native"] and r["retained"] and not r["richChunks"], r
    for key in ("copy", "text", "markup"):
        assert len({r[key] for r in runs}) == 1, key


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--long", action="store_true", help="超过 12,000 字符的持续追加")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--reference", type=Path)
    modes.add_argument("--before", action="store_true")
    args = parser.parse_args()
    run(args.dist.resolve(), args.out.resolve(), args.reference and args.reference.resolve(), args.before, args.long)
