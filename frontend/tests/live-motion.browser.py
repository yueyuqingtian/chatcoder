"""真实 QA 三路。减动效应只按帧合并，不逐字慢放；完整动画仍需平滑与可追平。"""
from argparse import ArgumentParser
from urllib.parse import unquote,urlsplit
from pathlib import Path
from playwright.sync_api import sync_playwright
import json,re

run=r"""async ({mode,switching})=>{
  const frame=()=>new Promise(requestAnimationFrame);
  const bins=["main","side","thread"].map(key=>document.querySelector('[data-bucket="'+key+'"]'));
  const paragraph=bin=>bin.querySelector(".md-p[data-text-renderer=vue]");
  const seed=["主","侧","线"];
  const parts=["海","电","蓝"];
  const root=document.documentElement;
  root.dataset.motion=switching?"full":mode;
  window.issueFrame({});
  for(let i=0;i<3;i++)await frame();
  window.issueFrame({body:seed[0],side:seed[1],child:seed[2]});
  for(let i=0;i<4;i++)await frame();
  const original=bins.map(b=>paragraph(b)?.firstChild);
  if(original.some((v,i)=>v?.nodeValue!==seed[i]))throw Error("首行未就绪");
  const lengths=[];
  const read=()=>bins.map(b=>paragraph(b)?.textContent??"");
  let lost=false;
  const total=5000;
  const spec=i=>({body:seed[0]+parts[0].repeat(i),side:seed[1]+parts[1].repeat(i),child:seed[2]+parts[2].repeat(i)});
  for(let i=50;i<=total;i+=50)window.issueFrame(spec(i));
  if(switching){await frame();root.dataset.motion="off";}
  for(let step=0;step<80;step++){
    await frame();
    const text=read();
    if(text.some((v,i)=>!(seed[i]+parts[i].repeat(total)).startsWith(v)))throw Error("正文串桶");
    if(original.some((v,i)=>v!==paragraph(bins[i])?.firstChild))lost=true;
    lengths.push(text.map(s=>s.length));
    if(text.every(v=>v.length===total+1))break;
  }
  const final=lengths.at(-1);
  window.issueFrame({active:false});
  for(let i=0;i<4;i++)await frame();
  const inactive=document.querySelectorAll(".streaming-tail").length;
  window.issueFrame({});
  for(let i=0;i<4;i++)await frame();
  return {first:lengths[0],final,steps:lengths.length,lost,inactive};
}"""
ap=ArgumentParser()
ap.add_argument("dist",type=Path)
ap.add_argument("out",type=Path)
ap.add_argument("--before",action="store_true")
ap.add_argument("--legacy",action="store_true")
args=ap.parse_args()
dist=args.dist.resolve()
assert (dist/"performance.html").is_file()
errors=[]
cases={}
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    p=browser.new_page(service_workers="block")
    def route(r):
        url=urlsplit(r.request.url)
        path=(dist/unquote(url.path.lstrip("/"))).resolve()
        if url.hostname!="local.ui" or r.request.method!="GET" or not path.is_relative_to(dist) or not path.is_file():
            errors.append("非测试资源")
            return r.abort()
        return r.fulfill(path=path)
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
    p.on("pageerror",lambda e:errors.append(str(e)[:160]))
    p.goto("https://local.ui/performance.html?live=1"+("&legacy=1" if args.legacy else ""),timeout=90000)
    p.wait_for_function("typeof window.issueFrame==='function'")
    p.wait_for_function("count=>document.querySelectorAll('[data-live-renderer=vue]').length===count",arg=1 if args.legacy else 3)
    for mode in ("full","reduced","off","switch","system","restore"):
        p.emulate_media(reduced_motion="reduce" if mode=="system" else "no-preference")
        cases[mode]=p.evaluate(run,dict(mode=mode if mode in ("off","reduced") else "full",switching=mode=="switch"))
        print(mode,cases[mode],flush=True)
    browser.close()
args.out.mkdir(parents=True,exist_ok=True)
(args.out/("live-motion-legacy.json" if args.legacy else "live-motion.json")).write_text(json.dumps(dict(cases=cases,errors=errors),indent=2),encoding="utf8")
assert not errors,errors
for key,r in cases.items():
    assert r["final"]==[5001]*3 and r["inactive"]==0,r
    if args.before:continue
    assert not r["lost"],r
    if key in ("full","restore"):
        assert max(r["first"])<5001 and 1<r["steps"]<50,r
    elif args.legacy:
        # 兼容壳由 React 提交，允许跨下一个绘制回调，但不再逐字追尾。
        assert r["steps"]<=3,r
    else:
        assert r["first"]==[5001]*3,r
