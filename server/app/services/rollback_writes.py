"""写入轨迹记录及遗漏的文件改动对账。"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.config import settings
from app.persistence.models.rollback import RollbackWrite

from .rollback_files import (
    FILE_KIND_BINARY,
    FILE_KIND_OVERSIZE,
    FILE_KIND_TEXT,
    FILE_KIND_UNKNOWN,
    OP_CREATE,
    OP_DELETE,
    OP_MODIFY,
    _BINARY_SNIFF_BYTES,
    _is_safe_rel_path,
    _workspace_path_key,
    discard_checkpoint,
    file_digest,
    logger,
    normalize_workspace_path,
    path_exists,
    rec_exists_after,
    write_op,
    write_path_key,
)
from .rollback_checkpoints import (
    record_checkpoint_for_turn,
    write_checkpoint_bytes,
)
from .rollback_scan import (
    bytes_digest,
    is_artifact_path,
    recover_git_index_bytes,
)
from .rollback_diff import (
    build_diff_window,
    diff_stats,
    file_mtime_after,
    has_turn_write,
    read_diff_text,
)


async def record_turn_write(db: AsyncSession, *, session_id: int, turn_id: int,
                            tool: str, path: str, before: str | None, after: str | None,
                            binary: bool = False, call_key: str | None = None,
                            diff_before: str | None = None,
                            diff_after: str | None = None,
                            op: str | None = None,
                            before_hash: str | None = None,
                            after_hash: str | None = None) -> None:
    """记录一次写盘操作的前后内容（精确回滚依据）。失败不阻塞（非关键路径）。

    binary=True 表示二进制/超限文件：不存文本前后内容，回滚走 checkpoint 备份恢复。
    plan-20261019-diff: diff_before/diff_after 存「展示窗口」——超过记录上限的文本
    仍能生成 UI diff 与 +N -M，避免大 md 文档只显示「二进制/大文件」。
    plan-89-387: call_key 关联发起该次写盘的工具调用——同一 turn 内同文件多次编辑时，
    前端据此精确取「这一次编辑」的前后内容（见 get_file_diff）。
    plan-20261019-toolcard-v2: op 记录这次写盘是新建 / 修改 / 删除，after_hash 为写后字节指纹，
    撤销与回滚据此严格校验「本轮之后文件有没有被改过」。
    v975：经 WriteEngine 单写线程（写事务不阻塞事件循环、无锁单写者）。
    plan-20261121-build-artifact-filter: 打包 / 编译产物一律不登记——显式写盘工具、命令副作用扫描、
    后台进程退出回填共用这一道拦截，避免再出现「只有某条分支排除」的漏口。
    """
    if is_artifact_path(path):
        return
    try:
        from app.persistence.database import run_write_locked

        def _persist(s):
            from app.persistence.models.rollback import RollbackWrite
            # 写库前统一路径写法，后续再按 path 分组时不会再出现同一文件两行
            s.add(RollbackWrite(session_id=session_id, turn_id=turn_id, tool=tool,
                                path=write_path_key(path), old_content=before, new_content=after,
                                binary=binary, call_key=call_key,
                                diff_before=diff_before, diff_after=diff_after,
                                op=op, before_hash=before_hash, after_hash=after_hash))
            s.commit()

        await run_write_locked(_persist, label=f"rollback.write.{turn_id}")
    except Exception:
        # plan-20261017: 写盘记录是变更面板的数据源；失败会让前端展开时 404。
        # run_write_locked 自带重试（默认 2 次），这里至少留下 warning 便于定位，
        # 不再用 debug 静默吞掉。
        logger.warning("[rollback] 写盘记录失败（变更面板将无该文件 diff）: %s %s",
                       tool, path, exc_info=True)


def _inspect_bytes_kind(data: bytes, rel: str, max_bytes: int = 0) -> str:
    """对内存字节执行与 inspect_write_target 一致的类型判定（text / oversize / binary）。"""
    from .rollback_service import _sample_is_text

    if not _sample_is_text(data[:_BINARY_SNIFF_BYTES], rel):
        return FILE_KIND_BINARY
    if max_bytes > 0 and len(data) > max_bytes:
        return FILE_KIND_OVERSIZE
    return FILE_KIND_TEXT


async def latest_turn_write_states(
    db: AsyncSession, session_id: int, turn_id: int, workspace: str,
) -> dict[str, tuple[bool | None, str | None]]:
    """查询本轮各路径最新一条写盘记录的写后状态 (exists_after, after_hash)。"""
    res = await db.execute(
        select(
            RollbackWrite.path, RollbackWrite.op, RollbackWrite.binary,
            RollbackWrite.old_content.is_not(None).label("has_old"),
            RollbackWrite.new_content.is_not(None).label("has_new"),
            RollbackWrite.diff_before.is_not(None).label("has_dbefore"),
            RollbackWrite.diff_after.is_not(None).label("has_dafter"),
            RollbackWrite.after_hash,
        ).where(
            RollbackWrite.session_id == session_id,
            RollbackWrite.turn_id == turn_id,
        ).order_by(RollbackWrite.id.asc())
    )
    out: dict[str, tuple[bool | None, str | None]] = {}
    for row in res.all():
        key = _workspace_path_key(workspace, row.path) if workspace else write_path_key(row.path)
        light = SimpleNamespace(
            op=row.op, binary=bool(row.binary),
            old_content="x" if row.has_old else None, new_content="x" if row.has_new else None,
            diff_before="x" if row.has_dbefore else None, diff_after="x" if row.has_dafter else None,
        )
        out[key] = (rec_exists_after(light), row.after_hash)
    return out


async def record_detected_file_changes(
    db: AsyncSession,
    *,
    session_id: int,
    turn_id: int,
    workspace: str,
    tool_name: str,
    call_key: str | None = None,
    candidates: list[str],
    explicit_candidates: set[str] | None = None,
    pre_scan: dict[str, tuple[int, int]] | None = None,
    pre_bytes: dict[str, bytes] | None = None,
    pre_ckpts: dict[str, str | None] | None = None,
    pre_texts: dict[str, str | None] | None = None,
    pre_kinds: dict[str, str] | None = None,
    pre_digests: dict[str, str | None] | None = None,
    pre_existed: dict[str, bool] | None = None,
    pre_born: dict[str, bool] | None = None,
    git_dirty: set[str] | None = None,
    ckpt_registered: set[str] | None = None,
    ckpt_consumed: set[str] | None = None,
    turn_started_at: float | None = None,
) -> tuple[list[str], int, int]:
    """统一核对非写盘工具的候选变更路径并落库写盘记录与快照（plan-20261120-non-tool-capture）。

    供 agent_loop 与后台进程退出回调共用：
      1. 对比写前/写后存在性与字节指纹，过滤未改动及「本轮未登记新建又删除」的零净变更；
      2. 扫描发现的路径会对比本轮最新 RollbackWrite，跳过已被并发子代理登记过的状态；
      3. 必要时从内存预缓存（pre_bytes）或 Git 暂存区补写写前 checkpoint，确保可撤销；
      4. 返回 (实际登记的相对路径列表, total_add, total_del)。
    """
    from .rollback_service import _read_file_text, inspect_write_target

    if not workspace or not candidates:
        return [], 0, 0
    # plan-20261121-build-artifact-filter：产物在候选阶段就剔除，省掉无谓的磁盘读取、备份与落库。
    candidates = [c for c in candidates if not is_artifact_path(c)]
    if not candidates:
        return [], 0, 0
    explicit_set = explicit_candidates or set()
    scan_map = pre_scan or {}
    bytes_map = pre_bytes or {}
    ckpts_map = pre_ckpts or {}
    texts_map = pre_texts or {}
    kinds_map = pre_kinds or {}
    digests_map = pre_digests or {}
    existed_map = pre_existed or {}
    born_map = pre_born or {}
    reg_set = ckpt_registered if ckpt_registered is not None else set()
    cons_set = ckpt_consumed if ckpt_consumed is not None else set()
    max_bytes = settings.rollback_record_max_bytes

    latest_states: dict[str, tuple[bool | None, str | None]] = {}
    need_latest = any(write_path_key(p) not in explicit_set for p in candidates)
    if need_latest:
        latest_states = await latest_turn_write_states(db, session_id, turn_id, workspace)

    detected: list[str] = []
    total_add = 0
    total_del = 0
    seen: set[str] = set()
    for raw in candidates:
        rel = normalize_workspace_path(workspace, raw)
        if rel is None or not _is_safe_rel_path(rel):
            continue
        key = write_path_key(rel)
        if not key or key in seen:
            continue
        seen.add(key)

        from_explicit = key in explicit_set or raw in explicit_set
        existed_before = bool(existed_map.get(raw, existed_map.get(key, key in scan_map)))
        before_digest = digests_map.get(raw, digests_map.get(key))
        before_text = texts_map.get(raw, texts_map.get(key))
        kind_pre = kinds_map.get(raw, kinds_map.get(key, FILE_KIND_UNKNOWN))
        ckpt = ckpts_map.get(raw, ckpts_map.get(key))

        if existed_before and not from_explicit:
            raw_pre = bytes_map.get(key)
            if raw_pre is None and git_dirty is not None and key not in git_dirty:
                raw_pre = await recover_git_index_bytes(workspace, key)
            if raw_pre is not None:
                if before_digest is None:
                    before_digest = bytes_digest(raw_pre)
                kind_pre = _inspect_bytes_kind(raw_pre, key, max_bytes)
                if before_text is None and kind_pre == FILE_KIND_TEXT:
                    before_text = raw_pre.decode("utf-8", errors="replace")
                if not ckpt and key not in reg_set:
                    ckpt = write_checkpoint_bytes(
                        workspace, key, raw_pre, session_id=session_id, turn_id=turn_id,
                    )

        exists_after = path_exists(workspace, key)
        after_digest = file_digest(workspace, key) if exists_after else None

        if existed_before and not exists_after:
            born = born_map.get(raw, born_map.get(key))
            if born is None and turn_started_at is not None and ckpt:
                born = file_mtime_after(Path(ckpt), turn_started_at)
            if born and not await has_turn_write(db, turn_id, key):
                if ckpt:
                    discard_checkpoint(ckpt)
                continue

        if existed_before == exists_after:
            if not existed_before:
                continue
            if before_digest is not None and after_digest is not None:
                if before_digest == after_digest:
                    if ckpt:
                        discard_checkpoint(ckpt)
                    continue
            elif before_text is not None:
                cur_text = _read_file_text(workspace, key)
                if cur_text is not None and cur_text == before_text:
                    if ckpt:
                        discard_checkpoint(ckpt)
                    continue

        # 并发子代理去重：扫描新增的路径若与本轮最新写盘状态完全一致，说明已被并发工具登记过
        if not from_explicit:
            norm_key = _workspace_path_key(workspace, key)
            prev_state = latest_states.get(norm_key)
            if prev_state is not None:
                prev_exists, prev_hash = prev_state
                if exists_after and prev_exists is True and after_digest is not None and prev_hash == after_digest:
                    if ckpt:
                        discard_checkpoint(ckpt)
                    continue
                if not exists_after and prev_exists is False:
                    if ckpt:
                        discard_checkpoint(ckpt)
                    continue

        if existed_before:
            if key in reg_set:
                if ckpt:
                    discard_checkpoint(ckpt)
            elif ckpt:
                reg = await record_checkpoint_for_turn(db, turn_id, ckpt, key)
                if reg:
                    reg_set.add(key)
                else:
                    discard_checkpoint(ckpt)
                cons_set.add(key)
        else:
            await record_checkpoint_for_turn(db, turn_id, "", key, new_file=key)

        kind_post, _ = inspect_write_target(workspace, key, max_bytes)
        after_text = _read_file_text(workspace, key) if exists_after else None
        is_bin = (
            kind_pre in (FILE_KIND_BINARY, FILE_KIND_OVERSIZE)
            or kind_post in (FILE_KIND_BINARY, FILE_KIND_OVERSIZE)
            or (exists_after and kind_post == FILE_KIND_UNKNOWN and after_text is None)
            or (existed_before and not exists_after and kind_pre == FILE_KIND_UNKNOWN and before_text is None)
        )
        diff_before: str | None = None
        diff_after: str | None = None
        textual = (
            kind_pre in (FILE_KIND_TEXT, FILE_KIND_OVERSIZE)
            or kind_post in (FILE_KIND_TEXT, FILE_KIND_OVERSIZE)
        )
        if is_bin and textual:
            diff_after_text = read_diff_text(workspace, key) if exists_after else ""
            if diff_after_text is not None:
                diff_src_before = before_text
                if diff_src_before is None and ckpt:
                    diff_src_before = read_diff_text(workspace, ckpt)
                diff_before, diff_after = build_diff_window(diff_src_before, diff_after_text or None)

        await record_turn_write(
            db, session_id=session_id, turn_id=turn_id, tool=tool_name,
            path=key,
            before=None if is_bin else before_text,
            after=None if is_bin else after_text,
            binary=is_bin,
            call_key=call_key,
            diff_before=diff_before,
            diff_after=diff_after,
            op=write_op(existed_before, exists_after),
            before_hash=before_digest,
            after_hash=after_digest,
        )
        if not is_bin:
            add, dele = diff_stats(before_text, after_text)
        elif diff_before is not None or diff_after is not None:
            add, dele = diff_stats(diff_before, diff_after)
        else:
            add = dele = 0
        total_add += add
        total_del += dele
        detected.append(key)
    return detected, total_add, total_del


async def reconcile_turn_writes(db: AsyncSession, *, session_id: int, turn_id: int, workspace: str) -> int:
    """轮次收尾对账：核对「本轮已记录过的文件」在磁盘上的现状，是否与最后一条记录写完的样子一致。

    plan-20261019-toolcard-v2：命令里的删除 / 改写不一定都能从命令文本里解析出来
    （脚本里 os.remove、构建脚本清理产物、git checkout 还原……）。这类变更发生在已被记录过的文件上时，
    清单会停在旧状态——例如本轮新建的临时文件被脚本删掉，清单里却还显示「+41 新增」。
    收尾时补一条 turn_sync 记录，让清单与撤销看到本轮的真实结果：
      · 记录说文件在、磁盘上没有了 → 补「删除」；
      · 记录说文件已删、磁盘上又有了 → 补「新建」；
      · 内容与记录不同（按写后字节指纹，旧记录退回文本比较）→ 补「修改」。
    只处理本轮已记录过的路径，不做全盘扫描。返回补记条数；非关键路径，任何异常只记日志。
    """
    from .rollback_service import _read_file_text, inspect_write_target

    if not workspace:
        return 0
    try:
        res = await db.execute(
            select(RollbackWrite).where(
                RollbackWrite.session_id == session_id,
                RollbackWrite.turn_id == turn_id,
            ).order_by(RollbackWrite.id.asc())
        )
        by_path: dict[str, list[RollbackWrite]] = {}
        for w in res.scalars().all():
            # 归一后再分组：历史记录里同一文件可能同时存在正 / 反斜杠两种写法，
            # 分两组会对账两次并补记出重复条目（plan-20261020-path-dedupe）
            by_path.setdefault(write_path_key(w.path), []).append(w)
        added = 0
        for path, recs in by_path.items():
            if not _is_safe_rel_path(path):
                continue
            last = recs[-1]
            exists_now = path_exists(workspace, path)
            expect_after = rec_exists_after(last)
            if expect_after is False:
                if not exists_now:
                    continue
                op = OP_CREATE
            elif not exists_now:
                op = OP_DELETE
            else:
                expected = getattr(last, "after_hash", None)
                digest = file_digest(workspace, path)
                if expected:
                    if digest is None or digest == expected:
                        continue
                else:
                    # 旧记录没有指纹：文本记录退回文本比较，二进制无从对账
                    if last.binary or last.new_content is None:
                        continue
                    cur_text = _read_file_text(workspace, path)
                    if cur_text is None or cur_text == last.new_content:
                        continue
                op = OP_MODIFY
            as_binary = bool(last.binary)
            after_text: str | None = None
            if exists_now:
                kind, _size = inspect_write_target(workspace, path, settings.rollback_record_max_bytes)
                as_binary = as_binary or kind != FILE_KIND_TEXT
                if not as_binary:
                    after_text = _read_file_text(workspace, path)
                    if after_text is None:
                        as_binary = True  # 读不出文本：按二进制记录，撤销走备份
            await record_turn_write(
                db, session_id=session_id, turn_id=turn_id, tool="turn_sync", path=path,
                before=None if as_binary else last.new_content,
                after=None if as_binary else after_text,
                binary=as_binary, op=op,
                before_hash=getattr(last, "after_hash", None),
                after_hash=file_digest(workspace, path) if exists_now else None,
            )
            added += 1
        if added:
            logger.info("[rollback] 轮次收尾对账：turn=%s 补记 %d 条磁盘现状与记录不一致的变更", turn_id, added)
        return added
    except Exception:  # noqa: BLE001 — 对账只是兜底，绝不能影响轮次收尾
        logger.warning("[rollback] 轮次收尾对账失败（非阻塞）: turn=%s", turn_id, exc_info=True)
        return 0


async def list_turn_writes(db: AsyncSession, session_id: int, turn_id: int) -> list[RollbackWrite]:
    """查询「本 turn 及其之后」的写盘记录（按时间升序，回滚时倒序撤销）。"""
    res = await db.execute(
        select(RollbackWrite).where(
            RollbackWrite.session_id == session_id,
            RollbackWrite.turn_id >= turn_id,
        ).order_by(RollbackWrite.id.asc())
    )
    return list(res.scalars().all())
