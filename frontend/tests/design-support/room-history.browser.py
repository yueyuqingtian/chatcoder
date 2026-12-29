"""协作记录的真实虚拟列表与键盘回看，纯内存数据；不发协作请求。"""
from argparse import ArgumentParser
from copy import deepcopy
import json
from pathlib import Path
import runpy

from playwright.sync_api import sync_playwright

suite = runpy.run_path(str(Path(__file__).with_name("room-progress.browser.py")))
COUNT = 240


def history():
    room = suite["record"]("parallel")
    template = room["rounds"][0]
    rows = []
    for i in range(1, COUNT + 1):
        row = deepcopy(template)
        token = "苔藓标本" if i == 11 or i == 188 else "日常记录"
        row.update(id=i, prompt=f"{token}：样本第 {i} 组，请核对阅读位置。")
        row["started"] -= (COUNT - i) * 90000
        for job in row["jobs"]:
            job["job_id"] = f"r{i}-" + job["job_id"]
            job["text"] += "附注：对照同一条记录。" * (i % 4)
        rows.append(row)
    room.update(rounds=rows)
    return room


def run(args):
    out = args.out.resolve()
    out.mkdir(exist_ok=True, parents=True)
    report = dict(count=COUNT, rows={}, errors=[])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        room = history()
        if args.labels:
            # 最新轮的结果独特；搜索较早的成功记录时，摘要不能借用早期记录的 3/3。
            room["rounds"][-1]["jobs"][-1].update(state="failed", text="", error="演示复核服务暂时离线。")
        page, errors, calls = suite["fixture"]["open_room"](browser, args.dist, [room], args.dark, 1440, 900)
        loc = page.locator
        loc(".co-round-bar").first.wait_for(timeout=30000)
        page.wait_for_timeout(850)
        editor = loc(".co-composer textarea").first
        editor.fill("保留此草稿供回看")
        for width, height in [(1440,900),(640,660),(860,780)]:
            page.set_viewport_size(dict(width=width,height=height))
            page.wait_for_timeout(270)
            flow = loc(".co-flow")
            mounted = []
            for fraction in (.1,.5,.8,1):
                flow.hover()
                page.mouse.wheel(0, -600)
                page.wait_for_timeout(165)
                flow.evaluate(" (e,f) => e.scrollTop=(e.scrollHeight-e.clientHeight)*f", fraction)
                page.wait_for_timeout(310)
                state = flow.evaluate("""el=>{
                  const bounds=el.getBoundingClientRect();
                  const rows=Array.from(el.querySelectorAll('.co-round'));
                  const visible=rows.filter(r=>r.getBoundingClientRect().bottom>bounds.top &&
                    r.getBoundingClientRect().top<bounds.bottom);
                  return {mounted:rows.length,visible:visible.map(x=>Number(x.dataset.roundId)),
                    overflow:el.scrollWidth-el.clientWidth,root:document.documentElement.scrollWidth-innerWidth};
                }""")
                assert state["visible"] and 0 < state["mounted"] < 32, state
                assert state["overflow"] <= 1 and state["root"] == 0, state
                mounted.append(state)
            assert mounted[0]["visible"][0] < mounted[-1]["visible"][-1], mounted
            page.keyboard.press("Control+f")
            search = loc(".co-search-bar input").first
            search.fill("苔藓标本")
            loc(".co-search-bar [role=status]").get_by_text("1 / 2 轮",exact=True).wait_for()
            first = loc(".co-round.is-search-hit")
            first.wait_for()
            assert first.get_attribute("data-round-id") == "11"
            search.press("Enter")
            loc('.co-round.is-search-hit[data-round-id="188"]').wait_for()
            page.wait_for_timeout(310)
            if args.labels:
                label = "展开会话工具，最新轮：1 项失败，已完成 2 项，共 3 项"
                page.get_by_role("button", name=label, exact=True).wait_for(timeout=4000)
                report["latest"] = label
            page.screenshot(path=str(out / f"search-{width}.png"))
            search.press("Shift+Enter")
            loc('.co-round.is-search-hit[data-round-id="11"]').wait_for()
            search.press("Escape")
            loc(".co-search-bar").wait_for(state="hidden")
            assert editor.input_value() == "保留此草稿供回看" and editor.evaluate("e=>e===document.activeElement")
            report["rows"][width] = mounted
            print(width, [x["mounted"] for x in mounted], [x["visible"] for x in mounted], flush=True)
        report["errors"] = errors
        report["writes"] = sum(1 for x in calls if x["method"] != "GET")
        browser.close()
    (out / "history.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    assert not errors and not report["writes"]


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--labels",action="store_true")
    p.add_argument("--dark",action="store_true")
    run(p.parse_args())
