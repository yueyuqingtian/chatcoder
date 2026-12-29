"""设置的第二批普通包实证，延用已审查的固定测试和摘要协议。"""
from pathlib import Path
import runpy


def make_gate():
    gate=runpy.run_path(str(Path(__file__).with_name("desktop-gate.py")))["make_gate"]()
    views=("desktop","diagnostics","playground","pets","about")
    gate.ALL={
        "directory":("design/preferences-directory",),
        "pair":("design/preferences-pair","--mode","after","--pages",*views),
        "routes":("design-support/settings-routes",),
        "night":("design/preferences-walk","--dark","--font","18","--lang","en","--pages",*views),
        "about":("./about",),"pets":("./pets",),"diagnostics":("./diagnostics",),
        "playground":("./playground","--short"),
        "legacy":("design/preferences-pair","--mode","legacy","--pages",*views),
    }
    gate.SMOKE={key:gate.ALL[key] for key in ("directory","pair")}
    gate.FIXTURES=(
        "design/desktop-gate.py","design/preferences-review.py","design-support/ordinary-gate.py",
        "design-support/settings-edges.browser.py","settings-parity.browser.py","workbench.browser.py",
        "design/collection-reading.browser.py","design-support/settings-search.browser.py",
        "usage.browser.py","desktop.browser.py",
    )
    return gate


if __name__=="__main__":
    raise SystemExit(make_gate().main())
