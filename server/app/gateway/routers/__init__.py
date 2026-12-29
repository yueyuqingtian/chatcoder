"""路由按需导入。正式应用仍由 app.main 显式装配所有模块。"""
from importlib import import_module
from types import ModuleType
from typing import TYPE_CHECKING

# plan-20261217-db：导入单一路由的测试，不再顺带执行其余 17 个路由的初始化。
if TYPE_CHECKING:
    from app.gateway.routers import (  # noqa: F401
        community,
        debug,
        diagnostics,
        exec_policy,
        hooks,
        market,
        memories,
        # plan-693-2868 §6.5 / §7 P4：本机微应用库管理（list / detail / validate / remove / import）
        microapps,
        # protocol 13-external-microapps §2：外置微应用只读接入（list / detail / validate）
        microapps_ext,
        permission_profiles,
        plugins,
        profiles,
        projects,
        scheduled,
        sessions,
        suggestions,
        turns,
    )

__all__ = [
    "projects",
    "sessions",
    "turns",
    "suggestions",
    "scheduled",
    "profiles",
    "permission_profiles",
    "exec_policy",
    "hooks",
    "market",
    # plan-693-2868 §6.5 / §7 P5：社区微应用（只读 + 下载安装）
    "community",
    # plan-693-2868 §6.5 / §7 P4：本机微应用库管理（与 community 分工：本机库 vs 远端索引）
    "microapps",
    # protocol 13-external-microapps §2：外置微应用只读接入（list / detail / validate）
    "microapps_ext",
    "memories",
    "diagnostics",
    "plugins",
    "debug",
]


def __getattr__(name: str) -> ModuleType:
    if name not in __all__:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    return import_module(f"{__name__}.{name}")


def __dir__() -> list[str]:
    return sorted(set(globals()).union(__all__))
