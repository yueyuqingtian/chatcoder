"""执行回滚、仅撤销文件及预览接口。"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Sequence
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.config import settings
from app.persistence.models.message import Message
from app.persistence.models.review import FileReview
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot

from .rollback_files import (
    _fs_path,
    _is_safe_rel_path,
    _workspace_path_key,
    _workspace_writes,
    logger,
    normalize_workspace_path,
    round_turn_ids,
    write_path_key,
)
from .rollback_checkpoints import (
    _checkpoint_for_path,
    _snapshot_for_turn,
    _snapshots_from,
    _workspace_for_session,
    count_rollback_affected,
)
from .rollback_diff import (
    unrecorded_birth_paths,
)
from .rollback_review import (
    visible_change_turns,
)
from .rollback_writes import (
    list_turn_writes,
)
from .rollback_plan import (
    RollbackPlan,
    _REASON_UNVERIFIED,
    _Step,
    _apply_plan_sync,
    _conflict_list,
    build_plan,
    plan_preview_rows,
)


# ── 回滚执行 ──

async def rollback_turn(db: AsyncSession, *, turn_id: int,
                        restore_to_composer: bool = True,
                        allow_partial: bool = False) -> dict:
    """回滚指定 turn 及其之后的全部更改：文件恢复 + 消息软删 + 任务取消。

    安全顺序（plan-20261017-goal12 项 3）：
      1. 预检：按回滚视图模拟整段写盘序列（只读）。存在冲突且未允许部分回滚 → 直接返回
         code=conflict，不停止任务、不改文件、不改消息；
      2. 停止运行中的任务，并重新规划一次（停止期间 agent 可能又写了文件）；
      3. 原子应用：备份原始字节，任一步失败则还原已改写的文件，且不进入消息层；
      4. 消息软删、快照与 turn 状态在一次写引擎事务内提交（本 turn 及之后的全部快照 / turn）。
    allow_partial=True：跳过冲突文件、回滚其余，冲突清单随结果返回供用户知情。

    restore_to_composer=True 时返回该 turn 用户消息原文（前端回填输入框）。
    """
    snap = await _snapshot_for_turn(db, turn_id)
    if snap is None:
        return {"ok": False, "reason": "无可回滚的快照"}
    if snap.rolled_back:
        return {"ok": False, "reason": "该 turn 已回滚，不可重复操作"}

    workspace = await _workspace_for_session(db, snap.session_id)

    # 1. 预检：有冲突且不允许部分回滚时，什么都不做
    if workspace:
        plan = await _plan_for_turn(db, snap.session_id, turn_id, workspace)
        if plan.conflicts and not allow_partial:
            return _conflict_result(turn_id, plan)

    # 2. 先真正停止当前任务：设置 cancel 事件中断运行中的 agent loop（主/子代理共享）。
    #    并等待其退出（最长 3s），避免回滚期间 agent 仍在写文件导致并发冲突。
    #    （延迟 import 避免与 engine 模块循环依赖）
    from app.orchestration import engine
    logger.warning("[cancel] 回滚流程先停止运行中任务 turn=%s", turn_id)
    # plan-20261107-rollback-audit：撤销旧轮时，真正持有上下文和写盘任务的可能是后续轮次。
    from app.persistence.models.turn import Turn
    affected_turn_ids = set((await db.execute(select(Turn.id).where(
        Turn.session_id == snap.session_id, Turn.id >= turn_id,
    ))).scalars().all())
    await engine.cancel_workflow_wakeup(snap.session_id)
    await engine.cancel_subagent_wakeup(snap.session_id)
    pending_tasks: set[asyncio.Task] = set()
    # plan-20261107-rollback-audit：主轮可能已收尾，后台子代理仍由会话级 manager 托管。
    manager = engine.peek_subagent_manager(snap.session_id)
    if manager is not None:
        for handle in list(manager._handles.values()):
            if handle.turn_id in affected_turn_ids:
                handle.cancel_requested = True
                if handle.task is not None and not handle.task.done():
                    pending_tasks.add(handle.task)
                    handle.task.cancel()
    from app.persistence.models.workflow import WorkflowRun
    from app.orchestration.workflow import service as workflow_service
    programs = (await db.execute(select(WorkflowRun.id).where(
        WorkflowRun.session_id == snap.session_id, WorkflowRun.parent_run_id.is_(None),
        ((WorkflowRun.origin_turn_id >= turn_id) | (WorkflowRun.last_turn_id >= turn_id)),
        WorkflowRun.status.notin_(["succeeded", "failed", "cancelled"]),
    ))).scalars().all()
    if programs:
        runtime = workflow_service.get_runtime()
        for program_id in programs:
            pending_tasks.update(task for node_id, task in list(runtime._tasks.items())
                                 if runtime._meta.get(node_id, {}).get("program") == program_id and not task.done())
            await runtime.cancel(program_id)
    for tid in affected_turn_ids:
        task = engine._turn_tasks.get(tid)
        if task is not None and not task.done():
            pending_tasks.add(task)
        await engine.cancel_turn(tid, source="rollback")
    if pending_tasks:
        _, pending = await asyncio.wait(pending_tasks, timeout=3)
        if pending:
            return {"ok": False, "reason": "后台任务尚未停止，请稍后重试撤销"}
    for _ in range(30):
        if not affected_turn_ids.intersection(engine._running_turns):
            break
        await asyncio.sleep(0.1)
    if affected_turn_ids.intersection(engine._running_turns):
        return {"ok": False, "reason": "后续任务尚未停止，请稍后重试撤销"}

    # 2.1 DB 层兜底：将该 turn 之后 pending/running 的任务置 cancelled
    from app.services import task_service
    await task_service.cancel_turn_tasks(db, snap.session_id, turn_id)

    # 2.2 plan-20261025-bgturn：终止该轮及之后启动的后台命令。
    #     撤回 = 这一轮没发生过，它启动的 dev server 不能继续占着端口（右上角后台任务栏
    #     也会一直挂着一行已撤销轮的卡片）。按 system 终止，不再向会话回报「被用户停止」——
    #     那条提示本身就是撤回后应该消失的东西。
    try:
        from app.orchestration.tools.bg_process import bg_process_registry
        await bg_process_registry.kill_since(snap.session_id, turn_id)
        if any(e.session_id == snap.session_id and e.turn_id is not None and e.turn_id >= turn_id
               and e.returncode is None and e.proc.returncode is None
               for e in bg_process_registry._entries.values()):
            return {"ok": False, "reason": "后台命令尚未退出，未修改文件和消息，请稍后重试"}
    except Exception:  # noqa: BLE001
        logger.warning("[rollback] 终止该轮后台命令失败 session=%s turn=%s",
                       snap.session_id, turn_id, exc_info=True)
        return {"ok": False, "reason": "未能停止后台命令，未修改文件和消息"}

    # 2.3 plan-20261025-bgturn / plan-20261026-notice-turn：丢掉邮箱队列里归属于该轮及之后的通知。
    #     这些通知（后台命令完成 / 被停止、子代理提问 / 进度上报 / 完成行）一旦被下一轮
    #     take_pending 带走，就会在消息流里重新弹出一条属于已撤销轮的提示——即使落库副本已被软删。
    try:
        from app.orchestration import mailbox
        mailbox.drop_from_turn(snap.session_id, turn_id)
    except Exception:  # noqa: BLE001
        logger.warning("[rollback] 清理待投递通知失败 session=%s turn=%s",
                       snap.session_id, turn_id, exc_info=True)

    # 2.4 产物清扫（v12）：收集该 turn 及其之后任务/产物的清理项（写统一在下方
    #     一次写引擎事务内提交，保持原子性；此处只读不写）。
    from app.persistence.models.task import Artifact, Task
    task_res = await db.execute(
        select(Task).where(
            Task.session_id == snap.session_id,
            Task.turn_id >= turn_id,
        )
    )
    rollback_task_ids: list[int] = []
    for t in task_res.scalars().all():
        if t.artifact_ids:
            rollback_task_ids.append(t.id)
    review_res = await db.execute(
        select(FileReview).where(FileReview.turn_id.in_(affected_turn_ids))
    )
    review_ids = [rv.id for rv in review_res.scalars().all()]

    # 3. 文件回滚：停止之后按最终盘面重新规划，再原子应用（不再依赖 git，非 git 仓库可用）
    later_snaps = await _snapshots_from(db, snap.session_id, turn_id)
    if workspace:
        plan = await _plan_for_turn(db, snap.session_id, turn_id, workspace)
        if plan.conflicts and not allow_partial:
            return _conflict_result(turn_id, plan)
        applied = _apply_plan_sync(plan)
        if not applied.get("ok"):
            return {"ok": False, "reason": applied.get("error", "回滚失败，工作区已还原")}
        conflicts = _conflict_list(plan)
        file_result = {
            "ok": True,
            "skipped": not plan.finals,
            "restored": applied.get("restored", 0),
            "deleted": applied.get("deleted", 0),
            "failed": len(conflicts),
            "conflicts": [c["path"] for c in conflicts],
            "conflict_details": conflicts,
            "detail": (
                f"恢复 {applied.get('restored', 0)} 个，删除 {applied.get('deleted', 0)} 个，"
                f"冲突跳过 {len(conflicts)} 个"
            ),
        }
    else:
        file_result = {"ok": True, "skipped": True, "restored": 0, "deleted": 0,
                       "failed": 0, "reason": "未找到工作区，已跳过文件操作"}

    # v2.2 (plan-88): 回滚完成后清理本次回滚涉及快照的 checkpoint 文件（配置开启时）。
    # 备份已完成使命（精确回滚用写盘记录，checkpoint 仅兜底），删除磁盘文件并
    # 同步清空快照 file_list 登记，避免 .chatcoder/checkpoints 无限膨胀。
    _clear_ckpt_snap_ids: set[int] = set()
    if settings.checkpoint_cleanup_on_rollback:
        _deleted_ckpts = 0
        for s_row in later_snaps.values():
            for item in (s_row.file_list or []):
                if not isinstance(item, dict):
                    continue
                ckpt = item.get("ckpt") or ""
                if not ckpt:
                    continue
                cp = Path(ckpt)
                if not cp.is_absolute():
                    cp = _fs_path(workspace, ckpt)
                try:
                    if cp.exists():
                        cp.unlink()
                        _deleted_ckpts += 1
                except OSError:
                    pass
            if s_row.file_list:
                _clear_ckpt_snap_ids.add(s_row.id)
        if _deleted_ckpts:
            logger.info("[rollback] turn=%s 回滚后清理 checkpoint %d 个", turn_id, _deleted_ckpts)

    # 4. 消息软删：本 turn 及其之后的主线程消息，以及这些 turn 内的子代理线程消息。
    #    turn_id IS NULL 的历史消息不删除，避免误删非当前 turn 内容。
    res = await db.execute(
        select(Message).where(
            Message.session_id == snap.session_id,
            Message.deleted == False,  # noqa: E712
        )
    )
    from app.persistence.models.agent import Agent
    sub_res = await db.execute(
        select(Agent).where(
            Agent.session_id == snap.session_id,
            Agent.kind == "sub",
            Agent.turn_id >= turn_id,
        )
    )
    sub_agents = list(sub_res.scalars().all())
    msgs = [
        m for m in res.scalars().all()
        if m.turn_id is not None and m.turn_id >= turn_id
    ]
    user_text = None
    user_attachments = None
    user_refs = None
    for m in msgs:
        if m.id == snap.user_message_id and restore_to_composer:
            # v2.2: 回滚撤销时同时回填文字与附件（图片等），前端可修改后直接重发
            user_text = str((m.content or {}).get("text", ""))
            user_attachments = (m.content or {}).get("attachments")
            user_refs = (m.content or {}).get("refs")
    soft_msg_ids = [m.id for m in msgs]
    sub_agent_ids = [a.id for a in sub_agents]

    # 4.1 子代理 Agent 记录置为 terminated（保留历史，明确已随 turn 回滚终止）。
    from app.orchestration.agent_events import broadcast
    for a in sub_agents:
        if a.status in ("running", "done", "failed"):
            await broadcast(snap.session_id, {
                "event": "agent.updated",
                "payload": {"agent_id": a.id, "status": "terminated"},
            })

    # 5. 状态标记 + 全部 DB 写入统一在一个写引擎事务内提交（原子性保持）
    from sqlalchemy import delete, update as _update
    from app.persistence.database import run_write_locked

    def _persist(s):
        from app.persistence.models.turn import Turn as _Turn
        if rollback_task_ids:
            s.execute(_update(Task).where(Task.id.in_(rollback_task_ids)).values(artifact_ids=[]))
            s.execute(_update(Artifact).where(Artifact.task_id.in_(rollback_task_ids)).values(task_id=None))
        if review_ids:
            s.execute(delete(FileReview).where(FileReview.id.in_(review_ids)))
        # 本 turn 及其之后的快照一并标记：之后的 turn 已随之撤销，不能再被单独回滚
        later_ids = [s_row.id for s_row in later_snaps.values()]
        if later_ids:
            s.execute(_update(TurnSnapshot).where(TurnSnapshot.id.in_(later_ids)).values(rolled_back=True))
        if _clear_ckpt_snap_ids:
            s.execute(_update(TurnSnapshot).where(TurnSnapshot.id.in_(list(_clear_ckpt_snap_ids))).values(file_list=[]))
        s.execute(delete(RollbackWrite).where(
            RollbackWrite.session_id == snap.session_id,
            RollbackWrite.turn_id >= turn_id,
        ))
        if soft_msg_ids:
            s.execute(_update(Message).where(Message.id.in_(soft_msg_ids)).values(deleted=True))
        # plan-20261107-rollback-audit：摘要可能跨越撤销边界；丢弃派生缓存并让保留原文重新进入上下文。
        from app.persistence.models.message import Session as _Session
        from app.persistence.models.memory import MemoryEntry
        session_row = s.get(_Session, snap.session_id)
        if session_row is not None:
            ctx = dict(session_row.shared_context or {})
            for key in ("summary", "summaries", "summarized_ids", "compactions", "compacted_ids",
                        "compacted_floor", "compacted_exceptions", "injected_compactions"):
                ctx.pop(key, None)
            session_row.shared_context = ctx
        s.execute(_update(Message).where(
            Message.session_id == snap.session_id, Message.msg_type == "summary",
        ).values(deleted=True))
        s.execute(delete(MemoryEntry).where(
            MemoryEntry.session_id == snap.session_id, MemoryEntry.turn_id >= turn_id,
        ))
        if sub_agent_ids:
            s.execute(_update(Agent).where(Agent.id.in_(sub_agent_ids)).values(status="terminated"))
        s.execute(_update(_Turn).where(
            _Turn.session_id == snap.session_id, _Turn.id >= turn_id,
        ).values(status="rolled_back"))
        s.commit()

    await run_write_locked(_persist, label=f"rollback.persist.{turn_id}")

    # 5.1 plan-20261025-bgturn / plan-20261026-notice-turn：兜底补删该轮及之后的邮箱通知。
    #     上面的软删按「回滚开始时取到的消息列表」执行，而通知的落库可能正好发生在这之后
    #     （进程在回滚途中退出 / 合并窗口到点 / 子代理取消收尾）。不补这一刀，用户就会看到
    #     「撤回后还冒出一条后台命令提示、子代理进度上报或完成行」。
    #     只删 mailbox 落库的通知（含提问 / 进度上报 / 完成行），不碰用户与代理正文。
    try:
        from app.orchestration import mailbox
        await mailbox.mark_notices_deleted(snap.session_id, turn_id)
    except Exception:  # noqa: BLE001 — 兜底清理失败不影响回滚结果
        logger.warning("[rollback] 补删后台命令通知失败 session=%s turn=%s",
                       snap.session_id, turn_id, exc_info=True)

    # plan-1094: 广播回滚完成——前端据此清除该 turn 及其之后的待审缓存。
    await broadcast(snap.session_id, {
        "event": "turn.rolled_back",
        "payload": {"turn_id": turn_id, "session_id": snap.session_id},
    })

    # 6. 审计
    from app.services import audit_service
    await audit_service.log(db, action="rollback", session_id=snap.session_id,
                            turn_id=turn_id, detail={"msgs": len(msgs), "file": file_result})

    return {
        "ok": True,
        "turn_id": turn_id,
        "rolled_back_msgs": len(msgs),
        "file_recovery": file_result,
        "user_message": user_text if restore_to_composer else None,
        "user_attachments": user_attachments if restore_to_composer else None,
        "user_refs": user_refs if restore_to_composer else None,
    }


def _conflict_result(turn_id: int, plan: RollbackPlan) -> dict:
    conflicts = _conflict_list(plan)
    return {
        "ok": False,
        "code": "conflict",
        "turn_id": turn_id,
        "conflicts": conflicts,
        "reason": f"{len(conflicts)} 个文件无法安全回滚，本次未修改任何文件",
    }

async def _plan_for_turn(db: AsyncSession, session_id: int, turn_id: int, workspace: str) -> RollbackPlan:
    writes = _workspace_writes(workspace, await list_turn_writes(db, session_id, turn_id))
    res = await db.execute(
        select(TurnSnapshot).where(TurnSnapshot.session_id == session_id, TurnSnapshot.turn_id >= turn_id)
    )
    snaps = {s.turn_id: s for s in res.scalars().all()}
    # 各轮「新建（未登记）又被删除」的文件本来就不存在于该轮之前：不参与还原
    by_turn: dict[int, dict[str, list[RollbackWrite]]] = {}
    for w in writes:
        by_turn.setdefault(int(w.turn_id), {}).setdefault(write_path_key(w.path), []).append(w)
    drop: set[tuple[int, str]] = set()
    for tid, grouped in by_turn.items():
        for p in await unrecorded_birth_paths(db, tid, grouped, workspace):
            drop.add((tid, p))
    return _finish_turn_plan(workspace, writes, snaps, drop)


def _finish_turn_plan(workspace, writes, snaps, drop) -> RollbackPlan:
    """预览和执行共用原始严格校验；这里不访问会话或写文件。"""
    from .rollback_service import _read_file_text

    if drop:
        writes = [w for w in writes if (int(w.turn_id), write_path_key(w.path)) not in drop]
    plan = build_plan(workspace, writes, lambda rec: _checkpoint_for_path(snaps.get(rec.turn_id), rec.path, workspace))
    recorded = {(w.turn_id, write_path_key(w.path)) for w in writes}
    reported: set[str] = set()
    # plan-20261107-rollback-audit：只有写前备份不足以识别手改，预览与执行均保守跳过。
    for snap in snaps.values():
        paths = [item.get("path") for item in (snap.file_list or []) if isinstance(item, dict)]
        paths += list(snap.new_files or [])
        for path in paths:
            if path and (snap.turn_id, _workspace_path_key(workspace, path)) not in recorded:
                rel = _workspace_path_key(workspace, path)
                if rel in reported:
                    continue
                reported.add(rel)
                plan.finals.pop(rel, None)
                plan.disk[rel] = _read_file_text(workspace, rel) if normalize_workspace_path(workspace, rel) is not None and _is_safe_rel_path(rel) else None
                plan.steps.append(_Step(rel, snap.turn_id, "noop", True, _REASON_UNVERIFIED))
    return plan


async def _preview_plan_for_turn(db: AsyncSession, session_id: int, turn_id: int, workspace: str) -> RollbackPlan:
    """只读预览：两次批读；工作线程只处理已物化的值，不传会话或 ORM 对象。"""
    from app.persistence.models.turn import Turn
    from .rollback_diff import _started_epoch, file_mtime_after
    from .rollback_files import OP_DELETE

    # _workspace_writes 依赖全部写入字段；读表行而非 ORM，避免复制进 identity map。
    records = (await db.execute(
        select(RollbackWrite.__table__)
        .where(RollbackWrite.session_id == session_id, RollbackWrite.turn_id >= turn_id)
        .order_by(RollbackWrite.id.asc())
    )).all()
    # 快照可先于 Turn 补录。无轮次时仍需用快照检查没有登记过的文件。
    rows = (await db.execute(
        select(TurnSnapshot.turn_id, TurnSnapshot.file_list, TurnSnapshot.new_files, Turn.started_at)
        .select_from(TurnSnapshot)
        .outerjoin(Turn, Turn.id == TurnSnapshot.turn_id)
        .where(TurnSnapshot.session_id == session_id, TurnSnapshot.turn_id >= turn_id)
    )).all()

    def build():
        snaps = {s.turn_id: s for s in rows}
        writes = _workspace_writes(workspace, records)
        # 与 unrecorded_birth_paths 相同：只看每轮、每文件的首条操作，
        # 不因为某轮的未登记新建而误删其他轮的同名改动。
        seen: set[tuple[int, str]] = set()
        drop: set[tuple[int, str]] = set()
        for rec in writes:
            key = (int(rec.turn_id), write_path_key(rec.path))
            if key in seen:
                continue
            seen.add(key)
            if rec.op != OP_DELETE:
                continue
            snap = snaps.get(key[0])
            since = _started_epoch(snap)
            if since is None:
                continue
            checkpoint = _checkpoint_for_path(snap, key[1], workspace)
            if checkpoint and file_mtime_after(Path(checkpoint), since):
                drop.add(key)
        return _finish_turn_plan(workspace, writes, snaps, drop)

    return await asyncio.to_thread(build)


async def build_turn_preview(db: AsyncSession, turn_id: int) -> dict:
    """回滚预览（只读）：按文件聚合的变更清单、冲突清单与连带影响。"""
    from .rollback_view_target import preview_header

    snap = await preview_header(db, turn_id)
    if snap is None:
        raise LookupError("该 turn 无快照")
    if snap.rolled_back:
        raise ValueError("该 turn 已回滚，不可重复操作")
    workspace = snap.worktree_path or snap.project_path or ""
    files: list[dict] = []
    conflicts: list[dict] = []
    if workspace:
        plan = await _preview_plan_for_turn(db, snap.session_id, turn_id, workspace)
        files = plan_preview_rows(plan)
        conflicts = _conflict_list(plan)
    affected = await count_rollback_affected(db, snap.session_id, turn_id)
    return {"files": files, "conflicts": conflicts, "affected": affected}

# ── 仅撤销一轮文件改动（plan-20261018-turn-changes）──

async def revert_turn_files(db: AsyncSession, *, turn_id: int, allow_partial: bool = False,
                            extra_turn_ids: Sequence[int] | None = None) -> dict:
    """只反向应用该轮（含并入的续跑轮）的写盘改动，不删消息、不改 turn.status、不标记 rolled_back。

    与 rollback_turn 的区别：rollback_turn 是「回滚到该 turn」，会连带软删消息并把
    本 turn 及之后的 turn 置 rolled_back；本函数供「变更卡片 → 撤销本批次」使用，
    只关心文件，轮次与消息保持原样。

    顺序门控（plan-20261018-turn-changes）：写盘记录在撤销/回滚时会被物理删除，
    因此「同会话仍有 turn_id > 本组最大 turn 的写盘记录」即代表更新的改动尚未撤销。
    此时直接拒绝且不改任何文件，避免先撤旧轮导致新轮改动失去基线。

    plan-20261026-round-changes：`extra_turn_ids` 为并入本轮的续跑轮。整轮只有一张
    变更卡，撤销也必须按整轮一次完成——写盘记录跨轮按 id 升序合并后统一倒推，
    checkpoint 按**每条记录所属轮**各自的快照反查（各轮各自备份了写前内容）。
    """
    turn_ids = round_turn_ids(turn_id, extra_turn_ids)
    # 快照只用于会话/工作区信息与兜底备份；续跑轮通常也有快照，缺任一不影响整组判定
    snaps: dict[int, TurnSnapshot | None] = {}
    for tid in turn_ids:
        snaps[tid] = await _snapshot_for_turn(db, tid)
    snap = next((snaps[t] for t in turn_ids if snaps[t] is not None), None)
    if snap is None:
        return {"ok": False, "code": "no_snapshot", "reason": "该轮次无可撤销的文件改动"}
    if any(s is not None and s.rolled_back for s in snaps.values()):
        return {"ok": False, "code": "rolled_back", "reason": "该轮次已回滚，不可重复操作"}

    # 1. 顺序门控：只能从最新一轮往前撤，且必须在动文件之前判断。
    #    plan-20261019-toolcard-v2：只看「有净变更」的轮次——只留下零净变更记录的轮次
    #    （如只新建又删除了临时文件）没有变更卡片，不能拦住更早一轮的撤销。
    visible_turns = await visible_change_turns(db, snap.session_id)
    later_turn_ids = [t for t in visible_turns if t > turn_ids[-1]]
    if later_turn_ids:
        return {
            "ok": False,
            "code": "order_violation",
            "reason": f"请先撤销更晚轮次（#{later_turn_ids[0]}）的改动",
            "later_turn_ids": later_turn_ids,
        }

    workspace = await _workspace_for_session(db, snap.session_id)
    if not workspace:
        return {"ok": False, "code": "no_workspace", "reason": "该会话没有可用的工作区"}

    # 2. 取整组写盘记录；list_turn_writes 是 >= 语义，不能用于精确撤销
    write_res = await db.execute(
        select(RollbackWrite).where(
            RollbackWrite.session_id == snap.session_id,
            RollbackWrite.turn_id.in_(turn_ids),
        ).order_by(RollbackWrite.id.asc())
    )
    writes = _workspace_writes(workspace, list(write_res.scalars().all()))
    if not writes:
        return {"ok": False, "code": "no_writes", "reason": "该轮次没有文件改动"}
    # 各轮新建（未登记）又被删除的文件：该轮开始前并不存在，撤销时不能从删除前备份还原
    _by_turn: dict[int, dict[str, list[RollbackWrite]]] = {}
    for w in writes:
        if w.turn_id is not None:
            _by_turn.setdefault(int(w.turn_id), {}).setdefault(write_path_key(w.path), []).append(w)
    _bogus: set[str] = set()
    for tid, grouped in _by_turn.items():
        _bogus |= await unrecorded_birth_paths(db, tid, grouped, workspace)
    if _bogus:
        writes_for_plan = [w for w in writes if write_path_key(w.path) not in _bogus]
    else:
        writes_for_plan = writes

    def _ckpt_for(rec: RollbackWrite) -> str | None:
        # 每条记录的写前备份登记在它所属轮的快照里（整组内各轮各备份一次）
        owner = int(rec.turn_id) if rec.turn_id is not None else turn_ids[0]
        return _checkpoint_for_path(snaps.get(owner), rec.path, workspace)

    # 3. 复用三路合并规划：冲突时默认整体拒绝，未改动任何文件
    plan = build_plan(workspace, writes_for_plan, _ckpt_for)
    conflicts = _conflict_list(plan)
    if conflicts and not allow_partial:
        # plan-20261019-toolcard-v2：本轮之后被改动过的文件一律拒绝撤销，并逐个说明原因（conflicts[].reason）
        return {
            "ok": False,
            "code": "conflict",
            "reason": f"{len(conflicts)} 个文件无法安全撤销，本次未修改任何文件",
            "conflicts": conflicts,
        }

    applied = _apply_plan_sync(plan)
    if not applied.get("ok"):
        return {"ok": False, "code": "apply_failed", "reason": applied.get("error", "撤销失败，工作区已还原")}

    # 4. 清理记录与快照登记：文件已撤销，写盘记录与 checkpoint 登记不能留，
    #    否则后续 rollback 会从旧 checkpoint 把已撤销内容重新写回磁盘。
    from sqlalchemy import delete as _delete, update as _update
    from app.persistence.database import run_write_locked

    def _persist(s):
        s.execute(_delete(RollbackWrite).where(
            RollbackWrite.session_id == snap.session_id,
            RollbackWrite.turn_id.in_(turn_ids),
        ))
        s.execute(_delete(FileReview).where(FileReview.turn_id.in_(turn_ids)))
        s.execute(_update(TurnSnapshot).where(TurnSnapshot.turn_id.in_(turn_ids)).values(
            file_list=[], new_files=[],
        ))
        s.commit()

    await run_write_locked(_persist, label=f"rollback.revert.{turn_id}")

    # 5. 广播 + 审计：前端据此清除整组变更卡片缓存并重拉撤销锁
    from app.orchestration.agent_events import broadcast
    await broadcast(snap.session_id, {
        "event": "turn.files_reverted",
        "payload": {"turn_id": turn_ids[-1], "turn_ids": turn_ids, "session_id": snap.session_id},
    })

    from app.services import audit_service
    await audit_service.log(db, action="revert_files", session_id=snap.session_id,
                            turn_id=turn_ids[0],
                            detail={"restored": applied.get("restored", 0),
                                    "deleted": applied.get("deleted", 0),
                                    "turn_ids": turn_ids,
                                    "conflicts": conflicts})

    return {
        "ok": True,
        "turn_id": turn_ids[0],
        "turn_ids": turn_ids,
        "restored": applied.get("restored", 0),
        "deleted": applied.get("deleted", 0),
        "skipped": len(conflicts),
        "conflicts": conflicts,
        "files": list(dict.fromkeys(write_path_key(w.path) for w in writes)),
    }


async def revert_lock(db: AsyncSession, session_id: int) -> dict:
    """撤销顺序锁：返回该会话「仍有写盘记录」的 turn id（升序）与其中最新一个。

    前端据此只允许撤销最新一轮；后端 revert_turn_files 仍做二次强校验，
    避免前端缓存过期时发生乱序撤销。
    """
    # plan-20261019-toolcard-v2：只统计「有净变更」的轮次，与变更卡片可见性一致
    from .rollback_review import visible_change_summary

    pending = await visible_change_summary(db, session_id)
    return {"latest_turn_id": pending[-1] if pending else None, "pending_turn_ids": pending}
