"""印笺 · 离线协作状态实屏矩阵。复用设计主线夹具；不访问账号、模型、文件或真实工作区。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy
import time

from playwright.sync_api import sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parents[1] / "design" / "room.browser.py"))
SCENES = ["relay", "failed", "approval", "plan", "parallel", "queue"]
SIZES = [(1440, 900), (860, 780), (718, 760), (640, 660)]


def record(key):
    room = fixture["sample_room"]()
    now = int(time.time() * 1000)
    members = room["members"]
    roles = ["梳理", "实现", "复核"]
    names = ["整理阅读记录", "恢复上次阅读位置", "核对跨设备显示"]
    replies = ["阅读器以章节编号和段落索引保存位置。", "已在本地记录阅读位置，重新打开章节时会恢复到上次阅读的段落。",
               "复核完成：空章节、已删除章节会从第一段开始。"]
    active = key in ("relay", "queue", "approval")
    mode = "orchestrated" if key == "plan" else "parallel" if key == "parallel" else "relay"
    states = (["done", "running", "queued"] if active else
              ["done", "failed", "stopped"] if key in ("failed", "plan") else ["done"] * 3)
    jobs, steps = [], []
    for i, m in enumerate(members):
        state = states[i]
        info = dict(agent=m["agent"], role_name=roles[i], job_id=f"job-{i}")
        job = dict(**info, state=state, model_name=m["name"], effort="medium", stage="回复中", tools=[],
                   text="", continued=False, step_id=f"s{i}")
        if state in ("done", "running", "failed"):
            job.update(started=now - 36000 + 9000 * i, input=2200, window=m["window"])
        if state == "done":
            job.update(text=replies[i], ended=now - 27000 + 9000 * i)
            if i == 0:
                job.update(plan=[dict(status="completed", step="核对章节标识")],
                           tools=[dict(key="preview", name="read_file", kind="read", state="done",
                                       started=now - 35000, ended=now - 34000, path="example.md", args="{}",
                                       output="第二章：还没有结束的航程。")])
        elif state == "running":
            job["text"] = "正在对照每一章的段落位置。"
        elif state == "failed":
            job.update(ended=now - 12000, error="演示服务暂未响应，未收到完整结果。")
        elif state == "stopped" and key == "plan":
            job.update(error="前置依赖步骤未完成，已跳过本步骤")
        jobs.append(job)
        steps.append(dict(**info, id=f"s{i}", role_key=m["agent"], title=names[i], instructions="",
                          status=state if state != "stopped" else "skipped", depends_on=[f"s{i-1}"] if i else [],
                          acceptance="在长章节和空文档之间来回切换，阅读位置仍能在同一段落恢复。" if i == 1 else ""))
    row = dict(id=901, rev=3, prompt="重新打开《海岛札记》时，回到上次阅读的段落。", started=now-36000,
               running=active, jobs=jobs, mode=mode)
    if key == "plan":
        row["plan"] = dict(planner=members[0]["agent"], summary="确定数据格式后再恢复读者的位置。", steps=steps)
    if key == "approval":
        row["pending"] = dict(id="pending-1", label="选择阅读器模式", agent=members[1]["agent"],
                              detail=dict(kind="question", questions=[dict(question="默认使用哪种阅读模式？",
                                                                           options=["翻页", "滚动"], allow_custom=False)]))
        row["pending_list"] = [row["pending"]]
    queue = [dict(id=f"q{x}", prompt="补充情景：" + f"第 {x+1} 章 · " + "跨窗口调整字号前后核对锚点。" * 3,
                  targets=[m["agent"] for m in members], mode="parallel" if x % 2 else "relay", created=now - 2000 + x)
             for x in range(8 if key == "queue" else 1 if key == "relay" else 0)]
    room.update(running=active, waiting=key == "approval", active_mode=mode, default_mode=mode,
                queued=len(queue), queue=queue, rounds=[row],
                active=[dict(agent=members[1]["agent"], stage="回复中", tools=0)] if active else [],
                active_targets=[m["agent"] for m in members] if active else [])
    return room


MEASURE = """() => {
  const box = el => el && [el.getBoundingClientRect().width,el.getBoundingClientRect().height].map(Math.round);
  const read = s => box(document.querySelector(s));
  const issues = Array.from(document.querySelectorAll(
    '.co-round-bar,.co-pipe-pill,.co-orch-step,.co-job-queued,.co-error-card,.co-queue-item,.co-queue .cc-queue-ops button,.co-approval'
  )).filter(el=>el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
    .map(el => [el.className,el.clientWidth,el.scrollWidth]);
  return {width: innerWidth, theme:document.documentElement.dataset.theme, root:document.documentElement.scrollWidth-innerWidth,
    dial:document.querySelector('.co-round-caption')?.innerText,
    ratio:document.querySelector('.co-round-ratio')?.innerText,
    returnGap:(()=>{
      const jump=document.querySelector('.co-flow-wrap>.flow-scroll-bottom-btn'), body=document.querySelector('.co-flow>.co-width');
      if (!jump || !body)return null;
      return Math.round(jump.getBoundingClientRect().left-body.getBoundingClientRect().right+parseFloat(getComputedStyle(body).paddingRight));
    })(),
    room:read('.co-main'), capsuleSpace:(()=>{
      const bar=document.querySelector('.co-flow-wrap>.tcard-shell.is-capsule');
      const flow=document.querySelector('.co-flow');
      const column=document.querySelector('.co-flow>.co-width');
      if(!bar || !flow || !column)return null;
      const r=bar.getBoundingClientRect(), edge=column.getBoundingClientRect();
      return Math.round(Math.max(flow.getBoundingClientRect().top-r.bottom,r.left-edge.right));
    })(), route:read('.co-round-bar'), queue:read('.co-queue'), flow:read('.co-flow'),
    composer:read('.co-composer'), issues,
    brief:document.querySelector('.co-round-brief')?.innerText,
    forced:matchMedia('(forced-colors: active)').matches,reduced:matchMedia('(prefers-reduced-motion: reduce)').matches};
}"""


def run(args):
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    report = dict(bundle=args.dist.name, before=args.before, overlay=bool(args.css), frames={}, checks={}, errors=[])
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        for scene in args.scenes or SCENES:
            room = record(scene)
            if args.peek and scene == "queue":
                room["queue"][-1]["prompt"] = "第四节：\n" + "白桦林里看星空。" * 4800 + "回到原处。"
            page, errors, calls = fixture["open_room"](b, args.dist.resolve(), [room], args.dark, *SIZES[0])
            if args.legacy:
                page.goto("http://local.ui/index.html?legacy=1", timeout=90000)
                assert page.locator(".wb-shell").count() == 0
            loc = page.locator
            if args.forced:
                page.emulate_media(forced_colors="active", contrast="more")
            if args.css:
                page.add_style_tag(path=str(args.css.resolve()))
            loc(".co-round-bar").first.wait_for(timeout=20000)
            page.wait_for_timeout(385)

            def save():
                (out / "progress.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")

            def shot(tag):
                page.wait_for_timeout(195)
                name = f"{scene}-{tag}-{page.viewport_size['width']}"
                report["frames"][name] = page.evaluate(MEASURE)
                page.screenshot(path=str(out / f"{name}.png"))
                save()

            print(scene, loc(".co-round-bar").inner_text()[:170], errors[:2], flush=True)
            if not args.before:
                loc(".co-round-brief").wait_for()
                assert loc(".co-round-brief").inner_text().strip()
            def check_label(caption, done):
                if not args.labels:
                    return
                label = f"展开会话工具，最新轮：{caption}，已完成 {done} 项，共 3 项"
                page.get_by_role("button", name=label, exact=True).wait_for(timeout=4000)

            if args.dial:
                expected = {"relay": "实现 · 回复中", "queue":"实现 · 回复中", "failed": "1 项失败", "plan": "1 项失败",
                            "approval":"等你确认", "parallel":"全部完成"}
                check_label(expected[scene], 3 if scene == "parallel" else 1)
                assert loc(".co-round-caption").inner_text() == expected[scene]
                assert loc(".co-round-ratio").inner_text() == ("3/3" if scene == "parallel" else "1/3")
            for w, h in SIZES:
                page.set_viewport_size(dict(width=w, height=h))
                page.wait_for_timeout(270)
                shot("result")
                if scene in ("relay", "plan", "parallel", "failed"):
                    loc(".co-flow").hover()
                    page.mouse.wheel(0, -3000)
                    page.wait_for_timeout(220)
                    loc(".co-round-bar").evaluate("el=>el.scrollIntoView({block:'start',behavior:'instant'})")
                    shot("route")
                    page.mouse.wheel(0, 3000)
                    page.wait_for_timeout(200)

            checks = report["checks"][scene] = {}

            def focus(target):
                page.mouse.move(2, 2)
                page.keyboard.press("Tab")
                if target.evaluate("e=>!!e.closest('.co-flow')"):
                    loc(".co-flow").hover()
                    page.mouse.wheel(0, -2200)
                    page.wait_for_timeout(240)
                    page.mouse.move(2, 2)
                    target.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
                target.focus()
                page.wait_for_timeout(165)
                info = target.evaluate("""el=>{
                  const s=getComputedStyle(el), r=el.getBoundingClientRect();
                  const top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
                  return {key:el.matches(':focus-visible'), hit:el.contains(top),
                    outline:s.outlineStyle,ink:s.outlineColor, width:s.outlineWidth,top:top?.className};
                }""")
                assert info["key"] and info["hit"] and info["outline"] != "none", (scene, info)
                return info

            if not args.before:
                if scene == "relay":
                    # 单独记录纯键盘从排队区反向导航，避免把程序化 focus 当用户操作。
                    loc(".co-queue [data-interrupt=true]").first.focus()
                    history = []
                    for _ in range(32):
                        page.keyboard.press("Shift+Tab")
                        page.wait_for_timeout(60)
                        hist = page.evaluate("""() => {
                            const e=document.activeElement, box=e.getBoundingClientRect();
                            return {route:e.matches('.co-pipe-pill'),cls:e.className,
                                    visible:e.contains(document.elementFromPoint(box.left+box.width/2,box.top+box.height/2))};
                        }""")
                        history.append(hist)
                        if hist["route"]:
                            break
                    checks["keyboard"] = history
                    assert history[-1]["route"] and all(x["visible"] for x in history), history
                    shot("keyboard")
                if scene in ("relay", "queue"):
                    assert "等待 Antigravity 交接" in loc(".co-queued-hint").inner_text()
                    assert loc(".co-queue-caption").is_visible()
                    if args.current:
                        assert "停止本轮" in loc(".co-queue-caution").inner_text()
                    button = loc(".co-queue [data-interrupt=true]").last
                    checks["queue"] = focus(button)
                    assert "停止本轮" in button.get_attribute("aria-label")
                    checks["scroll"] = loc(".co-queue").evaluate("el=>[el.scrollHeight,el.clientHeight,el.scrollTop]")
                    if scene == "queue":
                        assert checks["scroll"][2] > 0
                    shot("queue-focus")
                    if args.peek and scene == "queue":
                        target = loc(".co-queue-peek").last
                        checks["openButton"] = focus(target)
                        before = loc(".co-queue").evaluate("e=>e.scrollTop")
                        page.keyboard.press("Enter")
                        detail = loc(".co-queue-reading")
                        detail.wait_for()
                        assert detail.text_content() == room["queue"][-1]["prompt"]
                        assert target.evaluate("e=>e===document.activeElement")
                        page.keyboard.press("Tab")
                        assert detail.evaluate("e=>e===document.activeElement")
                        detail.press("End")
                        page.wait_for_timeout(430)
                        checks["read"] = detail.evaluate("""e=>({scroll:e.scrollTop, width:e.clientWidth, full:e.scrollWidth,
                            clipped:e.scrollWidth>e.clientWidth+1,bottom:e.getBoundingClientRect().bottom-
                            e.closest('.co-queue').getBoundingClientRect().bottom})""")
                        assert not checks["read"]["clipped"] and checks["read"]["scroll"] > 0 and checks["read"]["bottom"] <= 1
                        shot("reading")
                        detail.press("Escape")
                        detail.wait_for(state="hidden")
                        assert target.evaluate("e=>e===document.activeElement")
                        assert abs(before-loc(".co-queue").evaluate("e=>e.scrollTop"))<=2
                        # 点击预览不触发任何变更；同一消息仍在，轮询变序后按最新顺序显示。
                        target.click()
                        detail.wait_for()
                        target.click()
                        detail.wait_for(state="hidden")
                        expected = room["queue"][-1]["prompt"][:24]
                        room["queue"] = list(reversed(room["queue"]))
                        page.wait_for_function("""piece=>document.querySelector('.co-queue-peek')?.textContent.startsWith(piece)""",
                                               arg=expected, timeout=12000)
                        checks["reordered"] = True
                if scene == "approval":
                    assert "等你确认" in loc(".co-round-brief").inner_text()
                    checks["review"] = focus(loc(".co-approval-actions button").first)
                    shot("pending-focus")
                if scene in ("relay", "failed", "plan"):
                    index = 2 if scene == "plan" else 1
                    button = loc(".co-pipe-pill").nth(index)
                    checks["route"] = focus(button)
                    page.keyboard.press("Enter")
                    anchor = loc(f"#co-901-job-{index}")
                    anchor.wait_for()
                    page.wait_for_timeout(300)
                    assert anchor.evaluate("el => el.classList.contains('is-located')"), anchor.inner_text()[:90]
                    if scene == "plan":
                        if args.current:
                            assert "已跳过" in button.inner_text()
                        assert loc(".co-compact-jobs-toggle").get_attribute("aria-expanded") == "true"
                    shot("located")
                if scene == "failed":
                    retry = loc(".co-error-card").get_by_role("button", name="立即重试")
                    checks["retry"] = focus(retry)
                    assert "未完成" in loc(".co-failure-copy").inner_text()
                    shot("retry-focus")
                if scene == "parallel":
                    page.set_viewport_size(dict(width=1880, height=990))
                    page.wait_for_timeout(345)
                    button = loc(".co-compare-toggle")
                    button.wait_for()
                    initial = button.get_attribute("aria-pressed")
                    checks["toggle"] = focus(button)
                    page.keyboard.press("Enter")
                    assert button.get_attribute("aria-pressed") != initial
                    shot("columns")
                    page.keyboard.press("Enter")
                    assert button.get_attribute("aria-pressed") == initial
                    fold = loc(".turn-worktime.clickable").first
                    checks["process"] = focus(fold)
                    old = fold.get_attribute("aria-expanded")
                    page.keyboard.press("Space")
                    assert fold.get_attribute("aria-expanded") != old
                    shot("review")
                    page.keyboard.press("Enter")
                    assert fold.get_attribute("aria-expanded") == old

                if args.dial and scene in ("relay","failed","approval","queue"):
                    page.set_viewport_size(dict(width=640,height=550))
                    page.wait_for_timeout(345)
                    shot("short")
                    assert loc(".co-flow").evaluate("e=>e.clientHeight>60")
                    page.set_viewport_size(dict(width=640,height=660))
                    page.wait_for_timeout(300)
                if args.dial and scene == "relay":
                    dial = loc(".tcard-capsule").first
                    check_label("实现 · 回复中", 1)
                    checks["dial"] = focus(dial)
                    page.keyboard.press("Enter")
                    panel = loc('.tcard-card[role=region]')
                    panel.wait_for()
                    page.wait_for_timeout(490)
                    assert loc(".tcard-sec-head:focus-visible").count() == 1
                    assert "1/3 完成" in panel.inner_text()
                    member_plan = panel.locator(".tcard-sec-head").filter(has_text="执行计划")
                    assert "1 / 1" in member_plan.inner_text()
                    if member_plan.get_attribute("aria-expanded") != "true":
                        member_plan.focus()
                        page.keyboard.press("Enter")
                    panel.get_by_text("核对章节标识",exact=True).wait_for()
                    shot("panel")
                    if loc(".tcard-shell.is-floating").count():
                        page.keyboard.press("Escape")
                    else:
                        panel.get_by_role("button", name="收起为胶囊").press("Enter")
                    page.wait_for_timeout(525)
                    assert loc(".tcard-capsule:focus-visible").count() == 1
                    assert not loc(".tcard-card").count()
                    shot("panel-closed")
                if args.current and scene == "relay":
                    # 不合成 DOM。只更新内存接口返回值，等待真实页面轮询处理新状态。
                    row = room["rounds"][0]
                    composer = loc(".co-composer textarea").first
                    composer.fill("草稿：补充一项回归")
                    row.update(rev=4)
                    row["jobs"][1].update(state="done", ended=int(time.time()*1000), text="阅读位置已保存。")
                    row["jobs"][2].update(state="running", stage="处理中", started=int(time.time()*1000))
                    brief = loc(".co-round-brief")
                    brief.get_by_text("复核 · 处理中", exact=True).wait_for(timeout=12000)
                    assert "2/3" in loc(".co-round-frac").inner_text()
                    if args.dial:
                        check_label(loc(".co-round-caption").inner_text(), 2)
                        assert loc(".co-round-ratio").inner_text() == "2/3"
                        assert "复核" in loc(".co-round-caption").inner_text()
                    shot("handoff")
                    row.update(rev=3)
                    row["jobs"][2]["stage"] = "正在连接"
                    point = len(calls)
                    for _ in range(60):
                        if any(x["path"].endswith("/rooms/73") for x in calls[point:]):
                            break
                        page.wait_for_timeout(100)
                    assert any(x["path"].endswith("/rooms/73") for x in calls[point:])
                    page.wait_for_timeout(180)
                    assert "复核 · 处理中" in brief.inner_text()
                    row.update(rev=5, running=False)
                    row["jobs"][2].update(state="done", text="已复核。", ended=int(time.time()*1000))
                    room.update(running=False, active=[], queue=[], queued=0)
                    brief.get_by_text("全部完成", exact=True).wait_for(timeout=12000)
                    loc(".co-queue").wait_for(state="hidden")
                    assert composer.input_value() == "草稿：补充一项回归"
                    if args.dial:
                        check_label("全部完成", 3)
                        assert loc(".co-round-ratio").inner_text() == "3/3"
                        assert loc(".co-round-caption").inner_text() == "全部完成"
                    checks["revisions"] = [3, 4, "ignored-3", 5]
                    shot("complete")
            report["errors"] += errors
            checks["writes"] = sum(1 for r in calls if r["method"] != "GET")
            save()
            page.close()
        b.close()
    issues = {k:v["issues"] for k,v in report["frames"].items() if v["root"] or v["issues"]}
    print("frames", len(report["frames"]), "clipped", issues, "errors", report["errors"][:3])
    assert not report["errors"]
    assert not any(c["writes"] for c in report["checks"].values())
    if not args.before:
        assert not issues, issues
        assert not any((x["capsuleSpace"] or 0) < 0 for x in report["frames"].values())
        if args.dial:
            assert not any((x["returnGap"] or 0) < 0 for x in report["frames"].values())


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    p.add_argument("--current", action="store_true")
    p.add_argument("--dial", action="store_true")
    p.add_argument("--labels", action="store_true")
    p.add_argument("--peek", action="store_true")
    p.add_argument("--legacy", action="store_true")
    p.add_argument("--dark", action="store_true")
    p.add_argument("--forced", action="store_true")
    p.add_argument("--css", type=Path)
    p.add_argument("--scenes", nargs="+", choices=SCENES)
    run(p.parse_args())
