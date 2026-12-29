"""设计系统普通包回归。沿用交叉验收工具中的包校验、独立进程、证据和返回码。
python -B -X utf8 frontend/tests/design/desktop-gate.py DIST OUT --full
默认小集合覆盖菜单、键盘输入和高频文本更新；--case 指定子集；默认串行。
"""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path


# 仅包含设计系统专项。不重复首页、协作和全页验收；同样不走 performance.html。
DESKTOP = {
    "text-update": ("design/text-update",),
    "text-chat": ("design/text-update", "--chat",),
    "usage-cursor": ("design/usage-cursor",),
    "usage-density": ("design/usage-density", "--picker", "--strict-resume"),
    "files-dock": ("design/tools-gallery", "--from-dock"),
    "files-full": ("design/tools-gallery",),
    "shell-mode": ("design/shell-mode",),
    "usage-graph": ("design/usage-graph",),
    "usage-heat": ("design/usage-heat",),
    "usage-rows": ("design/usage-rows",),
    "guarded-keys": ("design/guarded-keys",),
    "legacy-drawer": ("design/legacy-drawer",),
    "persisted-width": ("design/persisted-width",),
    "date-range": ("design/date-range",),
    "locale": ("design/locale",),
    "usage-motion": ("design/usage-motion",),
    "usage": ("./usage",),
    "general": ("./general",),
    "world-controls": ("design-support/world-controls", "--recent", "--strict", "--proof",),
    "neutral-surfaces": ("design-support/neutral-surfaces", "--neutral",),
    "theme-share": ("design/theme-share",),
    "worlds": ("design/worlds",),
    "world-depth": ("design/world-depth",),
    "theme-switch": ("design/theme-switch",),
    "reader-theme": ("design/reader-theme",),
    "reader-actions": ("design/reader-actions",),
    "reader-en": ("design/reader-actions", "--english",),
    "reader-short": ("design/reader-short",),
    "motion-entry": ("design/motion-entry",),
    "legacy-en": ("design/tight-header", "--legacy", "--english",),
    "legacy": ("design/tight-header", "--legacy",),
    "tight-en": ("design/tight-header", "--english",),
    "tight-header": ("design/tight-header",),
    "narrow-first": ("design/narrow-first",),
    "editing-tools": ("design/editing-tools",),
    "resize-focus": ("design/resize-focus",),
    "split": ("design/split",),
    "grips": ("design/grips",),
    "inspector": ("design/inspector", "--ordinary",),
    "read-column": ("design/read-column",),
}
SMOKE = ("text-chat", "usage-cursor", "shell-mode", "guarded-keys")


def make_gate():
    path = Path(__file__).resolve().parents[1] / "design-support" / "ordinary-gate.py"
    spec = spec_from_file_location("chatcoder_design_gate_cli", path)
    if not spec or not spec.loader:
        raise ImportError(path)
    # 独立模块对象，只传入固定清单；不改动交叉验收脚本或其运行中的用例。
    gate = module_from_spec(spec)
    spec.loader.exec_module(gate)
    gate.ALL = DESKTOP
    gate.SMOKE = {name: DESKTOP[name] for name in SMOKE}
    gate.FIXTURES = (
        "design/desktop-gate.py", "design/desktop-evidence.py", "design-support/ordinary-gate.py",
        "workbench.browser.py", "sessions.browser.py", "sidebar.browser.py",
        "message-cards/card_fixture.py", "composer-menus/menu_fixture.py", "panels/panel_fixture.py",
        "design/room.browser.py", "design/state.browser.py", "design/night.browser.py",
        "design-support/room-progress.browser.py", "models/fixture.py",
    )
    return gate


def main():
    return make_gate().main()


if __name__ == "__main__":
    raise SystemExit(main())
