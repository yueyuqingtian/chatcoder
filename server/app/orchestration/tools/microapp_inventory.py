"""Installed manifest inventory; this module never starts an app or dispatches a method."""
from __future__ import annotations

from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
from typing import Any

logger = logging.getLogger("app.orchestration.tools.microapp")

# D26：appId 形状由发布校验 / Release tag / 目录名三方共用，放宽即产生无法发布的目录
APP_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{1,62}$")
# 版本号：接受 1.2.3 / 1.2.3-beta.1 / 1.2.3+build；Release tag = <appId>-<version>
_VERSION_PATTERN = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
# 方法名按 ECMAScript 标识符收口：它最终要贴成页面里可被调用的桥接函数名
_METHOD_NAME_PATTERN = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]{0,63}$")

def _version_sort_key(name: str) -> tuple:
    """版本目录排序键：能解析的按数字段比大小，不能解析的排在最前（当作最旧）。

    返回元组形状保持一致（int, tuple, str），否则不同类型段之间比较会抛 TypeError。
    """
    if not _VERSION_PATTERN.match(name):
        return (0, (), "")
    core = name.partition("+")[0].partition("-")[0]
    return (1, tuple(int(part) for part in core.split(".")), name)


def _read_manifest(path: Path) -> dict[str, Any] | None:
    """读 manifest；坏 JSON / 非对象 / 读不到一律返回 None（调用方决定是跳过还是报问题）。"""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) else None


@dataclass
class _Install:
    """库内一份已安装的微应用（同一 appId 只保留版本最高的一份）。"""

    app_id: str
    version: str
    version_dir: Path
    manifest: dict[str, Any]


def _best_install(app_dir: Path) -> _Install | None:
    """Read newest first. A corrupt newest manifest must not hide a working older one.

    Sorting with reverse=True is stable, so equal legacy keys still prefer the first
    enumerated directory, just as the original greater-than comparison did.
    """
    try:
        candidates = [d for d in app_dir.iterdir() if d.is_dir()]
    except OSError:
        return None
    candidates.sort(key=lambda d: _version_sort_key(d.name), reverse=True)
    for version_dir in candidates:
        manifest_file = version_dir / "manifest.json"
        if not manifest_file.is_file():
            continue
        manifest = _read_manifest(manifest_file)
        if manifest is not None:
            return _Install(app_dir.name, version_dir.name, version_dir, manifest)
    return None


def _scan_installs(root: Path) -> list[_Install]:
    """扫描库根，每个 appId 取版本号最大的那一份；坏目录跳过而不抛异常。

    为什么按 appId 去重取最新：同一应用可能装着多个版本（§6.1 的 `<appId>/<version>`），
    列表与调用必须指向唯一一份，否则「装了 v2 却调到 v1」这类问题无从解释。
    `.vendor` / `.community` 等点开头目录不是应用（§6.1 目录图），直接跳过。
    """
    if not root.is_dir():
        return []
    installs: list[_Install] = []
    try:
        app_dirs = sorted(root.iterdir())
    except OSError as exc:  # 库根不可读（权限 / 断链）不是「没有应用」，交给上层报错
        raise OSError(f"库根不可读: {root}") from exc

    for app_dir in app_dirs:
        if not app_dir.is_dir() or app_dir.name.startswith("."):
            continue
        if not APP_ID_PATTERN.match(app_dir.name):
            # 非法名的目录调用侧永远 ARG_INVALID，但静默隐藏会让人以为「装了没生效」
            logger.warning("[microapp] 跳过 appId 不合法的目录: %s", app_dir)
            continue
        best = _best_install(app_dir)
        if best is not None:
            installs.append(best)
    return installs


def _find_install(root: Path, app_id: str) -> _Install | None:
    """A single lookup must never read another application's manifests.

    Match the actual directory name, not just (root / app_id).is_dir(): a Windows
    case-insensitive lookup would otherwise accept a differently spelled directory
    that the list operation would skip. Re-scan on each request to see live updates.
    """
    if not APP_ID_PATTERN.fullmatch(app_id) or not root.is_dir():
        return None
    try:
        with os.scandir(root) as entries:
            match = next((entry.name for entry in entries if entry.name == app_id), None)
    except OSError as exc:
        raise OSError(f"库根不可读: {root}") from exc
    if match is None:
        return None
    app_dir = root / match
    return _best_install(app_dir) if app_dir.is_dir() else None


def _method_names(manifest: dict[str, Any]) -> list[str]:
    """manifest.methods 里所有合法的 name（其余形态由 microapp_validate 逐条报问题）。"""
    raw = manifest.get("methods")
    if not isinstance(raw, list):
        return []
    names: list[str] = []
    for item in raw:
        if isinstance(item, dict):
            name = item.get("name")
            if isinstance(name, str) and name:
                names.append(name)
    return names


def _safe_entry(version_dir: Path, entry: str) -> Path | None:
    """入口必须落在应用自己的版本目录内——`../` 会把读取带到库外（§7 P0 第 3 条同一口径）。"""
    try:
        base = version_dir.resolve()
        target = (version_dir / entry).resolve()
    except OSError:
        return None
    return target if target.is_relative_to(base) else None


def _pick_version_dir(app_dir: Path) -> Path | None:
    """校验用：取版本号最大的子目录，**不要求** manifest 可解析（解析失败本身就是要报的问题）。"""
    if not app_dir.is_dir():
        return None
    try:
        candidates = [d for d in app_dir.iterdir() if d.is_dir()]
    except OSError:
        return None
    if not candidates:
        return None
    candidates.sort(key=lambda d: _version_sort_key(d.name))
    return candidates[-1]


def _validate_manifest(manifest: dict[str, Any], app_id: str, version_dir: Path) -> list[str]:
    """逐条校验 manifest 内容，返回问题列表（空 = 全过）。

    清单项来自 §7 P0 第 2 条的定稿 schema：appId / name / version / description / entry /
    methods / permissions / runtime.vendors。这里只做**结构**校验——内容审核明确不做（D14）。
    """
    problems: list[str] = []

    # appId：与目录名一致是安装与 Release tag 的前提（D26 / §6.4）
    declared_id = manifest.get("appId")
    if not isinstance(declared_id, str) or not declared_id:
        problems.append("manifest.appId 缺失或不是字符串")
    elif declared_id != app_id:
        problems.append(f"manifest.appId（{declared_id}）与安装目录名（{app_id}）不一致")
    elif not APP_ID_PATTERN.match(declared_id):
        problems.append(f"manifest.appId 不符合 D26 正则 {APP_ID_PATTERN.pattern}：{declared_id}")

    if not isinstance(manifest.get("name"), str) or not str(manifest.get("name") or "").strip():
        problems.append("manifest.name 缺失或为空")
    if not isinstance(manifest.get("description"), str):
        problems.append("manifest.description 缺失或不是字符串")

    declared_version = manifest.get("version")
    if not isinstance(declared_version, str) or not _VERSION_PATTERN.match(declared_version):
        problems.append(f"manifest.version 不是合法版本号（期望 1.2.3 形式）：{declared_version!r}")
    elif declared_version != version_dir.name:
        problems.append(
            f"manifest.version（{declared_version}）与版本目录名（{version_dir.name}）不一致"
        )

    entry = manifest.get("entry")
    if not isinstance(entry, str) or not entry.strip():
        problems.append("manifest.entry 缺失或为空")
    else:
        target = _safe_entry(version_dir, entry)
        if target is None:
            problems.append(f"manifest.entry 越出应用目录：{entry}")
        elif not target.is_file():
            problems.append(f"manifest.entry 指向的文件不存在：{entry}")

    methods = manifest.get("methods")
    if not isinstance(methods, list) or not methods:
        problems.append("manifest.methods 必须是非空数组")
    else:
        seen: set[str] = set()
        for index, item in enumerate(methods):
            if not isinstance(item, dict):
                problems.append(f"methods[{index}] 必须是对象")
                continue
            name = item.get("name")
            if not isinstance(name, str) or not _METHOD_NAME_PATTERN.match(name):
                problems.append(f"methods[{index}].name 不是合法方法名：{name!r}")
                continue
            if name in seen:
                problems.append(f"methods 存在重复方法名：{name}")
            seen.add(name)
            if not isinstance(item.get("description", ""), str):
                problems.append(f"methods[{index}].description 必须是字符串")

    # permissions：只校验结构（必须是字符串数组），**不做能力清单拦截**。
    # 维护者决策（plan-693-2868 · docs/app1/11-host-bridge-protocol.md §2）：能力完全放开，
    # 空 permissions 视为可执行（老包如 java-devtools 的 `permissions: []` 照常跑），
    # 不实施 `proc.exec:allowlist` 之类的白名单/分档确认。此字段目前是**提示性声明**，
    # 仅供界面与文档说明应用打算用什么能力；运行时是否放行由宿主桥统一决定并写审计日志。
    permissions = manifest.get("permissions")
    if not isinstance(permissions, list) or not all(isinstance(p, str) for p in permissions):
        problems.append("manifest.permissions 必须是字符串数组")

    runtime = manifest.get("runtime")
    if not isinstance(runtime, dict):
        problems.append("manifest.runtime 缺失或不是对象")
    else:
        vendors = runtime.get("vendors", [])
        if not isinstance(vendors, list):
            problems.append("runtime.vendors 必须是数组")
        else:
            for index, vendor in enumerate(vendors):
                if not isinstance(vendor, dict):
                    problems.append(f"runtime.vendors[{index}] 必须是对象")
                    continue
                name = vendor.get("name")
                version = vendor.get("version")
                if not isinstance(name, str) or not name.strip():
                    problems.append(f"runtime.vendors[{index}].name 缺失或不是字符串")
                if not isinstance(version, str) or not version.strip():
                    problems.append(f"runtime.vendors[{index}].version 缺失或不是字符串")

    return problems
