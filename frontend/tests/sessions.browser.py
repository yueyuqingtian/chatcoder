"""完整工作台目录与会话压测；仅测试本地 Vite 产物，所有 API/WS 都在内存中模拟。"""
from argparse import ArgumentParser
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qs, urlsplit, unquote
import json
import re
import runpy
from playwright.sync_api import sync_playwright


base = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
stamp = "2026-11-01T05:00:00Z"
sessions = [{"id": i, "project_id": 1, "title": f"工作记录 {i:02}", "model_id": None,
             "permission_mode": "agent", "approval_mode": "ask", "status": "active", "pinned": False,
             "side_parent_id": None, "fork_parent_id": None, "worktree_path": None,
             "created_at": stamp, "last_activity_at": stamp} for i in range(1, 31)]


def history(sid):
    turns, messages = [], []
    for i in range(1, 51):
        turn = sid * 1000 + i
        turns.append({"id": turn, "session_id": sid, "status": "completed",
                      "started_at": stamp, "completed_at": "2026-11-01T05:00:10Z"})
        for user in (True, False):
            text = f"整理清单 {i:02}" if user else f"摘要 {sid:02} 轮次 {i:02} 已保存。"
            messages.append({"id": sid * 10000 + len(messages) + 1, "session_id": sid, "thread_id": None,
                             "turn_id": turn, "sender_type": "user" if user else "agent", "sender_id": 1,
                             "msg_type": "text", "content": {"text": text}, "token_usage": 0, "created_at": stamp})
    return turns, messages


catalog = {s["id"]: history(s["id"]) for s in sessions}


def fixture(path):
    if path == "/api/sessions":
        return sessions
    if path == "/api/mcp-servers":
        return [{"id": 1, "name": "debugger", "is_active": True, "description": None,
                 "display_name": "模拟调试", "meta": None}]
    if path == "/api/microapps":
        return {"items": [], "total": 0}
    if path.endswith("/tree"):
        return {"path": "D:/sample/site", "children": []}
    if path.startswith("/api/git/"):
        if path.endswith(("/repos", "/stashes")):
            return []
        return {"available": False, "is_repo": False, "files": [], "branches": [], "repos": [], "entries": []}
    session = re.fullmatch(r"/api/sessions/(\d+)", path)
    if session:
        return sessions[int(session[1]) - 1]
    activity = re.fullmatch(r"/api/turns/sessions/(\d+)(.*)", path)
    if activity:
        sid, suffix = int(activity[1]), activity[2]
        turns, messages = catalog[sid]
        if not suffix:
            return turns
        if suffix == "/messages/page":
            return {"items": messages, "context": [], "has_before": False, "has_after": False,
                    "before_id": messages[0]["id"], "after_id": messages[-1]["id"],
                    "revision": 1, "boundary_turn_ids": []}
        if suffix == "/messages":
            return messages
        if suffix == "/usage":
            return {"total": 100, "context_window": 8000, "message_count": 100, "input": 50,
                    "cached_input": 0, "output": 50, "reasoning_output": 0, "agent_name": "测试"}
        if suffix == "/outline":
            return {"items": [{"message_id": item["id"], "turn_id":item["turn_id"], "text":item["content"]["text"],
                               "attachments": [], "refs": [], "created_at": stamp}
                              for item in messages[::2]], "revision": 1}
        if suffix == "/products":
            return {"files": []}
    return base(path, True)


def run(dist, out, legacy=False, mixed=False, heap=False, length=50, timings=False, scoped=False, trace=False, strict_tail=False):
    if strict_tail:
        assert trace
    if trace:
        assert timings
    if timings:
        assert heap
    if length != 50:
        assert heap and not mixed and 50 < length <= 1000
        for sid in range(1, 31):
            turns, messages = catalog[sid]
            for i in range(51, length + 1):
                turn = sid * 1000 + i
                turns.append({**turns[-1], "id": turn})
                for k in (0, 1):
                    text = f"整理清单 {i:02}" if not k else f"摘要 {sid:02} 轮次 {i:02} 已保存。"
                    messages.append({**messages[k], "id": sid * 10000 + len(messages) + 1,
                                     "turn_id": turn, "content": {"text": text}})
    out.mkdir(parents=True, exist_ok=True)
    errors, unexpected, samples = [], [], []
    paths, sockets, changed = Counter(), Counter(), Counter()

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            unexpected.append(url.scheme)
            return req.abort()
        if url.path.startswith("/api/"):
            paths[re.sub(r"/\d+(?=/|$)", "/:id", url.path)] += 1
            payload = fixture(url.path)
            if heap and url.path.endswith("/usage") and isinstance(payload, dict):
                payload = {**payload, "message_count": length * 2}
            if not legacy and re.fullmatch(r"/api/turns/sessions/\d+", url.path):
                assert url.query == "with_change_hint=true", url.query
                payload = [{**item, "has_write_records": False} for item in payload]
                if mixed:
                    payload[-1]["has_write_records"] = True
                    payload[-2]["has_write_records"] = None
                    payload[-3]["inherited"] = True
                    payload[-4].pop("has_write_records")
            search = re.fullmatch(r"/api/turns/sessions/(\d+)/messages/search", url.path)
            if search:
                sid = int(search[1])
                query = parse_qs(url.query)
                offset = "before_id" in query
                rows = catalog[sid][1]
                if query["q"] == ["重试"] and paths["/api/turns/sessions/:id/messages/search"] == 1:
                    return req.fulfill(json={"has_more": False})  # 无 items：显式进入可恢复的失败态
                if offset:
                    assert int(query["before_id"][0]) == rows[-3]["id"]
                hits = (rows[-3], rows[-5]) if offset else (rows[-1], rows[-3])
                payload = {"items": [{"id": r["id"], "turn_id": r["turn_id"], "snippet": r["content"]["text"]}
                                     for r in hits] if query["q"] != ["无此短语"] else [],
                           "has_more": not offset and query["q"] == ["摘要"], "before_id": hits[-1]["id"]}
            change = re.fullmatch(r"/api/turns/(\d+)/changes", url.path)
            if change:
                tid = int(change[1])
                changed[tid % 1000] += 1
                if mixed and tid % 1000 == 50:
                    payload = [{"path": "docs/sample.md", "action": "modified", "additions": 2,
                                "deletions": 1, "reviewed": False}]
            return req.fulfill(json=payload)
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1560, "height": 920}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: sockets.update(
            [re.sub(r"/\d+(?=/|$)", "/:id", urlsplit(ws.url).path)]))
        page.on("pageerror", lambda err: errors.append(str(err)[:220]))
        page.on("console", lambda msg: errors.append(msg.text[:220]) if msg.type == "error" else None)
        page.set_default_timeout(7500)
        page.goto("https://local.ui/index.html", wait_until="load", timeout=90000)
        page.locator(".wb-shell").wait_for()
        page.wait_for_timeout(800)
        try:
            titles = page.locator(".sb-session-title")
            if not titles.count():
                page.locator(".sb-project-name").first.click()
            for _ in range(2):
                if titles.count() >= 30:
                    break
                page.locator(".sb-more-btn").first.click()
                page.wait_for_timeout(300)
            assert titles.count() == 30, titles.count()
            checkpoints = []
            if heap:
                # 仅用本脚本新建、所有请求已拦截的页面。采样在切换计时窗口外，结果只表示回收后的保留量。
                cdp = page.context.new_cdp_session(page)
                page.evaluate("performance.setResourceTimingBufferSize(5000)")
                def snapshot(step):
                    page.wait_for_timeout(200)
                    cdp.send("HeapProfiler.collectGarbage")
                    usage = cdp.send("Runtime.getHeapUsage")
                    dom = cdp.send("Memory.getDOMCounters")
                    checkpoints.append(dict(step=step, usedBytes=usage["usedSize"],
                                            backingBytes=usage.get("backingStorageSize",0), **dom))
                snapshot(0)
            if timings:
                page.evaluate("""() => {
                  const now = () => Math.round((performance.now() - window.switched)*10)/10;
                  const observer = new MutationObserver(records => {
                    const p = window.ccTiming;
                    if (!p) return;
                    const flow = document.querySelector(".chat-panel .message-flow");
                    if (!flow) return;
                    const body = flow.textContent || "";
                    const first = flow.querySelector(".message-flow-virtual-item");
                    if (first && first.dataset.index !== p.mounted.at(-1)?.index) {
                      const current={ms:now(),index:first.dataset.index};
                      if(window.ccTrace){
                        const items=flow.querySelectorAll(".message-flow-virtual-item");
                        const last=items[items.length-1];
                        current.last=last.dataset.index;
                        current.n=items.length;
                        current.top=flow.scrollTop;
                        current.height=flow.clientHeight;
                        current.total=flow.scrollHeight;
                        current.start=first.offsetTop;
                        current.end=last.offsetTop+last.offsetHeight;
                        current.hidden=flow.classList.contains("is-positioning");
                        current.tail=body.includes(p.label);
                      }
                      p.mounted.push(current);
                    }
                    if (body.includes(p.label) && !p.ready) p.ready = now();
                    if (body.includes(p.label) && !flow.classList.contains("is-positioning") && !p.shown)
                      p.shown = now();
                  });
                  observer.observe(document.body, {subtree:true,childList:true,attributes:true,attributeFilter:["class"]});
                  const tasks = new PerformanceObserver(list => {
                    for(const task of list.getEntries()) if(window.ccTiming && task.startTime >= window.switched)
                      window.ccTiming.long.push([Math.round(task.startTime - window.switched),Math.round(task.duration)]);
                  });
                  tasks.observe({entryTypes:["longtask"]});
                  document.addEventListener("click",event => {
                    const title = event.target.closest(".sb-session-title");
                    if(!title)return;
                    const sid=title.textContent.match(/[0-9]+/)[0];
                    window.ccTiming={label:"摘要 "+sid+" 轮次 "+window.ccTurns,mounted:[],long:[]};
                  },true);
                }""")
                page.evaluate("n=>window.ccTurns=n", length)
                page.evaluate("value=>window.ccTrace=value", trace)
            for sid in range(1, 31):
                # 计时从实际标题 click 到新会话尾条第一次可见，不包括 Playwright 查找和自动滚动耗时。
                title = titles.filter(has_text=f"工作记录 {sid:02}").first
                title.evaluate("el=>el.addEventListener('click',()=>{window.switched=performance.now()},{once:true})")
                title.click()
                row = page.evaluate("""async ([sid,n])=>{
                    const end=performance.now()+6000;
                    const label='摘要 '+String(sid).padStart(2,'0')+' 轮次 '+n;
                    while(performance.now()<end){
                      await new Promise(ok=>requestAnimationFrame(ok));
                      const flow=document.querySelector('.chat-panel .message-flow:not(.is-positioning)');
                      if(!flow?.innerText.includes(label)) continue;
                      const marks=flow.innerText.match(/摘要 [0-9]{2} 轮次/g)||[];
                      const now=performance.now();
                      const path='/api/turns/sessions/'+sid;
                      const requests=performance.getEntriesByType("resource").filter(e=>
                        e.startTime>=window.switched&&e.name.includes(path)&&
                        (e.name.includes(path+"/messages/page")||e.name.includes(path+"?")));
                      const endMs=requests.length?Math.max(...requests.map(e=>e.responseEnd)):null;
                      return {sid, ms:Math.round((now-window.switched)*10)/10,
                        responseToVisibleMs:endMs==null?null:Math.round((now-endMs)*10)/10,
                        rows:flow.querySelectorAll('.message-flow-virtual-item').length,
                        mixed:marks.some(mark=>!label.startsWith(mark)),
                        overlaps:[...flow.querySelectorAll('.message-flow-virtual-item')].some((el,i,all)=>
                          i>0 && all[i-1].getBoundingClientRect().bottom > el.getBoundingClientRect().top+2),
                        overflow:flow.scrollWidth-flow.clientWidth};
                    }
                    return null;
                }""", [sid,length])
                assert row and not row["mixed"] and not row["overflow"] and not row["overlaps"], row
                if timings:
                    if trace:
                        row["settled"] = page.evaluate("""async () => {
                            await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok())));
                            const flow=document.querySelector(".chat-panel .message-flow:not(.is-positioning)");
                            if (!flow) return null;
                            const last=flow.querySelector(".message-flow-virtual-item:last-child");
                            const rect=flow.getBoundingClientRect(), line=last?.getBoundingClientRect();
                            return {last:last?.dataset.index, gap:flow.scrollHeight-flow.clientHeight-flow.scrollTop,
                                intersects:!!line && line.bottom>rect.top && line.top<rect.bottom};
                        }""")
                    row["timing"] = page.evaluate("""() => {
                      const p=window.ccTiming;
                      const requests=performance.getEntriesByType("resource").filter(r=>r.startTime>=window.switched)
                        .filter(r=>r.name.includes("/api/turns/")||r.name.includes("/tasks"))
                        .map(r=>[new URL(r.name).pathname.split("/").slice(-2).join("/"),
                          Math.round(r.startTime-window.switched),Math.round(r.responseEnd-window.switched)]);
                      return {ready:p?.ready,shown:p?.shown,mounted:p?.mounted,long:p?.long,requests};
                    }""")
                if strict_tail:
                    exits = [m for m in row["timing"]["mounted"] if not m["hidden"] and int(m["last"]) < length-1]
                    assert not exits, (sid, "估高校准卸载尾条", exits)
                    settled = row["settled"]
                    assert settled and settled.get("last") == str(length-1), (sid, "尾轮失效", settled)
                    assert settled["gap"] <= 2 and settled["intersects"], (sid, "尾轮脱离视口", settled)
                samples.append(row)
                if sid % 5 == 0:
                    if heap:
                        snapshot(sid)
                    print("已切换", row, flush=True)
            if heap:
                retained = checkpoints[-1]["usedBytes"] - checkpoints[0]["usedBytes"]
                later = checkpoints[-1]["usedBytes"] - checkpoints[3]["usedBytes"]
                times = sorted(r["ms"] for r in samples)
                report = dict(messages=length*2, checkpoints=checkpoints, retainedBytes=retained,
                              last15Bytes=later, p50=times[14], p95=times[28], max=times[-1],
                              errors=errors, unexpected=unexpected, samples=samples)
                (out / f"heap-{length*2}.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
                print("保留增量", retained, "后15次增量", later, "P50/P95", times[14], times[28], flush=True)
                assert len(samples) == 30 and not errors and not unexpected, (errors,unexpected)
                assert retained < 30 * 1024 * 1024, retained
                return
            # 快速交错，不等待前两次响应；最后只能读到第三次选择的会话。
            page.evaluate("""()=>{
              for(const index of [11, 26, 4]){
                const label='工作记录 '+String(index).padStart(2,'0');
                const el=Array.from(document.querySelectorAll('.sb-session-title')).find(n=>n.innerText.trim()===label);
                el.click();
              }
            }""")
            page.locator(".chat-panel .message-flow").get_by_text("摘要 04 轮次 50", exact=False).first.wait_for()
            page.wait_for_timeout(350)
            assert not re.search(r"摘要 (?!04)\d+ 轮次", page.locator(".chat-panel .message-flow").first.inner_text())
            # 菜单由单独的浮层提交。追踪首次挂载起所有可见与被替换的读者，
            # 不把 click 返回时恰好还没提交浮层误作缺项，也不允许短暂挂错会话。
            action_trace = None
            if scoped:
                page.evaluate("""()=>{
                  const selector='[data-session-action="reader"]';
                  const ids=new Set();
                  let peak=0, clickAt=null, firstAt=null;
                  const mark=()=>{clickAt=performance.now()};
                  document.querySelector(".titlebar-more-btn").addEventListener("click",mark,{once:true,capture:true});
                  const record=node=>{
                    if(!node.matches?.(selector))return;
                    ids.add(node.getAttribute("data-session-id"));
                    firstAt??=performance.now();
                  };
                  const collect=changes=>{
                    for(const change of changes){
                      if(change.type==="attributes" && change.target.matches(selector) && change.oldValue!=null)
                        ids.add(change.oldValue);
                      for(const child of change.addedNodes){
                        record(child);
                        child.querySelectorAll?.(selector).forEach(record);
                      }
                    }
                    const rows=document.querySelectorAll(selector);
                    peak=Math.max(peak,rows.length);
                    rows.forEach(record);
                  };
                  const watch=new MutationObserver(collect);
                  watch.observe(document.body,{subtree:true,childList:true,attributes:true,
                    attributeOldValue:true,attributeFilter:["data-session-id"]});
                  window.readActionTrace=()=>{
                    collect(watch.takeRecords());
                    watch.disconnect();
                    return {ids:[...ids],peak,firstMs:clickAt==null||firstAt==null?null:Math.round(firstAt-clickAt)};
                  };
                }""")
            page.locator(".titlebar-more-btn").click()
            if scoped:
                action = page.locator('[data-session-action="reader"]')
                immediate=action.count()
                action.first.wait_for(state="visible",timeout=2000)
                action_trace=page.evaluate("window.readActionTrace()")
                action_trace["immediate"]=immediate
                print("阅读动作首挂",action_trace,flush=True)
                assert action_trace["ids"]==["4"] and action_trace["peak"]==1,action_trace
                assert action.count() == 1 and action.get_attribute("data-session-id") == "4"
                action.focus()
                action.press("Enter")
            else:
                page.get_by_text("切换阅读索引", exact=True).click()
            page.locator(".reader-scroll").wait_for()
            page.locator(".reader-round").last.click()
            page.locator(".chat-panel .message-flow-outer").wait_for()
            page.wait_for_timeout(450)
            if mixed:
                page.locator(".chat-panel .tcc-count").last.wait_for()
            page.screenshot(path=str(out / "session.png"))
            page.locator('.chat-panel [data-text-renderer="vue"]').first.wait_for()
            page.keyboard.press("Control+f")
            finder = page.get_by_role("search", name="查找会话")
            field = finder.get_by_role("textbox", name="搜索消息内容")
            field.wait_for()
            assert field.evaluate("e=>document.activeElement===e")
            field.fill("重试")
            finder.get_by_text("查找失败", exact=True).wait_for()
            finder.get_by_role("button", name="重试").click()
            finder.get_by_text("1/2", exact=True).wait_for()
            field.fill("无此短语")
            finder.get_by_text("无结果", exact=True).wait_for()
            field.fill("摘要")
            finder.get_by_text("1/2+", exact=True).wait_for()
            field.press("Enter")
            finder.get_by_text("2/2+", exact=True).wait_for()
            field.press("Shift+Enter")
            finder.get_by_text("1/2+", exact=True).wait_for()
            finder.get_by_role("button", name="更多结果").click()
            finder.get_by_text("2/3", exact=True).wait_for()
            page.keyboard.press("Control+f")
            assert field.evaluate("e=>e.selectionEnd-e.selectionStart") == 2
            page.screenshot(path=str(out / "search.png"))
            field.press("Escape")
            finder.wait_for(state="detached")
            assert page.evaluate("document.activeElement.classList.contains('message-flow')")
            print("查找通过：失效重试、无结果、跳转、分页去重、选中与 Esc", flush=True)
        except BaseException:
            print("失败时的界面", page.locator("body").inner_text()[:620], errors[:4], flush=True)
            page.screenshot(path=str(out / "session-failure.png"))
            raise
        finally:
            browser.close()

    times = sorted(r["ms"] for r in samples)
    result = {"errors": errors, "unexpected": unexpected, "p50": times[14], "p95": times[28],
              "max": times[-1], "apiReads": paths, "ws": sockets, "samples": samples, "changesByTurn": changed, "actionTrace": action_trace}
    print("30 会话切换", {k: result[k] for k in ["p50", "p95", "max"]}, errors[:4], unexpected[:2])
    (out / ("sessions-legacy.json" if legacy else "sessions-mixed.json" if mixed else "sessions.json")).write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")
    assert len(samples) == 30 and not errors and not unexpected
    if mixed:
        assert set(changed) == {47, 48, 49, 50} and min(changed.values()) >= 30, changed
    elif not legacy:
        assert paths["/api/turns/:id/changes"] == 0
    else:
        assert paths["/api/turns/:id/changes"] >= 300


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--legacy", action="store_true")
    parser.add_argument("--mixed", action="store_true")
    parser.add_argument("--heap", action="store_true")
    parser.add_argument("--turns", type=int, default=50)
    parser.add_argument("--timings", action="store_true")
    parser.add_argument("--scoped", action="store_true")
    parser.add_argument("--trace", action="store_true", help="采样换窗时布局，额外读几何，不能作性能基准")
    parser.add_argument("--strict-tail", action="store_true")
    args = parser.parse_args()
    run(args.dist.resolve(), args.out.resolve(), args.legacy, args.mixed, args.heap, args.turns,args.timings,args.scoped,args.trace,args.strict_tail)
