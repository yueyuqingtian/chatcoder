"""计划 plan-20261216-letterpress：同版工作台重点回归。保留旧门禁，优先定位文字与标题回退。
python -B -X utf8 frontend/tests/design/workbench-focus.py DIST OUT --full
不取代 bundle-gate；版本、来源哈希与截图另记，默认串行。只允许离线普通包。
"""
from pathlib import Path
import runpy


def make_gate():
    module=runpy.run_path(str(Path(__file__).with_name("desktop-gate.py")))
    g=module["make_gate"]()
    smoke={k:g.ALL[k] for k in ("text-chat","text-update","persisted-width")}
    g.SMOKE={**smoke,"budget":("design/title-budget",)}
    g.ALL={
        **g.SMOKE,
        "desk":("design/session-desk","--shell","new"),
        "chrome":("design/chrome-reading","--shell","new"),
        "status":("design/status-reading","--shell","new"),
        "directory":("design/preferences-directory",),
        "pair-old":("design/preferences-pair","--mode","legacy"),
        "pair-new":("design/preferences-pair","--mode","after"),
    }
    g.FIXTURES=(
        *g.FIXTURES, "design/workbench-focus.py","design/entry_matrix.py","design/entry-tools.browser.py",
        "design/panel-reading.browser.py","design/collection-reading.browser.py","design/worlds.browser.py",
        "design/preferences-walk.browser.py","design-support/settings-edges.browser.py","settings-parity.browser.py",
        "market/market.browser.py","usage.browser.py","about.browser.py","pets.browser.py","diagnostics.browser.py",
    )
    return g


if __name__=="__main__":
    raise SystemExit(make_gate().main())
