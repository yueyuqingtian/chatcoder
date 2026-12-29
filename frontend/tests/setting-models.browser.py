"""设置内两处选择器通过普通 UI 进行。只读本地合成模型，不登录、不调用实际模型或供应商。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

room = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def btn(root, name):
    return root.get_by_role("button", name=name, exact=True)


def model(i, pid=1, provider="译校", **extra):
    row = dict(id=i, name=f"示例模型 {i:04}", provider_id=pid, provider_name=provider, provider_active=True,
               provider_sort_order=pid, provider="openai", api_format="openai", is_active=True,
               is_multimodal=i == 1200, context_window=128000, reasoning_efforts=["low"],
               source_type="manual", has_api_key=False)
    return {**row, **extra}


def exercise(browser, dist, out, tab, before, empty=False):
    crew = tab == "subagents"
    tag = tab + ("-empty" if empty else "")
    page, errors, others = room["open_room"](browser, dist, [], sync_mode=False, workspace=False,
                                             dark=True, width=1390, height=840)
    page.set_default_timeout(12000)
    values = [] if empty else [model(i) for i in range(1, 1201)] + [
        model(1201, 2), model(1202, 3, "不可用", provider_active=False),
        model(1203, 4, "不可用", is_active=False), model(1204, 5, "不可用", api_format="trae", trae_available=False),
        model(1205, 7, "稿费", api_format="workbuddy"),
    ]
    if values:
        values[1199].update(trae_max_context=128000, trae_consumption_rate=3)
    member = dict(id=1, name="sample", display_name="版式校对", execution_mode="readonly", is_active=True,
                  builtin=True, revision=3, description="演示", model_id=9999, reasoning_effort="high", system_prompt=None,
                  default_prompt="示例", runtime_rules="示例", preview={"standard": "演示", "ta3": "演示"})
    cfg = dict(max_concurrent_subagents=4, approval_explain_model_id=9999, approval_explain_reasoning_effort="high")
    writes, credits, reads = [], [], []
    result = dict(tab=tab, empty=empty, writes=writes, balances=credits, reads=reads, errors=errors, widths=[])

    def serve(route):
        req = route.request
        u = urlsplit(req.url)
        p, method = u.path, req.method
        if p == "/api/settings/global":
            if method == "PUT" and not crew:
                patch = req.post_data_json
                assert set(patch) == {"approval_explain_model_id", "approval_explain_reasoning_effort"}
                writes.append(patch)
                cfg.update(patch)
            else:
                assert method == "GET"
            return route.fulfill(json=cfg)
        if p == "/api/subagents" and method == "GET":
            return route.fulfill(json=[member])
        if p == "/api/subagents/1":
            if method == "PATCH" and crew:
                patch = req.post_data_json
                assert set(patch) == {"model_id", "reasoning_effort", "revision"} and patch["revision"] == member["revision"]
                writes.append(patch)
                member.update(patch)
                member["revision"] += 1
            else:
                assert method == "GET"
            return route.fulfill(json=member)
        if method == "GET" and p == "/api/models":
            reads.append("models")
            return route.fulfill(json=values)
        if method == "GET" and p == "/api/providers/7/workbuddy/credits":
            assert u.query == "refresh=true"
            credits.append(7)
            return route.fulfill(json={"credentials": [
                {"logged_in": True, "credits": 10, "label": "不在选择器显示"},
                {"logged_in": True, "credits": 5}, {"logged_in": False, "credits": 50},
            ]})
        if p in {"/api/exec-policy", "/api/exec-policy/tools", "/api/permission-profiles"} and method == "GET":
            return route.fulfill(json=[])
        errors.append([p, method])
        return route.abort()

    try:
        btn(page, "连接模型").click()
        nav = page.locator(".wb-settings")
        nav.wait_for()
        page.wait_for_timeout(300)
        page.route(re.compile(r"^http://local\.ui/api/(?:subagents(?:/\d+)?|settings/global|models|providers/\d+/workbuddy/credits|exec-policy(?:/tools)?|permission-profiles)(?:\?.*)?$"), serve)
        nav.locator('button[data-page="' + tab + '"]').click()
        if not crew:
            btn(page.locator(".wb-policy"), "审批解释").click()
        trigger = page.locator(".wb-team-picker button" if crew else ".wb-policy-picker button").first
        trigger.wait_for()
        page.wait_for_timeout(320)
        inherit = "跟随主代理" if crew else "跟随会话模型（默认）"
        result["trigger"] = trigger.get_attribute("aria-label")
        assert reads == ["models"] and not credits and not writes
        trigger.click()
        if before:
            menu = page.locator(".mp-menu:not(.mp-sub-menu)")
            menu.wait_for()
            groups = menu.locator(".mp-group")
            assert result["trigger"] == inherit
            result["groups"] = groups.count()
            groups.first.focus()
            groups.first.press("ArrowRight")
            options = page.locator(".mp-sub-menu .mp-item")
            options.first.wait_for()
            result["mounted"] = options.count()
            assert result["groups"] == 2 and result["mounted"] == 1201
            assert not writes
            return result
        modal = page.locator(".wb-settings-model-dialog")
        modal.wait_for()
        assert "暂不可用" in result["trigger"] and "#9999" in result["trigger"]
        if empty:
            expect(modal).to_contain_text("暂无可用模型")
            btn(modal, "管理模型").click()
            expect(nav.locator('button[data-page="models"]')).to_have_attribute("aria-current", "page")
            assert not credits and not writes and not errors
            return result
        expect(modal).to_contain_text("积分 15")
        expect(modal).not_to_contain_text("不在选择器显示")
        assert credits == [7]
        btn(modal, "刷新积分：稿费").click()
        expect(modal).to_contain_text("积分 15")
        assert credits == [7, 7]
        search = modal.get_by_label("搜索可用模型", exact=True)
        options = modal.locator(".wb-mp-options [role=option]")
        expect(options.first).to_have_attribute("aria-setsize", "1202")
        result["mounted"] = options.count()
        assert 2 <= result["mounted"] <= 28
        search.press("ArrowDown")
        expect(options.first).to_be_focused()
        page.keyboard.press("End")
        expect(options.last).to_be_focused()
        expect(options.last).to_contain_text("稿费")
        page.keyboard.press("Home")
        expect(options.first).to_be_focused()
        search.fill("不可用")
        expect(modal).to_contain_text("没有匹配的模型")
        search.fill("示例模型 1200")
        expect(options).to_have_count(1)
        expect(options.first).to_contain_text("长上下文")
        expect(options.first).to_contain_text("视觉")
        expect(options.first).to_contain_text("消耗×3")
        search.evaluate("el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))")
        assert not writes
        for width, height in [(320, 500), (390, 680), (640, 720), (1390, 840)]:
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_timeout(300)
            expect(search).to_have_value("示例模型 1200")
            check = modal.evaluate("""el => {
                const r=el.getBoundingClientRect(), f=el.querySelector('.wb-settings-model-footer').getBoundingClientRect();
                const blocks=[el,el.querySelector('.wb-settings-model-list'),el.querySelector('.wb-mp-options')];
                const bad=blocks.filter(x=>x.scrollWidth-x.clientWidth>1);
                const clipped=bad.length?[...el.querySelectorAll('*')].filter(x=>x.clientWidth>0&&x.scrollWidth-x.clientWidth>1)
                  .slice(0,10).map(x=>[String(x.className).slice(0,56),x.clientWidth,x.scrollWidth]):[];
                return {width:innerWidth,clipped,edge:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1,
                  footer:f.bottom<=innerHeight+1&&f.top>=-1, overflow:Math.max(...blocks.map(item=>item.scrollWidth-item.clientWidth))};
            }""")
            result["widths"].append(check)
            if width in (320, 1390):
                page.screenshot(path=str(out / f"{tag}-{width}.png"))
            assert check["edge"] and check["footer"] and check["overflow"] <= 1, check
        search.press("Enter")
        expect(modal).to_have_count(0)
        expect(trigger).to_be_focused()
        page.wait_for_timeout(600)
        assert len(writes) == 1
        key = "model_id" if crew else "approval_explain_model_id"
        effort = "reasoning_effort" if crew else "approval_explain_reasoning_effort"
        assert writes[0][key] == 1200 and writes[0][effort] is None
        trigger.click()
        modal.locator(".n-base-selection").click()
        page.get_by_text("译校 · #2 · 1", exact=True).last.click()
        expect(options).to_have_count(1)
        expect(options.first).to_contain_text("1201")
        page.keyboard.press("Escape")
        expect(modal).to_have_count(0)
        expect(trigger).to_be_focused()
        assert len(writes) == 1
        trigger.click()
        btn(modal, inherit).click()
        expect(modal).to_have_count(0)
        page.wait_for_timeout(640)
        assert len(writes) == 2 and writes[-1][key] is None and writes[-1][effort] is None
        expect(trigger).to_have_attribute("aria-label", inherit)
        assert reads == ["models"] and not errors and all(call["method"] == "GET" for call in others)
        return result
    finally:
        (out / (tag + ".json")).write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    p.add_argument("--qa", action="store_true")
    args = p.parse_args()
    dist = args.dist.resolve()
    assert (dist / "performance.html").exists() == args.qa
    args.out.mkdir(parents=True)
    result = dict(before=args.before, build="qa" if args.qa else "ordinary",
                  index=sha256((dist / "index.html").read_bytes()).hexdigest(), entries=[])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for tab in ("subagents", "policy"):
            for empty in ([False] if args.before else [False, True]):
                report = exercise(browser, dist, args.out, tab, args.before, empty)
                result["entries"].append(report)
                print(report, flush=True)
        browser.close()
    (args.out / "result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")
