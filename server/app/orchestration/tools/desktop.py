"""电脑操控工具集（plan-334-1661；plan-20261019-desktop-precision 重构）。

为什么是**后端原生工具**而不是 MCP：
`orchestration/tools/mcp_wrapper.py` 每次调用都新起子进程并完整握手（initialize →
initialized → tools/call），实测这条路径下每次调用要付 30–430 ms 的进程启动成本。而
本能力的内核是常驻进程，实测常驻往返仅约 0.06 ms。走 MCP 等于白白丢掉这个数量级的优势。
原生工具直接跑在已经常驻的 FastAPI 进程里，内核作为它的子进程常驻，固定开销趋近于零。
因此本能力**不写入 mcp_servers 表**，也就不会出现在「拓展 → 连接器」页面，
只由「设置 → 电脑操控」页控制。

定位约定（plan-20261019-desktop-precision 起，plan-20261019-desktop-targeting 改为「元素优先、坐标兜底」）：
  - **优先按元素定位**：截图结果自带「页面元素」编号清单（e1…eN，来自无障碍树，含 Chrome / Edge / Electron 的网页内容），
    desktop_click 用编号或元素上的文字（element="e3" / element="登录"）——位置是内核取到的物理像素矩形中心，
    与屏幕缩放比例、分辨率、截图缩放全都无关，不经过任何换算。
  - 坐标兜底（自绘界面等没有元素的地方）：唯一坐标系 = 最近一次截图，放大查看只读不改坐标系；
    口径按模型族选择（像素 / 0–1000），截图结果用「坐标口径」一行写明，换算见 core/desktop_coords.py。
  - 点完有反馈：动作后的新截图上用红色圆环标出落点，结果文字说明「点击处元素是什么」，点偏当场可见。
  - 内核启动时校验 DPI 感知（Per-Monitor-V2）并上报显示器缩放；光标落点读回校正，偏差会在结果里说明。
动作后画面：内核在动作前后采样，等画面稳定再截图，并报告「动作是否引起了可见变化」——
此前动作后立即截图，常截到弹窗 / 下拉还没出现或正在淡出的中间帧，模型据此反复重点（实录见计划文档）。
OCR（系统识图、文字定位、OCR 编号）与点前校验已移除：识别结果几乎不可用，且让截图链路慢数百毫秒。

审批：只读工具 risk_level="low"（免审），写操作 risk_level="high"。
是否真需要询问用户由 approval_policy.decide() 按输入框的权限模式裁决，工具不自行决定。
"""
from __future__ import annotations

import asyncio as asyncio
import base64 as base64
import logging
import tempfile
import time
from dataclasses import dataclass as dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from app.core import desktop_cdp, desktop_coords
from app.core import desktop_elements as desktop_elements
from app.core import desktop_overlay as desktop_overlay
from app.core import desktop_shots as desktop_shots
from app.core.config import settings
from app.core.desktop_env import DesktopCoreError, get_desktop_core
from app.orchestration.tools.base import Tool as Tool
from app.orchestration.tools.base import ToolContext, ToolResult

logger = logging.getLogger(__name__)


def _check_enabled() -> str | None:
    """总开关门禁：未启用时给出明确指引，而不是静默失败。"""
    if not getattr(settings, "desktop_enabled", False):
        return (
            "电脑操控当前未启用。请在「设置 → 电脑操控」中开启后重试。"
        )
    return None


def _check_plain_ops() -> str | None:
    """普通电脑操作子开关。"""
    err = _check_enabled()
    if err:
        return err
    if not getattr(settings, "desktop_plain_ops_enabled", True):
        return "普通电脑操作已在「设置 → 电脑操控」中关闭。"
    return None


async def _call(op: str, params: dict | None = None) -> dict:
    """调用内核并统一把内核错误转成可读文本。"""
    try:
        core = get_desktop_core()
        return await core.call(op, params)
    except DesktopCoreError as exc:
        raise _CoreFailure(str(exc)) from exc


class _CoreFailure(RuntimeError):
    """内核调用失败（消息面向用户）。"""


def _fail(exc: Exception | str) -> ToolResult:
    return ToolResult(ok=False, output="", error=str(exc))


def _text(lines: list[str]) -> str:
    return "\n".join(lines)


def _flag(v: Any) -> bool:
    """布尔参数归一（与 browser/driver.py 的 _flag 同语义）。

    plan-537-2251 M15：模型或上游常把布尔写成字符串，"false"/"0"/"no"/"off" 走 bool() 会变成 True，
    于是「明确关掉」的选项被悄悄打开（marks、grid、then_shot 这类开关尤其明显）。
    """
    if isinstance(v, str):
        return v.strip().lower() not in ("", "false", "0", "no", "off")
    return bool(v)


def _clamp_int(args: dict[str, Any], key: str, default: int, lo: int, hi: int) -> tuple[int, str, bool]:
    """取整数参数并夹到 [lo, hi]，返回 (值, 错误文本, 是否被夹取)。

    plan-537-2251 M14：int() 遇到非法值会抛 ValueError 打断整次调用，这里转成可读错误；
    越界值（count=99、clicks=-999）此前原样发给内核，夹取后行为可预期，由调用方在 output 里说明。
    """
    raw = args.get(key)
    if raw is None or raw == "":
        return default, "", False
    try:
        v = int(raw)
    except (TypeError, ValueError):
        return default, f"{key} 必须是整数（收到 {raw!r}）。", False
    capped = max(lo, min(hi, v))
    return capped, "", capped != v


def _cap_note(capped: bool, key: str, value: int) -> str:
    """夹取说明：只在真的被夹过时出现，避免每步都多一句噪音。"""
    return f"{key} 超出允许范围，已按上限处理为 {value}。" if capped else ""


def _fmt_num(v: Any) -> str:
    try:
        return f"{float(v):g}"
    except (TypeError, ValueError):
        return str(v)


def _default_shot_path(ctx: ToolContext, fmt: str) -> str:
    """截图默认落点：工作区 `.chatcoder/desktop-shots/`（绝对路径）。

    为什么落工作区而不是内核的默认临时目录：截图接下来要做的事几乎总是「让模型看到」。
    落工作区后图片随工具结果直接内联给多模态模型，一次调用即可决策；此前落系统临时目录时，
    模型得先复制文件再调 view_image 才看得到，每次截图链路多付两轮工具往返（plan-334-1661）。
    工作区不可写时回退临时目录，保证工具本身仍可用。

    必须是绝对路径（plan-365-1774 修复）：内核是独立进程，相对路径按「内核进程的 cwd」解析，
    与后端工作区不一定一致。
    """
    ext = "png" if fmt.lower() == "png" else "jpg"
    # 文件名带毫秒（plan-365-1773）：秒级精度会让同一秒内的两次截图写进同一个文件，
    # 后一张静默覆盖前一张——模型看到的就是错位画面。
    now = datetime.now()
    name = f"shot-{now.strftime('%Y%m%d-%H%M%S')}-{now.microsecond // 1000:03d}.{ext}"
    root = (ctx.workspace_root or "").strip()
    if root:
        try:
            d = Path(root) / ".chatcoder" / "desktop-shots"
            d.mkdir(parents=True, exist_ok=True)
            return str((d / name).resolve())
        except OSError:
            pass
    return str(Path(tempfile.gettempdir()) / name)


def _coord_mode(ctx: ToolContext) -> str:
    """本次调用模型的坐标口径（隐藏配置 desktop_coord_mode 可强制指定）。"""
    return desktop_coords.coord_mode_for(
        getattr(ctx, "model_name", "") or "", getattr(settings, "desktop_coord_mode", "auto"))


def _obs(event: str, **fields: Any) -> None:
    """电脑操控观测埋点（plan-340-1705 起沿用）：只记录、不改行为，是排障与验收的数据来源。"""
    if not fields:
        logger.info("[desktop-obs] %s", event)
        return
    parts = " ".join(f"{k}={v}" for k, v in fields.items())
    logger.info("[desktop-obs] %s %s", event, parts)


# ── 感知通道分流（plan-340-1705 L1.1）───────────────────────────
# CDP 探测失败的 pid 缓存（pid → 失败时刻）。应用未带 --remote-debugging-port 启动时，
# 每次快照都跑一遍端口扫描会白等数百毫秒；缓存后短时间内直接走 UIA。
_CDP_FAILED: dict[int, float] = {}
_CDP_FAIL_TTL_S = 60.0


# 最近一次窗口列表（plan-20261018-operator-boost）：动作前解析目标窗口时顺带记下，动作后与新列表比对，
# 就能发现「点了之后应用弹出了新窗口」——不必为此在动作前多付一次枚举。
# plan-537-2251 M12：按 (session_id, task_id) 隔离，与 desktop_shots 的键一致。
# 此前是模块级单份状态，主代理 / 子代理或两个会话交替操作时会互相覆盖「动作前快照」，
# 窗口变化比对得出「凭空多出一个窗口」这类错误结论。
_LAST_WINDOWS: dict[tuple[int, int], dict[str, Any]] = {}


def _state_key(ctx: Any) -> tuple[int, int]:
    """会话键：与 desktop_shots._key 同口径，坐标 / 元素表 / 窗口快照按同一维度隔离。"""
    return (int(getattr(ctx, "session_id", 0) or 0), int(getattr(ctx, "task_id", 0) or 0))


def _last_windows(ctx: Any) -> dict[str, Any]:
    """本会话最近一次窗口快照；没有则返回空快照（at=0 表示过期，调用方不会据此判断新窗口）。"""
    return _LAST_WINDOWS.get(_state_key(ctx)) or {"at": 0.0, "items": []}


async def _window_list(ctx: Any) -> list[dict]:
    try:
        data = await _call("windows", {"limit": 120})
    except Exception:  # noqa: BLE001
        return []
    items = list(data.get("items") or [])
    _LAST_WINDOWS[_state_key(ctx)] = {"at": time.monotonic(), "items": items}
    return items


def _same_app(a: dict | None, b: dict | None) -> bool:
    """两个窗口是否属于同一应用（同进程，或进程名相同——播放器常是同名子进程）。"""
    if not a or not b:
        return False
    if a.get("pid") and a.get("pid") == b.get("pid"):
        return True
    pa, pb = str(a.get("proc") or "").casefold(), str(b.get("proc") or "").casefold()
    return bool(pa) and pa == pb


def _describe_window(w: dict) -> str:
    return f"「{w.get('title') or '(无标题)'}」（handle={w.get('h')}，进程 {w.get('proc') or '?'}）"


async def _resolve_window(ctx: Any, handle: int, title: str) -> dict | None:
    """按 handle 或 title 取窗口信息（cls / pid / rect），供通道分流与窗口范围判断。"""
    items = await _window_list(ctx)
    if not items:
        return None
    if handle:
        for it in items:
            if int(it.get("h") or 0) == handle:
                return it
    if title:
        low = title.lower()
        for it in items:
            if low in (it.get("title") or "").lower():
                return it
    return None


async def _foreground_window(ctx: Any) -> dict | None:
    """取当前前台窗口。"""
    for it in await _window_list(ctx):
        if it.get("fg"):
            return it
    return None


def _window_missing_error(handle: int, title: str) -> str:
    """显式点名了窗口却找不到时的统一文案（plan-537-2251 M8）。

    此前这种情况会静默退回整屏截图 / 跳过窗口范围校验，模型以为看的就是目标窗口，
    接着拿整屏坐标去点，实际点在别的程序上。
    """
    target = f"「{title}」" if title else f"handle={handle}"
    return (f"未找到目标窗口：{target}。请用 desktop_windows 确认窗口是否存在，"
            "或省略 title 改为整屏截图。")


async def _try_cdp(win: dict) -> dict | None:
    """尝试用 CDP 感知该窗口；不可用返回 None（调用方回退 UIA）。失败会记入缓存，避免反复白扫端口。"""
    pid = int(win.get("pid") or 0)
    if not pid:
        return None
    now = time.monotonic()
    failed_at = _CDP_FAILED.get(pid)
    if failed_at is not None and now - failed_at < _CDP_FAIL_TTL_S:
        return None

    cmdline = ""
    try:
        cmd = await _call("proccmd", {"pid": pid})
        cmdline = str(cmd.get("cmdline") or "")
    except Exception:  # noqa: BLE001
        pass  # 拿不到命令行不影响主流程：探测会改用该进程的监听端口

    async def _ports(target_pid: int) -> list[int]:
        """该进程实际在监听的 TCP 端口（覆盖命令行看不到调试参数的场景）。"""
        data = await _call("listenports", {"pid": target_pid})
        return [int(p) for p in (data.get("ports") or [])]

    res = await desktop_cdp.probe_window(
        pid=pid,
        window_title=str(win.get("title") or ""),
        rect=list(win.get("rect") or [0, 0, 0, 0]),
        cmdline=cmdline,
        ports_provider=_ports,
        # plan-537-2251 M10：必须传 DWM 可见边界。缺省时 CDP 元素坐标回退用 GetWindowRect，
        # 它含 Win10/11 左右各 7–8 px 的不可见调整边框，网页元素坐标会系统性偏移这么多像素。
        frame=await _window_frame(win),
    )
    if not res or not res.get("items"):
        _CDP_FAILED[pid] = now
        return None
    return res


async def _window_change_note(ctx: Any, target: dict | None) -> tuple[str, dict | None]:
    """动作后窗口变化（plan-20261018-operator-boost）：返回 (给模型的说明, 应跟随的新前台窗口)。

    真实故障：腾讯视频首页点开剧集后弹出独立的播放窗口并成为前台，工具不说，模型继续对首页窗口截图 / 按键，
    每次都报「不在前台」，只能反复 focus 首页——把播放窗口又压到后面，越操作越乱。
    """
    snapshot = _last_windows(ctx)
    before_items = list(snapshot.get("items") or [])
    fresh = time.monotonic() - float(snapshot.get("at") or 0) < 30
    after = await _window_list(ctx)
    if not after:
        return "", None
    fg = next((w for w in after if w.get("fg")), None)
    before_h = {int(w.get("h") or 0) for w in before_items} if fresh else set()
    new = [w for w in after if before_h and int(w.get("h") or 0) not in before_h and not w.get("min")
           and (target is None or _same_app(w, target))]
    lines: list[str] = []
    follow: dict | None = None
    if new:
        for w in new[:3]:
            lines.append("操作后出现了新窗口" + _describe_window(w) + ("，它现在在前台" if w.get("fg") else ""))
        follow = next((w for w in new if w.get("fg")), None)
    elif fg and target and int(fg.get("h") or 0) != int(target.get("h") or 0):
        if _same_app(fg, target):
            lines.append("操作后前台切换到了同一应用的另一个窗口" + _describe_window(fg))
            follow = fg
        else:
            lines.append("操作后前台变成了其他程序的窗口" + _describe_window(fg))
    if not lines:
        return "", None
    if follow is not None:
        old = f"原窗口 handle={target.get('h')} 仍在；" if target else ""
        lines.append(f"后续操作新窗口请把 handle 换成 {follow.get('h')}（截图、点击、按键都一样），{old}"
                     "不要再 desktop_focus 原窗口——那会把新窗口压到后面。")
    return "\n".join(lines), follow


async def _not_foreground_hint(ctx: Any, exc: Exception, handle: int, title: str) -> str:
    """内核报「目标窗口不在前台」时补充真实前台是谁：多数情况是同一应用弹出了新窗口。"""
    msg = str(exc)
    if "不在前台" not in msg:
        return msg
    items = await _window_list(ctx)
    fg = next((w for w in items if w.get("fg")), None)
    target = next((w for w in items if handle and int(w.get("h") or 0) == handle), None)
    if target is None and title:
        target = next((w for w in items if title.lower() in str(w.get("title") or "").lower()), None)
    if fg is None:
        return msg
    if target is not None and _same_app(fg, target):
        return (msg + f"\n当前前台是同一应用的另一个窗口{_describe_window(fg)}——界面很可能已切到这个窗口"
                "（例如点开后弹出的播放 / 详情窗口）。要操作它就改用 handle="
                f"{fg.get('h')}；确实要回原窗口才用 focus_first=true。")
    return msg + f"\n当前前台是{_describe_window(fg)}。"


async def _window_frame(win: dict | None) -> list[int] | None:
    """窗口的**可见**边界（DWM 扩展帧）。

    为什么不直接用 windows op 给的 rect：那是 GetWindowRect，含一圈不可见的调整边框
    （Win10/11 左右各约 7–8 px）。截图与范围判断都以可见边界为基准。
    """
    handle = int((win or {}).get("h") or 0)
    if not handle:
        return None
    try:
        data = await _call("frame", {"handle": handle})
    except Exception:  # noqa: BLE001
        return None
    rect = data.get("frame") or []
    if len(rect) < 4 or int(rect[2] or 0) <= 0 or int(rect[3] or 0) <= 0:
        return None
    return [int(v) for v in rect[:4]]


async def _virtual_screen() -> tuple[int, int, int, int] | None:
    """虚拟桌面矩形（多显示器时是并集），用于把窗口裁到可见部分。"""
    try:
        data = await _call("info")
    except Exception:  # noqa: BLE001
        return None
    vs = data.get("virtualScreen") or {}
    try:
        w, h = int(vs.get("w") or 0), int(vs.get("h") or 0)
        if w <= 0 or h <= 0:
            return None
        return (int(vs.get("x") or 0), int(vs.get("y") or 0), w, h)
    except (TypeError, ValueError):
        return None


_ENV_CACHE: dict[str, Any] = {"at": 0.0, "info": None, "logged": False}


async def _kernel_info() -> dict:
    """内核环境信息（DPI 感知级别、显示器缩放、虚拟桌面），缓存 10 分钟；首次取到时写一条观测日志。

    plan-20261019-desktop-targeting：「不同缩放比例下点击偏移」的底层原因就是进程没处在 Per-Monitor-V2——
    坐标被系统虚拟化而没人发现。内核启动即校验并在这里上报，日志里能直接看到「缩放 150%、PerMonitorV2」。
    """
    now = time.monotonic()
    if _ENV_CACHE["info"] is not None and now - float(_ENV_CACHE["at"]) < 600:
        return _ENV_CACHE["info"]
    try:
        info = await _call("info")
    except Exception:  # noqa: BLE001
        return {}
    _ENV_CACHE.update(at=now, info=info)
    if not _ENV_CACHE["logged"]:
        _ENV_CACHE["logged"] = True
        mons = info.get("monitors") or []
        _obs("kernel", dpi=info.get("dpiAwareness"), version=info.get("version"),
             monitors=";".join(f"{m.get('w')}x{m.get('h')}@{m.get('scale')}%" for m in mons) or "-")
    return info


def _env_warning(info: dict) -> str:
    aw = str(info.get("dpiAwareness") or "")
    if aw and aw != "PerMonitorV2":
        return (f"注意：电脑操控内核的 DPI 感知级别是「{aw}」而不是 PerMonitorV2，系统会按缩放比例虚拟化坐标，"
                "按截图坐标点击可能整体偏移——请优先用元素编号 / 元素文字定位，并在「设置 → 电脑操控」点「检测」查看详情。")
    return ""


_SCREEN_CACHE: dict[str, Any] = {"at": 0.0, "size": None}


async def _screen_size() -> tuple[int, int]:
    """整屏截图的源尺寸（虚拟桌面），缓存 30 秒——分辨率很少变化，不值得每次截图多一次内核往返。"""
    now = time.monotonic()
    if _SCREEN_CACHE["size"] and now - float(_SCREEN_CACHE["at"]) < 30:
        return _SCREEN_CACHE["size"]
    vs = await _virtual_screen()
    size = (vs[2], vs[3]) if vs else (0, 0)
    _SCREEN_CACHE.update(at=now, size=size)
    return size


async def _desktop_hint(ctx: ToolContext, win: dict | None, *names: str) -> str:
    """按窗口（进程名 / 标题）与额外名称匹配已沉淀路线，返回附在结果末尾的文本（plan-20261018-operator-boost）。"""
    from app.orchestration.route_hints import route_hint

    pool = [str((win or {}).get("proc") or ""), str((win or {}).get("title") or ""), *names]
    pool = [p for p in pool if p.strip()]
    if not pool:
        return ""
    return await route_hint(ctx, scope="desktop", names=pool, target_label=pool[0])


def _first_step_of(recipe: object) -> str:
    """取路线记录的首个可执行步骤（L4.1）。

    路线存的是「通用原则」而不是坐标回放，但很多操作确实有天然的第一步。
    把它直接摆出来，模型就不必先观察界面再决定动作——省掉的正是最贵的那一轮推理。
    """
    steps = getattr(recipe, "steps", None)
    if not isinstance(steps, list):
        return ""
    for s in steps:
        if isinstance(s, dict):
            action = str(s.get("action") or s.get("do") or s.get("step") or "").strip()
            if action:
                return action
        elif isinstance(s, str) and s.strip():
            return s.strip()
    return ""


# 保留旧模块的导入与替身注入点；实现分组在首次取用时绑定，避免直接导入子模块形成环。
_FRAMES_EXPORTS = frozenset({
    "_element_name",
    "_element_rect",
    "_element_center",
    "_UIA_WARMUP_MS",
    "_dedupe_items",
    "_uia_sparse",
    "_collect_elements",
    "_norm_label",
    "_relocate_element",
    "_Point",
    "_element_target_window",
    "_element_listing",
    "_resolve_ref",
    "_resolve_text",
    "_resolve_point",
    "_outside_window_error",
    "_shot_meta",
    "_capture_region",
    "_dark_ratio",
    "_shot_notes",
    "_setting_max_dim",
    "_quality",
    "_is_self_window",
    "_listing_lines",
    "_take_shot",
    "_inline",
    "_SETTLE",
    "_settle_region",
    "_settle_args",
    "_standalone_settle",
    "_settle_note",
    "_window_before",
    "_after_action",
})
_VIEWS_EXPORTS = frozenset({
    "DesktopWindowsTool",
    "DesktopSnapshotTool",
    "DesktopScreenshotTool",
})
_INPUT_EXPORTS = frozenset({
    "_TARGET_PROPS",
    "_THEN_SHOT_PROP",
    "_XY_DESC",
    "_click_feedback",
    "DesktopClickTool",
    "DesktopTypeTool",
    "DesktopKeysTool",
    "DesktopScrollTool",
})
_SEQUENCES_EXPORTS = frozenset({
    "_BATCH_ALIASES",
    "_BATCH_ACTIONS",
    "_BATCH_MAX_STEPS",
    "_ACTION_REJECTED",
    "_ACTION_OK_FIELD",
    "DesktopBatchTool",
    "DesktopFocusTool",
    "DesktopRecipeTool",
    "DesktopAppsTool",
    "ALL_DESKTOP_TOOLS",
})


def __getattr__(name: str):
    if name in _FRAMES_EXPORTS:
        from app.orchestration.tools import desktop_frames as part
    elif name in _VIEWS_EXPORTS:
        from app.orchestration.tools import desktop_views as part
    elif name in _INPUT_EXPORTS:
        from app.orchestration.tools import desktop_input as part
    elif name in _SEQUENCES_EXPORTS:
        from app.orchestration.tools import desktop_sequences as part
    else:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    return getattr(part, name)


def __dir__():
    tools = _FRAMES_EXPORTS | _VIEWS_EXPORTS | _INPUT_EXPORTS | _SEQUENCES_EXPORTS
    return sorted(set(globals()) | tools)


__all__ = [key for key in __dir__() if not key.startswith("_")]
