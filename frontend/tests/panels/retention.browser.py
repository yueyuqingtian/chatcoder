"""逐个会话打开侧聊和摘要，不允许隐藏桶跟随当前会话重复读写。所有 HTTP、WS 都被拦截。"""
from collections import Counter
from pathlib import Path
import json
import re
import sys

from panel_fixture import open_panel


def run(ordinary, legacy, before):
    counts = Counter()

    def api(method, path, query, req):
        match = re.fullmatch(r"/api/sessions/(\d+)/side-sessions", path)
        if method == "GET" and match:
            counts[int(match.group(1))] += 1
            return []
        return None

    with open_panel("side", api, ordinary=ordinary, legacy=legacy) as ctx:
        page, pane = ctx.page, ctx.panel
        active = '[role="tabpanel"][data-panel-key="side"]:not([aria-hidden=true])'
        side = page.locator('.rp-content [role="tabpanel"][data-panel-key="side"]')
        summary = page.locator('.rp-content [role="tabpanel"][data-panel-key="task-summary"]')

        def switch(sid):
            page.locator(".sb-session-title").filter(has_text=f"工作记录 {sid:02}").first.click()
            page.locator(".chat-panel .message-flow").get_by_text(f"摘要 {sid:02} 轮次 50", exact=False).first.wait_for()

        pane.locator(active).wait_for()
        page.wait_for_function("() => !!document.querySelector('.rp-content [data-panel-key=side]')?.textContent")
        assert counts.get(30) == 1, dict(counts)
        ctx.show("task-summary")
        if page.locator(".sb-session-title").count() < 7:
            page.locator(".sb-more-btn").first.click()
        readings = []
        for sid in (29, 28, 27, 26, 25):
            switch(sid)
            toggle = page.locator(".wc-slot-panel button").first
            if toggle.get_attribute("aria-expanded") != "true":
                toggle.click()
            ctx.show("task-summary")
            ctx.show("side")
            pane.locator(active).wait_for()
            page.wait_for_timeout(180)
            readings.append({"id": sid, "reads": counts[sid], "side": side.count(), "summary": summary.count()})
        switch(24)
        page.wait_for_timeout(230)
        blank = counts[24]
        switch(25)
        pane.locator(active).wait_for()
        page.wait_for_timeout(180)
        result = {"steps": readings, "unopenedSessionReads": blank, "restoredReads": counts[25],
                  "legacy": legacy, "ordinary": ordinary, "writes": [path for m, path, _ in ctx.requests if m != "GET"]}
        print(result, flush=True)
        (ctx.out / "retention.json").write_text(json.dumps(result, indent=2), encoding="utf8")
        assert not result["writes"]
        if not before:
            assert blank == 0 and counts[25] == 2
            assert all(x["side"] == x["summary"] == x["reads"] == 1 for x in readings)


if __name__ == "__main__":
    flags = {value for value in sys.argv[1:] if value in ("--legacy", "--before", "--ordinary")}
    sys.argv[:] = [value for value in sys.argv if value not in flags]
    run("--ordinary" in flags, "--legacy" in flags, "--before" in flags)
