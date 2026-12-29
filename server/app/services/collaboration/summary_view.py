"""协作进度摘要。只渲染调用者已提供的回合、角色和文件名。"""
from __future__ import annotations

from app.persistence.models.collaboration import Room, Round

from . import catalog
from .job import preview


_FILE_LIMIT = 24


def _append_file_names(touched: dict[str, None], job: dict) -> None:
    for change in job.get("file_changes") or ():
        path = change.get("path") if isinstance(change, dict) else None
        if path:
            touched[str(path)] = None
            if len(touched) == _FILE_LIMIT:
                return
    for path in job.get("files") or ():
        if path:
            touched[str(path)] = None
            if len(touched) == _FILE_LIMIT:
                return


def build_resume_summary(
    room: Room,
    rounds: list[Round],
    agent: str,
    *,
    round_id: int | None = None,
) -> dict:
    """plan-20261213-collab-v2：生成新对话续接的结构化任务执行摘要，尽量压缩上下文以降低新账号额度消耗。"""
    ordered = sorted(rounds, key=lambda r: r.id)
    target_round = (
        next((r for r in ordered if r.id == round_id), None)
        if round_id is not None
        else (ordered[-1] if ordered else None)
    )
    has_original_context = bool((room.contexts or {}).get(agent))
    if not target_round:
        return dict(
            has_original_context=has_original_context,
            context_id=(room.contexts or {}).get(agent) or "",
            round_id=None,
            summary="请继续完成本协作会话中的当前任务。",
            resume_prompt="账号已切换，请从上次中断处继续完成上述任务。",
        )

    parts: list[str] = [
        "【任务续接摘要（已切换账号并在新对话中继续）】",
        f"原始任务：\n{preview(target_round.prompt, 1200)}",
    ]

    # 若有前置历史轮次，压缩最近 2 轮目标与进展（包含曾因额度中断的原始任务）
    earlier = [r for r in ordered if r.id < target_round.id][-2:]
    if earlier:
        hist_lines: list[str] = []
        for r in earlier:
            replies = [
                f"{catalog.NAMES.get(j.get('agent', ''), j.get('agent', ''))}({j.get('state', '')})：{preview(j.get('text', ''), 240)}"
                for j in (r.jobs or [])
                if j.get("text")
            ]
            suffix = "；".join(replies) if replies else "无文本产出"
            hist_lines.append(f"- 历史轮 #{r.id}（{preview(r.prompt, 200)}）：{suffix}")
        if hist_lines:
            parts.append("前期任务与背景：\n" + "\n".join(hist_lines))

    # 若本轮是规划编排模式，附带计划进度
    plan = getattr(target_round, "plan", None)
    if isinstance(plan, dict) and plan.get("steps"):
        step_lines: list[str] = []
        for idx, step in enumerate(plan["steps"], 1):
            st = step.get("status") or "pending"
            role_label = step.get("role_name") or step.get("role_key") or ""
            ag_name = catalog.NAMES.get(step.get("agent", ""), step.get("agent", ""))
            step_lines.append(
                f"{idx}. [{st}] {step.get('title', '')}（{role_label} · {ag_name}）"
            )
        parts.append("协作执行计划进度：\n" + "\n".join(step_lines))

    # 汇总本轮已完成与中断进展、改动文件
    completed_notes: list[str] = []
    interrupted_notes: list[str] = []
    touched_files: dict[str, None] = {}
    for j in target_round.jobs or []:
        ag = j.get("agent", "")
        ag_label = catalog.NAMES.get(ag, ag)
        role_tag = f"（{j['role_name']}）" if j.get("role_name") else ""
        # 建卡片只显示前 24 个去重文件。达到上限后仍须保留后续所有任务状态。
        if len(touched_files) < _FILE_LIMIT:
            _append_file_names(touched_files, j)
        if j.get("state") == "done":
            completed_notes.append(f"- {ag_label}{role_tag} 已完成：{preview(j.get('text', ''), 600)}")
        elif ag == agent or j.get("state") in ("failed", "stopped", "queued"):
            tool_count = len(j.get("tools") or [])
            partial = preview(j.get("text", ""), 500)
            err = preview(j.get("error", ""), 200)
            detail = f"已执行 {tool_count} 次工具"
            if err:
                detail += f"，中断原因：{err}"
            if partial:
                detail += f"\n  已产出内容：{partial}"
            interrupted_notes.append(f"- {ag_label}{role_tag}（状态：{j.get('state')}）：{detail}")

    if completed_notes:
        parts.append("本轮已完成阶段：\n" + "\n".join(completed_notes))
    if touched_files:
        parts.append("工作区已涉及文件：\n" + "\n".join(f"- {p}" for p in touched_files))
    if interrupted_notes:
        parts.append("中断位置与待续接情况：\n" + "\n".join(interrupted_notes))

    parts.append(
        "续接要求：\n请先快速核实当前工作区已落盘的文件状态，避免重复已完成的工作，接着从中断处完成剩余开发、验证并汇总最终结果。"
    )
    return dict(
        has_original_context=has_original_context,
        context_id=(room.contexts or {}).get(agent) or "",
        round_id=target_round.id,
        summary="\n\n".join(parts),
        resume_prompt="账号已切换，请核实当前状态并从上次中断处继续完成上述任务。",
    )
