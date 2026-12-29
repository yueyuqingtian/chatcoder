"""小屏大字微应用元数据。验证可见标签本身，不只查看外层卡片 scrollWidth。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

sample = runpy.run_path(str(Path(__file__).parent / "micro-catalog.browser.py"))
RIGHTS = r"""(card)=>{
    const tags=card.querySelector('.mkt-card-tags');
    const rights=[...tags.querySelectorAll('*')].reverse().find(el=>
      el.childElementCount===0&&el.textContent.replace(/\s/g,'')==='权限12项');
    if(!rights)throw Error('missing permission count');
    const t=tags.getBoundingClientRect(), r=rights.getBoundingClientRect();
    const doc=document.createRange();doc.selectNodeContents(rights);
    const b=doc.getBoundingClientRect();
    const title=card.querySelector('.mkt-card-name');
    const label=title.getAttribute('aria-label')||'';
    const control=card.querySelector('[data-at]');
    const tooltip=rights.closest('[aria-label]')?.getAttribute('aria-label')||'';
    const a=control.getBoundingClientRect();
    const hit=document.elementFromPoint(a.x+a.width/2,a.y+a.height/2);
    return {visible:b.left>=t.left-1&&b.right<=t.right+1&&b.bottom<=t.bottom+1&&b.top>=t.top-1
      &&b.left>=r.left-1&&b.right<=r.right+1&&b.bottom<=a.top+1,
      row:[Math.round(t.width),tags.scrollWidth],card:[card.clientWidth,card.scrollWidth,card.clientHeight,card.scrollHeight],
      delta:Math.round(t.right-b.right),metadata:label.includes('1.0.0-rc.24.longpreview'),
      names:tooltip.includes('演示权限12'),hit:control.contains(hit)};
}"""


def trial(browser, dist, out, old, prior):
    page = browser.new_page(viewport={"width": 1280, "height": 790}, service_workers="block")
    page.set_default_timeout(7000)
    lane = "old" if old else "vue"
    bad, items = [], []
    local = dict(sample["local"](9), version="1.0.0-rc.24.longpreview", perms=["演示权限" + str(i) for i in range(1, 13)])
    cloud = dict(sample["cloud"](9), version=local["version"])

    def serve(r):
        u = urlsplit(r.request.url)
        if u.hostname != "local.ui" or r.request.method != "GET":
            bad.append((r.request.method, u.path))
            return r.abort()
        if u.path == "/api/microapps":
            return r.fulfill(json={"apps": [local], "count": 1})
        if u.path == "/api/community/list":
            return r.fulfill(json={"apps": [cloud], "count": 1, "enabled": True})
        if u.path == "/api/market/browse":
            return r.fulfill(json={"items": [], "total": 0, "page": 1, "lastPage": 1, "categories": []})
        if u.path.startswith("/api/"):
            return r.fulfill(json=sample["fixture"]["base"](u.path, False))
        asset = (dist / unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_file() and asset.is_relative_to(dist) else r.abort()

    page.route(re.compile("^https?://"), serve)
    page.route_web_socket(re.compile("^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:120]))
    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if old else ""), timeout=90000)
        if old:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        page.locator('.mkt-topbar [aria-label="拓展类型"] button').nth(3).click()
        card = page.locator(".mkt-microapp .mkt-card").filter(has_text="本机便笺9")
        expect(card).to_contain_text("已发布")
        page.evaluate("document.documentElement.style.setProperty('--ui-font-size','18px')")
        for width, height in ((1280, 790), (640, 750), (390, 660), (320, 620)):
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_timeout(320)
            card.scroll_into_view_if_needed()
            page.wait_for_timeout(160)
            result = card.evaluate(RIGHTS)
            items.append(dict(view=width, **result))
            page.screenshot(path=str(out / (lane + "-" + str(width) + ".png")))
        if not prior:
            for item in items:
                w, sw, h, sh = item["card"]
                assert w >= sw - 1 and h >= sh - 1 and item["visible"] and item["hit"], item
                assert item["names"] and item["metadata"], item
        assert not bad
    finally:
        (out / (lane + ".json")).write_text(json.dumps(dict(items=items, bad=bad), indent=2), encoding="utf8")
        print(lane, [(r["view"], r["delta"], r["visible"], r["hit"]) for r in items], "bad", bad, flush=True)
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--prior", action="store_true")
    args = p.parse_args()
    dist = args.dist.resolve()
    assert not (dist / "performance.html").exists()
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(browser, dist, args.out, old, args.prior)
        browser.close()
