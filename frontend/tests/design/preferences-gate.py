"""逐页设置专项。同一普通包上复用隔离的历史用例和新交互检查。
python -B -X utf8 frontend/tests/design/preferences-gate.py DIST OUT --full --jobs 2
"""
from pathlib import Path
import runpy


def make_gate():
    gate=runpy.run_path(str(Path(__file__).with_name("desktop-gate.py")))["make_gate"]()
    views=("general","appearance","usage","desktop","memory","archive")
    gate.ALL={
        "walk":("design/preferences-walk","--pages",*views),
        "collection":("design/collection-reading",),
        "workflow":("design/entry-tools",),
        "night":("design/preferences-walk","--dark","--font","18","--lang","en","--pages",*views),
        **{name:("./"+name,) for name in views},
    }
    gate.SMOKE={key:gate.ALL[key] for key in ("walk","collection")}
    gate.FIXTURES=(
        "design/desktop-gate.py","design/preferences-gate.py","design-support/ordinary-gate.py",
        "design-support/settings-edges.browser.py","settings-parity.browser.py","workbench.browser.py",
        "design/entry_matrix.py","sessions.browser.py","market/market.browser.py",
    )
    return gate


if __name__=="__main__":
    raise SystemExit(make_gate().main())
