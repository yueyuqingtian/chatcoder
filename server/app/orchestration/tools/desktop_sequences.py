"""原桌面工具组合与注册次序。"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from app.core import desktop_elements, desktop_shots
from app.core.config import settings
from app.orchestration.tools import desktop as _bridge
from app.orchestration.tools.base import Tool, ToolContext, ToolResult
from app.orchestration.tools.desktop import (
    _check_plain_ops,
    _clamp_int,
    _desktop_hint,
    _fail,
    _first_step_of,
    _flag,
    _not_foreground_hint,
    _obs,
    _text,
    _window_missing_error,
)
from app.orchestration.tools.desktop_frames import (
    _after_action,
    _outside_window_error,
    _resolve_point,
    _settle_region,
    _standalone_settle,
)
from app.orchestration.tools.desktop_input import (
    DesktopClickTool,
    DesktopKeysTool,
    DesktopScrollTool,
    DesktopTypeTool,
    _TARGET_PROPS,
)
from app.orchestration.tools.desktop_views import (
    DesktopScreenshotTool,
    DesktopSnapshotTool,
    DesktopWindowsTool,
)


# 批量动作支持的动作名与常见别名（模型常沿用 computer use 的叫法）
_BATCH_ALIASES = {
    "click": "click", "left_click": "click", "tap": "click",
    "double_click": "double_click", "dblclick": "double_click",
    "right_click": "right_click", "context_click": "right_click",
    "move": "move", "hover": "move", "mouse_move": "move",
    "drag": "drag", "left_click_drag": "drag",
    "scroll": "scroll",
    "type": "type", "input": "type", "text": "type",
    "key": "key", "keys": "key", "press": "key", "hotkey": "key",
    "wait": "wait", "sleep": "wait",
}
_BATCH_ACTIONS = ["click", "double_click", "right_click", "move", "drag", "scroll", "type", "key", "wait"]
_BATCH_MAX_STEPS = 30

# 内核回报 <key>=false 时的统一原因文案（plan-537-2251 S1 / L2）：系统拒绝了输入，
# 四种动作的成因相同，集中一份避免各处措辞漂移
_ACTION_REJECTED = {
    "click": "点击未生效：系统拒绝了输入（目标窗口可能提权、锁屏，或被输入策略不允许）",
    "scroll": "滚动未生效：系统拒绝了输入（目标窗口可能提权、锁屏，或被输入策略不允许）",
    "drag": "拖动未生效：系统拒绝了输入（目标窗口可能提权、锁屏，或被输入策略不允许）",
    "move": "移动未生效：系统拒绝了输入（目标窗口可能提权、锁屏，或被输入策略不允许）",
}
_ACTION_OK_FIELD = {"click": "clicked", "scroll": "scrolled", "drag": "dragged", "move": "moved"}


class DesktopBatchTool(Tool):
    name = "desktop_batch"
    risk_level = "high"
    description = (
        "一次按顺序执行多步电脑操作，结尾等画面稳定后截图（成为新的坐标参照，点击落点用红色圆环标出）。"
        "流程已知时优先用它：真正的延迟在模型往返，合并成一次调用能省掉中间每一轮。\n"
        "每步 {\"action\": 动作, …参数}：click / double_click / right_click / move（悬停）**优先用 element**"
        "（清单编号或元素文字），没有元素时才用 x,y；drag 用 x,y → to_x,to_y；"
        "scroll 用 clicks（正数向上、负数向下，x,y 可省略）；"
        "type 用 text（可带 clear_first）；key 用 keys（如 TAB、ENTER、ctrl+a，可带 repeat）；wait 用 ms（最多 5000）。\n"
        "所有元素与坐标都取自调用前最近一次截图（口径同 desktop_click）；任一步失败立即停止，结果说明执行到第几步。\n"
        "例（登录）：[{\"action\":\"click\",\"element\":\"用户名\"},{\"action\":\"type\",\"text\":\"admin\"},"
        "{\"action\":\"click\",\"element\":\"密码\"},{\"action\":\"type\",\"text\":\"…\"},{\"action\":\"key\",\"keys\":\"ENTER\"}]。\n"
        "看不到的目标（如点开菜单后才出现的选项）不要猜：先执行到能看见为止，再根据新截图继续。\n"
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
                        "actions": {
                            "type": "array",
                            "description": "按顺序执行的动作列表（最多 30 步）",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "action": {"type": "string", "enum": _BATCH_ACTIONS},
                                    "x": {"type": "number"},
                                    "y": {"type": "number"},
                                    "element": {"type": "string", "description": "元素编号（如 e5）或元素上的可见文字（如 登录）"},
                                    "to_x": {"type": "number"},
                                    "to_y": {"type": "number"},
                                    "clicks": {"type": "integer"},
                                    "horizontal": {"type": "boolean"},
                                    "text": {"type": "string"},
                                    "clear_first": {"type": "boolean"},
                                    "keys": {"type": "string"},
                                    "repeat": {"type": "integer", "description": "key 步：把按键串重复的次数"},
                                    "ms": {"type": "integer"},
                                },
                                "required": ["action"],
                            },
                        },
                        **_TARGET_PROPS,
                        "allow_outside": {
                            "type": "boolean",
                            "description": "给了 title/handle 但确需操作窗口外时设 true，默认 false",
                        },
                        "screenshot": {
                            "type": "boolean",
                            "description": "全部完成后等画面稳定并附带截图（默认 true）",
                        },
                    },
                    "required": ["actions"],
                },
            },
        }

    async def _plan(self, ctx: ToolContext, actions: list, win: dict | None,
                    args: dict[str, Any]) -> tuple[list[tuple[str, dict, str]], str]:
        """执行前把每一步解析成内核请求：任何一步解析失败就整批不执行（不留半截操作）。"""
        plan: list[tuple[str, dict, str]] = []
        # 批量里有可用的最新清单时，所有 element 都按这份清单解析、不中途刷新：
        # 刷新会让编号整体换一遍，同一批里靠前的 e5 与靠后的 e5 就不是同一个元素了
        tbl = desktop_shots.get_table(ctx)
        allow_refresh = tbl is None or tbl.stale
        for i, raw in enumerate(actions, start=1):
            if not isinstance(raw, dict):
                return [], f"第 {i} 步格式不对：每步应是 {{\"action\": …}} 对象"
            kind = _BATCH_ALIASES.get(str(raw.get("action") or "").strip().lower())
            if kind is None:
                return [], f"第 {i} 步动作「{raw.get('action')}」不支持，可用：{' / '.join(_BATCH_ACTIONS)}"
            if kind in ("click", "double_click", "right_click", "move", "drag"):
                pt = await _resolve_point(ctx, raw, allow_refresh=allow_refresh)
                if pt.error:
                    return [], f"第 {i} 步：{pt.error}"
                outside = await _outside_window_error(win, pt, args, "操作")
                if outside:
                    return [], f"第 {i} 步：{outside}"
                if kind == "move":
                    plan.append(("move", {"x": pt.x, "y": pt.y}, f"悬停（{pt.source}）"))
                elif kind == "drag":
                    end = await _resolve_point(ctx, raw, x_key="to_x", y_key="to_y", element_key="to_element",
                                               allow_refresh=allow_refresh)
                    if end.error:
                        return [], f"第 {i} 步（拖动终点）：{end.error}"
                    plan.append(("drag", {"x1": pt.x, "y1": pt.y, "x2": end.x, "y2": end.y, "duration": 300},
                                 f"拖动 ({pt.x},{pt.y})→({end.x},{end.y})"))
                else:
                    count = 2 if kind == "double_click" else 1
                    button = "right" if kind == "right_click" else "left"
                    verb = {"click": "点击", "double_click": "双击", "right_click": "右键点击"}[kind]
                    # _coord：这一步是按坐标点的（按元素点的位置本来就精确，不需要落点反馈）；
                    # 下划线开头的键只在本工具内使用，发给内核前剔除
                    plan.append(("click", {"x": pt.x, "y": pt.y, "button": button, "count": count,
                                           "_coord": pt.item is None},
                                 f"{verb}（{pt.source}）"))
            elif kind == "scroll":
                # plan-537-2251 M14/M15：clicks 夹取、horizontal 布尔归一
                clicks, clicks_err, _clicks_capped = _clamp_int(raw, "clicks", -3, -50, 50)
                if clicks_err:
                    return [], f"第 {i} 步：{clicks_err}"
                payload: dict[str, Any] = {
                    "clicks": clicks,
                    "horizontal": _flag(raw.get("horizontal", False)),
                }
                if raw.get("x") is not None and raw.get("y") is not None:
                    pt = await _resolve_point(ctx, raw, allow_refresh=allow_refresh)
                    if pt.error:
                        return [], f"第 {i} 步：{pt.error}"
                    payload.update({"x": pt.x, "y": pt.y})
                plan.append(("scroll", payload, f"滚动 {payload['clicks']} 格"))
            elif kind == "type":
                text = str(raw.get("text") or "")
                if not text:
                    return [], f"第 {i} 步：type 需要 text"
                plan.append(("type", {"text": text, "clearFirst": _flag(raw.get("clear_first", False))},
                             f"输入 {len(text)} 个字符"))
            elif kind == "key":
                keys = str(raw.get("keys") or raw.get("key") or raw.get("text") or "").strip()
                if not keys:
                    return [], f"第 {i} 步：key 需要 keys"
                rep, rep_err, _rep_capped = _clamp_int(raw, "repeat", 1, 1, 50)
                if rep_err:
                    return [], f"第 {i} 步：{rep_err}"
                plan.append(("keys", {"keys": keys, "repeat": rep}, f"按键 {keys}" + (f" ×{rep}" if rep > 1 else "")))
            else:
                # plan-537-2251 M14：wait 的时长优先取 ms，其次 duration_ms，夹到 0..5000
                if raw.get("ms") is None:
                    ms, ms_err, _ms_capped = _clamp_int(raw, "duration_ms", 500, 0, 5000)
                else:
                    ms, ms_err, _ms_capped = _clamp_int(raw, "ms", 500, 0, 5000)
                if ms_err:
                    return [], f"第 {i} 步：wait 的 ms 必须是数字"
                plan.append(("wait", {"ms": ms}, f"等待 {ms} ms"))
        return plan, ""

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        actions = args.get("actions")
        if not isinstance(actions, list) or not actions:
            return ToolResult(ok=False, output="", error="actions 需要是非空的动作列表。")
        # plan-537-2251 M14：步数超限不再整批拒绝，截断到上限执行并在结果里明确说明
        steps_capped = len(actions) > _BATCH_MAX_STEPS
        if steps_capped:
            actions = list(actions[:_BATCH_MAX_STEPS])

        handle = int(args.get("handle") or 0)
        title = str(args.get("title") or "")
        if not (handle or title) and any(isinstance(a, dict) and a.get("element") for a in actions):
            # 批量里按元素点击但没点名窗口：用元素清单所属窗口做前台 / 范围校验（理由同 desktop_click）
            tbl = desktop_shots.get_table(ctx)
            if tbl is not None and tbl.handle:
                handle = int(tbl.handle)
        win = await _bridge._resolve_window(ctx, handle, title) if (handle or title) else None
        # plan-537-2251 M8：点名了窗口却找不到时直接报错，不静默降级
        if (handle or title) and win is None:
            return ToolResult(ok=False, output="", error=_window_missing_error(handle, title))
        plan, plan_err = await self._plan(ctx, actions, win, args)
        if plan_err:
            return ToolResult(ok=False, output="", error=plan_err + "（未执行任何步骤）")

        require_fg = bool(getattr(settings, "desktop_require_foreground", True))
        if _flag(args.get("focus_first", False)) and (handle or title):
            # 先激活一次：批量里的滚动 / 悬停 / 拖动同样走内置的前台校验（plan-537-2251 L3），
            # 不先激活就会在第一步被拒；统一激活一次比每步都激活省往返
            try:
                await _bridge._call("focus", {"title": title, "handle": handle, "proc": ""})
            except Exception as exc:  # noqa: BLE001
                return ToolResult(ok=False, output="", error=f"激活目标窗口失败：{exc}（未执行任何步骤）")
        done: list[str] = []
        failure = ""
        soft_failures: list[str] = []
        last_click: tuple[int, int] | None = None
        click_marks: list[tuple[int, int, str]] = []
        hit_notes: list[str] = []
        for i, (op, payload, desc) in enumerate(plan, start=1):
            guarded = {"title": title, "handle": handle, "requireForeground": require_fg}
            wire = {k: v for k, v in payload.items() if not k.startswith("_")}
            res: dict[str, Any] = {}
            try:
                if op == "wait":
                    await asyncio.sleep(payload["ms"] / 1000.0)
                elif op in ("click", "type", "keys", "scroll", "move", "drag"):
                    res = await _bridge._call(op, {**wire, **guarded})
                else:
                    res = await _bridge._call(op, wire)
            except Exception as exc:  # noqa: BLE001
                failure = f"第 {i} 步（{desc}）失败：{await _not_foreground_hint(ctx, exc, handle, title)}"
                break
            # plan-537-2251 L2：动作本身被系统拒绝（<key>=false）时不算异常，但要计入失败，
            # 并明确告诉模型「后续步骤已继续」——否则「已执行 N 步」会让它以为全部生效
            ok_field = _ACTION_OK_FIELD.get(op)
            if ok_field and res.get(ok_field) is False:
                soft_failures.append(f"第 {i} 步（{desc}）失败：{_ACTION_REJECTED[op]}（后续步骤已继续）")
            if op == "click":
                last_click = (int(payload["x"]), int(payload["y"]))
                click_marks.append((last_click[0], last_click[1], ""))
                # 按坐标点的步骤：点到的若是不可点击的文字 / 空白，汇总到结果里（按元素点的位置本来就精确）
                if payload.get("_coord"):
                    kind, text = desktop_elements.hit_summary(res.get("hit"))
                    if kind in ("text", "blank"):
                        hit_notes.append(f"第 {i} 步点击处是{text}")
            done.append(desc)
            if i < len(plan) and op != "wait":
                await asyncio.sleep(0.08)

        if done:
            desktop_shots.mark_stale(ctx)
        if last_click is not None:
            desktop_shots.note_point(ctx, *last_click)
        if not done:
            return ToolResult(ok=False, output="", error=failure + "（未执行任何步骤）")

        output = f"已执行 {len(done)}/{len(plan)} 步：" + "；".join(done) + "。"
        if hit_notes:
            output += "\n注意：" + "；".join(hit_notes) + "——按坐标点到了不可点击的位置，请对照新截图里的落点标记修正。"
        if failure:
            output += "\n" + failure + "\n后续步骤未执行；请看新截图确认当前状态后再继续。"
        if soft_failures:
            output += "\n" + "\n".join(soft_failures)
        if steps_capped:
            output += f"\n动作数超过一次上限，已按上限处理为前 {_BATCH_MAX_STEPS} 步。"
        settle = await _standalone_settle(await _settle_region(ctx, win), timeout_ms=1500, min_ms=120)
        # plan-537-2251 L2：部分动作失败（异常中断或被系统拒绝）都计入 failed，ok 仍然为 True
        data: dict[str, Any] = {"steps": len(plan), "done": len(done),
                                "failed": bool(failure or soft_failures), "capped_steps": steps_capped}
        shot_args = {"then_shot": _flag(args.get("screenshot", True))}
        output = await _after_action(ctx, shot_args, handle=handle, title=title, output=output, data=data,
                                     settle=settle or None, judge_change=False, clicks=click_marks or None)
        _obs("batch", steps=len(plan), done=len(done), failed=bool(failure or soft_failures),
             soft=len(soft_failures))
        # 部分完成也算成功返回：模型需要看到新截图才能决定下一步（失败原因已写在结果里）
        return ToolResult(ok=True, output=output, data=data)


class DesktopFocusTool(Tool):
    name = "desktop_focus"
    # plan-537-2251 L5：它会 SetForegroundWindow 并把目标压到最前、预热无障碍树，属于改变系统状态，
    # 不是纯读；风险等级与写操作同级，approval_policy 也已把它从只读集合移入写操作集合，
    # 使这个等级真正生效（classify 里集合判断优先于 risk_level）。
    risk_level = "high"
    description = (
        "把指定窗口激活到前台。\n"
        "注意：本操作会改变窗口层级（目标窗口被切到最前、原前台窗口被压到后面），并预热目标窗口的无障碍树；\n"
        "它不只是读取状态。当 desktop_click/desktop_type 提示「目标窗口不在前台」时，先用本工具激活它"
        "（或在动作里设 focus_first=true）。\n"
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
                        "title": {"type": "string", "description": "窗口标题（包含匹配）"},
                        "handle": {"type": "integer", "description": "窗口句柄"},
                        "proc": {"type": "string", "description": "进程名（如 notepad）"},
                    },
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        if not any([args.get("title"), args.get("handle"), args.get("proc")]):
            return ToolResult(ok=False, output="", error="必须提供 title / handle / proc 之一。")

        try:
            data = await _bridge._call("focus", {
                "title": str(args.get("title") or ""),
                "handle": int(args.get("handle") or 0),
                "proc": str(args.get("proc") or ""),
            })
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        if data.get("foreground"):
            hint = await _desktop_hint(ctx, None, str(args.get("proc") or ""), str(args.get("title") or ""),
                                       str(data.get("title") or ""))
            return ToolResult(ok=True, output="窗口已激活到前台。" + hint, data={**data, "route_hint": bool(hint)})
        return ToolResult(
            ok=False, output="",
            error="无法把该窗口激活到前台（可能被系统限制）。",
            data=data,
        )


class DesktopRecipeTool(Tool):
    name = "desktop_recipe"
    risk_level = "low"
    description = (
        "记录或查询「操作路线」——某应用某操作意图的通用原则，用于减少重复推演。\n"
        "action=recall：**必须先于操作**——本轮首次操控某个应用前就要调用一次。若命中已有路线，按其 principle 执行即可，\n"
        "不必重新摸索界面（这是本工具的主要价值：降低模型思考与推理开销）。\n"
        "desktop_focus / desktop_apps start / desktop_snapshot / desktop_screenshot 确定目标应用时也会自动附上已有路线；\n"
        "但如果你跳过它们直接 desktop_click，自动附带不会触发，所以动手前先 recall 是硬要求。\n"
        "网页（内置浏览器）的路线用 browser_recipe。\n"
        "action=save：**在写最终汇报之前**保存，不要等到汇报完再补：把「怎么做才有效、踩了什么坑」记下来。\n"
        "**存的是通用原则，不是坐标回放**——界面会变，原则不会。\n"
        "同一应用同一意图只保留一条：重复保存会累加使用次数并更新原则，不会产生重复条目。\n"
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
                        "action": {"type": "string", "description": "recall（查询）或 save（保存）"},
                        "app_name": {"type": "string", "description": "应用名，建议用进程名（如 QQMusic）"},
                        "intent": {"type": "string", "description": "操作意图，一句话（如「搜索并播放指定歌曲」）"},
                        "principle": {
                            "type": "string",
                            "description": "action=save 时必填：通用原则（跨界面版本仍成立的操作知识）",
                        },
                        "pitfalls": {"type": "string", "description": "action=save 时可选：踩过的坑"},
                        "steps": {
                            "type": "array",
                            "description": "action=save 时可选：本次实际操作序列，供人工核对",
                            "items": {"type": "object"},
                        },
                    },
                    "required": ["action"],
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        if not getattr(settings, "desktop_recipe_enabled", True):
            return ToolResult(ok=False, output="", error="操作路线功能已在「设置 → 电脑操控」中关闭。")

        if ctx.db is None:
            return ToolResult(ok=False, output="", error="当前上下文没有数据库会话，无法读写操作路线。")

        from app.services import desktop_recipe_service as svc

        action = str(args.get("action") or "").lower()
        app_name = str(args.get("app_name") or "")
        intent = str(args.get("intent") or "")

        if action == "recall":
            if not app_name and not intent:
                return ToolResult(ok=False, output="", error="至少提供 app_name 或 intent 之一。")
            hits = await svc.recall_recipe(ctx.db, app_name=app_name, intent=intent, limit=3,
                                           scope=svc.SCOPE_DESKTOP)
            if not hits:
                return ToolResult(
                    ok=True,
                    output=(
                        f"没有找到「{app_name or intent}」的操作路线。\n"
                        "请按常规方式操作；成功后可用 action=save 把经验沉淀下来，"
                        "下次同类操作就能直接复用。"
                    ),
                    data={"count": 0},
                )
            # 命中会累加 usage_count（「常用路线优先」依赖它），同样需要提交落库
            await ctx.db.commit()
            from app.orchestration.route_hints import note_recalled

            note_recalled(ctx.session_id, [h.id for h in hits])
            lines = [f"找到 {len(hits)} 条参考路线，按原则执行即可，不必重新摸索界面："]
            for h in hits:
                used = f"（已成功复用 {h.usage_count} 次）" if (h.usage_count or 0) > 0 else ""
                lines.append(f"\n【{h.app_name} / {h.intent}】{used}")
                lines.append(f"  原则：{h.principle}")
                if h.pitfalls:
                    lines.append(f"  注意：{h.pitfalls}")
                # L4.1：能给出第一步就直接给出，省掉「先观察再决定」的一轮
                first = _first_step_of(h)
                if first:
                    lines.append(f"  第一步：{first}")
            lines.append(
                "\n命中路线时直接照此动手；只有当界面与描述不符、或找不到元素时，再截图或读取界面观察。"
            )
            return ToolResult(ok=True, output="\n".join(lines), data={"count": len(hits)})

        if action == "save":
            try:
                row, is_new = await svc.save_recipe(
                    ctx.db,
                    app_name=app_name,
                    intent=intent,
                    principle=str(args.get("principle") or ""),
                    pitfalls=str(args.get("pitfalls") or ""),
                    steps=args.get("steps") if isinstance(args.get("steps"), list) else None,
                )
            except ValueError as exc:
                return ToolResult(ok=False, output="", error=str(exc))
            # 必须 commit 而非 flush：ctx.db 是工具专用的独立会话，工具执行完即关闭，
            # 只 flush 未提交的事务会被回滚——表现就是「提示已记录，设置页却看不到」。
            await ctx.db.commit()
            verb = "已记录" if is_new else "已更新并累加使用次数"
            return ToolResult(
                ok=True,
                output=f"{verb}操作路线「{row.app_name} / {row.intent}」（第 {row.usage_count} 次）。",
                data={"id": row.id, "created": is_new, "usage_count": row.usage_count},
            )

        return ToolResult(ok=False, output="", error="action 必须是 recall 或 save。")


class DesktopAppsTool(Tool):
    name = "desktop_apps"
    risk_level = "medium"
    description = (
        "查找已安装程序，或启动一个程序。\n"
        "action=find 按关键词搜索（返回可执行文件路径）；\n"
        "action=start 启动指定程序并等待其窗口出现。\n"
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
                        "action": {"type": "string", "description": "find 或 start"},
                        "keyword": {"type": "string", "description": "程序名关键词（action=find/start 时）"},
                        "exe": {"type": "string", "description": "可执行文件完整路径（action=start 时优先使用）"},
                    },
                    "required": ["action"],
                },
            },
        }

    async def run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        err = _check_plain_ops()
        if err:
            return ToolResult(ok=False, output="", error=err)

        action = str(args.get("action") or "").lower()
        if action == "find":
            return await self._find(str(args.get("keyword") or ""))
        if action == "start":
            return await self._start(str(args.get("exe") or ""), str(args.get("keyword") or ""), ctx)
        return ToolResult(ok=False, output="", error="action 必须是 find 或 start。")

    async def _find(self, keyword: str) -> ToolResult:
        if not keyword:
            return ToolResult(ok=False, output="", error="keyword 不能为空。")
        try:
            data = await _bridge._call("findapp", {"keyword": keyword})
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        hits = data.get("items") or []
        if not hits:
            return ToolResult(ok=True, output=f"没有找到与「{keyword}」匹配的已安装程序。", data=data)
        lines = [f"找到 {len(hits)} 个匹配："]
        for h in hits[:10]:
            lines.append(f"- {h.get('name')}  {h.get('exe')}")
        lines.append("可用 action=start 并传入 exe 启动。")
        return ToolResult(ok=True, output=_text(lines), data=data)

    async def _start(self, exe: str, keyword: str, ctx: ToolContext) -> ToolResult:
        if not exe and not keyword:
            return ToolResult(ok=False, output="", error="需要提供 exe 或 keyword。")
        try:
            data = await _bridge._call("startapp", {"exe": exe, "keyword": keyword})
        except Exception as exc:  # noqa: BLE001
            return _fail(exc)

        # plan-20261018-operator-boost：启动应用即附上它已沉淀的操作路线
        exe_name = Path(str(data.get("exe") or exe or "")).stem
        route = await _desktop_hint(ctx, None, exe_name, keyword, str(data.get("title") or ""))
        if route:
            data = {**data, "route_hint": True}
        if data.get("title"):
            return ToolResult(
                ok=True,
                output=f"已启动「{data.get('title')}」（handle={data.get('handle')}）。" + route,
                data=data,
            )
        # plan-537-2251 L6：启动命令已发出但没在超时内检出窗口——保持 ok=True 让模型看到现场输出，
        # 但必须置 failed 并明说，否则「已启动」会被当成启动成功
        data = {**data, "failed": True}
        return ToolResult(
            ok=True,
            output=(f"已启动 {data.get('exe')}，但未在超时内检测到窗口，可能需要更长时间或启动失败。"
                    "请稍等后用 desktop_windows 确认窗口是否出现（或改用 desktop_apps find 核对启动路径）。" + route),
            data=data,
        )


ALL_DESKTOP_TOOLS = (
    DesktopWindowsTool, DesktopSnapshotTool, DesktopScreenshotTool,
    DesktopClickTool, DesktopTypeTool, DesktopKeysTool, DesktopScrollTool, DesktopBatchTool,
    DesktopFocusTool, DesktopAppsTool, DesktopRecipeTool,
)
