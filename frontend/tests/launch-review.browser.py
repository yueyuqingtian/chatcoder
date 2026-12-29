"""协作创建的回执竞态。仅使用本机内存夹具，不给真实项目写数据。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).with_name('design') / 'room.browser.py'))


def create_view(browser, dist, legacy, delivery):
    page, errors, calls = fixture["open_room"](browser, dist, [], True, 640, 660,
                                              legacy=legacy, delivery=delivery)
    root = page.locator(".co-launch")
    root.get_by_text("建议组合，可调整", exact=True).wait_for()
    root.get_by_label("会话名称", exact=True).fill("阅读器颜色")
    return page, root, errors, calls


def check_race(browser, dist, legacy, before):
    page, root, errors, calls = create_view(browser, dist, legacy, "lost")
    submit = root.get_by_role("button", name="创建接力会话", exact=True)
    submit.click()
    panel = root.locator(".co-create-review")
    panel.wait_for()
    page.evaluate("""()=>{
      const original=window.fetch;
      window.deliveries=[];
      window.fetch=async (...args)=>{
        if(new URL(args[0],location.href).pathname==='/api/collaboration/rooms' &&
          (args[1]?.method||'GET')==='GET'){
          await new Promise(resolve=>window.deliveries.push(resolve));
        }
        return original(...args);
      };
    }""")
    panel.get_by_role("button", name="核对会话列表").evaluate("el=>{el.click();el.click();el.click()}")
    page.wait_for_function("window.deliveries.length>0")
    n = page.evaluate("window.deliveries.length")
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    if before:
        page.wait_for_function("(n)=>window.deliveries.length>n", arg=n)
    else:
        # 新版先让正在读取的请求结束，后续焦点通知共用一次复查。
        page.wait_for_timeout(160)
        assert page.evaluate("window.deliveries.length") == n
    page.evaluate("n=>window.deliveries.slice(0,n).forEach(send=>send())", n)
    page.wait_for_function("(n)=>window.deliveries.length>n", arg=n)
    if not before:
        assert page.evaluate("window.deliveries.length") == n + 1
    status = panel.locator("[role=status]")
    expect(status).not_to_contain_text("正在读取")
    premature = panel.get_by_role("button", name="已核对，返回表单").count() > 0
    if not before:
        assert n == 1 and not premature, (n, premature, status.inner_text())
        expect(status).to_contain_text("暂时无法核对")
        expect(submit).to_be_disabled()
    page.evaluate("""n=>{
      window.deliveries.slice(n).forEach(send=>send());
      window.deliveries.push=cb=>cb();
    }""", n)
    panel.get_by_role("button", name="刷新会话列表").click()
    found = panel.get_by_role("button", name="打开 阅读器颜色")
    found.wait_for()
    found.click()
    page.locator(".co-head-members").wait_for()
    assert sum(r["method"] != "GET" for r in calls) == 1 and not errors, errors
    page.close()
    return {"legacy": legacy, "manual_gets": n, "premature_retry": premature}


def malformed(browser, dist, legacy, before):
    page, root, errors, calls = create_view(browser, dist, legacy, None)
    page.evaluate("""()=>{
      const original=window.fetch;
      window.fetch=async (...args)=>{
        const res=await original(...args);
        if(args[1]?.method==='POST'&&new URL(args[0],location.href).pathname==='/api/collaboration/rooms'){
          return Response.json({...await res.json(),title:'另一项任务'});
        }
        return res;
      };
    }""")
    submit = root.get_by_role("button", name="创建接力会话", exact=True)
    submit.click()
    page.locator(".co-head-members,.co-create-review").first.wait_for()
    wrong = page.locator(".co-head-members").count() > 0
    if not before:
        assert not wrong
        expect(submit).to_be_disabled()
        review = root.locator(".co-create-review")
        expect(review).to_contain_text("未收到明确的创建结果")
        review.get_by_role("button", name="核对会话列表").click()
        review.get_by_role("button", name="打开 阅读器颜色").wait_for()
    assert sum(r["method"] != "GET" for r in calls) == 1 and not errors, errors
    page.close()
    return {"legacy": legacy, "mismatched_receipt_auto_open": wrong}


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        results = []
        for fn in (check_race, malformed):
            for legacy in (False, True):
                row = fn(browser, args.dist, legacy, args.before)
                print(row, flush=True)
                results.append(row)
        browser.close()
        (args.out / "launch-review.json").write_text(json.dumps(results, indent=2), encoding="utf8")
