"""桌面信息与只读视图工具。"""
from __future__ import annotations

from typing import Any

from app.core import desktop_coords, desktop_elements, desktop_shots
from app.orchestration.tools import desktop as _bridge
from app.orchestration.tools.base import Tool, ToolContext, ToolResult
from app.orchestration.tools.desktop import (
    _cap_note,
    _check_plain_ops,
    _clamp_int,
    _default_shot_path,
    _desktop_hint,
    _env_warning,
    _fail,
    _flag,
    _kernel_info,
    _obs,
    _text,
    _virtual_screen,
    _window_frame,
    _window_missing_error,
)
from app.orchestration.tools.desktop_frames import (
    _capture_region,
    _element_listing,
    _inline,
    _quality,
    _shot_meta,
    _standalone_settle,
    _take_shot,
    _uia_sparse,
)


# ════════════════════════════════════════════════════════════════
# 感知类（只读，免审）
# ════════════════════════════════════════════════════════════════


class DesktopWindowsTool(Tool):
    name = "desktop_windows"
    risk_level = "low"
    description = (
        "列出当前可见的桌面窗口（标题、进程、是否前台）。\n"
        "操作电脑前的第一步：先看有哪些窗口，拿到 handle 或标题再给其它工具用。\n"
        "需在「设置 → 电脑操控」中启用。"
    )

    def function_schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filter": {"type": "string", "description": "按标题或进程名过滤（可选）"},
                        "limit": {"type": "integer", "description": "最多返回多少个窗口，默认 30"},
                    },
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        # plan-537-2251 M14：limit 夹到 1..200，非法值给可读错误
        limit, limit_err, limit_capped = _clamp_int(args, "limit", 30, 1, 200)
        if limit_err:
            return ToolResult(ok=False, output="", error=limit_err)
        try:
            data = await _bridge._call("windows", {
                "filter": str(args.get("filter") or ""),
                "limit": limit,
            })
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        items = data.get("items") or []
        lines = [f"共 {data.get('count', 0)} 个可见窗口，当前前台：{data.get('foregroundTitle') or '(无)'}"]
        if limit_capped:
            lines.append(_cap_note(True, "limit", limit))
        for w in items:
            flags = []
            if w.get("fg"):
                flags.append("前台")
            if w.get("min"):
                flags.append("最小化")
            tag = f" [{'/'.join(flags)}]" if flags else ""
            lines.append(f"- {w.get('title')}  (进程 {w.get('proc')}, handle={w.get('h')}){tag}")
        # 内核环境自检：DPI 感知不对时坐标会被系统虚拟化，要让模型知道别再信坐标（元素定位不受影响）
        warn = _env_warning(await _kernel_info())
        if warn:
            lines.append(warn)
        return ToolResult(ok=True, output=_text(lines), data=data)


class DesktopSnapshotTool(Tool):
    name = "desktop_snapshot"
    risk_level = "low"
    description = (
        "读取指定窗口里屏幕内可见的元素，给每个元素一个编号（e1、e2…）；之后 desktop_click element=\"e5\" "
        "（或直接写元素上的文字，如 element=\"登录\"）点元素中心——位置来自系统无障碍树的精确矩形，"
        "不经过任何坐标估算与换算，与屏幕缩放比例、分辨率无关，是最准的定位方式。\n"
        "原生应用（设置、资源管理器、Office、企业客户端）与浏览器 / Electron 应用里的网页内容都可读"
        "（无需调试端口；浏览器窗口首次读取会先等网页无障碍树就绪，约 0.5 秒）。\n"
        "截图结果本身已自带这份清单，通常不必单独调用；需要更多元素、或想只看可交互项时才用它。"
        "界面变化后旧编号会按名称自动重新定位，定位不到再重新读取。\n"
        "需在「设置 → 电脑操控」中启用。"
    )

    def function_schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "窗口标题（包含匹配，可选）"},
                        "handle": {"type": "integer", "description": "窗口句柄（来自 desktop_windows）"},
                        "interactive_only": {
                            "type": "boolean",
                            "description": "只返回可交互元素，默认 false（同时列出按钮样式的短文字，如网页里的「登 录」）",
                        },
                        "budget": {"type": "integer", "description": "最多返回多少个元素，默认 120"},
                        "depth": {
                            "type": "integer",
                            "description": "仅在快速读取失败回退到逐层遍历时使用的最大深度，默认 12。",
                        },
                        "time_budget_ms": {
                            "type": "integer",
                            "description": "读取时间预算（毫秒），默认 800。到点即返回已收集元素并标记截断。",
                        },
                    },
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        title = str(args.get("title") or "")
        handle = int(args.get("handle") or 0)
        if not title and not handle:
            return ToolResult(ok=False, output="", error="必须提供 title 或 handle 之一。")

        win = await _bridge._resolve_window(ctx, handle, title)
        if win is None:
            return ToolResult(ok=False, output="", error="未找到目标窗口，请先 desktop_windows 确认 handle 或标题。")
        route = await _desktop_hint(ctx, win, title)
        # plan-537-2251 M14/M15：参数统一夹取 + 布尔归一
        limit, limit_err, limit_capped = _clamp_int(args, "budget", 120, 1, 200)
        if limit_err:
            return ToolResult(ok=False, output="", error=limit_err)
        time_budget, tb_err, tb_capped = _clamp_int(args, "time_budget_ms", 800, 50, 10000)
        if tb_err:
            return ToolResult(ok=False, output="", error=tb_err)
        interactive_only = _flag(args.get("interactive_only", False))
        try:
            mapping, channel, info = await _element_listing(
                ctx, win, region=await _window_frame(win), limit=limit, interactive_only=interactive_only,
                budget=max(limit * 2, 300), time_budget_ms=time_budget)
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        if not mapping:
            hint = ("该窗口读不到屏幕内的元素（元素数 0）：多为自绘界面、页面仍在加载，或窗口被最小化 / 遮挡。\n"
                    "请用 desktop_screenshot 看图，再按截图坐标操作（坐标口径见截图结果）；"
                    "浏览器页面刚打开时稍等 1 秒再试一次。")
            return ToolResult(ok=True, output=hint + route,
                              data={"count": 0, "channel": channel, "route_hint": bool(route)})

        source = "CDP 调试通道" if channel == "cdp" else "UI Automation 无障碍树"
        lines = [f"共 {len(mapping)} 个元素（{source}，屏幕内可见）。点击直接用编号：desktop_click element=\"e1\""
                 "（点元素中心，免坐标换算），也可直接写元素上的文字："]
        lines.extend(desktop_elements.format_list(mapping))
        total = int(info.get("total") or 0)
        truncated = bool(info.get("truncated")) or total > len(mapping)
        # 读取受数量 / 时间两重上限约束，命中任一上限都必须明说——否则模型会以为这就是全部元素
        if truncated:
            lines.append("注意：元素较多，只列出一部分（可交互项优先）；找不到目标时先滚动页面再读，或按截图坐标操作。")
        if info.get("fallback"):
            lines.append("注意：快速读取失败，已回退到逐层遍历，结果可能不完整。")
        caps = [n for n in (_cap_note(limit_capped, "budget", limit),
                            _cap_note(tb_capped, "time_budget_ms", time_budget)) if n]
        if caps:
            lines.extend(caps)
        # plan-20261018-operator-boost：控件树只覆盖窗口一小条（自绘 / 内嵌网页）时直说，避免误判内容区为空
        if channel == "uia" and not info.get("chromium") and _uia_sparse(
                list(mapping.values()), await _window_frame(win)):
            lines.append("注意：控件树只覆盖窗口很窄的一部分，内容区是自绘、读不到控件——这不代表内容区为空。"
                         "请用 desktop_screenshot 看图后按截图坐标操作。")
        _obs("snapshot", channel=channel, count=len(mapping), warm_ms=info.get("warmMs"),
             doc="yes" if info.get("doc") else "no")
        return ToolResult(ok=True, output=_text(lines) + route,
                          data={"count": len(mapping), "channel": channel, "truncated": truncated,
                                "route_hint": bool(route)})


class DesktopScreenshotTool(Tool):
    name = "desktop_screenshot"
    risk_level = "low"
    description = (
        "截取屏幕（给了 title/handle 时只截该窗口，更清晰），图片直接送入模型，并自带「页面元素」编号清单"
        "（网页、原生应用里的按钮 / 输入框 / 链接，来自系统无障碍树）。\n"
        "定位优先级：① 清单里有的目标用编号或元素上的文字——desktop_click element=\"e3\" 或 element=\"登录\"，"
        "免坐标，不受屏幕缩放与截图缩放影响；② 清单里没有的（自绘界面、图片、画布）才按图上位置给 x/y，"
        "口径见结果里的「坐标口径」一行，换算成屏幕坐标由工具完成。\n"
        "点击 / 输入 / 按键默认会在动作后自动等画面稳定并带回新截图（上面用红色圆环标出点击落点），"
        "不必为了看结果单独再截。\n"
        "小目标看不清时用 zoom=\"x0,y0,x1,y1\"（取自最近一次截图的区域）放大查看——只看不改坐标系；"
        "加载或动画中的界面用 wait_stable=true 等画面稳定后再截。\n"
        "点不准时可开叠加层：marks=true 在图上用红框标出元素并写上编号，grid=true 画带刻度数字的参考网格"
        "（开一次持续生效，设为 false 关闭）。\n"
        "需在「设置 → 电脑操控」中启用。"
    )

    def function_schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "handle": {"type": "integer", "description": "目标窗口句柄（来自 desktop_windows）"},
                        "title": {"type": "string", "description": "目标窗口标题（包含匹配）；给了就只截该窗口"},
                        "zoom": {
                            "type": "string",
                            "description": '放大查看的区域 "x0,y0,x1,y1"（左上角与右下角，取自最近一次截图、口径同点击）；只看不改坐标系',
                        },
                        "wait_stable": {
                            "type": "boolean",
                            "description": "截图前先等画面稳定（默认 false），加载或动画中的界面建议开启",
                        },
                        "elements": {
                            "type": "boolean",
                            "description": "是否附带页面元素编号清单，默认 true；纯看图、不需要元素时可设 false 省上下文",
                        },
                        "marks": {
                            "type": "boolean",
                            "description": "在图上用红框标出可交互元素并写上编号（开启后持续生效，false 关闭）",
                        },
                        "grid": {
                            "type": "boolean",
                            "description": "在图上画带刻度数字的参考网格，可对着数字读位置（开启后持续生效，false 关闭）",
                        },
                    },
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        zoom = args.get("zoom")
        handle = int(args.get("handle") or 0)
        title = str(args.get("title") or "").strip()
        win = await _bridge._resolve_window(ctx, handle, title) if (handle or title) else await _bridge._foreground_window(ctx)
        # plan-537-2251 M8：点名了窗口却找不到时直接报错，不静默改截整屏
        if (handle or title) and win is None:
            return ToolResult(ok=False, output="", error=_window_missing_error(handle, title))
        if zoom not in (None, "", []):
            # plan-537-2251 L4：同时给了 zoom 与 handle/title 时按窗口范围裁剪，而不是直接忽略窗口
            return await self._zoom(zoom, ctx, win=win if (handle or title) else None)

        if "marks" in args or "grid" in args:
            desktop_shots.set_overlay(
                ctx,
                marks=_flag(args["marks"]) if "marks" in args else None,
                grid=_flag(args["grid"]) if "grid" in args else None,
            )

        if _flag(args.get("wait_stable", False)):
            region, _src = await _capture_region(win, prefer_window=bool(handle or title))
            await _standalone_settle(region, timeout_ms=3000)

        try:
            data, text, _frame = await _take_shot(
                ctx, handle=handle, title=title, win=win,
                elements=_flag(args["elements"]) if "elements" in args else None)
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        if _inline(data, str(data.get("path") or "")):
            text += "\n图片已随本次结果送入模型。"
        else:
            text += "\n（图片内联失败，可用 view_image 查看上面的文件。）"
        # plan-20261018-operator-boost：截图对象（前台窗口或指定窗口）已沉淀的路线随结果附上
        route = await _desktop_hint(ctx, win, title)
        if route:
            text += route
            data["route_hint"] = True
        return ToolResult(ok=True, output=text, data=data)

    async def _zoom(self, raw: Any, ctx: ToolContext, *, win: dict | None = None) -> ToolResult:
        """放大查看（只读）：区域取自当前坐标系，放大图不成为新的坐标参照——与 Claude computer use 的 zoom 一致。"""
        frame = desktop_shots.get_frame(ctx)
        if frame is None:
            return ToolResult(ok=False, output="", error="放大查看需要先 desktop_screenshot：区域取自最近一次截图。")
        try:
            x, y, w, h = desktop_coords.parse_region(frame.meta, raw, frame.mode)
        except desktop_coords.CoordError as exc:
            return ToolResult(ok=False, output="", error=str(exc))
        # 太小的区域外扩到至少 96 物理像素，保留一点上下文便于辨认
        if w < 96:
            x, w = x - (96 - w) // 2, 96
        if h < 96:
            y, h = y - (96 - h) // 2, 96
        # plan-537-2251 L4：先与目标窗口求交（给了窗口时），再夹到虚拟桌面。
        # 此前 zoom 与 handle/title 同时给出时窗口被直接忽略，放大图可能越过窗口、看到别的程序。
        note = ""
        if win is not None and not win.get("min"):
            wf = await _window_frame(win)
            if wf and wf[2] > 0 and wf[3] > 0:
                left, top = max(x, wf[0]), max(y, wf[1])
                right, bottom = min(x + w, wf[0] + wf[2]), min(y + h, wf[1] + wf[3])
                if right - left >= 16 and bottom - top >= 16:
                    if (left, top, right - left, bottom - top) != (x, y, w, h):
                        x, y, w, h = left, top, right - left, bottom - top
                        note = f"（已按窗口「{win.get('title') or ''}」范围裁剪）"
        vs = await _virtual_screen()
        if vs is not None:
            left, top = max(x, vs[0]), max(y, vs[1])
            right, bottom = min(x + w, vs[0] + vs[2]), min(y + h, vs[1] + vs[3])
            if right - left >= 1 and bottom - top >= 1:
                if (left, top, right - left, bottom - top) != (x, y, w, h):
                    x, y, w, h = left, top, right - left, bottom - top
                    if not note:
                        note = "（已按屏幕可见范围裁剪）"
        params = {
            "x": x, "y": y, "w": w, "h": h,
            "maxDim": desktop_coords.model_safe_max_dim(w, h, 1024),
            "fit": True,
            "format": "jpg",
            "quality": _quality(),
            "path": _default_shot_path(ctx, "jpg"),
        }
        try:
            data = await _bridge._call("shot", params)
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)
        meta = _shot_meta(data)
        lines = [
            f"放大查看：屏幕区域 ({x},{y}) {w}×{h}{note}，放大图 {meta['width']}×{meta['height']}。",
            f"只用于看清细节：之后的坐标仍按截图 shot_id={frame.shot_id} 取值，口径不变。",
            f"已保存：{meta['path']}",
        ]
        _obs("zoom", region=f"{x},{y},{w},{h}")
        if _inline(data, meta["path"]):
            lines.append("图片已随本次结果送入模型。")
        return ToolResult(ok=True, output=_text(lines), data={**data, "zoom": True})
