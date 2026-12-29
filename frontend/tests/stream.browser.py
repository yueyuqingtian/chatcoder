"""真实聊天组件的可复现滚动/事件回放。dist 需开启 CHATCODER_PERF_FIXTURE。"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright

JS = r"""async input => {
  const {moving, manual} = typeof input === "boolean" ? {moving:input,manual:false} : input;
  const el = document.querySelector('.perf-main .message-flow');
  if (!el) throw new Error("未找到真实消息流");
  el.scrollTop = el.scrollHeight;
  await new Promise(done => setTimeout(done, 200));
  const tasks = [], times = [];
  const po = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => e.duration)));
  po.observe({entryTypes: ['longtask']});
  let tokens = 0, tools = 0, s = performance.now(), prev = s;
  if (moving) QA.start();
  // 保留不带滚轮信号的强制滚动对照，另测主动离底。不可将二者直接比较。
  if (manual) el.dispatchEvent(new WheelEvent("wheel", {deltaY:-450,bubbles:true}));
  let maxDistance = 0;
  const elapsed = await new Promise(resolve => {
    function run(){
      const now = performance.now(), age = now - s;
      if(moving){
        const t = Math.floor(age * .15), h = Math.floor(age * .02);
        QA.send(t - tokens, h - tools); tokens = t; tools = h;
      }
      el.scrollTop = el.scrollHeight - el.clientHeight - 2500 - (age < 2100 ? age : 4200 - age) * 12;
      if (manual) maxDistance = Math.max(maxDistance, el.scrollHeight - el.clientHeight - el.scrollTop);
      times.push(now - prev);
      prev = now;
      if (age > 4200) resolve(age); else requestAnimationFrame(run);
    }
    requestAnimationFrame(run);
  });
  po.disconnect(); times.shift(); times.sort((a,b) => a-b);
  const data = {
    moving, manual, maxDistance, visibility: document.visibilityState, elapsed: Math.round(elapsed),
    fps: Math.round(10000*times.length/elapsed)/10,
    median: times[Math.floor(times.length*.5)], p95: times[Math.floor(times.length*.95)], max: times.at(-1),
    longTotal: tasks.length, dom: el.querySelectorAll('*').length,
    rows: el.querySelectorAll('.message-flow-virtual-item').length, scrollHeight: el.scrollHeight,
    tokenEvents: tokens, toolEvents: tools, overflows: el.scrollWidth - el.clientWidth,
  };
  if (moving) QA.stop();
  return data;
}"""



GEOMETRY = r"""async () => {
  const el = document.querySelector('.perf-main .message-flow');
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const stats = {samples: 0, hidden: 0, overlaps: 0, gaps: 0, disorder: 0,
    maxOverlap: 0, maxGap: 0, outside: 0, minMounted: Infinity, examples: []};
  QA.start();
  const seen = new Set();
  for(let i = 0; i < 96; i++) {
    // 前后滚动、高速跳转与尾部增量同时进行。几何检查会读取布局，不能混入 FPS 测试。
    QA.send(6,1);
    const fraction = i < 16 ? ((i * 7) % 13) / 12 : .98 - Math.abs((i % 40) - 20) * .011;
    el.dispatchEvent(new WheelEvent("wheel", {deltaY:-450, bubbles:true}));
    el.scrollTop = (el.scrollHeight - el.clientHeight) * fraction;
    await frame(); await frame(); await frame();
    const viewport = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll('.message-flow-virtual-item')].map(node => ({
      id:Number(node.dataset.index), rect:node.getBoundingClientRect()
    }));
    stats.minMounted = Math.min(stats.minMounted, rows.length);
    stats.samples++;
    const visible = rows.filter(r => r.rect.bottom > viewport.top && r.rect.top < viewport.bottom);
    if (!visible.length) stats.hidden++;
    visible.forEach(row=>seen.add(row.id));
    if (el.scrollWidth > el.clientWidth) stats.outside++;
    for (let j=1; j<rows.length; j++) {
      const a = rows[j-1], b = rows[j];
      if (a.id + 1 !== b.id) stats.disorder++;
      if (a.rect.bottom < viewport.top || b.rect.top > viewport.bottom) continue;
      const gap = +(b.rect.top - a.rect.bottom).toFixed(3);
      if (gap > 1.01) stats.gaps++;
      if (gap < -1.01) stats.overlaps++;
      if (Math.abs(gap) > 1.01 && stats.examples.length < 5) stats.examples.push({i,id:b.id,gap});
      stats.maxOverlap = Math.max(stats.maxOverlap, -gap);
      stats.maxGap = Math.max(stats.maxGap, gap);
    }
  }
  QA.stop();
  return {...stats,distinct:seen.size};
}"""

def profile_pressure(page, out):
    """只对本脚本启动的离线 Chromium 假页面采样。不保存原始帧、源码或 URL。"""
    from collections import Counter
    cdp = page.context.new_cdp_session(page)
    cdp.send("Performance.enable")
    cdp.send("Profiler.enable")
    cdp.send("Profiler.setSamplingInterval", {"interval": 1250})

    def metrics():
        return {e["name"]: e["value"] for e in cdp.send("Performance.getMetrics")["metrics"]}

    samples = []
    for index in range(2):
        start = metrics()
        cdp.send("Profiler.start")
        run = page.evaluate(JS, True)
        profile = cdp.send("Profiler.stop")["profile"]
        end = metrics()
        own, chunks, lines = Counter(), Counter(), Counter()
        for node in profile["nodes"]:
            frame = node["callFrame"]
            name = frame["functionName"] or "(anonymous)"
            own[name] += node.get("hitCount", 0)
            url = frame["url"]
            chunk = Path(urlsplit(url).path).name if url.startswith("https://local.ui/assets/") else "(browser)"
            chunks[chunk] += node.get("hitCount", 0)
            if chunk != "(browser)":
                lines[(chunk, name, frame["lineNumber"] + 1)] += node.get("hitCount", 0)
        stats = {key:round(end[key]-start[key], 4) for key in [
            "LayoutCount","RecalcStyleCount","LayoutDuration","RecalcStyleDuration","ScriptDuration","TaskDuration",
        ] if key in start and key in end}
        row = {"index": index, "measuredWithProfiler": run, "topFunctions": own.most_common(18),
               "chunks": chunks.most_common(10), "stats":stats, "lines":lines.most_common(8)}
        samples.append(row)
        print(index, stats, own.most_common(5), flush=True)
    cdp.send("Profiler.disable")
    cdp.detach()
    (out / "profile.json").write_text(json.dumps(samples,indent=2,ensure_ascii=False), encoding="utf8")


def run(dist, out, canonical=False, reader=False, profile=False, geometry=False, manual=False):
    assert (dist / "performance.html").is_file()
    errors, runs = [], []
    out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 925}, service_workers="block")

        def local(req):
            url = urlsplit(req.request.url)
            if url.hostname != "local.ui":
                return req.abort()
            f = (dist / unquote(url.path.lstrip("/"))).resolve()
            if not f.is_file() or not f.is_relative_to(dist):
                return req.abort()
            return req.fulfill(path=f)

        page.route(re.compile(r"^https?://"), local)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda error: errors.append(str(error)[:250]))
        page.goto("https://local.ui/performance.html" + ("?reader=1" if reader else ""), wait_until="load", timeout=90000)
        page.wait_for_function("typeof window.QA === 'object'", timeout=30000)
        page.wait_for_timeout(900)
        if canonical:
            if reader:
                page.locator(".reader-scroll").wait_for()
            replay_path = Path(__file__).resolve().parents[2] / "tools" / "bench-replay.cjs"
            fixture = json.loads(subprocess.check_output(["node", str(replay_path), "--json"], encoding="utf-8"))
            for mode in ("anchor", "scroll", "follow"):
                if reader and mode == "follow":
                    result = page.evaluate("""async ([data, mode]) => {
                      const observed = {stream: false, tool: false};
                      const watch = new MutationObserver(() => {
                        const body = document.querySelector('.reader-stream');
                        if (body?.querySelector('.reader-excerpt')?.textContent.includes('预览预览')) observed.stream = true;
                        if (body?.querySelector('.reader-tool')?.textContent.includes('QA')) observed.tool = true;
                      });
                      watch.observe(document.querySelector('.reader-scroll'), {childList:true,subtree:true,characterData:true});
                      const report = await QA.replay(data, mode);
                      watch.disconnect();
                      return {...report, observed};
                    }""", [fixture, mode])
                    assert all(result["observed"].values()), result
                    page.screenshot(path=str(out / "reader.png"))
                elif not reader and mode == "follow":
                    result = page.evaluate("""async ([data,mode])=>{
                      let live = false;
                      const watch = new MutationObserver(() => {
                        const p = document.querySelector('.md-body-stream [data-text-renderer="vue"]');
                        if (p && p.innerText.includes('预览预览')) live = true;
                      });
                      watch.observe(document.body, {childList:true,subtree:true,characterData:true});
                      const report = await QA.replay(data, mode);
                      watch.disconnect();
                      return {...report, live};
                    }""", [fixture, mode])
                    assert result["live"], result
                else:
                    result = page.evaluate("([data, mode]) => QA.replay(data, mode)", [fixture, mode])
                print(result, flush=True)
                runs.append(result)
            if reader:
                assert not page.locator(".perf-main .message-flow-outer").count()
                page.locator(".reader-row").last.get_by_role("button").click()
                page.locator(".perf-main .message-flow-outer").wait_for()
            browser.close()
            (out / ("reader.json" if reader else "replay.json")).write_text(json.dumps(dict(runs=runs, errors=errors), indent=2), encoding="utf-8")
            assert not errors, errors
            for r in runs:
                assert r["ordered"] and r["matches"] and not r["overflow"], r
                assert r["counts"] == {"tokens": 630, "tools": 84, "history": 2000, "final": 2002}
                assert r["textLength"] == 1260 and r["preview"] == "QA83"
            assert runs[0]["anchorDrift"] is not None and runs[0]["anchorDrift"] <= 2
            assert abs(runs[2]["bottomGap"]) <= 2
            return
        assert page.evaluate("QA.load()") == 2000
        page.wait_for_timeout(1300)
        assert page.evaluate("QA.state()") == 2000
        page.screenshot(path=str(out / "flow.png"))
        if geometry:
            stats = page.evaluate(GEOMETRY)
            browser.close()
            (out / "geometry.json").write_text(json.dumps(dict(stats=stats, errors=errors), indent=2), encoding="utf8")
            print(stats, flush=True)
            assert not errors, errors
            assert stats["samples"] == 96 and stats["minMounted"] > 0 and stats["distinct"] >= 50
            assert not any(stats[key] for key in ("hidden","outside","overlaps","gaps","disorder")), stats
            return
        if profile:
            profile_pressure(page,out)
            browser.close()
            assert not errors, errors
            return
        for live in (False, True, False, True):
            result = page.evaluate(JS, {"moving":live,"manual":manual})
            print(result, flush=True)
            runs.append(result)
            page.wait_for_timeout(350)
        browser.close()
    (out / ("manual.json" if manual else "performance.json")).write_text(json.dumps(dict(runs=runs, errors=errors), indent=2), encoding="utf-8")
    assert not errors, errors
    if manual:
        assert all(r["maxDistance"] >= 26000 for r in runs)
    assert all(r["overflows"] == 0 and 0 < r["rows"] <= 40 and r["scrollHeight"] > 20000 for r in runs)
    assert all(r["tokenEvents"] >= 630 and r["toolEvents"] >= 84 for r in runs if r["moving"])


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--canonical", action="store_true")
    parser.add_argument("--reader", action="store_true")
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--geometry", action="store_true")
    parser.add_argument("--manual", action="store_true")
    args = parser.parse_args()
    run(args.dist.resolve(), args.out.resolve(), args.canonical or args.reader, args.reader, args.profile, args.geometry, args.manual)
