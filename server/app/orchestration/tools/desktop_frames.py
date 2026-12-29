"""屏幕记录和展示辅助。"""
from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
from typing import Any

from app.core import desktop_cdp, desktop_coords, desktop_elements, desktop_overlay, desktop_shots
from app.core.config import settings
from app.orchestration.tools import desktop as _bridge
from app.orchestration.tools.base import ToolContext
from app.orchestration.tools.desktop import (
    _CoreFailure,
    _coord_mode,
    _default_shot_path,
    _describe_window,
    _desktop_hint,
    _flag,
    _fmt_num,
    _last_windows,
    _obs,
    _same_app,
    _screen_size,
    _text,
    _virtual_screen,
    _window_change_note,
    _window_frame,
    _window_missing_error,
    logger,
)


# ════════════════════════════════════════════════════════════════
# 元素（UIA / CDP）：编号、文字描述、按名称重新定位
# ════════════════════════════════════════════════════════════════

# 元素读写的小工具统一放在 core/desktop_elements（纯函数、可单测），这里只留别名，沿用既有调用点
_element_name = desktop_elements.element_name
_element_rect = desktop_elements.element_rect
_element_center = desktop_elements.element_center

# 读取元素时 Chromium 窗口的预热上限（毫秒）：网页无障碍树首次访问后才开始构建，实测约 0.2–0.5 s 就绪，
# 之后同一窗口一直保持；冷启动留足余量，超时就按「读到多少算多少」处理
_UIA_WARMUP_MS = 1800


def _dedupe_items(items: list[dict]) -> list[dict]:
    """按「名称 + 矩形」去重：Chromium 的嵌套结构常把同一控件报多遍。"""
    out: list[dict] = []
    seen: set[tuple[str, int, int, int, int]] = set()
    for it in items:
        rect = _element_rect(it) or (0, 0, 0, 0)
        key = (_element_name(it), rect[0], rect[1], rect[2], rect[3])
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    return out


def _uia_sparse(items: list[dict], frame: list[int] | None) -> bool:
    """控件树是否「稀疏」：元素很少，且只分布在窗口里很窄的一条（典型是只有顶栏）。"""
    if len(items) >= 30:
        return False
    if not frame or frame[3] <= 0:
        return len(items) < 15
    ys = [int(it.get("y") or 0) for it in items]
    span = (max(ys) - min(ys)) if ys else 0
    return span < frame[3] * 0.3


async def _collect_elements(
    win: dict | None, *, budget: int = 300, interactive_only: bool = False,
    time_budget_ms: int = 700, depth: int = 0,
) -> tuple[list[dict], str, dict]:
    """取一份元素集合 → (元素, 通道, 附加信息)。附加信息含 chromium / doc / warmMs / truncated 等内核回报。

    通道顺序（plan-20261019-desktop-targeting）：
    1. **UIA**（所有窗口）：Chromium 系窗口由内核先预热网页无障碍树、再一次性取屏幕内可见节点——
       不需要调试端口，网页里的输入框 / 按钮 / 链接与原生控件一样带精确的物理像素矩形；
    2. **CDP**（仅 Chromium 系、且 UIA 没读到网页内容时）：应用恰好带调试端口时的补充。
    此前顺序相反且 UIA 一次性快照常只拿到标题栏按钮（树尚未构建），于是整页网页被判为「读不到控件」。
    """
    handle = int((win or {}).get("h") or 0)
    if not handle:
        return [], "none", {}
    chromium = desktop_cdp.is_chromium_window(str((win or {}).get("cls") or ""))
    items: list[dict] = []
    info: dict = {}
    try:
        data = await _bridge._call("snapshot", {
            "handle": handle, "interactiveOnly": bool(interactive_only), "budget": budget,
            "depth": depth or 12, "timeBudgetMs": time_budget_ms,
            "warmupMs": _UIA_WARMUP_MS if chromium else 0,
        })
        items = list(data.get("items") or [])
        info = {k: data.get(k) for k in
                ("path", "chromium", "warmed", "warmMs", "doc", "truncated", "total", "visited", "fallback")
                if data.get(k) is not None}
    except Exception:  # noqa: BLE001
        data = {}
    if chromium and not any(it.get("d") for it in items):
        # UIA 没读到网页内容（老内核 / 无障碍被关 / 页面仍在加载）：试 CDP 兜底
        cdp = await _bridge._try_cdp(win)
        cdp_items = list((cdp or {}).get("items") or [])
        if cdp_items:
            for it in cdp_items:
                it["d"] = 1
            return _dedupe_items(cdp_items), "cdp", {"chromium": True}
    return _dedupe_items(items), "uia" if items or data else "none", info


def _norm_label(text: str) -> str:
    return desktop_elements.norm_text(text)


async def _relocate_element(ctx: Any, item: dict, table: desktop_shots.ElementTable) -> dict | None:
    """界面变化后按「名称 + 类型」在当前界面重新找该元素：唯一命中才返回，否则 None（不猜）。"""
    name = _norm_label(_element_name(item) or str(item.get("_label") or ""))
    if not name:
        return None
    win = await _bridge._resolve_window(ctx, table.handle, table.title)
    if win is None:
        return None
    items, _channel, _info = await _collect_elements(win)
    ct = str(item.get("ct") or "")
    hits = [it for it in items
            if _norm_label(_element_name(it)) == name and (not ct or str(it.get("ct") or "") == ct)]
    return hits[0] if len(hits) == 1 else None


# ════════════════════════════════════════════════════════════════
# 坐标解析：元素编号 / 截图坐标 → 屏幕物理像素
# ════════════════════════════════════════════════════════════════


@dataclass
class _Point:
    """解析后的目标点。error 非空表示解析失败，此时绝不能执行动作。"""

    x: int = 0
    y: int = 0
    label: str = ""
    source: str = ""
    note: str = ""
    error: str = ""
    ref: str = ""                    # 按元素点击时的编号（如 e3）；按坐标点击为空
    item: dict | None = None         # 对应的元素：点击后据此核对「点到的是不是它」
    handle: int = 0                  # 该元素所属窗口的句柄：调用方没点名窗口时用它做前台 / 范围校验


async def _element_target_window(ctx: ToolContext, args: dict[str, Any]) -> dict | None:
    """元素定位该读哪个窗口：显式 handle / title → 最近一次元素清单所属窗口 → 最近一次截图的窗口 → 前台窗口。"""
    handle = int(args.get("handle") or 0)
    title = str(args.get("title") or "")
    if handle or title:
        return await _bridge._resolve_window(ctx, handle, title)
    table = desktop_shots.get_table(ctx)
    if table is not None and (table.handle or table.title):
        win = await _bridge._resolve_window(ctx, table.handle, table.title)
        if win is not None:
            return win
    frame = desktop_shots.get_frame(ctx)
    if frame is not None and frame.handle:
        win = await _bridge._resolve_window(ctx, frame.handle, frame.window)
        if win is not None:
            return win
    return await _bridge._foreground_window(ctx)


async def _element_listing(
    ctx: ToolContext, win: dict, *, region: list[int] | tuple[int, ...] | None = None,
    limit: int = desktop_elements.LIST_LIMIT, interactive_only: bool = False,
    budget: int = 300, time_budget_ms: int = 700,
) -> tuple[dict[str, dict], str, dict]:
    """读窗口元素 → 筛选排序 → 登记成编号表（覆盖上一份），返回 (编号 → 元素, 通道, 内核附加信息)。"""
    items, channel, info = await _collect_elements(
        win, budget=budget, interactive_only=interactive_only, time_budget_ms=time_budget_ms)
    ordered = desktop_elements.prepare(items, region, limit=limit)
    if interactive_only:
        ordered = [it for it in ordered if it.get("ix")]
    if not ordered:
        return {}, channel, info
    prev = desktop_shots.get_table(ctx)
    mapping = desktop_shots.store_elements(
        ctx, ordered, handle=int(win.get("h") or 0), title=str(win.get("title") or ""), channel=channel)
    cur = desktop_shots.get_table(ctx)
    # 与上一份清单内容相同（同窗口、同样的元素序列）：编号沿用，调用方可以不再重复打印整份清单
    info["same_as_prev"] = bool(
        prev is not None and cur is not None and cur.sig and prev.sig == cur.sig and prev.handle == cur.handle)
    return mapping, channel, info


async def _resolve_ref(ctx: ToolContext, ref: str) -> _Point:
    """元素编号 → 屏幕点。界面有过写动作（编号过期）时按名称在当前界面重新定位。"""
    hit = desktop_shots.lookup_element(ctx, ref)
    shown = ref if ref.lower().startswith("e") else "e" + ref
    if hit is None:
        return _Point(error=(f"元素编号 {ref} 不在最近一次元素清单里（或已过期）。"
                             "请重新 desktop_screenshot / desktop_snapshot 获取清单，直接写元素上的文字"
                             "（如 element=\"登录\"），或按截图坐标操作。"))
    item, table = hit
    name = desktop_elements.label_of(item)
    source = f"元素 {shown}「{name}」"
    if table.stale:
        relocated = await _relocate_element(ctx, item, table)
        if relocated is None:
            return _Point(error=(f"界面已变化，元素 {shown}「{name}」在当前界面找不到唯一匹配。"
                                 "请重新 desktop_screenshot 获取最新清单，或按截图坐标操作。"))
        relocated.setdefault("_label", item.get("_label", ""))
        item = relocated
        source += "（界面变化后已按名称重新定位）"
    center = _element_center(item)
    if center is None:
        return _Point(error=f"元素 {shown} 没有可用的位置信息，请改用截图坐标。")
    return _Point(x=center[0], y=center[1], label=name, source=source, ref=shown, item=item,
                  handle=int(table.handle or 0))


async def _resolve_text(ctx: ToolContext, args: dict[str, Any], text: str, *,
                        allow_refresh: bool = True) -> _Point:
    """按元素上的文字定位：先在最近一次（未过期的）清单里找，没有就按当前界面现读一份再找。

    点「登录」「用户名」这类目标不需要先记编号、更不需要估坐标；位置是内核从无障碍树取的精确矩形。
    allow_refresh=False（批量动作规划时）：只在已有清单里找，不中途刷新——刷新会让整批的编号换一遍。
    """
    table = desktop_shots.get_table(ctx)
    cands: list[tuple[str, dict]] = []
    full: dict[str, dict] = {}
    src_handle = 0
    if table is not None and not table.stale and table.age() < 180:
        full = table.items
        src_handle = int(table.handle or 0)
        cands = desktop_elements.find_by_text(full, text)
    refreshed = False
    if not cands and allow_refresh:
        win = await _element_target_window(ctx, args)
        if win is not None and not win.get("min"):
            full, _channel, _info = await _element_listing(
                ctx, win, region=await _window_frame(win), limit=desktop_elements.LIST_LIMIT)
            refreshed = True
            src_handle = int(win.get("h") or 0)
            cands = desktop_elements.find_by_text(full, text)
            # plan-537-2251 M7：重读界面会覆盖编号表。模型手上的旧 eN 若继续沿用，会静默指向
            # 新表的第 N 项（点了别的控件，结果里还写着「成功」）。标记 stale 后旧引用改走
            # _relocate_element 按名称重定位，找不到唯一匹配就报错，不会静默点错。
            # allow_refresh=False（批量规划）不重读，故不受影响。
            desktop_shots.mark_stale(ctx)
    if not cands:
        return _Point(error=(f"当前界面没有找到文字为「{text}」的元素。请对照最近一次清单换个说法，"
                             "或 desktop_screenshot 刷新清单；自绘界面里读不到元素时按截图坐标操作。"))
    pick: tuple[str, dict] | None = None
    if len(cands) == 1:
        pick = cands[0]
    else:
        inter = [c for c in cands if desktop_elements.is_interactive(c[1])]
        if len(inter) == 1:
            pick = inter[0]
    if pick is None:
        hints = desktop_elements.duplicate_context(full)
        names = "、".join(
            f"{r} {desktop_elements.type_label(it)}「{desktop_elements.label_of(it)}」"
            + (f"〔{hints[r]}〕" if r in hints else "")
            for r, it in cands[:6])
        return _Point(error=(f"「{text}」匹配到 {len(cands)} 个元素：{names}。"
                             "请用编号指定其中一个（element=\"e…\"）" + ("。" if refreshed else "（编号取自最近的清单）。")))
    ref, item = pick
    center = _element_center(item)
    if center is None:
        return _Point(error=f"元素 {ref} 没有可用的位置信息，请改用截图坐标。")
    name = desktop_elements.label_of(item)
    return _Point(x=center[0], y=center[1], label=name, ref=ref, item=item, handle=src_handle,
                  source=f"元素 {ref}「{name}」（按文字「{text}」匹配）")


async def _resolve_point(ctx: ToolContext, args: dict[str, Any], *,
                         x_key: str = "x", y_key: str = "y", element_key: str = "element",
                         allow_refresh: bool = True) -> _Point:
    """把 element（编号或元素文字）或 x/y（最近一次截图上的位置）解析为屏幕点。"""
    ref = str(args.get(element_key) or "").strip()
    if ref:
        if desktop_elements.looks_like_ref(ref):
            return await _resolve_ref(ctx, ref)
        return await _resolve_text(ctx, args, ref, allow_refresh=allow_refresh)

    if args.get(x_key) is None or args.get(y_key) is None:
        return _Point(error=("请给出目标：element（清单里的编号或元素上的文字）或 "
                             f"{x_key}/{y_key}（最近一次截图上的位置）。"))
    frame = desktop_shots.get_frame(ctx)
    if frame is None:
        return _Point(error=("按坐标操作需要先 desktop_screenshot：坐标取自最近一次截图"
                             "（本轮还没有截图，或已过期）。"))
    try:
        sx, sy, note = desktop_coords.to_screen(frame.meta, args[x_key], args[y_key], frame.mode)
    except desktop_coords.CoordError as exc:
        return _Point(error=str(exc))
    source = (f"截图坐标 ({_fmt_num(args[x_key])},{_fmt_num(args[y_key])}) → 屏幕 ({sx},{sy})"
              f"，截图 {frame.shot_id}")
    if frame.mode == desktop_coords.NORM1000:
        # 比例口径回显它落在图上的哪个像素：模型能当场对出「我给的比例对应的位置对不对」
        ipx, ipy = desktop_coords.to_image_px(frame.meta, sx, sy)
        source += f"（即图上像素 ({ipx},{ipy})）"
    return _Point(x=sx, y=sy, source=source, note=note)


async def _outside_window_error(win: dict | None, pt: _Point, args: dict[str, Any], label: str) -> str:
    """给了目标窗口时，点位必须落在该窗口可见范围内（plan-20261018-operator-boost）。

    坐标给错时点击会落到窗口外、点中别的程序或桌面——宁可拒绝并说明，也不静默点错。
    最小化窗口的边界在屏幕外（-32000），focus_first 会先还原它，此时不校验。
    """
    if not win or win.get("min") or _flag(args.get("allow_outside", False)):
        return ""
    frame = await _window_frame(win)
    if not frame:
        return ""
    fx, fy, fw, fh = frame
    if fx <= pt.x < fx + fw and fy <= pt.y < fy + fh:
        return ""
    _obs("outside_window", at=f"{pt.x},{pt.y}", frame=f"{fx},{fy},{fw},{fh}", source=pt.source)
    return (f"{label}点 ({pt.x},{pt.y}) 不在目标窗口「{win.get('title') or ''}」的范围内，已拒绝执行"
            f"（{pt.source}）。请对照最近一次截图与「坐标口径」重新给坐标，或改用元素编号；"
            "确需操作窗口外（如任务栏）时去掉 title/handle 或设 allow_outside=true。")


# ════════════════════════════════════════════════════════════════
# 截图（坐标系）与动作后画面
# ════════════════════════════════════════════════════════════════


def _shot_meta(data: dict[str, Any]) -> dict[str, Any]:
    """把内核 shot 的返回整理成坐标换算元数据。"""
    return {
        "path": str(data.get("path") or ""),
        "srcX": int(data.get("srcX") or 0),
        "srcY": int(data.get("srcY") or 0),
        "srcW": int(data.get("srcW") or 0),
        "srcH": int(data.get("srcH") or 0),
        "width": int(data.get("width") or 0),
        "height": int(data.get("height") or 0),
        "scale": float(data.get("scale") or 1.0) or 1.0,
    }


async def _capture_region(win: dict | None, *, prefer_window: bool) -> tuple[list[int] | None, str]:
    """决定截哪儿：给了目标窗口时截该窗口的可见部分，否则整屏。

    plan-20261018-operator-boost 起，指定窗口就只截窗口：4K 整屏缩到模型可见尺寸后小字发糊、
    小窗口在图里只剩一小块，裁到窗口能把有效分辨率提高数倍。图上坐标一律由工具换算，原点不再是负担。
    窗口部分越出屏幕时裁到屏幕内的可见部分（此前会退回整屏）。
    """
    if not (prefer_window and win and not win.get("min")):
        return None, "full"
    frame = await _window_frame(win)
    if not frame:
        return None, "full"
    vs = await _virtual_screen()
    if vs is None:
        return frame, "window"
    left, top = max(frame[0], vs[0]), max(frame[1], vs[1])
    right = min(frame[0] + frame[2], vs[0] + vs[2])
    bottom = min(frame[1] + frame[3], vs[1] + vs[3])
    if right - left < 16 or bottom - top < 16:
        return None, "full"
    return [left, top, right - left, bottom - top], "window"


def _dark_ratio(path: str) -> float:
    """截图中接近纯黑的像素占比（64x40 灰度缩略图，约 3 ms）；取不到返回 0。

    plan-20261018-operator-boost：视频 / 游戏等硬件加速或受版权保护的画面截屏时是黑的，
    模型据此判断「黑屏 / 还在加载」并反复重试。识别出来就明确告诉它。
    """
    try:
        from PIL import Image

        with Image.open(path) as img:
            small = img.convert("L").resize((64, 40), Image.BILINEAR)
            # Pillow 12 起 getdata 已弃用（14 移除），优先用新接口
            getter = getattr(small, "get_flattened_data", None) or small.getdata
            px = list(getter())
        # 只算接近纯黑（灰度 < 8）：受保护画面截出来是纯黑；深色主题网页（如 #0d1117 灰度 17）
        # 此前被 <20 的阈值误判成「黑屏」，在实录里让模型怀疑页面没加载
        return sum(1 for v in px if v < 8) / max(1, len(px))
    except Exception:  # noqa: BLE001 — 只用于提示，取不到就不提示
        return 0.0


def _shot_notes(ctx: Any, path: str, win: dict | None, explicit_target: bool) -> list[str]:
    """截图附加说明：画面大面积纯黑、目标窗口被其它窗口盖住。"""
    notes: list[str] = []
    ratio = _dark_ratio(path)
    if ratio >= 0.55:
        notes.append(
            f"注意：截图中约 {round(ratio * 100)}% 的区域接近纯黑。视频、游戏或受版权保护的画面通常无法被截屏"
            "（截出来是黑的），这不代表黑屏或仍在加载——请结合窗口标题、可见文字与控件（剧集名、播放进度、"
            "暂停按钮等）判断状态，不要因此反复截图或重试。"
        )
    if explicit_target and win and not win.get("fg"):
        fg = next((w for w in (_last_windows(ctx).get("items") or []) if w.get("fg")), None)
        if fg and int(fg.get("h") or 0) != int(win.get("h") or 0):
            line = ("注意：目标窗口当前不在前台，截图截的是它所在的屏幕区域，画面里可能叠着前台窗口"
                    + _describe_window(fg) + "。")
            if _same_app(fg, win):
                line += f"它属于同一应用，界面很可能已切到这个窗口，请改用 handle={fg.get('h')} 截图和操作。"
            notes.append(line)
    return notes


def _setting_max_dim() -> int:
    """设置里的截图缩放长边（0 = 自动适配模型可见尺寸）。"""
    try:
        return max(0, int(getattr(settings, "desktop_screenshot_max_dim", 0) or 0))
    except (TypeError, ValueError):
        return 0


def _quality() -> int:
    try:
        return max(10, min(100, int(getattr(settings, "desktop_screenshot_quality", 100) or 100)))
    except (TypeError, ValueError):
        return 100


def _is_self_window(win: dict | None, explicit: bool) -> bool:
    """前台窗口是本应用自己（chatcoder 的 Electron 界面）且调用方没点名它：不读它的元素。

    读 Chromium 系窗口的无障碍树会让它开启无障碍模式，对承载当前会话的界面既没有意义也有开销。
    """
    return (not explicit) and str((win or {}).get("proc") or "").lower() == "chatcoder"


def _listing_lines(mapping: dict[str, dict], info: dict) -> list[str]:
    """截图结果里的「页面元素」段：编号清单 + 用法一句话 + 不完整时的说明。"""
    lines = [
        f"页面元素（{len(mapping)} 项）——定位优先用编号或元素上的文字，免坐标、不受缩放影响："
        "desktop_click element=\"e3\" 或 element=\"登录\"；清单里没有的才按截图坐标。",
    ]
    lines.extend(desktop_elements.format_list(mapping))
    total = int(info.get("total") or 0)
    if info.get("truncated") or total > len(mapping):
        lines.append("（元素较多，只列出一部分；没看到目标时先滚动页面，或 desktop_snapshot 重新读取。）")
    return lines


async def _take_shot(
    ctx: ToolContext, *, handle: int = 0, title: str = "", win: dict | None = None,
    elements: bool | None = None, list_limit: int = desktop_elements.LIST_LIMIT,
    clicks: list[tuple[int, int, str]] | None = None, dedupe_list: bool = False,
) -> tuple[dict[str, Any], str, desktop_shots.Frame]:
    """截一张图并登记为新的坐标系，返回 (图片结果数据, 给模型看的文本, 坐标系)。

    desktop_screenshot、动作后截图、批量动作结尾截图共用这一条路径，保证三处的坐标系与说明一致。
    plan-20261019-desktop-targeting：截图时顺带读窗口元素（UIA / CDP）并登记编号表——模型优先说「点 e3」
    或「点登录」，位置由内核取到的物理像素矩形给出，与缩放比例、分辨率无关；只有清单里没有的目标才需要报坐标。
    clicks 非空时在图上标出这些点击位置（红色圆环），点偏当场可见。
    """
    explicit = bool(handle or title)
    if win is None:
        win = await _bridge._resolve_window(ctx, handle, title) if explicit else await _bridge._foreground_window(ctx)
    # plan-537-2251 M8：显式点名了窗口却解析不到时不能静默改截整屏（见 _window_missing_error）。
    if explicit and win is None:
        raise _CoreFailure(_window_missing_error(handle, title))
    rect, region_src = await _capture_region(win, prefer_window=explicit)
    src_w, src_h = (rect[2], rect[3]) if rect else await _screen_size()

    # plan-537-2251 M9：先读元素、后截图。此前是先截图（毫秒级）再花 0.1–0.5 s 读元素，
    # 这期间界面若发生变化，图与清单就来自两个不同时刻，模型照清单点下去看着对、实际点偏。
    # 改成先读元素后截图，图反映的是清单读取之后的状态，两者顺序不会倒退。
    # region 用本次截图区域 rect（整屏时为 None，元素本身只含屏幕内可见节点）。
    want_elements = elements if elements is not None else bool(getattr(settings, "desktop_auto_elements", True))
    mapping: dict[str, dict] = {}
    elem_info: dict = {}
    channel = ""
    if want_elements and win is not None and not win.get("min") and not _is_self_window(win, explicit):
        try:
            mapping, channel, elem_info = await _element_listing(
                ctx, win, region=rect, limit=list_limit)
        except Exception as exc:  # noqa: BLE001 — 元素清单是增强，不能让截图失败
            logger.debug("[desktop] 截图附带元素清单失败：%s", exc)

    params: dict[str, Any] = {
        "maxDim": desktop_coords.model_safe_max_dim(int(src_w), int(src_h), _setting_max_dim()),
        "format": "jpg",
        "quality": _quality(),
        "path": _default_shot_path(ctx, "jpg"),
    }
    if rect:
        params.update({"x": rect[0], "y": rect[1], "w": rect[2], "h": rect[3]})
    data = await _bridge._call("shot", params)

    meta = _shot_meta(data)
    mode = _coord_mode(ctx)
    in_window = region_src == "window"
    win_title = str((win or {}).get("title") or title or "") if in_window else ""
    frame = desktop_shots.store_frame(
        ctx, path=meta["path"], meta=meta, mode=mode, window=win_title,
        handle=int((win or {}).get("h") or 0) if in_window else 0, region_source=region_src,
    )
    origin = f"目标窗口「{win_title}」" if in_window else "整个屏幕"
    lines = [
        f"截图 {meta['width']}×{meta['height']}（{origin}），shot_id={frame.shot_id}",
        desktop_coords.convention_line(mode, meta["width"], meta["height"]),
    ]

    # 元素清单已在截图之前读取（plan-537-2251 M9），这里只负责呈现
    if mapping:
        if dedupe_list and elem_info.get("same_as_prev"):
            # 动作后的清单与上一份完全一致（表单录入、翻页前后很常见）：不再重复整份，编号沿用
            lines.append(f"页面元素与上一份清单一致（共 {len(mapping)} 项），编号沿用。")
        else:
            lines.extend(_listing_lines(mapping, elem_info))
    elif want_elements and elem_info.get("chromium"):
        lines.append("（网页元素暂时没读到：页面可能还在加载或无障碍树尚未就绪，稍等后再 desktop_screenshot 一次；"
                     "急需操作时按截图坐标。）")

    # 叠加层：参考网格 / 元素编号框（模型按需开启，开一次持续生效）、上一次点击的落点标记
    overlay = desktop_shots.get_overlay(ctx)
    q = _quality()
    try:
        if overlay["grid"]:
            desktop_overlay.draw_grid(meta["path"], meta, mode, quality=q)
        if overlay["marks"] and mapping:
            # 有网页内容时只标网页里的元素（浏览器标签栏 / 工具栏的编号挤在图的最上沿，互相压住也没有标注价值）；
            # 文字类元素也标——网页里按钮样式的 div 在无障碍树里就是一段文字
            has_doc = any(it.get("d") for it in mapping.values())
            marks = [(ref, r) for ref, it in mapping.items()
                     if (it.get("d") or not has_doc) and (r := _element_rect(it)) is not None]
            if desktop_overlay.draw_marks(meta["path"], meta, marks, quality=q):
                lines.append("图上已用红框标出元素并写上编号，与上面清单一致。")
        if clicks and desktop_overlay.draw_clicks(meta["path"], meta, clicks, quality=q):
            lines.append("图上的红色圆环是刚才点击的实际落点——核对它是否落在目标上；偏了就按图上位置修正，不要原样重试。")
        if overlay["grid"]:
            lines.append("图上淡红色网格线与边缘数字是参考刻度（与上面坐标口径一致），可对着数字读位置。")
    except Exception as exc:  # noqa: BLE001 — 叠加层是增强
        logger.debug("[desktop] 叠加层绘制失败：%s", exc)

    lines.extend(_shot_notes(ctx, meta["path"], win, explicit))
    lines.append(f"已保存：{meta['path']}")
    _obs("screenshot", mode=mode, region=region_src, size=f"{meta['width']}x{meta['height']}",
         elements=len(mapping), channel=channel or "-", warm_ms=elem_info.get("warmMs"))
    out = {**data, "shot_id": frame.shot_id, "region_source": region_src, "coord_mode": mode,
           "element_count": len(mapping),
           "list_same": bool(mapping and dedupe_list and elem_info.get("same_as_prev"))}
    return out, _text(lines), frame


def _inline(data: dict[str, Any], path: str) -> bool:
    """把图片放进 data.base64：agent loop 据此把图片送入多模态模型。"""
    try:
        with open(path, "rb") as f:
            data["base64"] = base64.b64encode(f.read()).decode("ascii")
        return True
    except OSError:
        return False


# 动作后等待画面稳定的参数（毫秒）：先等 120 再每 50 采样一次，相邻两次都静止即稳定，最长 1500；
# 已静止但还没出现变化时最多等到 900（请求→渲染型界面常在 300–800 ms 后才开始变）
_SETTLE = {"settleMinMs": 120, "settleMs": 1500, "settleIntervalMs": 50, "noChangeMs": 900}


async def _settle_region(ctx: ToolContext, win: dict | None) -> list[int] | None:
    """动作后观察哪块区域：目标窗口 > 当前坐标系的截图区域 > 整屏（None）。"""
    if win and not win.get("min"):
        frame = await _window_frame(win)
        if frame:
            return frame
    cur = desktop_shots.get_frame(ctx)
    if cur is not None:
        region = list(cur.region())
        if region[2] > 0 and region[3] > 0:
            return region
    return None


async def _settle_args(ctx: ToolContext, win: dict | None) -> dict[str, Any]:
    """动作请求附带的「动作前采样 + 动作后等稳定」参数（内核 plan-20261019-desktop-precision 起支持）。"""
    out: dict[str, Any] = {"settle": True, **_SETTLE}
    region = await _settle_region(ctx, win)
    if region:
        out.update({"sx": region[0], "sy": region[1], "sw": region[2], "sh": region[3]})
    return out


async def _standalone_settle(region: list[int] | None, *, timeout_ms: int = 1500, min_ms: int = 0) -> dict:
    """独立等待画面稳定（截图前 wait_stable、批量动作收尾）。旧内核没有 settle 时退回 waitstable / 固定等待。"""
    params: dict[str, Any] = {"timeout": timeout_ms, "minMs": min_ms, "interval": 50}
    if region:
        params.update({"x": region[0], "y": region[1], "w": region[2], "h": region[3]})
    try:
        return await _bridge._call("settle", params)
    except Exception as exc:  # noqa: BLE001
        if "unknown op" not in str(exc):
            return {}
    try:
        legacy = {k: v for k, v in params.items() if k in ("x", "y", "w", "h")}
        return await _bridge._call("waitstable", {**legacy, "timeout": timeout_ms, "settle": 60})
    except Exception:  # noqa: BLE001
        await asyncio.sleep(0.4)
        return {}


def _settle_note(settle: dict | None, *, judge_change: bool) -> str:
    """把内核的稳定检测结果转成给模型的一句话；无需提示时返回空串。"""
    if not settle:
        return ""
    elapsed = settle.get("elapsedMs")
    if judge_change and settle.get("changed") is False:
        return (f"动作后画面没有可见变化（已等待 {elapsed} ms）：目标可能不可点击、位置有偏差，或界面仍在加载。"
                "请对照新截图核对位置（或改用元素编号）再操作，不要原样重试；"
                "若只是在等加载，用 desktop_screenshot wait_stable=true 再看一次。")
    if settle.get("stable") is False:
        return f"画面在 {elapsed} ms 内仍在变化（动画、视频或加载中），新截图可能不是最终状态。"
    return ""


def _window_before(ctx: Any, handle: int, title: str) -> dict | None:
    """动作前的目标窗口（取自本会话最近一次窗口列表），动作后据此判断有没有弹出新窗口。"""
    items = list(_last_windows(ctx).get("items") or [])
    for it in items:
        if (handle and int(it.get("h") or 0) == handle) or (
                not handle and title and title.lower() in str(it.get("title") or "").lower()):
            return it
    if not (handle or title):
        return next((it for it in items if it.get("fg")), None)
    return None


async def _after_action(
    ctx: ToolContext, args: dict[str, Any], *, handle: int, title: str, output: str,
    data: dict[str, Any], settle: dict | None, judge_change: bool,
    clicks: list[tuple[int, int, str]] | None = None,
) -> str:
    """动作后：窗口变化说明 → 画面变化说明 → 默认附带新截图（成为新的坐标系）。

    点击 / 输入 / 按键 / 滚动 / 批量动作共用，保证「动作后看结果」的行为一致；
    附带观察失败只追加一行说明，绝不让动作本身报错。
    clicks：本次动作的点击落点（屏幕坐标），画在新截图上让模型看到「实际点在哪」。
    """
    target = _window_before(ctx, handle, title)
    try:
        note, follow = await _window_change_note(ctx, target)
    except Exception:  # noqa: BLE001 — 窗口比对只是附加信息
        note, follow = "", None
    if note:
        output += "\n" + note
        data["window_change"] = {"follow_handle": (follow or {}).get("h")}
    if settle is not None:
        # 新窗口弹出时，原区域「没变化」并不代表动作无效：不给无变化提示
        line = _settle_note(settle, judge_change=judge_change and not note)
        if line:
            output += "\n" + line
    # plan-537-2251：桌面写操作的结果里补一次已沉淀的路线。
    # 原有召回只在 desktop_focus / desktop_apps / desktop_snapshot / desktop_screenshot 触发，
    # 模型直接 desktop_click 动手时整轮都拿不到路线。route_hint 内部按会话去重（_SHOWN），
    # 同一路线一个会话只附一次，不会刷屏；召回失败绝不影响动作本身。
    if not data.get("route_hint"):
        try:
            route = await _desktop_hint(ctx, target, title)
        except Exception:  # noqa: BLE001 — 召回只是锦上添花
            route = ""
        if route:
            output += route
            data["route_hint"] = True
    if not _flag(args.get("then_shot", True)):
        return output
    if settle is None:
        # 内核未做动作后采样（旧版本）：固定等一下，避免截到动作前的画面
        await asyncio.sleep(0.4)
    shot_handle, shot_title = handle, title
    if follow is not None:
        shot_handle, shot_title = int(follow.get("h") or 0), ""
    elif not (handle or title):
        cur = desktop_shots.get_frame(ctx)
        if cur is not None and cur.region_source == "window" and cur.handle:
            shot_handle = cur.handle
    # 动作确实改变了画面（或无法判断）才附带新的元素清单：没变化时清单与上一份相同，重复附带只会撑大上下文
    changed = (settle or {}).get("changed")
    want_list = bool(getattr(settings, "desktop_auto_elements", True)) and (changed is not False or bool(note))
    try:
        shot_data, shot_text, _frame = await _take_shot(
            ctx, handle=shot_handle, title=shot_title, clicks=clicks, dedupe_list=True,
            elements=want_list, list_limit=desktop_elements.AFTER_ACTION_LIMIT)
        output += "\n\n[动作后的界面]\n" + shot_text
        if _inline(data, str(shot_data.get("path") or "")):
            output += "\n（新画面已随本次结果送入模型，之后的坐标按这张图取值"
            if shot_data.get("list_same"):
                output += "；元素编号沿用。）"
            elif shot_data.get("element_count"):
                output += "；上面的新清单已替换旧编号。）"
            else:
                output += "。）"
    except Exception as exc:  # noqa: BLE001 - 附带截图失败不应让动作本身报错
        output += f"\n（动作后截图失败：{exc}）"
    return output
