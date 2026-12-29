"""单步桌面工具，审批仍由原策略裁决。"""
from __future__ import annotations

from typing import Any

from app.core import desktop_elements, desktop_shots
from app.core.config import settings
from app.orchestration.tools import desktop as _bridge
from app.orchestration.tools.base import Tool, ToolContext, ToolResult
from app.orchestration.tools.desktop import (
    _cap_note,
    _check_plain_ops,
    _clamp_int,
    _fail,
    _flag,
    _not_foreground_hint,
    _obs,
    _window_missing_error,
)
from app.orchestration.tools.desktop_frames import (
    _Point,
    _after_action,
    _outside_window_error,
    _resolve_point,
    _settle_args,
    _settle_region,
)


# ════════════════════════════════════════════════════════════════
# 执行类（写操作，需审批）
# ════════════════════════════════════════════════════════════════

_TARGET_PROPS: dict[str, dict] = {
    "title": {"type": "string", "description": "目标窗口标题（包含匹配），用于安全校验：点位必须落在该窗口内"},
    "handle": {"type": "integer", "description": "目标窗口句柄"},
    "focus_first": {"type": "boolean", "description": "执行前先激活目标窗口（需给出 title 或 handle），默认 false"},
}
_THEN_SHOT_PROP = {
    "type": "boolean",
    "description": "动作后等画面稳定并附带新截图（默认 true，新截图即新的坐标参照）；确定不需要看结果时设 false",
}
_XY_DESC = "仅在没有可用元素时使用；取自最近一次截图，按截图结果「坐标口径」一行给值（默认图上像素）"


def _click_feedback(pt: _Point, data: dict[str, Any], near_items: dict[str, dict]) -> list[str]:
    """点击后的反馈：点到的元素是什么、是否与目标一致、光标落点偏差、附近的可交互元素。

    这是「点偏当场可见」的文字部分（图上的红色圆环是图形部分）。实录里模型点了 20 多次标题文字，
    因为结果只有「已点击」，它从未被告知点到的是一段不可点击的文字。
    """
    lines: list[str] = []
    hit = data.get("hit") if isinstance(data.get("hit"), dict) else None
    kind, text = desktop_elements.hit_summary(hit)
    if pt.item is not None:
        # 按编号 / 文字点：点击点理应落在目标元素上，不一致说明有东西盖在上面
        if kind != "none" and desktop_elements.hit_conflicts(hit, pt.item):
            lines.append(f"注意：点击点下实际是{text}，不是 {pt.ref}「{pt.label}」——目标可能被弹层 / 浮窗遮住或已移动，"
                         "请看新截图确认。")
    elif kind == "interactive":
        lines.append(f"点击处元素：{text}。")
    elif kind in ("text", "blank"):
        lines.append(f"点击处元素：{text}。")
        near = desktop_elements.nearest(near_items, pt.x, pt.y) if near_items else []
        if near:
            names = "、".join(
                f"{desktop_elements.type_label(it)}「{desktop_elements.label_of(it)}」（{d}）" for _r, it, d in near)
            lines.append(f"点击点附近的可交互元素：{names}。要点它们请直接用元素文字，如 "
                         f"element=\"{desktop_elements.label_of(near[0][1])}\"，不必再估坐标。")
    err = int(data.get("landErr") or 0)
    if err > 1:
        lines.append(f"注意：光标没有精确落在目标点（偏差约 {err} 像素，已尽量校正）；小目标请核对图上的落点标记。")
    return lines


class DesktopClickTool(Tool):
    name = "desktop_click"
    risk_level = "high"
    description = (
        "点击鼠标。目标二选一，**优先 element**：\n"
        "- element：截图结果「页面元素」清单里的编号（如 e5）或元素上的可见文字（如 登录），直接点元素中心——"
        "位置来自系统无障碍树的精确矩形，免坐标、不受屏幕缩放与截图缩放影响；\n"
        "- x/y：清单里没有的目标（自绘界面、图片、画布）才用，取自最近一次截图，按结果里「坐标口径」一行给值，"
        "换算成屏幕坐标由工具完成，不要自己换算。\n"
        "可一步完成「点击 → 清空 → 输入 → 回车」：如 desktop_click element=\"用户名\" clear_first=true text=\"…\" keys=ENTER。\n"
        "结果会告诉你「点击处元素是什么」，动作后的新截图上用红色圆环标出实际落点；"
        "点到的不是目标、或结果说「画面没有可见变化」，说明没点中或点了无效——对照落点修正，不要原样重复。"
        "流程已知的多步操作用 desktop_batch 一次完成。\n"
        "安全：默认要求目标窗口在前台；不在前台时给出 title/handle 并设 focus_first=true。"
        "给了 title/handle 时，落在该窗口外的点击会被拒绝（多为坐标给错）。\n"
        "需审批，且需在「设置 → 电脑操控」中启用。"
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
                        "element": {
                            "type": "string",
                            "description": "元素编号（如 e5，取自最近一次截图 / desktop_snapshot 的清单）或元素上的可见文字（如 登录）；"
                                           "优先使用，免坐标",
                        },
                        "x": {"type": "number", "description": "横坐标：" + _XY_DESC},
                        "y": {"type": "number", "description": "纵坐标：" + _XY_DESC},
                        "button": {"type": "string", "description": "left / right / middle，默认 left"},
                        "count": {"type": "integer", "description": "点击次数，2 表示双击，默认 1"},
                        **_TARGET_PROPS,
                        "allow_outside": {
                            "type": "boolean",
                            "description": "给了 title/handle 但确需点击窗口外（如任务栏）时设 true，默认 false",
                        },
                        "text": {"type": "string", "description": "点击后紧接着输入的文本（可选）"},
                        "keys": {"type": "string", "description": "输入后紧接着按下的键，如 ENTER（可选）"},
                        "clear_first": {"type": "boolean", "description": "输入前先全选清空，默认 false"},
                        "then_shot": _THEN_SHOT_PROP,
                    },
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        handle = int(args.get("handle") or 0)
        title = str(args.get("title") or "")
        pt = await _resolve_point(ctx, args)
        if pt.error:
            return ToolResult(ok=False, output="", error=pt.error)
        # 按元素点击但没点名窗口：元素的位置属于它所在的窗口，用它做前台 / 范围校验——
        # 否则用户中途切到别的窗口后，同一个屏幕位置会点在别的应用上
        if pt.handle and not (handle or title):
            handle = pt.handle

        win = await _bridge._resolve_window(ctx, handle, title) if (handle or title) else None
        # plan-537-2251 M8：点名了窗口却找不到时直接报错，不跳过范围校验把点击送到别的程序
        if (handle or title) and win is None:
            return ToolResult(ok=False, output="", error=_window_missing_error(handle, title))
        outside = await _outside_window_error(win, pt, args, "点击")
        if outside:
            return ToolResult(ok=False, output="", error=outside,
                              data={"action": "refuse", "at": [pt.x, pt.y], "coord_source": pt.source})

        count, count_err, count_capped = _clamp_int(args, "count", 1, 1, 3)
        if count_err:
            return ToolResult(ok=False, output="", error=count_err)
        params: dict[str, Any] = {
            "x": pt.x,
            "y": pt.y,
            "title": title,
            "handle": handle,
            "button": str(args.get("button") or "left"),
            "count": count,
            "focusFirst": _flag(args.get("focus_first", False)),
            "requireForeground": bool(getattr(settings, "desktop_require_foreground", True)),
            "text": str(args.get("text") or ""),
            "keys": str(args.get("keys") or ""),
            "clearFirst": _flag(args.get("clear_first", False)),
            **(await _settle_args(ctx, win)),
        }
        # 点击点「附近有什么」要用点击时刻的界面：取点击前的元素表（写动作之后它会被标为过期）
        table_before = desktop_shots.get_table(ctx)
        near_items = dict(table_before.items) if (table_before is not None and not table_before.stale) else {}
        try:
            data = await _bridge._call("click", params)
        except Exception as exc:  # noqa: BLE001
            return ToolResult(ok=False, output="", error=await _not_foreground_hint(ctx, exc, handle, title))

        # 动作改变了界面：元素编号需要重新定位；记下点击位置供随后的输入观察局部变化
        desktop_shots.mark_stale(ctx)
        desktop_shots.note_point(ctx, pt.x, pt.y)

        verb = {1: "点击", 2: "双击"}.get(count, "连击")
        if str(args.get("button") or "left") == "right":
            verb = "右键点击"
        parts = [f"已{verb}（{pt.source}）"]
        if data.get("target"):
            parts.append(f"窗口「{data['target']}」")
        if data.get("typed"):
            parts.append(f"输入了 {data['typed']} 个字符")
        if args.get("keys") and not data.get("keysError"):
            parts.append(f"按下了 {args.get('keys')}")
        if data.get("keysError"):
            parts.append(f"按键失败：{data['keysError']}")
        output = "，".join(parts) + "。"
        if pt.note:
            output += f"（{pt.note}）"
        # plan-537-2251 S1：clicked=false 表示 SendInput 被系统拒绝（目标提权 / 锁屏 / 输入策略不允许）。
        # 这里仍返回 ok=True：ok=False 时 executor 只把 error 给模型、output 会被丢弃（base.py:105-110），
        # 而落点反馈与动作后截图正是模型修正下一步的依据——让模型看到现场比语义纯洁更重要。
        if data.get("clicked") is False:
            output = ("点击未生效：系统拒绝了输入（目标窗口可能提权、锁屏，或被输入策略不允许）。\n" + output)
            data["failed"] = True
        if count_capped:
            output += "\n" + _cap_note(True, "count", count)
        feedback = _click_feedback(pt, data, near_items)
        if feedback:
            output += "\n" + "\n".join(feedback)

        settle = data.get("settle") if isinstance(data.get("settle"), dict) else None
        output = await _after_action(ctx, args, handle=handle, title=title, output=output, data=data,
                                     settle=settle, judge_change=True, clicks=[(pt.x, pt.y, "")])
        _obs("click", source=("element" if args.get("element") else "xy"),
             changed=(settle or {}).get("changed"), settle_ms=(settle or {}).get("elapsedMs"),
             hit=desktop_elements.hit_summary(data.get("hit"))[0], land_err=data.get("landErr"))
        data.update({"coord_source": pt.source, "at": [pt.x, pt.y]})
        return ToolResult(ok=True, output=output, data=data)


class DesktopTypeTool(Tool):
    name = "desktop_type"
    risk_level = "high"
    description = (
        "向目标窗口当前焦点输入文本（支持中文，走 Unicode 输入而非剪贴板）。\n"
        "提交类输入设 keys=\"ENTER\"，一步完成「输入 + 回车」；需要先点输入框时直接用 desktop_click 带 text。\n"
        "默认在输入后等画面稳定并带回新截图。\n"
        "安全：默认要求目标窗口处于前台；不在前台时给出 title/handle 并设 focus_first=true。\n"
        "需审批，且需在「设置 → 电脑操控」中启用。"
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
                        "text": {"type": "string", "description": "要输入的文本"},
                        **_TARGET_PROPS,
                        "clear_first": {"type": "boolean", "description": "输入前先全选清空，默认 false"},
                        "keys": {"type": "string", "description": "输入后紧接着按下的键，如 ENTER"},
                        "then_shot": _THEN_SHOT_PROP,
                    },
                    "required": ["text"],
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        text = str(args.get("text") or "")
        if not text:
            return ToolResult(ok=False, output="", error="text 不能为空。")
        handle = int(args.get("handle") or 0)
        title = str(args.get("title") or "")
        win = await _bridge._resolve_window(ctx, handle, title) if (handle or title) else None
        # plan-537-2251 M8：点名了窗口却找不到时直接报错，不静默降级
        if (handle or title) and win is None:
            return ToolResult(ok=False, output="", error=_window_missing_error(handle, title))
        params: dict[str, Any] = {
            "text": text,
            "title": title,
            "handle": handle,
            "focusFirst": _flag(args.get("focus_first", False)),
            "clearFirst": _flag(args.get("clear_first", False)),
            "keys": str(args.get("keys") or ""),
            "requireForeground": bool(getattr(settings, "desktop_require_foreground", True)),
            **(await _settle_args(ctx, win)),
        }
        last = desktop_shots.last_point(ctx)
        if last is not None:
            params.update({"lx": last[0], "ly": last[1]})
        try:
            data = await _bridge._call("type", params)
        except Exception as exc:  # noqa: BLE001
            return ToolResult(ok=False, output="", error=await _not_foreground_hint(ctx, exc, handle, title))

        desktop_shots.mark_stale(ctx)
        focused = "（已先激活目标窗口）" if data.get("focusedNow") else ""
        output = f"已向「{data.get('target') or '当前窗口'}」输入 {data.get('typed', 0)} 个字符{focused}。"
        keys = str(args.get("keys") or "")
        if keys and not data.get("keysError"):
            output += f"随后按下了 {keys}。"
        if data.get("keysError"):
            output += f"按键失败：{data['keysError']}。"
        settle = data.get("settle") if isinstance(data.get("settle"), dict) else None
        output = await _after_action(ctx, args, handle=handle, title=title, output=output, data=data,
                                     settle=settle, judge_change=False)
        return ToolResult(ok=True, output=output, data=data)


class DesktopKeysTool(Tool):
    name = "desktop_keys"
    risk_level = "high"
    description = (
        "发送按键或组合键，如 ENTER / TAB / ESC / ctrl+c / alt+F4 / ctrl+shift+s（修饰键全程按住）。\n"
        "空格分隔可连发多个按键（\"TAB TAB TAB\"、\"DOWN DOWN ENTER\"），repeat 把整串重复若干次。\n"
        "默认在按键后等画面稳定并带回新截图。\n"
        "安全：默认要求目标窗口处于前台；不在前台时给出 title/handle 并设 focus_first=true。\n"
        "需审批，且需在「设置 → 电脑操控」中启用。"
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
                        "keys": {"type": "string", "description": "按键或组合键，如 ENTER 或 ctrl+s；空格分隔可连发，如 TAB TAB"},
                        "repeat": {"type": "integer", "description": "把按键串重复的次数，默认 1，最多 50"},
                        **_TARGET_PROPS,
                        "then_shot": _THEN_SHOT_PROP,
                    },
                    "required": ["keys"],
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        keys = str(args.get("keys") or "").strip()
        if not keys:
            return ToolResult(ok=False, output="", error="keys 不能为空。")
        handle = int(args.get("handle") or 0)
        title = str(args.get("title") or "")
        win = await _bridge._resolve_window(ctx, handle, title) if (handle or title) else None
        # plan-537-2251 M8：点名了窗口却找不到时直接报错，不静默降级
        if (handle or title) and win is None:
            return ToolResult(ok=False, output="", error=_window_missing_error(handle, title))
        # plan-537-2251 M14：repeat 夹到 1..20（连按次数过大既慢又容易误操作）
        repeat, repeat_err, repeat_capped = _clamp_int(args, "repeat", 1, 1, 50)
        if repeat_err:
            return ToolResult(ok=False, output="", error=repeat_err)
        params: dict[str, Any] = {
            "keys": keys,
            "repeat": repeat,
            "title": title,
            "handle": handle,
            "focusFirst": _flag(args.get("focus_first", False)),
            "requireForeground": bool(getattr(settings, "desktop_require_foreground", True)),
            **(await _settle_args(ctx, win)),
        }
        last = desktop_shots.last_point(ctx)
        if last is not None:
            params.update({"lx": last[0], "ly": last[1]})
        try:
            data = await _bridge._call("keys", params)
        except Exception as exc:  # noqa: BLE001
            return ToolResult(ok=False, output="", error=await _not_foreground_hint(ctx, exc, handle, title))

        desktop_shots.mark_stale(ctx)
        times = f"（共按下 {data.get('pressed')} 次）" if int(data.get("pressed") or 1) > 1 else ""
        output = f"已发送按键 {keys}{times} 到「{data.get('target') or '当前窗口'}」。"
        if repeat_capped:
            output += "\n" + _cap_note(True, "repeat", repeat)
        settle = data.get("settle") if isinstance(data.get("settle"), dict) else None
        output = await _after_action(ctx, args, handle=handle, title=title, output=output, data=data,
                                     settle=settle, judge_change=False)
        return ToolResult(ok=True, output=output, data=data)


class DesktopScrollTool(Tool):
    name = "desktop_scroll"
    risk_level = "high"
    description = (
        "在指定位置滚动鼠标滚轮。x/y 取自最近一次截图（口径同点击），不填则在当前画面中央滚动。\n"
        "clicks 为滚动格数：正数向上、负数向下，默认 -3（向下 3 格）。默认在滚动后等画面稳定并带回新截图。\n"
        "需审批，且需在「设置 → 电脑操控」中启用。"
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
                        "x": {"type": "number", "description": "横坐标（可选）：" + _XY_DESC},
                        "y": {"type": "number", "description": "纵坐标（可选）：" + _XY_DESC},
                        "clicks": {"type": "integer", "description": "滚动格数，正数向上、负数向下，默认 -3"},
                        "horizontal": {"type": "boolean", "description": "是否横向滚动，默认 false"},
                        "title": _TARGET_PROPS["title"],
                        "handle": _TARGET_PROPS["handle"],
                        "then_shot": _THEN_SHOT_PROP,
                    },
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        handle = int(args.get("handle") or 0)
        title = str(args.get("title") or "")
        win = await _bridge._resolve_window(ctx, handle, title) if (handle or title) else None
        # plan-537-2251 M8：点名了窗口却找不到时直接报错，不静默降级
        if (handle or title) and win is None:
            return ToolResult(ok=False, output="", error=_window_missing_error(handle, title))
        # plan-537-2251 M14：clicks 夹到 -50..50，非法值给可读错误而不是抛 ValueError
        clicks, clicks_err, clicks_capped = _clamp_int(args, "clicks", -3, -50, 50)
        if clicks_err:
            return ToolResult(ok=False, output="", error=clicks_err)
        params: dict[str, Any] = {
            "clicks": clicks,
            "horizontal": _flag(args.get("horizontal", False)),
            # plan-537-2251 L3：点名窗口时让内核做与点击相同的前台 / 范围校验
            "title": title,
            "handle": handle,
            "requireForeground": bool(getattr(settings, "desktop_require_foreground", True)),
            **(await _settle_args(ctx, win)),
        }
        where = "当前画面中央"
        if args.get("x") is not None and args.get("y") is not None:
            pt = await _resolve_point(ctx, args)
            if pt.error:
                return ToolResult(ok=False, output="", error=pt.error)
            outside = await _outside_window_error(win, pt, args, "滚动")
            if outside:
                return ToolResult(ok=False, output="", error=outside)
            params.update({"x": pt.x, "y": pt.y})
            where = pt.source
        else:
            region = await _settle_region(ctx, win)
            if region:
                params.update({"x": region[0] + region[2] // 2, "y": region[1] + region[3] // 2})
        try:
            data = await _bridge._call("scroll", params)
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        desktop_shots.mark_stale(ctx)
        output = f"已滚动 {params['clicks']} 格（{where}）。"
        # plan-537-2251 S1：scrolled=false 说明系统拒绝了滚轮输入；保留 ok=True 以保住截图与现场说明
        # （ok=False 时 output 会被 executor 丢掉，见 base.py:105-110）。
        if data.get("scrolled") is False:
            output = ("滚动未生效：系统拒绝了输入（目标窗口可能提权、锁屏，或被输入策略不允许）。\n" + output)
            data["failed"] = True
        if clicks_capped:
            output += "\n" + _cap_note(True, "clicks", clicks)
        settle = data.get("settle") if isinstance(data.get("settle"), dict) else None
        output = await _after_action(ctx, args, handle=handle, title=title, output=output, data=data,
                                     settle=settle, judge_change=True)
        return ToolResult(ok=True, output=output, data=data)
