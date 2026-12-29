"""纯 Vue 普通入口 30 次合成切换：首个两帧可读、末条独立归属、草稿范围，不连真实账户。"""
from argparse import ArgumentParser
from collections import Counter
from pathlib import Path
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright,expect
import hashlib,json,math,re,runpy

data=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
measure=r"""([sid,marker])=>new Promise(resolve=>{
 const frame=()=>{
   const stream=document.querySelector(".ntr-flow");
   const text=stream?.textContent||"";
   const stamps=(text.match(/摘要 \d{2} 轮次 \d{2}/g)||[]);
   const old=stamps.find(s=>!s.startsWith("摘要 "+sid+" "));
   if(old){window.crossed=old;}
   if(stream&&text.includes(marker)){
     requestAnimationFrame(()=>requestAnimationFrame(()=>{
       if(!stream.isConnected)return frame();
       resolve({ms:Math.round((performance.now()-window.switchAt)*10)/10,
         rows:stream.querySelectorAll(".ntr-window-row").length,spill:stream.scrollWidth-stream.clientWidth,
         gap:stream.scrollHeight-stream.clientHeight-stream.scrollTop,crossed:window.crossed||null});
     }));
   }else if(performance.now()-window.switchAt>6500)resolve({timeout:true,text:text.slice(-140)});
   else requestAnimationFrame(frame);
 };frame();
})"""
def run(browser,dist):
    page=browser.new_page(viewport={"width":1280,"height":860},reduced_motion="reduce",service_workers="block")
    errors,blocked=[],[]
    routes=Counter()
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        p=u.path
        if req.method!="GET" or u.hostname!="local.ui":
            blocked.append([req.method,p])
            return r.abort()
        if p.startswith("/api/"):
            routes[re.sub(r"/\d+(?=/|$)","/:id",p)]+=1
            return r.fulfill(json=data["fixture"](p))
        file=(dist/unquote(p.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return r.fulfill(path=file)
        return r.abort()
    def wire(s):
        p=urlsplit(s.url)
        if p.hostname!="local.ui" or not re.fullmatch("/ws/(global|sessions/[0-9]+)",p.path):
            blocked.append(["WS",p.path])
            return s.close()
        s.on_message(lambda raw:s.send('{"event":"sync.response","seq":0,"payload":{"current_seq":0}}')
          if json.loads(raw).get("event")=="sync.request" else None)
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),wire)
    page.on("pageerror",lambda e:errors.append(str(e)[:160]))
    records=[]
    try:
        page.goto("https://local.ui/index.html",timeout=60000)
        sidebar=page.locator(".sidebar")
        sidebar.locator(".desk-task").first.wait_for()
        for _ in range(5):
            if sidebar.locator(".desk-task").count()>=30:break
            sidebar.locator(".sb-more-btn").first.click()
        assert sidebar.locator(".desk-task").count()==30
        path=[i for pair in zip(range(30,15,-1),range(1,16)) for i in pair]
        for sid in path:
            element=sidebar.locator(f'[data-session-id="{sid}"] .desk-open')
            element.scroll_into_view_if_needed()
            # 捕获按下前的计时，排除定位侧栏自身的步骤。
            element.evaluate("""b=>{
               window.crossed=null;
               b.addEventListener("click",()=>window.switchAt=performance.now(),{once:true,capture:true});
            }""")
            element.click()
            result=page.evaluate(measure,[f"{sid:02}",f"摘要 {sid:02} 轮次 50 已保存。"])
            assert "timeout" not in result and result["crossed"] is None and result["spill"]<=1,result
            records.append(dict(sid=sid,**result))
            box=page.locator(".native-composer textarea")
            expect(box).to_have_value("")
            box.fill("会话 "+str(sid))
        sidebar.locator('[data-session-id="30"] .desk-open').click()
        expect(page.locator(".native-composer textarea")).to_have_value("会话 30")
        assert not errors and not blocked,(errors,blocked)
    finally:page.close()
    times=sorted(row["ms"] for row in records)
    return dict(total=len(times),p50=round((times[14]+times[15])/2,1),p95=times[math.ceil(.95*len(times))-1],
                maximum=times[-1],rows=records,requests=routes,errors=errors,blocked=blocked)
if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    dist=a.dist.resolve(strict=True)
    raw=(dist.parent/"native-graph.json").read_bytes()
    graph=json.loads(raw)
    assert graph["kind"]=="desktop-vue" and not graph["react"]
    for chunk in graph["chunks"]:
        assert hashlib.sha256((dist/chunk["file"]).read_bytes()).hexdigest()==chunk["sha"]
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True,args=["--disable-background-networking"])
        result=run(b,dist)
        b.close()
    result.update(source=graph["sourceSha256"],graph=hashlib.sha256(raw).hexdigest())
    a.out.write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
    print({k:v for k,v in result.items() if k!="rows"})

