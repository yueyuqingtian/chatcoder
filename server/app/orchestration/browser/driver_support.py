"""Shared result records, argument conversion, display formatting and path helpers."""
from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from app.core.config import settings

logger = logging.getLogger("app.orchestration.browser.driver")

_T_NAV = 45.0
_T_INPUT = 25.0
_T_KIT = 20.0
_T_CAPTURE = 25.0
_T_DEFAULT = 15.0

# 动作后稳定判定的预算（ms）：宿主在网络与 DOM 都安静后提前返回，预算只是上限（plan-20261015-browser-perf）
_SETTLE_CLICK = 3000
_SETTLE_KEYS = 2000
_SETTLE_HOVER = 400
_SETTLE_WHEEL = 250
_SETTLE_TEXT = 300


@dataclass
class Outcome:
    ok: bool
    text: str = ""
    error: str = ""
    data: dict = field(default_factory=dict)
    image_b64: str | None = None
    image_mime: str = "image/jpeg"


class ActionError(Exception):
    """动作语义失败（给模型看的中文说明）。"""


@dataclass
class _SessionState:
    host_kind: str = ""
    tab: str | None = None
    # 标签 → 最近一次截图的元信息：scale（图像像素/CSS 像素）、kind（viewport·full·element）、滚动、视口、地址
    shots: dict[str, dict] = field(default_factory=dict)
    clipboard: str = ""
    urls: dict[str, str] = field(default_factory=dict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


_states: dict[int, _SessionState] = {}


def _state(session_id: int) -> _SessionState:
    st = _states.get(session_id)
    if st is None:
        st = _SessionState()
        _states[session_id] = st
    return st


# ── 本地页面判定（审批：本地开发服务器与本机文件免确认）──────────
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"}


def is_local_url(url: str | None) -> bool:
    if not url:
        return False
    u = url.strip().lower()
    if u.startswith("file:") or u.startswith("about:") or u.startswith("data:"):
        return True
    try:
        host = (urlparse(u if "://" in u else "http://" + u).hostname or "").lower()
    except ValueError:
        return False
    return host in _LOCAL_HOSTS or host.endswith(".localhost") or host.endswith(".test")


def current_url(session_id: int) -> str:
    st = _states.get(session_id)
    if not st or not st.tab:
        return ""
    return st.urls.get(st.tab, "")


def normalize_url(raw: str) -> str:
    u = (raw or "").strip()
    if not u:
        raise ActionError("url 不能为空")
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", u) and not re.match(r"^[\w.-]+:\d+", u):
        return u
    host = u.split("/")[0].split(":")[0].lower()
    if host in _LOCAL_HOSTS or host.endswith(".localhost") or re.match(r"^\d+\.\d+\.\d+\.\d+$", host):
        return "http://" + u
    return "https://" + u


# ── 文案工具 ─────────────────────────────────────────────
def _clip(s: Any, n: int) -> str:
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def _page_line(resp: dict) -> str:
    title = _clip(resp.get("title") or "(无标题)", 60)
    return f"当前页面：{title} — {resp.get('url') or ''}"


def _events_lines(resp: dict) -> list[str]:
    out = []
    for ev in resp.get("events") or []:
        t = ev.get("type")
        if t == "dialog":
            kind = {"alert": "提示框", "confirm": "确认框", "prompt": "输入框", "beforeunload": "离开确认"}.get(ev.get("dialog_type"), "对话框")
            act = "已确认" if ev.get("accepted") else "已取消"
            out.append(f"页面弹出{kind}「{_clip(ev.get('message'), 80)}」，{act}")
        elif t == "popup":
            out.append(f"页面打开了新窗口，已作为新标签 {ev.get('tab')}：{ev.get('url') or ''}")
        elif t == "download":
            out.append(_download_line(ev))
        elif t == "crash":
            out.append("页面渲染进程崩溃，已重新加载")
        elif t == "nav_error":
            out.append(f"页面加载失败：{ev.get('message') or ''}")
    return out


def _size_text(n: Any) -> str:
    try:
        b = int(n or 0)
    except (TypeError, ValueError):
        return ""
    if b <= 0:
        return ""
    if b < 1024:
        return f"{b} B"
    if b < 1024 * 1024:
        return f"{b / 1024:.1f} KB"
    return f"{b / 1024 / 1024:.1f} MB"


# plan-20261018-operator-boost：下载完成后的下一步建议——让模型马上决定用哪种工具核对文件，
# 而不是只报一句「已下载」就结束（表格 / 文档类最常见的问题是格式与数据，需要打开看）。
_DOWNLOAD_NEXT = (
    "可用 fs_read 读取文本类文件，或 terminal_exec 用脚本校验（如 python 读取 xlsx/csv 核对行数与表头）；"
    "需要看排版时用电脑操控 desktop_apps 打开关联软件（如 WPS / Excel）查看。"
)


def _download_line(ev: dict) -> str:
    """下载事件（主进程回报）→ 一行文案。started 只说明去向，completed 给出路径、大小与核对建议。"""
    state = str(ev.get("state") or "")
    name = ev.get("filename") or ev.get("url") or ""
    where = ev.get("path") or ""
    if state == "completed":
        size = _size_text(ev.get("bytes"))
        return f"下载完成：{where}" + (f"（{size}）" if size else "") + "。" + _DOWNLOAD_NEXT
    if state in ("cancelled", "interrupted"):
        return f"下载{'已取消' if state == 'cancelled' else '中断'}：{name}"
    if state == "started":
        return f"开始下载：{name} → {where}（完成情况用 browser_downloads 查看，wait_ms 可等待完成）"
    return f"触发下载：{name}"


_LEVEL_ZH = {"error": "错误", "warning": "警告", "success": "成功", "info": "提示"}


def _settle_lines(resp: dict, before_url: str = "") -> list[str]:
    st = resp.get("settle") or {}
    lines = []
    url = st.get("url") or resp.get("url") or ""
    # plan-20261018-operator-boost：点击下载链接会触发一次「开始导航」随即转为下载，页面并没有离开——
    # 地址没变且本次有下载事件时不报「已跳转」，否则模型会以为页面换了而去重新读取
    downloaded = any((ev or {}).get("type") == "download" for ev in resp.get("events") or [])
    fake_nav = downloaded and (not before_url or url == before_url)
    if (st.get("navigated") and not fake_nav) or (before_url and url and url != before_url):
        lines.append(f"页面已跳转：{_clip(st.get('title') or resp.get('title') or '', 60)} — {url}")
    elif st.get("mutations") or st.get("notices") or st.get("added"):
        lines.append(f"页面内容有变化（{st.get('mutations') or 0} 处 DOM 更新）")
    else:
        lines.append("页面没有可见变化")
    if st.get("pending"):
        lines.append(f"仍有 {st['pending']} 个接口请求未返回（已等待 {st.get('waited', 0)} ms），结果可能还会变化")
    # 报错类信息放在最前：提示文字（哪怕一闪而过已消失）、接口错误、控制台报错
    for n in st.get("notices") or []:
        gone = "（已消失）" if n.get("gone") else ""
        lines.append(f"页面提示（{_LEVEL_ZH.get(n.get('level'), '提示')}）：「{_clip(n.get('text'), 160)}」{gone}")
    for e in st.get("net_errors") or []:
        where = f"{e.get('method') or ''} {_clip(e.get('url'), 120)}".strip()
        if e.get("biz"):
            lines.append(f"接口业务报错：{where} → {_clip(e.get('biz'), 160)}（HTTP {e.get('status')}，request_id={e.get('id')}）")
        elif e.get("status") == "failed":
            lines.append(f"接口请求失败：{where} → {e.get('error') or '网络错误'}（request_id={e.get('id')}）")
        else:
            body = f"，响应：{_clip(e.get('body'), 200)}" if e.get("body") else ""
            lines.append(f"接口错误：{where} → HTTP {e.get('status')}{body}（request_id={e.get('id')}）")
    for c in st.get("console_errors") or []:
        lines.append(f"控制台报错：{_clip(c, 200)}")
    if st.get("new_dialog"):
        lines.append(f"页面打开了对话框 {st.get('new_dialog')}")
    elif st.get("dialog"):
        lines.append(f"页面当前有打开的对话框 {st.get('dialog')}")
    added = st.get("added") or []
    if added:
        more = "（更多请 browser_snapshot）" if st.get("added_more") else ""
        lines.append("新出现的可操作元素（可直接用 ref 操作，无需重新 snapshot）" + more + "：\n"
                     + "\n".join(f"  - {a}" for a in added))
    if st.get("focus"):
        lines.append(f"焦点在 {st.get('focus')}")
    if st.get("shot"):
        why = "按要求" if st.get("shot_reason") == "requested" else "检测到报错，已在动作完成时"
        lines.append(f"{why}附上截图")
    elif st.get("shot_error"):
        lines.append(f"截图失败：{st['shot_error']}")
    return lines + _events_lines(resp)


def _flag(v: Any) -> bool:
    if isinstance(v, str):
        return v.strip().lower() not in ("", "false", "0", "no", "off")
    return bool(v)


def _int_arg(v: Any, default: int, lo: int, hi: int, name: str) -> int:
    """数值入参归一（plan-537-2251）：解析失败给可读错误，并 clamp 到 [lo, hi]。

    模型偶发把数字写成 "3 次" 或传明显越界的值（如 repeat=1000）；此前直接 int() 抛裸异常、
    或原样下发到宿主，前者变成「浏览器操作异常」后者会卡住界面。空值走 default。
    """
    if v is None or (isinstance(v, str) and not v.strip()):
        return default
    try:
        n = int(float(v))
    except (TypeError, ValueError) as e:
        raise ActionError(f"{name} 必须是数字，收到 {v!r}") from e
    return max(lo, min(n, hi))


def _target_args(args: dict) -> dict:
    out = {}
    for k in ("ref", "selector", "text"):
        v = args.get(k)
        if isinstance(v, str) and v.strip():
            out[k] = v.strip()
    if "ref" in out and not out["ref"].startswith("ref_") and out["ref"].isdigit():
        out["ref"] = "ref_" + out["ref"]
    return out


def _target_notes(info: dict) -> list[str]:
    """定位过程中值得模型知道的修正：吸附、滚动补偿、选择器多匹配。"""
    out = []
    if info.get("note"):
        out.append(info["note"])
    if info.get("snapped"):
        out.append(f"已对准 {info.get('label')}（坐标落在它外侧几像素，已吸附到该元素）")
    if info.get("matches"):
        out.append(f"选择器匹配 {info['matches']} 个元素，已用第 1 个；如不是目标请改用 ref")
    return out


def _modifiers(raw) -> list[str]:
    if not raw:
        return []
    items = raw if isinstance(raw, list) else re.split(r"[+,\s]+", str(raw))
    out = []
    for m in items:
        k = str(m).strip().lower()
        v = {"ctrl": "Control", "control": "Control", "shift": "Shift", "alt": "Alt", "meta": "Meta",
             "cmd": "Meta", "command": "Meta", "win": "Meta"}.get(k)
        if v and v not in out:
            out.append(v)
    return out


def _save_shot(b64: str, mime: str) -> tuple[str, str]:
    """截图落盘到 uploads/browser-shots：聊天里的工具卡片展示缩略图，非多模态模型可用 view_image 读取。"""
    import base64

    try:
        root = Path(settings.uploads_dir).resolve()
        shot_dir = root / "browser-shots"
        shot_dir.mkdir(parents=True, exist_ok=True)
        ext = "png" if "png" in mime else "jpg"
        name = f"shot_{int(time.time())}_{uuid.uuid4().hex[:6]}.{ext}"
        path = shot_dir / name
        path.write_bytes(base64.b64decode(b64))
        return f"browser-shots/{name}", str(path).replace("\\", "/")
    except Exception as e:  # noqa: BLE001
        logger.warning("[browser] 截图落盘失败: %s", e)
        return "", ""
