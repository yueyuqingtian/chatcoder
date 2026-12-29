"""Turn 快照、检查点读写、工作区定位以及影响数量。"""
from __future__ import annotations

import asyncio
import hashlib
import re as _re
import shutil
import time as _time
from pathlib import Path
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from app.persistence.models.message import Message
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot

from .rollback_files import (
    _CHECKPOINT_DIR,
    _CKPT_MAX_BYTES,
    _MAX_GIT_TIMEOUT,
    _delete_file,
    _fs_path,
    _is_safe_rel_path,
    _workspace_path_key,
    logger,
)


# ── git 基础操作 ──

async def _run_git(workspace: str, *args: str) -> tuple[bool, str, str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            "git", *args, cwd=workspace,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=_MAX_GIT_TIMEOUT)
        return proc.returncode == 0, stdout.decode("utf-8", errors="replace"), stderr.decode("utf-8", errors="replace")
    except asyncio.TimeoutError:
        return False, "", "git 命令超时(>30s)"
    except FileNotFoundError:
        return False, "", "系统未安装 git"
    except OSError as e:
        return False, "", f"git 执行失败: {e}"


async def _get_git_head(workspace: str) -> str | None:
    ok, out, _ = await _run_git(workspace, "rev-parse", "HEAD")
    return out.strip() if ok and out.strip() else None


# ── 文件级 checkpoint（非 git 兜底）──

def _checkpoint_dest_path(workspace_root: str, file_path: str,
                          session_id: int | None = None, turn_id: int | None = None) -> Path:
    """生成 .chatcoder/checkpoints/ 下的备份目标路径并确保父目录存在。"""
    src = Path(file_path)
    if not src.is_absolute():
        src = Path(workspace_root) / file_path
    root = Path(workspace_root).resolve()
    ckpt_dir = root / _CHECKPOINT_DIR
    if session_id is not None:
        ckpt_dir = ckpt_dir / f"session-{session_id}"
    if turn_id is not None:
        ckpt_dir = ckpt_dir / str(turn_id)
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    # 毫秒级时间戳，避免同秒多次写盘重名（Windows strftime 无 %f）
    ts = f"{_time.strftime('%Y%m%d_%H%M%S')}_{int(_time.time() * 1000) % 1000:03d}"
    try:
        resolved = src.resolve()
        rel = resolved.relative_to(root) if resolved.is_relative_to(root) else None
    except OSError:
        rel = None
    if rel is not None:
        safe = _re.sub(r"[^\w.\-]", "_", rel.as_posix())
        if len(safe) > 80:
            safe = safe[:80] + "_" + hashlib.md5(rel.as_posix().encode("utf-8")).hexdigest()[:8]
        name = f"{ts}_{safe}"
    else:
        name = f"{ts}_{src.name}"
    return ckpt_dir / name


def checkpoint_file(workspace_root: str, file_path: str,
                    session_id: int | None = None, turn_id: int | None = None) -> str | None:
    """写盘 / 命令**执行前**复制文件到 .chatcoder/checkpoints/。返回快照路径。

    plan-20261019-toolcard-v2：调用方必须在工具执行之前调用——此前在执行之后才调用，
    复制到的是写后内容，二进制文件被改写 / 删除后无从恢复。

    v26: 文件名保留原相对路径（超长时截断并追加路径哈希），
    配合 TurnSnapshot.file_list 的 {ckpt, path} 登记可反查原文件，
    使非 git 仓库也能通过 checkpoint 兜底恢复。
    v2.2 (plan-88): 按会话/轮次分子目录（session-{id}/{turn_id}/），
    便于按会话归档/GC 整体清理；反查仍走 file_list 登记。
    """
    try:
        src = Path(file_path)
        if not src.is_absolute():
            src = Path(workspace_root) / file_path
        if not src.exists():
            return None  # 新文件无需快照
        if not src.is_file() or src.stat().st_size > _CKPT_MAX_BYTES:
            return None  # 目录不备份；过大的文件不复制（plan-20261019-toolcard-v2：以免拖慢每次命令）
        ckpt_path = _checkpoint_dest_path(workspace_root, file_path, session_id=session_id, turn_id=turn_id)
        shutil.copy2(str(src), str(ckpt_path))
        return str(ckpt_path)
    except OSError as e:
        logger.debug("[checkpoint] 快照失败: %s", e)
        return None


def write_checkpoint_bytes(workspace_root: str, rel_path: str, data: bytes,
                           session_id: int | None = None, turn_id: int | None = None) -> str | None:
    """把已知的写前字节直接落盘到 .chatcoder/checkpoints/，供内存预缓存或 Git 索引兜底使用。"""
    try:
        if len(data) > _CKPT_MAX_BYTES:
            return None
        ckpt_path = _checkpoint_dest_path(workspace_root, rel_path, session_id=session_id, turn_id=turn_id)
        ckpt_path.write_bytes(data)
        return str(ckpt_path)
    except OSError as e:
        logger.debug("[checkpoint] 写入字节快照失败 %s: %s", rel_path, e)
        return None


def restore_checkpoint(workspace_root: str, checkpoint_path: str, target_path: str) -> bool:
    try:
        src = Path(checkpoint_path)
        if not src.is_absolute():
            src = Path(workspace_root) / checkpoint_path
        if not src.exists():
            return False
        dst = Path(target_path)
        if not dst.is_absolute():
            dst = Path(workspace_root) / target_path
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(str(src), str(dst))
        return True
    except OSError as e:
        logger.warning("[checkpoint] 恢复失败: %s", e)
        return False


async def _restore_checkpoints_for_turn(workspace: str, snap: TurnSnapshot) -> dict:
    """从快照的 checkpoint 清单恢复文件（不依赖 git，非 git 仓库可用）。

    仅处理 v26 后的 {ckpt, path} 字典条目；旧字符串条目（无路径映射）跳过。
    同时删除快照登记的 new_files（该 turn 新建、回滚时移除）。
    """
    restored = deleted = failed = 0
    for item in snap.file_list or []:
        if not isinstance(item, dict):
            continue
        ckpt = item.get("ckpt") or ""
        rel = item.get("path") or ""
        if not ckpt or not rel or not _is_safe_rel_path(rel):
            continue
        src = Path(ckpt)
        if not src.is_absolute():
            src = _fs_path(workspace, ckpt)
        if not src.exists():
            failed += 1
            continue
        try:
            dst = _fs_path(workspace, rel)
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(src), str(dst))
            restored += 1
        except OSError:
            failed += 1
    for rel in snap.new_files or []:
        if not _is_safe_rel_path(rel):
            continue
        if _delete_file(workspace, rel):
            deleted += 1
        else:
            failed += 1
    return {
        "ok": failed == 0,
        "skipped": restored == 0 and deleted == 0,
        "restored": restored,
        "deleted": deleted,
        "failed": failed,
        "reason": f"checkpoint 恢复 {restored} 个，删除新建 {deleted} 个，失败 {failed} 个",
    }


# ── 快照创建 ──

async def create_turn_snapshot(db: AsyncSession, *, session_id: int, turn_id: int,
                               workspace: str, user_message_id: int | None = None) -> int | None:
    """turn 开始前创建快照（幂等 get-or-create，写引擎单写线程内完成）。

    plan-95: 路由层在 turn 创建时提前调用一次，引擎内再调用时直接返回已有快照——
    保证"发送后立即停止"等任何路径下 turn 都有快照可回滚。
    返回快照 id（已存在/新建；None 表示未创建成功）。
    """
    from app.persistence.database import run_write_locked

    try:
        git_head = await _get_git_head(workspace)
    except Exception:
        git_head = None

    def patch(s):
        from sqlalchemy import select as _select
        from app.persistence.models.rollback import TurnSnapshot
        existing = s.execute(
            _select(TurnSnapshot).where(TurnSnapshot.turn_id == turn_id)
        ).scalars().first()
        if existing is not None:
            return existing.id
        snap = TurnSnapshot(
            session_id=session_id, turn_id=turn_id,
            user_message_id=user_message_id, git_head=git_head,
            file_list=[], new_files=[],
        )
        s.add(snap)
        s.flush()
        sid = snap.id
        s.commit()
        return sid

    return await run_write_locked(patch, label=f"turn.snapshot.{turn_id}")


def record_checkpoint(snap: TurnSnapshot, checkpoint_path: str, new_file: str | None = None) -> None:
    """工具写盘后登记 checkpoint 或新建文件（旧同步入口，仅登记新建文件）。

    checkpoint 登记请用 record_checkpoint_for_turn（含 {ckpt, path} 反查映射）。"""
    if new_file:
        snap.new_files = list(snap.new_files or []) + [new_file]
    elif checkpoint_path:
        snap.file_list = list(snap.file_list or []) + [checkpoint_path]


async def record_checkpoint_for_turn(db: AsyncSession, turn_id: int, checkpoint_path: str,
                                     rel_path: str, new_file: str | None = None) -> bool:
    """按 turn 登记 checkpoint（写线程内查快照并追加 file_list/new_files）。失败非阻塞。

    rel_path：原文件相对工作区的路径（恢复时反查目标）。
    v2.2 (plan-88): 同 turn 同文件去重——首次写盘前备份一次即可恢复整个 turn，
    后续重复写盘跳过备份，避免 checkpoint 目录膨胀。
    v975：经 WriteEngine 单写线程（读-改-写在写线程内一条事务，去重可靠；
    async 侧不再持有 checkpoint 写事务，消除"写后悬挂"长持锁）。
    返回是否**新登记**了一条（plan-20261019-toolcard-v2：被去重 / 失败时为 False，
    调用方据此清理多取的备份文件）。
    """
    if not checkpoint_path and not new_file:
        return False
    try:
        from app.persistence.database import run_write_locked

        def _persist(s) -> bool:
            from sqlalchemy import select as _select
            from app.persistence.models.rollback import TurnSnapshot
            snap = s.execute(
                _select(TurnSnapshot).where(TurnSnapshot.turn_id == turn_id)
            ).scalars().first()
            if snap is None:
                return False
            if new_file:
                files = list(snap.new_files or [])
                if new_file in files:
                    return False
                files.append(new_file)
                snap.new_files = files
            else:
                entry = {"ckpt": checkpoint_path, "path": rel_path}
                items = list(snap.file_list or [])
                if any(isinstance(it, dict) and it.get("path") == rel_path for it in items):
                    return False  # 该文件本 turn 已备份，无需重复
                items.append(entry)
                snap.file_list = items
            s.commit()
            return True

        return bool(await run_write_locked(_persist, label=f"rollback.ckpt.{turn_id}"))
    except Exception:
        logger.debug("[checkpoint] 登记失败(非阻塞): turn=%s %s", turn_id, rel_path, exc_info=True)
        return False

async def _snapshots_from(db: AsyncSession, session_id: int, turn_id: int) -> dict[int, TurnSnapshot]:
    """本 turn 及其之后的快照（turn_id -> 快照），用于按记录所属 turn 查找二进制备份。"""
    res = await db.execute(
        select(TurnSnapshot).where(TurnSnapshot.session_id == session_id, TurnSnapshot.turn_id >= turn_id)
    )
    return {s.turn_id: s for s in res.scalars().all()}


async def _snapshot_for_turn(db: AsyncSession, turn_id: int) -> TurnSnapshot | None:
    res = await db.execute(select(TurnSnapshot).where(TurnSnapshot.turn_id == turn_id))
    return res.scalars().first()


async def count_rollback_affected(db: AsyncSession, session_id: int, turn_id: int) -> dict:
    """统计本次回滚将连带撤销的任务与消息数（与 rollback_turn 执行口径一致）。

    任务：该 turn 及其之后 proposed/pending/running 的任务（将被置 cancelled）。
    消息：该 turn 及其之后的全部未删消息（含子代理线程，与执行口径一致）。
    """
    from app.persistence.models.task import Task

    # 两个聚合在同一条语句中执行。任务无轮号时沿用原先的 0 语义；
    # 消息无轮号一律不计，不限制 thread_id，保留所有代理的未删除消息。
    tasks = select(func.count()).select_from(Task).where(
        Task.session_id == session_id,
        Task.status.in_(["proposed", "pending", "running"]),
        func.coalesce(Task.turn_id, 0) >= turn_id,
    )
    messages = select(func.count()).select_from(Message).where(
        Message.session_id == session_id,
        Message.deleted.is_(False),
        Message.turn_id.is_not(None),
        Message.turn_id >= turn_id,
    )
    task_count, message_count = (await db.execute(
        select(tasks.scalar_subquery(), messages.scalar_subquery())
    )).one()
    return {"tasks": task_count, "messages": message_count}

async def resolve_turn_workspace(db: AsyncSession, turn_id: int) -> tuple[int | None, str]:
    """解析 turn 所属会话与工作区路径（worktree 优先，回退项目路径）。

    返回 (session_id, workspace)。无快照时回退写盘记录反查（v26: 快照缺失/旧数据
    场景，只要该 turn 有写盘记录仍可展示变更清单）。
    """
    snap = await _snapshot_for_turn(db, turn_id)
    if snap is not None:
        from app.persistence.models.message import Session
        session = await db.get(Session, snap.session_id)
        workspace = session.worktree_path if session and session.worktree_path else None
        if workspace is None:
            from app.services.project_service import get_project
            if session and session.project_id:
                project = await get_project(db, session.project_id)
                workspace = project.path if project else None
        return snap.session_id, workspace or ""

    # v26: 无快照兜底——从写盘记录反查会话与工作区
    try:
        rec_res = await db.execute(
            select(RollbackWrite).where(RollbackWrite.turn_id == turn_id).limit(1)
        )
        rec = rec_res.scalars().first()
        if rec is None:
            return None, ""
        from app.persistence.models.message import Session
        session = await db.get(Session, rec.session_id)
        workspace = session.worktree_path if session and session.worktree_path else None
        if workspace is None:
            from app.services.project_service import get_project
            if session and session.project_id:
                project = await get_project(db, session.project_id)
                workspace = project.path if project else None
        return rec.session_id, workspace or ""
    except Exception:
        logger.debug("[rollback] 写盘记录反查工作区失败(非阻塞)", exc_info=True)
        return None, ""

async def _workspace_for_session(db: AsyncSession, session_id: int) -> str:
    from app.persistence.models.message import Session
    session = await db.get(Session, session_id)
    workspace = session.worktree_path if session and session.worktree_path else None
    if workspace is None and session and session.project_id:
        from app.services.project_service import get_project
        project = await get_project(db, session.project_id)
        workspace = project.path if project else None
    return workspace or ""

def _checkpoint_for_path(snap: TurnSnapshot | None, rel: str, workspace: str = "") -> str | None:
    """从快照 file_list 反查该 path 的 checkpoint 路径（v26 {ckpt, path} 条目）。"""
    if snap is None:
        return None
    target = _workspace_path_key(workspace, rel)
    for item in snap.file_list or []:
        if isinstance(item, dict) and _workspace_path_key(workspace, str(item.get("path") or "")) == target:
            return item.get("ckpt") or None
    return None


async def list_snapshots(db: AsyncSession, session_id: int) -> list[TurnSnapshot]:
    res = await db.execute(
        select(TurnSnapshot).where(TurnSnapshot.session_id == session_id)
        .order_by(TurnSnapshot.id.desc())
    )
    return list(res.scalars().all())
