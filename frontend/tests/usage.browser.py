"""合成用量滤镜、图形、分页、加载竞态。禁止真实供应商服务与历史记录访问。"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit, parse_qs
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def stats(days):
    rows = [
        {"key":str(i),"display_name":"琥珀模型 "+str(i+1),"provider_name":"离线工坊",
         "model":"model-"+str(i+1),"prompt":(10-i)*250,"cached":(10-i)*40,
         "completion":(10-i)*350,"reasoning":10,"calls":(10-i),"total":(10-i)*600}
        for i in range(10)
    ]
    value={"providers":["离线工坊","第二工坊"],"total":{key:sum(row[key] for row in rows)
        for key in ("prompt","completion","reasoning","cached","calls","total")},
        "by_model":rows,"daily":[{"date":"2026-12-16","calls":55,"tokens":33000}],
        "daily_all":[{"date":"2026-12-16","tokens":33000}],
        "daily_by_model":[{"date":"2026-12-16","key":row["key"],"tokens":row["total"]} for row in rows],
        "range":{"start":"2026-12-16" if days==1 else "2026-12-10","end":"2026-12-16"},
        "peak_tokens":33000,"streak_current":1,"streak_longest":3,
        "perf":{"avg_first_token_ms":750,"avg_speed":40.4,"speed_calls":18}}
    if days==1:
        value["hourly"]=[{"hour":i,"tokens":33000 if i==9 else 0,"calls":55 if i==9 else 0} for i in range(24)]
        value["hourly_by_model"]=[{"hour":9,"tokens":row["total"],"key":row["key"]} for row in rows]
    return value


def records(n):
    return {"total":25,"pages":2,"page":n,"page_size":20,"summary":{"avg_first_token_ms":750,
        "avg_speed":40.4,"speed_calls":18},"items":[
            {"id":i,"time":"2026-12-16T01:23:05Z","provider":"离线工坊","account":"合成用户","account_hint":"",
             "model":"合成调用 "+str(i),"prompt":1800,"completion":802,"reasoning":36,"cached":600,
             "first_token_ms":750 if i%2 else None,"gen_ms":3200 if i%2 else None,
             "estimated":not i%2,"est_ms":4200,"speed":40.4}
            for i in range((n-1)*20,min(25,n*20))]}


def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,calls,held=[],[],[]
    fail=False

    def route(req):
        nonlocal fail
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            errors.append(url.scheme)
            return req.abort()
        if url.path.startswith("/api/usage/"):
            args=parse_qs(url.query)
            calls.append([url.path,args])
            if fail:
                fail=False
                return req.fulfill(status=422,json={"detail":"模拟读取失败"})
            if url.path.endswith("records"):
                return req.fulfill(json=records(int(args["page"][0])))
            days=int(args.get("days",["7"])[0])
            if days==30:
                held.append(req)
                return
            return req.fulfill(json=stats(days))
        if url.path.startswith("/api/"):
            return req.fulfill(json=api(url.path,False))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1360,"height":870},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:160]))
        page.set_default_timeout(6800)
        page.goto("http://local.ui/index.html",timeout=90000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        page.locator('.wb-settings button[data-page="usage"]').click()
        view=page.locator(".wb-usage")
        view.get_by_text("每小时 Token",exact=True).wait_for()
        assert view.locator(".ua-metric").count()==6
        assert view.locator(".ua-trend rect").count()==144
        view.locator(".ua-trend").focus()
        page.keyboard.press("Home")
        page.keyboard.press("ArrowRight")
        view.locator(".ua-readout").get_by_text("01:00",exact=False).wait_for()
        page.wait_for_timeout(320)
        page.screenshot(path=str(out/"usage.png"))
        assert view.locator(".ua-donut circle").count()==9
        view.get_by_role("button",name="每周",exact=True).click()
        assert view.locator(".ua-heat i").count()==53
        view.get_by_role("button",name="累计",exact=True).click()
        assert view.locator(".ua-heat i").count()>=365
        view.get_by_role("button",name="总量 ↓").click()
        assert "琥珀模型 10" in view.locator("tbody tr").first.inner_text()

        def select(selector,label):
            view.locator(selector).click()
            page.locator(".n-base-select-option").get_by_text(label,exact=True).last.click()

        select(".ua-period","30 天")
        page.wait_for_timeout(350)
        assert held
        select(".ua-period","7 天")
        view.get_by_text("每日 Token 趋势",exact=True).wait_for()
        for item in held:
            try:
                item.fulfill(json=stats(1))
            except Exception as e:
                if "closed" not in str(e) and "cancel" not in str(e):
                    raise
        page.wait_for_timeout(300)
        assert view.get_by_text("每日 Token 趋势",exact=True).count()==1
        select(".ua-provider","第二工坊")
        view.get_by_text("每日 Token 趋势",exact=True).wait_for()
        assert calls[-1][1]["provider"]==["第二工坊"]
        prior=len(calls)
        view.get_by_role("button",name="调用记录",exact=True).click()
        view.get_by_text("合成调用 0",exact=True).wait_for()
        assert "≈" in view.inner_text()
        view.locator(".n-pagination").get_by_text("2",exact=True).click()
        view.get_by_text("合成调用 24",exact=True).wait_for()
        assert len(calls)==prior+2 and all(path.endswith("records") for path,_ in calls[prior:]),calls
        fail=True
        view.get_by_role("button",name="刷新",exact=True).click()
        view.get_by_role("button",name="重试",exact=True).click()
        view.get_by_text("合成调用 24",exact=True).wait_for()
        page.set_viewport_size({"width":640,"height":760})
        page.wait_for_timeout(450)
        assert view.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        page.screenshot(path=str(out/"usage-records.png"))
        prior=len(calls)
        select(".ua-period","自定义")
        view.get_by_text("请选择完整的日期区间。",exact=True).wait_for()
        assert len(calls)==prior
        browser.close()
    result={"errors":errors,"calls":calls,"lateDiscard":True,"points":144,"weeks":53,
        "modelSegments":9,"recordPages":2,"singlePageFetch":True,"safeRetry":True}
    (out/"usage.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    print(result)
    assert not errors


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
