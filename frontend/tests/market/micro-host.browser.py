"""外置微应用卡片对等测试。仅内存宿主和静态资源，没有真实窗口、子进程、命令或网络。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).parent / "market.browser.py"))["base"]
BRIDGE = """(()=>{
  const row={id:"demo-mini",name:"虚拟便笺",description:"这里是说明文字",valid:true,
    state:"stopped",problems:[],version:"2.0.0"};
  const broken={...row,id:"broken-mini",valid:false,name:"无效演示",problems:["缺少说明"]};
  const target="http://127.0.0.1:30181/QA";
  const log=window.miniSignals=[];
  let ack;
  window.chatcoderAPI={
    getBackendPort:async()=>30183,
    microappsExtList:async()=>({ok:true,apps:[row,broken]}),
    microappsExtStart(id){
      if(id!==row.id||ack) throw Error("重复或意外请求");
      log.push("begin");
      return new Promise(done=>ack=valid=>{
        ack=null;
        if(valid) Object.assign(row,{state:"running",url:target});
        done(valid?{ok:true,url:target}:{ok:false,error:"microapp-not-ready"});
      });
    },
    microappsExtStatus:async id=>({ok:id===row.id,status:{...row}}),
    openMicroAppWindow:async args=>{
      if(args.appId!==row.id||args.name!==row.name||args.version!==row.version
        ||args.kind!=="external"||args.url!==target) log.push("wrong");
      log.push("show");
      return {ok:true};
    }
  };
  window.ackDemo=valid=>ack(valid);
})()"""


def trial(browser, dist, out, legacy, prior):
    page = browser.new_page(viewport={"width": 1280, "height": 800}, service_workers="block")
    page.set_default_timeout(6500)
    lane = "old" if legacy else "vue"
    bad = []
    result = dict(lane=lane, bad=bad)
    page.add_init_script(BRIDGE)
    page.on("pageerror", lambda e: bad.append(str(e)[:120]))
    page.on("popup", lambda _p: bad.append("popup"))

    def route(req):
        u = urlsplit(req.request.url)
        is_api = u.netloc == "127.0.0.1:30183" and u.path.startswith("/api/")
        if (u.hostname != "local.ui" and not is_api) or req.request.method != "GET":
            bad.append((req.request.method, u.path))
            return req.abort()
        if u.path == "/api/microapps":
            return req.fulfill(json={"apps": [], "count": 0})
        if u.path == "/api/community/list":
            return req.fulfill(json={"apps": [], "count": 0, "enabled": True})
        if u.path == "/api/market/browse":
            return req.fulfill(json={"items": [], "total": 0, "page": 1, "lastPage": 1, "categories": []})
        if u.path.startswith("/api/"):
            return req.fulfill(json=base(u.path, False))
        asset = (dist / unquote(u.path.lstrip("/"))).resolve()
        return req.fulfill(path=asset) if asset.is_relative_to(dist) and asset.is_file() else req.abort()

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)

    def signals():
        return page.evaluate("window.miniSignals")

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        if legacy:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        page.locator('.mkt-topbar [aria-label="拓展类型"] button').nth(3).click()
        region = page.locator(".mkt-microapp")
        cards = region.locator(".mkt-card.is-openable")
        expect(cards).to_have_count(2)
        card = cards.filter(has_text="虚拟便笺")
        desc = card.locator(".mkt-card-desc")
        expect(desc).to_be_visible()
        expect(region.get_by_text("安装", exact=True)).to_have_count(0)
        expect(region.get_by_text("注入到输入框", exact=True)).to_have_count(0)
        assert signals() == []
        awaitable = page.get_by_role("button", name="打开 虚拟便笺", exact=True)
        expect(awaitable).to_have_count(1)
        awaitable.focus()
        awaitable.press("Enter")
        page.wait_for_function("window.miniSignals.length===1")
        desc.dispatch_event("click")
        assert signals() == ["begin"]
        page.evaluate("window.ackDemo(false)")
        expect(page.get_by_text(re.compile("微应用没有在超时内就绪")).last).to_be_visible()
        expect(awaitable).to_be_enabled()
        # 默认壳以标题按钮的 ::after 覆盖整卡；在说明文字实际坐标测试，不强制命中底层节点。
        box = desc.bounding_box()
        assert box and box["height"] > 1
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.wait_for_timeout(120)
        result["wholeCard"] = signals() == ["begin", "begin"]
        if prior and not result["wholeCard"]:
            return
        assert result["wholeCard"], signals()
        desc.dispatch_event("click")
        assert signals() == ["begin", "begin"]
        page.evaluate("window.ackDemo(true)")
        page.wait_for_function("window.miniSignals.length>=3")
        expect(awaitable).to_be_enabled()
        awaitable.press("Space")
        page.wait_for_function("window.miniSignals.length>=4")
        card.locator(".mkt-card-name").click()
        page.wait_for_function("window.miniSignals.length>=5")
        page.get_by_role("button", name="打开 无效演示", exact=True).click()
        expect(page.get_by_text(re.compile("微应用声明不完整：缺少说明")).last).to_be_visible()
        assert signals() == ["begin", "begin", "show", "show", "show"] and not bad
    finally:
        result["signals"] = signals()
        (out / (lane + ".json")).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
        print(result, flush=True)
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--prior", action="store_true")
    args = parser.parse_args()
    dist = args.dist.resolve()
    assert not (dist / "performance.html").exists()
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(browser, dist, args.out, old, args.prior)
        browser.close()
